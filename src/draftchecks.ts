import { wildcardMatch } from './authority.js';
import { asRecord, type HarnessFile } from './harness.js';
import { jobNeeds, parseWorkflow, type Workflow } from './runcaps.js';

/**
 * Finds required checks that do not run while a pull request is a draft, the state agents open
 * pull requests in. Only GitHub Actions workflows are read.
 */
export interface DraftSkipReport {
  /** Jobs that skip drafts and produce a required check. */
  issues: string[];
  /** Jobs that skip drafts and produce no check known to be required. */
  others: string[];
  references: string[];
  problems: string[];
}

const pullRequestEvents = ['pull_request', 'pull_request_target'];
const defaultActivityTypes = ['opened', 'reopened', 'synchronize'];
const runsRegardlessOfNeeds = /\b(?:always|cancelled|failure)\s*\(\s*\)/;

export function draftSkippedChecks(
  files: HarnessFile[],
  requiredChecks: string[],
): DraftSkipReport {
  const report: DraftSkipReport = { issues: [], others: [], references: [], problems: [] };
  for (const file of files) {
    const parsed = parseWorkflow(file);
    if ('problem' in parsed) {
      report.problems.push(parsed.problem);
      continue;
    }
    const { workflow } = parsed;
    if (!pullRequestEvents.some((event) => workflow.triggers.has(event))) continue;
    addSkippedJobs(report, file.path, workflow, requiredChecks);
  }
  return report;
}

function addSkippedJobs(
  report: DraftSkipReport,
  path: string,
  workflow: Workflow,
  requiredChecks: string[],
): void {
  const types = activityTypes(workflow);
  const restart = types.includes('ready_for_review') ? '' : ', and leaving draft does not start it';
  for (const [jobId, job] of workflow.jobs) {
    const reason = skipReason(workflow, jobId, types, new Set());
    if (reason === null) continue;
    const required = requiredChecks.filter((check) => producesCheck(jobId, job, check));
    const label = `${path} job "${jobId}" ${reason}${restart}`;
    if (required.length === 0) {
      report.others.push(label);
    } else {
      report.issues.push(`required check ${required.join(', ')}: ${label}`);
      report.references.push(path);
    }
  }
}

function activityTypes(workflow: Workflow): string[] {
  const events = asRecord(workflow.on);
  const declared = pullRequestEvents.flatMap((event) => {
    if (!workflow.triggers.has(event)) return [];
    const types = asRecord(events?.[event])?.types;
    if (typeof types === 'string') return [types];
    return Array.isArray(types) ? types.map(String) : defaultActivityTypes;
  });
  return [...new Set(declared)];
}

function skipReason(
  workflow: Workflow,
  jobId: string,
  types: string[],
  visiting: Set<string>,
): string | null {
  if (!types.includes('opened') && !types.includes('synchronize')) {
    return 'does not start when a pull request is opened or updated';
  }
  const job = workflow.jobs.get(jobId);
  if (!job || visiting.has(jobId)) return null;
  const condition = typeof job.if === 'string' ? job.if : '';
  if (excludesDrafts(condition)) return 'skips draft pull requests';
  if (runsRegardlessOfNeeds.test(condition)) return null;
  const skipped = jobNeeds(job).find(
    (needed) => skipReason(workflow, needed, types, new Set([...visiting, jobId])) !== null,
  );
  return skipped === undefined ? null : `needs job "${skipped}", which skips draft pull requests`;
}

function excludesDrafts(condition: string): boolean {
  const expression = condition.replace(/\s+/g, ' ');
  const draft = String.raw`github\.event\.pull_request\.draft`;
  return [
    String.raw`!\s*\(?\s*${draft}\b`,
    String.raw`${draft}\s*==\s*'?false\b`,
    String.raw`${draft}\s*!=\s*'?true\b`,
    String.raw`\bfalse'?\s*==\s*${draft}\b`,
  ].some((pattern) => new RegExp(pattern).test(expression));
}

/** A matrix job adds its values in brackets, and a reusable workflow adds the called job's name. */
function producesCheck(jobId: string, job: Record<string, unknown>, check: string): boolean {
  const name = typeof job.name === 'string' && job.name.trim() !== '' ? job.name.trim() : jobId;
  const pattern = name.replace(/\$\{\{.*?\}\}/g, '*');
  return [pattern, `${pattern} (*)`, `${pattern} / *`].some((candidate) =>
    wildcardMatch(candidate, check),
  );
}
