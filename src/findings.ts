import { draftSkippedChecks } from './draftchecks.js';
import {
  guidanceOverLimit,
  importedFilePaths,
  proseOnlyPointers,
  type GuidanceFile,
} from './guidance.js';
import { parseMergeRulesContracts } from './mergerules.js';
import type { FindingResult, FindingRule, MergeRulesRecord } from './schema.js';
import { inspectToolServers, type ToolServerSource } from './toolservers.js';

type TrackedText = Array<{ path: string; text: string }>;

/** A tracked file that was not read, because of a size or count limit or a failure. */
export interface UnreadFile {
  path: string;
  /** Null when reading failed. */
  bytes: number | null;
}

export interface TrackedFiles {
  files: TrackedText;
  unread: UnreadFile[];
}

/** Reads tracked files with their original letter case, by glob pattern or by exact path. */
export interface FileReader {
  matching: (patterns: string[]) => Promise<TrackedFiles>;
  exactly: (paths: string[]) => Promise<TrackedFiles>;
}

export function unreadNote({ path, bytes }: UnreadFile): string {
  if (bytes === null) return `${path} could not be read, so it was not checked`;
  return `${path} (${bytes} bytes) is past the scanner's reading limits, so it was not checked`;
}

interface Observation {
  issues: string[];
  references: string[];
  /** Why the scanner could not tell; it matters only when no issue was found. */
  problems: string[];
  /** What was looked at, for a report that found nothing. */
  clear: string;
}

const detailLimit = 20;

/**
 * Report-only findings (v0.5): shown in every report, never scored and never part of a floor.
 */
export async function evaluateFindings(
  rules: FindingRule[],
  read: FileReader,
  mergeRules: MergeRulesRecord[],
): Promise<FindingResult[]> {
  return Promise.all(
    rules.map(async (rule) => findingResult(rule, await observe(rule, read, mergeRules))),
  );
}

function findingResult(rule: FindingRule, observation: Observation): FindingResult {
  const { id, title, risk, remediation } = rule;
  const issues = [...new Set(observation.issues)];
  const base = { id, title, risk, remediation };
  if (issues.length > 0) {
    const hidden = issues.length - detailLimit;
    return {
      ...base,
      status: 'present',
      summary: `${issues.length} occurrence(s)`,
      details: [
        ...issues.slice(0, detailLimit),
        ...(hidden > 0 ? [`and ${hidden} more occurrence(s)`] : []),
      ],
      references: [...new Set(observation.references)].sort((left, right) =>
        left.localeCompare(right),
      ),
    };
  }
  const unresolved = observation.problems.length > 0;
  return {
    ...base,
    status: unresolved ? 'unknown' : 'absent',
    summary: unresolved ? 'The scanner could not tell' : observation.clear,
    details: observation.problems.slice(0, detailLimit),
    references: [],
  };
}

async function observe(
  rule: FindingRule,
  read: FileReader,
  mergeRules: MergeRulesRecord[],
): Promise<Observation> {
  switch (rule.type) {
    case 'draft_skipped_check':
      return observeDraftSkips(rule, read, mergeRules);
    case 'guidance_load_limit':
      return observeGuidanceLimits(rule, read);
    case 'guidance_pointer':
      return observeGuidancePointers(rule, read);
    case 'tool_server_definitions':
      return observeToolServers(rule, read);
  }
}

async function observeDraftSkips(
  rule: FindingRule,
  read: FileReader,
  mergeRules: MergeRulesRecord[],
): Promise<Observation> {
  const [declarations, workflows] = await Promise.all([
    read.matching(rule.declarations),
    read.matching(rule.ci_files),
  ]);
  const { contracts, problems } = parseMergeRulesContracts(declarations.files);
  const declared = contracts.flatMap(({ requiredChecks }) => requiredChecks);
  const recorded = mergeRules.flatMap(({ required_checks: checks }) => checks);
  const required = [...new Set([...declared, ...recorded])];
  const report = draftSkippedChecks(workflows.files, required);
  const undecided =
    required.length === 0 && report.others.length > 0
      ? [
          `No required checks are declared or recorded, so these jobs could not be judged: ${report.others.join('; ')}`,
        ]
      : [];
  return {
    issues: report.issues,
    references: report.references,
    problems: [
      ...report.problems,
      ...problems,
      ...undecided,
      ...[...declarations.unread, ...workflows.unread].map(unreadNote),
    ],
    clear: 'No workflow job known to produce a required check skips draft pull requests',
  };
}

