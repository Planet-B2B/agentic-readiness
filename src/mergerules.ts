import { parse } from 'yaml';

import type { HarnessFile } from './harness.js';
import { asRecord, withNotes } from './records.js';
import type { CheckStatus, MergeRulesRecord } from './schema.js';

/**
 * Compares the merge rules a repository declares in a tracked contract with the rules a collector
 * or an accountable owner recorded from the platform, and judges whether the scheduled comparison
 * between the two is still working at assessment time.
 */

/** What a tracked merge-rules contract declares. */
export interface MergeRulesContract {
  path: string;
  branch: string;
  requiredChecks: string[];
  requiredApprovals: number;
  driftWorkflow: string | null;
  freshnessDays: number | null;
}

export interface MergeRulesInput {
  contractFiles: HarnessFile[];
  /** Notes about contracts too large to read. */
  unread?: string[];
  records: MergeRulesRecord[];
  now: Date;
}

export interface MergeRulesOutcome {
  status: CheckStatus;
  summary: string;
  references: string[];
}

const dayMilliseconds = 86_400_000;

export function parseMergeRulesContracts(files: HarnessFile[]): {
  contracts: MergeRulesContract[];
  problems: string[];
} {
  const contracts: MergeRulesContract[] = [];
  const problems: string[] = [];
  for (const file of files) {
    const contract = parseContract(file);
    if (typeof contract === 'string') problems.push(`${file.path} ${contract}`);
    else contracts.push(contract);
  }
  return { contracts, problems };
}

function parseContract(file: HarnessFile): MergeRulesContract | string {
  let document: unknown;
  try {
    document = parse(file.text, { maxAliasCount: 50 });
  } catch {
    return 'is not valid YAML';
  }
  const root = asRecord(document);
  if (typeof root?.branch !== 'string' || root.branch.trim() === '') return 'names no branch';
  const checks = root.required_checks;
  if (!Array.isArray(checks) || checks.length === 0 || !checks.every(isCheckName)) {
    return 'lists no required checks by name';
  }
  const approvals = root.required_approvals;
  if (typeof approvals !== 'number' || !Number.isInteger(approvals) || approvals < 0) {
    return 'does not declare required_approvals as a whole number';
  }
  const drift = asRecord(root.drift_check);
  const freshness = drift?.freshness_days;
  return {
    path: file.path,
    branch: root.branch.trim(),
    requiredChecks: sortedUnique(checks),
    requiredApprovals: approvals,
    driftWorkflow: typeof drift?.workflow === 'string' ? drift.workflow : null,
    freshnessDays: typeof freshness === 'number' && freshness > 0 ? freshness : null,
  };
}

function isCheckName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()))].sort((left, right) =>
    left.localeCompare(right),
  );
}

export function evaluateMergeRules(input: MergeRulesInput): MergeRulesOutcome {
  const { contracts, problems } = parseMergeRulesContracts(input.contractFiles);
  const unread = input.unread ?? [];
  const references = [...contracts.map(({ path }) => path)];
  if (input.records.length === 0) {
    const declared =
      contracts.length > 0
        ? `${references.join(', ')} declares the merge rules`
        : 'No tracked merge-rules contract was found';
    return {
      status: 'unknown',
      summary: withNotes(
        `${declared}, and no active platform record of the live rules was supplied`,
        [...problems, ...unread],
      ),
      references,
    };
  }
  const failures = [
    ...problems,
    ...contracts.flatMap((contract) => contractFailures(contract, input)),
  ];
  if (unread.length > 0 && failures.length === 0) {
    return {
      status: 'unknown',
      summary: withNotes('Not every merge-rules contract could be compared', unread),
      references,
    };
  }
  if (contracts.length === 0) {
    return {
      status: 'not_met',
      summary: withNotes(
        'The live rules were recorded, but no tracked contract declares the rules they should match',
        problems,
      ),
      references,
    };
  }
  return {
    status: failures.length === 0 ? 'met' : 'not_met',
    summary:
      failures.length === 0
        ? `Live rules match ${references.join(', ')}, and the scheduled drift check last succeeded inside its declared window`
        : withNotes('Declared and enforced merge rules are not shown to agree', failures),
    references,
  };
}

/** Every active record for the branch must agree, so a failing record is never outvoted. */
function contractFailures(contract: MergeRulesContract, input: MergeRulesInput): string[] {
  const records = input.records.filter(({ branch }) => branch === contract.branch);
  if (records.length === 0) return [`no active record covers branch ${contract.branch}`];
  return [
    ...new Set(
      records.flatMap((record) => [
        ...ruleDifferences(contract, record),
        ...driftCheckFailures(contract, record, input.now),
      ]),
    ),
  ];
}

function ruleDifferences(contract: MergeRulesContract, record: MergeRulesRecord): string[] {
  const live = sortedUnique(record.required_checks);
  const missing = contract.requiredChecks.filter((check) => !live.includes(check));
  const undeclared = live.filter((check) => !contract.requiredChecks.includes(check));
  return [
    ...(missing.length > 0 ? [`declared but not required live: ${missing.join(', ')}`] : []),
    ...(undeclared.length > 0 ? [`required live but not declared: ${undeclared.join(', ')}`] : []),
    ...(contract.requiredApprovals === record.required_approvals
      ? []
      : [
          `${contract.requiredApprovals} approval(s) declared, ${record.required_approvals} required live`,
        ]),
  ];
}

function driftCheckFailures(
  contract: MergeRulesContract,
  { drift_check: drift }: MergeRulesRecord,
  now: Date,
): string[] {
  if (contract.freshnessDays === null) {
    return [`${contract.path} declares no drift check with a freshness window`];
  }
  if (!drift?.enabled) return ['the drift check is not enabled'];
  if (drift.last_success === null) return ['the drift check has never succeeded'];
  const age = now.getTime() - new Date(drift.last_success).getTime();
  if (age < 0) return ['the drift check has a last success dated in the future'];
  if (age <= contract.freshnessDays * dayMilliseconds) return [];
  return [
    `the drift check last succeeded ${Math.floor(age / dayMilliseconds)} day(s) ago, outside its ${contract.freshnessDays}-day window`,
  ];
}