async function observeGuidanceLimits(rule: FindingRule, read: FileReader): Promise<Observation> {
  const names = rule.guidance_limits.flatMap(({ file_names: fileNames }) => fileNames);
  const settingPaths = rule.guidance_limits.flatMap(({ limit_setting: setting }) =>
    setting ? [setting.path] : [],
  );
  const [guidance, settings] = await Promise.all([
    readGuidance(read, names),
    read.exactly(settingPaths),
  ]);
  // The size alone decides this finding, so guidance too large to read still counts.
  const tooLarge = guidance.unread.flatMap(({ path, bytes }) =>
    bytes === null ? [] : [{ path, bytes, text: '' }],
  );
  const failed = guidance.unread.filter(({ bytes }) => bytes === null);
  const observation = guidanceOverLimit(
    rule.guidance_limits,
    [...guidance.files, ...tooLarge],
    new Map(settings.files.map(({ path, text }) => [path, text])),
  );
  return {
    ...observation,
    problems: [...observation.problems, ...[...settings.unread, ...failed].map(unreadNote)],
    clear: 'No always-loaded guidance exceeds a load limit declared by an adapter',
  };
}

async function observeGuidancePointers(rule: FindingRule, read: FileReader): Promise<Observation> {
  const names = [
    ...rule.canonical_guidance,
    ...rule.guidance_entries.flatMap(({ entry_files: entryFiles }) => entryFiles),
  ];
  const guidance = await readGuidance(read, names);
  const files = new Map(guidance.files.map((file) => [file.path, file]));
  const problems = guidance.unread.map(unreadNote);
  const depth = Math.max(...rule.guidance_entries.map((entry) => entry.max_import_depth));
  let latest = [...files.values()];
  for (let hop = 0; hop < depth && latest.length > 0; hop += 1) {
    const targets = new Set(latest.flatMap(importedFilePaths).filter((path) => !files.has(path)));
    // Sequential on purpose: each hop's imports are only known once the previous hop is read.
    const imported = await read.exactly([...targets]); // NOSONAR
    problems.push(...imported.unread.map(unreadNote));
    latest = guidanceFiles(imported.files);
    for (const file of latest) files.set(file.path, file);
  }
  const observation = proseOnlyPointers(rule.guidance_entries, rule.canonical_guidance, [
    ...files.values(),
  ]);
  return {
    ...observation,
    problems: [...observation.problems, ...problems],
    clear: 'No harness entry file names canonical guidance without importing it',
  };
}

async function readGuidance(
  read: FileReader,
  names: string[],
): Promise<{ files: GuidanceFile[]; unread: UnreadFile[] }> {
  const { files, unread } = await read.matching(names.map((name) => `**/${name}`));
  return { files: guidanceFiles(files), unread };
}

function guidanceFiles(files: TrackedText): GuidanceFile[] {
  return files.map(({ path, text }) => ({ path, text, bytes: Buffer.byteLength(text) }));
}

async function observeToolServers(rule: FindingRule, read: FileReader): Promise<Observation> {
  const sources: ToolServerSource[] = [];
  const problems: string[] = [];
  for (const definition of rule.tool_server_files) {
    const { files, unread } = await read.matching([definition.pattern]);
    sources.push(...files.map(({ path, text }) => ({ path, text, definition })));
    problems.push(...unread.map(unreadNote));
  }
  const report = inspectToolServers(sources, rule.package_launchers);
  return {
    issues: report.issues,
    references: report.issues.length > 0 ? sources.map(({ path }) => path) : [],
    problems: [...report.problems, ...problems],
    clear: `${report.servers} tracked tool-server definition(s), none with an unpinned package or an inline secret`,
  };
}
