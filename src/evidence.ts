import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import fg from 'fast-glob';
import { parse } from 'yaml';
import { z } from 'zod';

import { evaluateAuthority, type AuthorityInput, type PermissionRuleFile } from './authority.js';
import { evaluateContainment } from './containment.js';
import { unreadNote, type FileReader, type TrackedFiles, type UnreadFile } from './findings.js';
import { evaluateMergeRules } from './mergerules.js';
import {
  githubRunDefaults,
  githubShellSemantics,
  githubWorkingDirectoryIsRoot,
  mergeGithubRunDefaults,
  type GitHubRunDefaults,
} from './githubrun.js';
import { evaluateHarnessPreflight, hookCommandScript, parseHarnessHooks } from './harness.js';
import { evaluateRunCaps, runCapScriptPaths } from './runcaps.js';
import { ownershipCoverage, ownershipEntries } from './ownership.js';
import { generatedEvidenceIgnores, type RepositoryContext } from './repository.js';
import type {
  AgentEvidenceClaim,
  Attestation,
  AttestationFile,
  ContainmentRecord,
  Control,
  ControlResult,
  EvidenceCheck,
  EvidenceResult,
  EvidenceScope,
  HarnessSession,
  MergeRulesRecord,
} from './schema.js';

const maxContentFileBytes = 512_000;
const maxContentFiles = 250;
const maxContentTotalBytes = 5_000_000;
const semanticPlaceholderQualifiers = [
  'n/a',
  'none',
  'pending',
  'tbd',
  'to be assigned',
  'to be determined',
  'unassigned',
  'unknown',
  'vacant',
];
const supportedGitlabRuleKeys = new Set(['allow_failure', 'if', 'when']);
const gitlabReservedKeys = new Set([
  'after_script',
  'before_script',
  'cache',
  'default',
  'image',
  'include',
  'services',
  'stages',
  'variables',
  'workflow',
]);
const nonExecutingCommandArguments = new Set([
  '--co',
  '--collect-only',
  '--help',
  '--list',
  '--list-tests',
  '--listtests',
  '--print-config',
  '--showconfig',
  '--version',
  '-h',
  '-list',
  'help',
  'list',
  'version',
]);
const packageContextOptions = new Set([
  '--cwd',
  '--dir',
  '--filter',
  '--prefix',
  '--workspace',
  '-c',
  '-w',
]);
const packageGlobalOptionsWithValues = new Set([
  '--cache',
  '--cafile',
  '--color',
  '--config',
  '--https-proxy',
  '--key',
  '--location',
  '--loglevel',
  '--otp',
  '--proxy',
  '--registry',
  '--scope',
  '--tag',
  '--userconfig',
]);
const npmImplicitScripts = new Map([
  ['restart', 'restart'],
  ['start', 'start'],
  ['stop', 'stop'],
  ['t', 'test'],
  ['test', 'test'],
  ['tst', 'test'],
]);
const packageManagerDirectToolCommands = new Map([
  ['bun', new Set(['install'])],
  ['npm', new Set(['ci'])],
  ['pnpm', new Set(['install'])],
  ['yarn', new Set(['install'])],
]);
const matchCache = new WeakMap<RepositoryContext, Map<string, Promise<string[]>>>();
interface SearchableFile {
  path: string;
  text: string;
}

interface SearchableFiles {
  files: SearchableFile[];
  unread: UnreadFile[];
  /** Paths past the limit on the number of files. */
  overCount: string[];
}

const searchableFileCache = new WeakMap<RepositoryContext, Map<string, Promise<SearchableFiles>>>();

async function matches(context: RepositoryContext, patterns: string[]): Promise<string[]> {
  const cache = matchCache.get(context) ?? new Map<string, Promise<string[]>>();
  matchCache.set(context, cache);
  const key = JSON.stringify(patterns);
  const cached = cache.get(key);
  if (cached) return cached;
  const scan = fg(patterns, {
    cwd: context.metadata.root,
    dot: true,
    onlyFiles: true,
    unique: true,
    followSymbolicLinks: false,
    ignore: generatedEvidenceIgnores,
  }).then((found) =>
    found
      .filter((path) => context.includedPaths === null || context.includedPaths.has(path))
      .filter((path) => !context.excludedPaths.has(path))
      .sort(),
  );
  cache.set(key, scan);
  return scan;
}

async function safeFileSize(root: string, path: string): Promise<number | null> {
  try {
    const requestedPath = resolve(root, path);
    if ((await lstat(requestedPath)).isSymbolicLink()) return null;
    const canonicalPath = await realpath(requestedPath);
    if (canonicalPath !== root && !canonicalPath.startsWith(`${root}${sep}`)) return null;
    const metadata = await stat(canonicalPath);
    return metadata.isFile() ? metadata.size : null;
  } catch {
    return null;
  }
}

async function nonEmptyMatches(
  context: RepositoryContext,
  patterns: string[],
  minBytes: number,
): Promise<string[]> {
  const found = await matches(context, patterns);
  const qualifying = await Promise.all(
    found.map(async (path) => ({ path, size: await safeFileSize(context.metadata.root, path) })),
  );
  return qualifying.filter(({ size }) => size !== null && size >= minBytes).map(({ path }) => path);
}

async function evaluatePathAny(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'path_any' }>,
) {
  const found = await nonEmptyMatches(context, check.patterns, check.min_bytes);
  return result(
    check.type,
    check.scope,
    found.length > 0 ? 'met' : 'not_met',
    `${found.length} safe, non-empty matching file(s)`,
    found,
  );
}

async function evaluatePathAll(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'path_all' }>,
) {
  const groups = await Promise.all(
    check.patterns.map(async (pattern) => nonEmptyMatches(context, [pattern], check.min_bytes)),
  );
  const missing = check.patterns.filter((_, index) => groups[index]?.length === 0);
  const found = [...new Set(groups.flat())].sort();
  return result(
    check.type,
    check.scope,
    missing.length === 0 ? 'met' : 'not_met',
    missing.length === 0
      ? 'Every required pattern matched a safe, non-empty file'
      : `Missing non-empty patterns: ${missing.join(', ')}`,
    found,
  );
}

async function evaluateOwnershipMap(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'ownership_map' }>,
): Promise<EvidenceResult> {
  if (check.covers) return evaluateOwnershipCoverage(context, check, check.covers);
  const files = await readSearchableFiles(context, check.patterns);
  const inspected = files.map(({ path, text }) => ({
    path,
    entries: ownershipEntries(path, text),
  }));
  const qualifying = inspected.filter(({ entries }) => entries > 0);
  const entryCount = qualifying.reduce((total, { entries }) => total + entries, 0);
  return result(
    check.type,
    check.scope,
    qualifying.length > 0 ? 'met' : 'not_met',
    `${qualifying.length} ownership mapping file(s) with ${entryCount} structurally identifiable assignment(s) across ${files.length} candidate file(s)`,
    qualifying.map(({ path }) => path),
  );
}

/** v0.5: every tracked path the check covers needs an owner under the map's matching rules. */
async function evaluateOwnershipCoverage(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'ownership_map' }>,
  covers: string[],
): Promise<EvidenceResult> {
  const covered = await coveredPaths(context, covers);
  if (covered.length === 0) {
    return result(
      check.type,
      check.scope,
      'not_met',
      'No tracked agent-configuration path was found for the ownership map to cover',
      [],
    );
  }
  const { files, unread } = await trackedFiles(context, check.patterns);
  const { sources, unowned, undecided } = ownershipCoverage(
    files,
    covered,
    unread.map(({ path }) => path),
  );
  const decidedBy = sources.length > 0 ? ` under ${sources.join(', ')}` : '';
  const owned = `${covered.length - unowned.length}/${covered.length} tracked agent-configuration path(s) have a named owner${decidedBy}`;
  if (undecided.length > 0) {
    const notes = unread.filter(({ path }) => undecided.includes(path)).map(unreadNote);
    return result(
      check.type,
      check.scope,
      'unknown',
      `${owned}, but not every ownership map was read: ${notes.join('; ')}`,
      undecided,
    );
  }
  return result(
    check.type,
    check.scope,
    unowned.length === 0 ? 'met' : 'not_met',
    unowned.length === 0 ? owned : `${owned}; without an owner: ${limitedList(unowned, 10)}`,
    unowned.length === 0 ? sources : unowned,
  );
}

/** Lists tracked links too: repointing an agent-configuration link changes what agents read. */
async function coveredPaths(context: RepositoryContext, patterns: string[]): Promise<string[]> {
  const entries = await fg(patterns, {
    cwd: context.metadata.root,
    dot: true,
    onlyFiles: false,
    objectMode: true,
    unique: true,
    followSymbolicLinks: false,
    ignore: generatedEvidenceIgnores,
  });
  return entries
    .filter(({ dirent }) => !dirent.isDirectory())
    .map(({ path }) => path)
    .filter((path) => context.includedPaths === null || context.includedPaths.has(path))
    .filter((path) => !context.excludedPaths.has(path))
    .sort();
}

async function readSearchableFiles(
  context: RepositoryContext,
  patterns: string[],
  maxFilesPerPattern?: number,
  preserveCase = false,
): Promise<SearchableFile[]> {
  return (await searchableFiles(context, patterns, maxFilesPerPattern, preserveCase)).files;
}

async function searchableFiles(
  context: RepositoryContext,
  patterns: string[],
  maxFilesPerPattern?: number,
  preserveCase = false,
): Promise<SearchableFiles> {
  const cache = searchableFileCache.get(context) ?? new Map<string, Promise<SearchableFiles>>();
  searchableFileCache.set(context, cache);
  const key = JSON.stringify([patterns, maxFilesPerPattern ?? null, preserveCase]);
  const cached = cache.get(key);
  if (cached) return cached;
  const read = readSearchableFilesUncached(context, patterns, maxFilesPerPattern, preserveCase);
  cache.set(key, read);
  return read;
}

/** Files with their letter case, and the matching ones that a limit or a failure left unread. */
async function trackedFiles(context: RepositoryContext, patterns: string[]): Promise<TrackedFiles> {
  if (patterns.length === 0) return { files: [], unread: [] };
  const { files, unread, overCount } = await searchableFiles(context, patterns, undefined, true);
  const sizes = await Promise.all(
    overCount.map(async (path): Promise<UnreadFile[]> => {
      try {
        const file = await readableFile(context.metadata.root, path);
        return file ? [{ path, bytes: file.size }] : [];
      } catch (error) {
        return isMissing(error) ? [] : [{ path, bytes: null }];
      }
    }),
  );
  return { files, unread: [...unread, ...sizes.flat()] };
}

function trackedFilesAt(context: RepositoryContext, paths: string[]): Promise<TrackedFiles> {
  return trackedFiles(
    context,
    paths.map((path) => fg.escapePath(path)),
  );
}

/** File access for report-only findings, under the same limits as scored evidence. */
export function repositoryFileReader(context: RepositoryContext): FileReader {
  return {
    matching: async (patterns) => trackedFiles(context, patterns),
    exactly: async (paths) => trackedFilesAt(context, paths),
  };
}

async function readSearchableFilesUncached(
  context: RepositoryContext,
  patterns: string[],
  maxFilesPerPattern?: number,
  preserveCase = false,
): Promise<SearchableFiles> {
  const root = context.metadata.root;
  const matched = maxFilesPerPattern
    ? await prioritizedMatches(context, patterns, maxFilesPerPattern)
    : await matches(context, patterns);
  const files: SearchableFile[] = [];
  const unread: UnreadFile[] = [];
  const seenCanonicalPaths = new Set<string>();
  const readCandidate = (path: string, remainingBytes: number) =>
    readSearchableFile(root, path, preserveCase, seenCanonicalPaths, remainingBytes);
  let totalBytes = 0;
  for (const path of matched.slice(0, maxContentFiles)) {
    // Sequential on purpose: the shared byte budget and duplicate-path set depend on earlier reads.
    const candidate = await readCandidate(path, maxContentTotalBytes - totalBytes); // NOSONAR
    if (!candidate) continue;
    if (candidate.text === null) {
      unread.push({ path, bytes: candidate.size });
      continue;
    }
    totalBytes += candidate.size;
    files.push({ path, text: candidate.text });
  }
  return { files, unread, overCount: matched.slice(maxContentFiles) };
}

/** A regular, non-empty file inside the root; null for links and for anything else. */
async function readableFile(
  root: string,
  path: string,
): Promise<{ canonicalPath: string; size: number } | null> {
  const requestedPath = resolve(root, path);
  if ((await lstat(requestedPath)).isSymbolicLink()) return null;
  const canonicalPath = await realpath(requestedPath);
  if (canonicalPath !== root && !canonicalPath.startsWith(`${root}${sep}`)) return null;
  const metadata = await stat(canonicalPath);
  if (!metadata.isFile() || metadata.size === 0) return null;
  return { canonicalPath, size: metadata.size };
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** The text is null when the file was not read: past a size limit, or without a size on a failure. */
async function readSearchableFile(
  root: string,
  path: string,
  preserveCase: boolean,
  seenCanonicalPaths: Set<string>,
  remainingBytes: number,
): Promise<{ size: number; text: string } | { size: number | null; text: null } | null> {
  try {
    const file = await readableFile(root, path);
    if (!file || seenCanonicalPaths.has(file.canonicalPath)) return null;
    const { canonicalPath, size } = file;
    if (size > Math.min(maxContentFileBytes, remainingBytes)) return { size, text: null };
    const rawText = await readFile(canonicalPath, 'utf8');
    if (isGeneratedAssessment(rawText)) return null;
    seenCanonicalPaths.add(canonicalPath);
    return { size, text: preserveCase ? rawText : rawText.toLowerCase() };
  } catch (error) {
    // A file that is gone by now is no evidence; one that cannot be read is unavailable evidence.
    return isMissing(error) ? null : { size: null, text: null };
  }
}

async function prioritizedMatches(
  context: RepositoryContext,
  patterns: string[],
  maxFilesPerPattern: number,
): Promise<string[]> {
  const selected: string[] = [];
  const seen = new Set<string>();
  const groups = await Promise.all(
    patterns.map(async (pattern) =>
      (await matches(context, [pattern])).slice(0, maxFilesPerPattern),
    ),
  );
  for (let candidateIndex = 0; candidateIndex < maxFilesPerPattern; candidateIndex += 1) {
    for (const group of groups) {
      const path = group[candidateIndex];
      if (!path) continue;
      if (seen.has(path)) continue;
      seen.add(path);
      selected.push(path);
      if (selected.length === maxContentFiles) return selected;
    }
  }
  return selected;
}

function isGeneratedAssessment(text: string): boolean {
  const normalized = text.trimStart();
  if (normalized.toLowerCase().startsWith('# agentic development readiness assessment')) {
    return true;
  }
  if (!normalized.startsWith('{')) return false;

  try {
    const candidate = JSON.parse(normalized) as unknown;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
    const report = candidate as Record<string, unknown>;
    const benchmark = report.benchmark;
    return (
      Boolean(benchmark) &&
      typeof benchmark === 'object' &&
      !Array.isArray(benchmark) &&
      (benchmark as Record<string, unknown>).id === 'agentic-development-readiness' &&
      typeof report.assessed_at === 'string' &&
      Array.isArray(report.controls)
    );
  } catch {
    return false;
  }
}

async function evaluateLegacyContent(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'content_any' | 'content_all' }>,
): Promise<EvidenceResult> {
  const files = await readSearchableFiles(context, check.files);
  const matchingFiles = files.filter(({ text }) =>
    check.needles.some((needle) => text.includes(needle.toLowerCase())),
  );
  const matchedNeedles = check.needles.filter((needle) =>
    files.some(({ text }) => text.includes(needle.toLowerCase())),
  );
  const passed =
    check.type === 'content_any'
      ? matchedNeedles.length > 0
      : matchedNeedles.length === check.needles.length;
  return result(
    check.type,
    check.scope,
    passed ? 'met' : 'not_met',
    `Matched ${matchedNeedles.length}/${check.needles.length} term(s) across ${files.length} candidate file(s)`,
    matchingFiles.map(({ path }) => path),
  );
}

async function evaluateContentTerms(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'content_terms' }>,
): Promise<EvidenceResult> {
  const files = await readSearchableFiles(context, check.files, check.max_files_per_pattern);
  const matchesByFile = files.map(({ path, text }) => ({
    path,
    ...strongestContentMatch(
      text,
      check.terms,
      check.required_any_terms ?? [],
      check.min_terms,
      check.max_span_lines,
    ),
  }));
  const qualifying = matchesByFile.filter(({ qualifies }) => qualifies);
  const strongest = matchesByFile.reduce((maximum, file) => Math.max(maximum, file.matched), 0);
  const strongestRequired = matchesByFile.reduce(
    (maximum, file) => Math.max(maximum, file.requiredMatched),
    0,
  );
  const requiredSummary = check.required_any_terms
    ? `; strongest required match ${strongestRequired}/${check.required_any_terms.length}`
    : '';
  const proximitySummary = check.max_span_lines
    ? ` within ${check.max_span_lines}-line window(s)`
    : '';
  return result(
    check.type,
    check.scope,
    qualifying.length > 0 ? 'met' : 'not_met',
    `${qualifying.length} qualifying file(s); strongest co-located match ${strongest}/${check.terms.length} term(s)${requiredSummary}${proximitySummary} across ${files.length} candidate file(s); threshold ${check.min_terms}`,
    qualifying.map(({ path }) => path),
  );
}

async function evaluateContentGroups(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'content_groups' }>,
): Promise<EvidenceResult> {
  const files = await readSearchableFiles(context, check.files, check.max_files_per_pattern);
  const matchesByFile = files.map(({ path, text }) => ({
    path,
    ...strongestGroupMatch(text, check.groups, check.min_groups, check.max_span_lines),
  }));
  const qualifying = matchesByFile.filter(({ qualifies }) => qualifies);
  const strongest = matchesByFile.reduce<{
    path: string | null;
    matchedGroups: string[];
    qualifies: boolean;
  }>(
    (maximum, candidate) =>
      candidate.matchedGroups.length > maximum.matchedGroups.length ? candidate : maximum,
    { path: null, matchedGroups: [], qualifies: false },
  );
  const matched = new Set(strongest.matchedGroups);
  const missing = check.groups.map(({ id }) => id).filter((id) => !matched.has(id));
  const proximitySummary = check.max_span_lines
    ? ` within ${check.max_span_lines}-line window(s)`
    : '';
  const partialReferences =
    qualifying.length > 0
      ? qualifying.map(({ path }) => path)
      : strongest.path && strongest.matchedGroups.length > 0
        ? [strongest.path]
        : [];
  return result(
    check.type,
    check.scope,
    qualifying.length > 0 ? 'met' : 'not_met',
    `${qualifying.length} qualifying file(s); strongest semantic coverage ${strongest.matchedGroups.length}/${check.groups.length} group(s)${proximitySummary} across ${files.length} candidate file(s); matched: ${strongest.matchedGroups.join(', ') || 'none'}; missing: ${missing.join(', ') || 'none'}; threshold ${check.min_groups}`,
    partialReferences,
  );
}

type ContentGroup = Extract<EvidenceCheck, { type: 'content_groups' }>['groups'][number];

function lineMatchesGroup(line: string, group: ContentGroup): boolean {
  return group.terms.some((term) =>
    group.allow_negated ? containsStatedTerm(line, term) : containsPositiveTerm(line, term),
  );
}

function strongestGroupMatch(
  text: string,
  groups: ContentGroup[],
  minGroups: number,
  maxSpanLines?: number,
): { matchedGroups: string[]; qualifies: boolean } {
  if (!maxSpanLines) {
    const lines = text.split(/\r?\n/);
    const matchedGroups = groups
      .filter((group) => lines.some((line) => lineMatchesGroup(line, group)))
      .map(({ id }) => id);
    return { matchedGroups, qualifies: matchedGroups.length >= minGroups };
  }

  const groupCounts = groups.map(() => 0);
  const lines = text.split(/\r?\n/);
  let strongestGroups: string[] = [];

  const update = (line: string, direction: 1 | -1) => {
    groups.forEach((group, index) => {
      if (lineMatchesGroup(line, group)) {
        groupCounts[index] = (groupCounts[index] ?? 0) + direction;
      }
    });
  };

  for (let index = 0; index < lines.length; index += 1) {
    update(lines[index] ?? '', 1);
    if (index >= maxSpanLines) update(lines[index - maxSpanLines] ?? '', -1);
    const activeGroups = groups
      .filter((_, groupIndex) => (groupCounts[groupIndex] ?? 0) > 0)
      .map(({ id }) => id);
    if (activeGroups.length > strongestGroups.length) strongestGroups = activeGroups;
  }

  return { matchedGroups: strongestGroups, qualifies: strongestGroups.length >= minGroups };
}

async function evaluateCiCommand(
  context: RepositoryContext,
  declaredCheck: Extract<EvidenceCheck, { type: 'ci_command' }>,
  controlId: string,
): Promise<EvidenceResult> {
  const declaredScripts = await declaredControlScripts(context, declaredCheck, controlId);
  const check = effectiveCiCommandCheck(declaredCheck, declaredScripts.scripts);
  const bindings = await repositoryCommandBindings(context, check.tools);
  const patterns = check.providers.flatMap(({ files }) => files);
  const files = await readSearchableFiles(context, patterns, check.max_files_per_pattern, true);
  const providerPaths = await Promise.all(
    check.providers.map(async (provider) => ({
      id: provider.id,
      paths: new Set(await matches(context, provider.files)),
    })),
  );
  const githubOptions: GithubCiOptions = {
    cacheGuards: check.cache_guards,
    runtimeSetups: check.runtime_setups,
  };
  const exclusions: CiExclusion[] = [];
  const countedInvocations: CiInvocation[] = [];
  let ineligibleJobs = 0;
  const inspected = files.map(({ path, text }) => {
    const sink: CiExclusionSink = { path, exclusions };
    const invocations = providerPaths.flatMap(({ id, paths }) =>
      paths.has(path) ? ciIntegrationInvocations(id, text, sink, githubOptions) : [],
    );
    countedInvocations.push(...invocations);
    const executions = ciExecutionMatches(invocations, check, bindings);
    const { matchesByExecution } = executions;
    const matchedToolIds = new Set(
      [...matchesByExecution.values()].flatMap((identities) => [...identities]),
    );
    const { workflowMatches, ineligible } = ciWorkflowMatches(executions, check);
    ineligibleJobs += ineligible;
    return {
      path,
      matchedTools: check.tools.filter(({ id }) => matchedToolIds.has(id)),
      strongestExecutionMatch: Math.max(
        0,
        ...[...matchesByExecution.values()].map(({ size }) => size),
      ),
      strongestWorkflowMatch: Math.max(0, ...[...workflowMatches.values()].map(({ size }) => size)),
    };
  });
  const matchedToolIds = new Set(
    inspected.flatMap(({ matchedTools }) => matchedTools.map(({ id }) => id)),
  );
  const contributing = inspected.filter(({ matchedTools }) => matchedTools.length > 0);
  const strongestExecutionMatch = Math.max(
    0,
    ...inspected.map(({ strongestExecutionMatch }) => strongestExecutionMatch),
  );
  const strongestWorkflowMatch = Math.max(
    0,
    ...inspected.map(({ strongestWorkflowMatch }) => strongestWorkflowMatch),
  );
  const passed = (() => {
    if (check.tool_match_mode === 'same-execution')
      return strongestExecutionMatch >= check.min_tools;
    if (check.tool_match_mode === 'same-workflow') {
      return Math.max(strongestExecutionMatch, strongestWorkflowMatch) >= check.min_tools;
    }
    return matchedToolIds.size >= check.min_tools;
  })();
  const matchSummary = (() => {
    if (check.tool_match_mode === 'same-execution') {
      return `strongest execution-group command-class match ${strongestExecutionMatch}/${check.tools.length}`;
    }
    if (check.tool_match_mode === 'same-workflow') {
      return `strongest execution-group command-class match ${strongestExecutionMatch}/${check.tools.length}; strongest same-workflow command-class match ${strongestWorkflowMatch}/${check.tools.length}`;
    }
    return `aggregate command-class match ${matchedToolIds.size}/${check.tools.length}`;
  })();
  const explanation = passed
    ? ''
    : ciNotCountedExplanation(check, bindings, exclusions, countedInvocations, {
        aggregate: matchedToolIds.size,
        strongestExecution: strongestExecutionMatch,
        strongestWorkflow: strongestWorkflowMatch,
        ineligibleJobs,
      });
  const bindingSummary = declaredScripts.summary ? `; ${declaredScripts.summary}` : '';
  return result(
    check.type,
    check.scope,
    passed ? 'met' : 'not_met',
    `${contributing.length} contributing CI configuration file(s) contain enabled integration-triggered recognized commands; ${matchSummary} across ${files.length} candidate file(s); threshold ${check.min_tools}${bindingSummary}${explanation}`,
    [...contributing.map(({ path }) => path), ...declaredScripts.references],
  );
}

type CiCommandCheck = Extract<EvidenceCheck, { type: 'ci_command' }>;

interface CiExecutionMatches {
  matchesByExecution: Map<string, Set<string>>;
  pinnedExecutions: Set<string>;
}

function ciExecutionMatches(
  invocations: CiInvocation[],
  check: CiCommandCheck,
  bindings: RepositoryCommandBindings,
): CiExecutionMatches {
  const matchesByExecution = new Map<string, Set<string>>();
  const pinnedExecutions = new Set<string>();
  for (const invocation of invocations) {
    const matches = matchesByExecution.get(invocation.executionGroup) ?? new Set<string>();
    for (const tool of check.tools) {
      if (invocationMatchesTool(invocation, tool, bindings, check.invocation_grammar)) {
        matches.add(tool.id);
      }
    }
    matchesByExecution.set(invocation.executionGroup, matches);
    if (invocationPinsRuntime(invocation, check.runtime_setups)) {
      pinnedExecutions.add(invocation.executionGroup);
    }
  }
  return { matchesByExecution, pinnedExecutions };
}

/**
 * Combines the jobs of one workflow file and trigger event for the same-workflow mode. A job
 * contributes only when it proves every job-required tool and, when required, a pinned runtime.
 */
function ciWorkflowMatches(
  { matchesByExecution, pinnedExecutions }: CiExecutionMatches,
  check: CiCommandCheck,
): { workflowMatches: Map<string, Set<string>>; ineligible: number } {
  const workflowMatches = new Map<string, Set<string>>();
  let ineligible = 0;
  if (check.tool_match_mode !== 'same-workflow') return { workflowMatches, ineligible };
  for (const [executionGroup, identities] of matchesByExecution) {
    if (identities.size === 0) continue;
    const eligible =
      (!check.job_requires_pinned_runtime || pinnedExecutions.has(executionGroup)) &&
      check.job_required_tools.every((id) => identities.has(id));
    if (!eligible) {
      ineligible += 1;
      continue;
    }
    const partition = ciEventPartition(executionGroup);
    const combined = workflowMatches.get(partition) ?? new Set<string>();
    identities.forEach((id) => combined.add(id));
    workflowMatches.set(partition, combined);
  }
  return { workflowMatches, ineligible };
}

interface GithubCiOptions {
  cacheGuards: CiCommandCheck['cache_guards'];
  runtimeSetups: CiCommandCheck['runtime_setups'];
}

const emptyGithubCiOptions: GithubCiOptions = { cacheGuards: [], runtimeSetups: [] };

function ciEventPartition(executionGroup: string): string {
  const marker = executionGroup.lastIndexOf(':event-');
  return marker === -1 ? executionGroup : executionGroup.slice(marker + 1);
}

function actionIdentity(value: string): string | null {
  const action = /^([^@\s]+)@([^@\s]+)$/.exec(value.trim());
  return action ? (action[1]?.toLowerCase() ?? null) : null;
}

function invocationPinsRuntime(
  invocation: CiInvocation,
  setups: CiCommandCheck['runtime_setups'],
): boolean {
  if (invocation.kind !== 'action' || !invocation.inputs) return false;
  const identity = actionIdentity(invocation.value);
  const setup = setups.find(({ action }) => action.toLowerCase() === identity);
  if (!setup) return false;
  const inputs = invocation.inputs;
  return (
    setup.version_file_inputs.some((input) => isStaticPathInput(inputs[input])) ||
    setup.version_inputs.some((input) => isPinnedVersionInput(inputs[input]))
  );
}

function isStaticPathInput(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('${{');
}

function isPinnedVersionInput(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  const version = value.trim();
  return /^v?\d/.test(version) && !version.includes('${{') && !/[*^~<>|]/.test(version);
}

interface DeclaredControlScripts {
  references: string[];
  scripts: string[];
  summary: string;
}

const ControlBindingFileSchema = z
  .object({
    bindings: z
      .array(
        z
          .object({
            control: z.string().regex(/^ADRB-[A-Z]{3}-\d{3}$/),
            script: z.string().min(1),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

async function declaredControlScripts(
  context: RepositoryContext,
  check: CiCommandCheck,
  controlId: string,
): Promise<DeclaredControlScripts> {
  const none: DeclaredControlScripts = { references: [], scripts: [], summary: '' };
  if (check.binding_declarations.length === 0) return none;
  const files = await readSearchableFiles(context, check.binding_declarations, undefined, true);
  const references: string[] = [];
  const scripts: string[] = [];
  const rejected: string[] = [];
  for (const { path, text } of files) {
    const found = fileControlBindings(path, text, controlId);
    rejected.push(...found.rejected);
    if (found.scripts.length > 0 && !references.includes(path)) references.push(path);
    for (const script of found.scripts) {
      if (!scripts.includes(script)) scripts.push(script);
    }
  }
  const notes = [
    ...(scripts.length > 0
      ? [`declared binding(s) for ${controlId}: ${limitedList(scripts, ciMissingScriptLimit)}`]
      : []),
    ...rejected,
  ];
  return { references, scripts, summary: notes.join('; ') };
}

function fileControlBindings(
  path: string,
  text: string,
  controlId: string,
): { scripts: string[]; rejected: string[] } {
  let parsed: z.infer<typeof ControlBindingFileSchema>;
  try {
    parsed = ControlBindingFileSchema.parse(parse(text, { maxAliasCount: 50 }) ?? {});
  } catch {
    return { scripts: [], rejected: [`${path} is not a valid control-binding file`] };
  }
  const scripts: string[] = [];
  const rejected: string[] = [];
  for (const binding of parsed.bindings) {
    if (binding.control !== controlId) continue;
    const script = binding.script.trim().replace(/^\.\//, '');
    if (isRepositoryRelativeScript(script)) {
      scripts.push(script);
    } else {
      rejected.push(`${path} binds ${controlId} to an unsupported script path ${binding.script}`);
    }
  }
  return { scripts, rejected };
}

function isRepositoryRelativeScript(path: string): boolean {
  if (path.length === 0 || path.includes('${{') || /\s/.test(path)) return false;
  if (path.startsWith('/') || path.startsWith('~') || /^[a-z]:[\\/]/i.test(path)) return false;
  return !path.split(/[\\/]+/).some((segment) => segment === '..' || segment === '');
}

function scriptLanguage(path: string): string | null {
  if (/\.[cm]?[jt]sx?$/i.test(path)) return 'javascript';
  if (/\.py$/i.test(path)) return 'python';
  if (/\.(?:ba)?sh$/i.test(path)) return 'shell';
  return null;
}

function effectiveCiCommandCheck(check: CiCommandCheck, declaredScripts: string[]): CiCommandCheck {
  if (declaredScripts.length === 0 && !check.resolve_computed_exit_codes) return check;
  return {
    ...check,
    tools: check.tools.map((tool) => ({
      ...tool,
      commands: tool.commands.map((signature) => {
        const scriptGroupIndex = signature.argument_groups.findIndex((group) =>
          group.some(isRepositoryCommandPath),
        );
        const languages = new Set(
          (signature.argument_groups[scriptGroupIndex] ?? [])
            .filter(isRepositoryCommandPath)
            .map(scriptLanguage),
        );
        const additions = declaredScripts
          .filter((script) => languages.has(scriptLanguage(script)))
          .map((script) => `./${script}`);
        return {
          ...signature,
          resolve_computed_exit_codes:
            signature.resolve_computed_exit_codes || check.resolve_computed_exit_codes,
          argument_groups:
            additions.length === 0
              ? signature.argument_groups
              : signature.argument_groups.map((group, index) =>
                  index === scriptGroupIndex ? [...new Set([...group, ...additions])] : group,
                ),
        };
      }),
    })),
  };
}

type CiExclusionReason =
  | 'integration-trigger'
  | 'run-defaults'
  | 'job-disabled'
  | 'job-condition'
  | 'job-shape'
  | 'step-disabled'
  | 'step-condition'
  | 'cache-guard'
  | 'checkout'
  | 'working-directory'
  | 'shell'
  | 'explicit-shell';

interface CiExclusion {
  invocations: CiInvocation[];
  location: string;
  reason: CiExclusionReason;
}

interface CiExclusionSink {
  exclusions: CiExclusion[];
  path: string;
}

const ciExclusionDescriptions: Record<CiExclusionReason, string> = {
  'integration-trigger':
    'workflow does not run on every pull-request update (pull_request with opened, synchronize and reopened, or merge_group, without path filters)',
  'run-defaults': 'workflow or job run defaults have an unsupported shape',
  'job-disabled': 'job is disabled or allowed to fail',
  'job-condition': 'job condition is not statically known to run on pull requests',
  'job-shape': 'job has no runner or no steps',
  'step-disabled': 'step is disabled or allowed to fail',
  'step-condition':
    'step condition is not statically known to run on pull requests, for example a cache-hit guard',
  'cache-guard':
    'step is skipped on a cache hit, and that cache does not restore the installed dependency tree keyed on both the lockfile and the runtime',
  checkout: 'step runs without a preceding checkout of the change under review',
  'working-directory': 'step runs outside the repository root',
  shell:
    'runner label is dynamic or names no Linux or macOS image, so the default shell is unknown; set shell: bash on the step or defaults.run.shell: bash',
  'explicit-shell':
    'configured shell is not bash or sh, so a failing command may not fail the step; change that shell setting to bash (a step-level shell overrides defaults.run.shell)',
};

const ciExclusionLocationLimit = 3;
const ciMissingScriptLimit = 5;

function ciNotCountedExplanation(
  check: Extract<EvidenceCheck, { type: 'ci_command' }>,
  bindings: RepositoryCommandBindings,
  exclusions: CiExclusion[],
  countedInvocations: CiInvocation[],
  matches: CiMatchCounts,
): string {
  const notes: string[] = [];
  const relevant = new Map<CiExclusionReason, string[]>();
  for (const exclusion of exclusions) {
    const matchesTool = exclusion.invocations.some((invocation) =>
      check.tools.some((tool) =>
        invocationMatchesTool(invocation, tool, bindings, check.invocation_grammar),
      ),
    );
    if (!matchesTool) continue;
    const locations = relevant.get(exclusion.reason) ?? [];
    if (!locations.includes(exclusion.location)) locations.push(exclusion.location);
    relevant.set(exclusion.reason, locations);
  }
  for (const [reason, locations] of relevant) {
    notes.push(
      `${locations.length} recognized candidate(s) excluded because the ${ciExclusionDescriptions[reason]} (${limitedList(locations, ciExclusionLocationLimit)})`,
    );
  }
  const splitNote = ciSplitMatchNote(check, matches);
  if (splitNote) notes.push(splitNote);
  const rootInvocations = exclusions
    .filter(({ reason }) => reason !== 'working-directory')
    .flatMap(({ invocations }) => invocations);
  const missingScripts = missingPackageScripts(
    [...countedInvocations, ...rootInvocations],
    bindings,
    check.invocation_grammar,
  );
  if (missingScripts.length > 0) {
    notes.push(
      `package script(s) invoked in CI but not found in the root package.json, so their commands could not be inspected: ${limitedList(missingScripts, ciMissingScriptLimit)}`,
    );
  }
  return notes.length > 0 ? `. Not counted: ${notes.join('; ')}` : '';
}

interface CiMatchCounts {
  aggregate: number;
  strongestExecution: number;
  strongestWorkflow?: number;
  ineligibleJobs?: number;
}

function ciSplitMatchNote(check: CiCommandCheck, matches: CiMatchCounts): string | null {
  if (matches.aggregate < check.min_tools) return null;
  if (check.tool_match_mode === 'same-execution') {
    if (matches.strongestExecution >= check.min_tools) return null;
    return `recognized command classes are split across separate jobs or trigger events (aggregate ${matches.aggregate}/${check.tools.length}); this benchmark version requires ${check.min_tools} in one job for one event`;
  }
  if (check.tool_match_mode !== 'same-workflow') return null;
  if (Math.max(matches.strongestExecution, matches.strongestWorkflow ?? 0) >= check.min_tools) {
    return null;
  }
  const requirements = [
    ...check.job_required_tools,
    ...(check.job_requires_pinned_runtime ? ['a pinned runtime'] : []),
  ];
  const ineligible =
    (matches.ineligibleJobs ?? 0) > 0
      ? `; ${matches.ineligibleJobs} job(s) could not contribute because they do not each prove ${requirements.join(', ')}`
      : '';
  return `recognized command classes are split across separate workflow files, trigger events or jobs that cannot combine (aggregate ${matches.aggregate}/${check.tools.length})${ineligible}`;
}

function limitedList(items: string[], limit: number): string {
  const shown = items.slice(0, limit).join(', ');
  return items.length > limit ? `${shown} and ${items.length - limit} more` : shown;
}

function missingPackageScripts(
  invocations: CiInvocation[],
  bindings: RepositoryCommandBindings,
  grammar: CiInvocationGrammar,
): string[] {
  const missing = new Set<string>();
  for (const invocation of invocations) {
    if (invocation.kind !== 'command') continue;
    const statements = shellStatements(invocation.value, false, true);
    for (const fragment of statements.flatMap((statement) => statement.split(/&&|\|\|/))) {
      const tokens = fragment
        .trim()
        .replace(/^(?:[a-z_][a-z0-9_]*=[^\s]+\s+)*/i, '')
        .split(/\s+/)
        .filter(Boolean);
      // After a directory change the remaining commands no longer run against the root package.json.
      if (['cd', 'pushd'].includes(tokens[0] ?? '')) break;
      if (tokens.some(isPackageContextSwitch)) continue;
      tokens.forEach((token, executableIndex) => {
        if (!['bun', 'npm', 'pnpm', 'yarn'].includes(executableIdentity(token))) return;
        if (!isSupportedExecutablePosition(tokens, executableIndex, grammar)) return;
        const command = tokens.slice(executableIndex);
        if (isBunNativeTest(command)) return;
        const packageInvocation = packageScriptInvocation(command);
        if (packageInvocation && !bindings.packageScripts.has(packageInvocation.task)) {
          missing.add(packageInvocation.task);
        }
      });
    }
  }
  return [...missing].sort((left, right) => left.localeCompare(right));
}

const packageContextSwitches = new Set([
  '-c',
  '-f',
  '-r',
  '-w',
  '-ws',
  '--cwd',
  '--dir',
  '--filter',
  '--prefix',
  '--recursive',
  '--workspace',
  '--workspaces',
  'workspace',
  'workspaces',
]);

function isBunNativeTest(tokens: string[]): boolean {
  if (executableIdentity(tokens[0] ?? '') !== 'bun') return false;
  return (
    tokens
      .slice(1)
      .find((token) => !token.startsWith('-'))
      ?.toLowerCase() === 'test'
  );
}

function isPackageContextSwitch(token: string): boolean {
  const option = token.toLowerCase().split('=')[0] ?? '';
  return packageContextSwitches.has(option);
}

function recordCiExclusion(
  sink: CiExclusionSink | undefined,
  reason: CiExclusionReason,
  location: string,
  invocations: CiInvocation[],
): void {
  if (!sink || invocations.length === 0) return;
  sink.exclusions.push({ reason, location: `${sink.path}: ${location}`, invocations });
}

function githubPotentialStepInvocations(
  stepValue: unknown,
  executionGroup: string,
): CiInvocation[] {
  const step = asRecord(stepValue);
  if (!step || githubCheckoutDisposition(step)) return [];
  const invocations: CiInvocation[] = [];
  if (typeof step.uses === 'string') {
    invocations.push({ kind: 'action', value: step.uses, executionGroup });
  }
  if (typeof step.run === 'string') {
    invocations.push({ kind: 'command', value: step.run, executionGroup, failFast: true });
  }
  return invocations;
}

function githubPotentialJobInvocations(jobValue: unknown, executionGroup: string): CiInvocation[] {
  const job = asRecord(jobValue);
  if (!job) return [];
  return asArray(job.steps).flatMap((step) => githubPotentialStepInvocations(step, executionGroup));
}

function githubStepLabel(step: Record<string, unknown>, index: number): string {
  return typeof step.name === 'string' && step.name.trim().length > 0
    ? `step "${step.name.trim().replace(/\s+/g, ' ')}"`
    : `step ${index + 1}`;
}

interface CiInvocation {
  executionGroup: string;
  kind: 'action' | 'command';
  failFast?: boolean;
  inputs?: Record<string, unknown>;
  value: string;
}

interface RepositoryCommandBindings {
  availableCommandPaths: Set<string>;
  commandSources: Map<string, string>;
  packageScripts: Map<string, string>;
}

type CiProviderId = Extract<EvidenceCheck, { type: 'ci_command' }>['providers'][number]['id'];
type CiTool = Extract<EvidenceCheck, { type: 'ci_command' }>['tools'][number];
type CiInvocationGrammar = Extract<EvidenceCheck, { type: 'ci_command' }>['invocation_grammar'];

async function repositoryCommandBindings(
  context: RepositoryContext,
  tools: CiTool[],
): Promise<RepositoryCommandBindings> {
  const commandPaths = [
    ...new Set(
      tools.flatMap(({ commands }) =>
        commands.flatMap(({ argument_groups, repository_executables }) => [
          ...repository_executables.map(normalizeCommandPath),
          ...argument_groups.flatMap((arguments_) =>
            arguments_.filter(isRepositoryCommandPath).map(normalizeCommandPath),
          ),
        ]),
      ),
    ),
  ];
  const commandSources = new Map(
    (await readSearchableFiles(context, commandPaths, undefined, true)).map(({ path, text }) => [
      normalizeCommandPath(path),
      text,
    ]),
  );
  const availableCommandPaths = new Set(commandSources.keys());
  const packageFile = (await readSearchableFiles(context, ['package.json'], undefined, true)).find(
    ({ path }) => path === 'package.json',
  );
  if (!packageFile) return { availableCommandPaths, commandSources, packageScripts: new Map() };
  try {
    const document = asRecord(JSON.parse(packageFile.text));
    const scripts = asRecord(document?.scripts);
    return {
      availableCommandPaths,
      commandSources,
      packageScripts: new Map(
        Object.entries(scripts ?? {})
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([name, command]) => [name, command]),
      ),
    };
  } catch {
    return { availableCommandPaths, commandSources, packageScripts: new Map() };
  }
}

function isRepositoryCommandPath(value: string): boolean {
  return /(?:^|\/)scripts?\/|^\.{1,2}\/.+/i.test(value);
}

function normalizeCommandPath(value: string): string {
  return value.replace(/^\.\//, '');
}

function ciIntegrationInvocations(
  provider: CiProviderId,
  text: string,
  sink?: CiExclusionSink,
  githubOptions: GithubCiOptions = emptyGithubCiOptions,
): CiInvocation[] {
  try {
    const document = asRecord(parse(text, { maxAliasCount: 50 }));
    if (!document) return [];
    if (provider === 'github-actions') {
      return githubIntegrationInvocations(document, sink, githubOptions);
    }
    if (provider === 'gitlab-ci') return gitlabIntegrationInvocations(document);
    return azureIntegrationInvocations(document);
  } catch {
    return [];
  }
}

function githubIntegrationInvocations(
  document: Record<string, unknown>,
  sink?: CiExclusionSink,
  options: GithubCiOptions = emptyGithubCiOptions,
): CiInvocation[] {
  const jobs = asRecord(document.jobs);
  const potentialWorkflowInvocations = () =>
    Object.entries(jobs ?? {}).flatMap(([name, job]) =>
      githubPotentialJobInvocations(job, `github:${name}`),
    );
  const events = githubIntegrationTriggers(document.on);
  if (events.size === 0) {
    recordCiExclusion(sink, 'integration-trigger', 'workflow', potentialWorkflowInvocations());
    return [];
  }
  if (!jobs) return [];
  const workflowDefaults = githubRunDefaults(document.defaults);
  if (!workflowDefaults.valid) {
    recordCiExclusion(sink, 'run-defaults', 'workflow', potentialWorkflowInvocations());
    return [];
  }
  return Object.entries(jobs).flatMap(([name, job]) =>
    githubJobInvocations(job, events, workflowDefaults, `github:${name}`, sink, name, options),
  );
}

function githubJobInvocations(
  value: unknown,
  parentEvents: Set<string>,
  workflowDefaults: GitHubRunDefaults,
  executionGroup: string,
  sink?: CiExclusionSink,
  jobName = executionGroup,
  options: GithubCiOptions = emptyGithubCiOptions,
): CiInvocation[] {
  const job = asRecord(value);
  if (!job) return [];
  const jobLocation = `job ${jobName}`;
  const excludeJob = (reason: CiExclusionReason): CiInvocation[] => {
    recordCiExclusion(
      sink,
      reason,
      jobLocation,
      githubPotentialJobInvocations(job, executionGroup),
    );
    return [];
  };
  if (isDisabledCiNode(job)) return excludeJob('job-disabled');
  const jobCondition = githubConditionEvents(job.if, parentEvents);
  if (!jobCondition.certain || jobCondition.events.size === 0) return excludeJob('job-condition');
  const events = jobCondition.events;
  const steps = asArray(job.steps);
  if (steps.length === 0 || !hasGithubRunner(job['runs-on'])) return excludeJob('job-shape');
  const jobDefaults = githubRunDefaults(job.defaults);
  if (!jobDefaults.valid) return excludeJob('run-defaults');
  const runDefaults = mergeGithubRunDefaults(workflowDefaults, jobDefaults);
  const checkoutEvents = new Set<string>();
  const priorSteps: GithubPriorStep[] = [];
  return steps.flatMap((stepValue, stepIndex) => {
    const step = asRecord(stepValue);
    if (!step) return [];
    const cacheGuard = githubCacheMissGuard(step.if, priorSteps, options, events);
    const condition =
      cacheGuard === 'qualified'
        ? { certain: true, events: new Set(events) }
        : githubConditionEvents(step.if, events);
    priorSteps.push({
      step,
      unconditional:
        !isDisabledCiNode(step) &&
        condition.certain &&
        [...events].every((event) => condition.events.has(event)),
    });
    const checkout = githubCheckoutDisposition(step);
    if (checkout) {
      if (checkout === 'preserve') return [];
      const affectedEvents = condition.certain ? condition.events : events;
      affectedEvents.forEach((event) => {
        if (condition.certain && !isDisabledCiNode(step) && checkout === 'target') {
          checkoutEvents.add(event);
        } else checkoutEvents.delete(event);
      });
      return [];
    }
    const stepLocation = `${jobLocation}, ${githubStepLabel(step, stepIndex)}`;
    const excludeStep = (reason: CiExclusionReason): CiInvocation[] => {
      recordCiExclusion(
        sink,
        reason,
        stepLocation,
        githubPotentialStepInvocations(step, executionGroup),
      );
      return [];
    };
    if (isDisabledCiNode(step)) return excludeStep('step-disabled');
    if (cacheGuard === 'unqualified') return excludeStep('cache-guard');
    if (!condition.certain) return excludeStep('step-condition');
    const stepEvents = condition.events;
    if (stepEvents.size === 0) return excludeStep('step-condition');
    const executableEvents = new Set([...stepEvents].filter((event) => checkoutEvents.has(event)));
    if (executableEvents.size === 0) return excludeStep('checkout');
    return githubStepInvocations(
      step,
      runDefaults.workingDirectory,
      runDefaults.shell,
      job['runs-on'],
      executionGroup,
      executableEvents,
      (reason) => {
        recordCiExclusion(
          sink,
          reason,
          stepLocation,
          githubPotentialStepInvocations(step, executionGroup).filter(
            ({ kind }) => kind === 'command',
          ),
        );
      },
    );
  });
}

function hasGithubRunner(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  return (
    Array.isArray(value) && value.some((entry) => typeof entry === 'string' && entry.length > 0)
  );
}

function githubCheckoutDisposition(
  step: Record<string, unknown>,
): 'preserve' | 'replace' | 'target' | null {
  if (typeof step.uses !== 'string') return null;
  if (!/^actions\/checkout@[^@\s]+$/i.test(step.uses.trim())) return null;
  if (step.run !== undefined) return 'replace';
  if (step.with === undefined) return 'target';
  const inputs = asRecord(step.with);
  if (!inputs) return 'replace';
  if (Object.hasOwn(inputs, 'path')) {
    return githubCheckoutPathIsSeparate(inputs.path) ? 'preserve' : 'replace';
  }
  return ['filter', 'path', 'ref', 'repository', 'sparse-checkout'].some((field) =>
    Object.hasOwn(inputs, field),
  )
    ? 'replace'
    : 'target';
}

function githubCheckoutPathIsSeparate(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    githubWorkingDirectoryIsRoot(normalized) ||
    normalized.includes('${{') ||
    normalized.startsWith('/') ||
    /^[a-z]:[\\/]/i.test(normalized)
  ) {
    return false;
  }
  return !normalized.split(/[\\/]+/).includes('..');
}

function githubStepInvocations(
  value: unknown,
  defaultWorkingDirectory: unknown,
  defaultShell: unknown,
  runner: unknown,
  executionGroup: string,
  events: Set<string>,
  excludeCommand?: (reason: 'explicit-shell' | 'shell' | 'working-directory') => void,
): CiInvocation[] {
  const step = asRecord(value);
  if (!step || isDisabledCiNode(step)) return [];
  if (step.uses !== undefined && step.run !== undefined) return [];
  const baseAction = invocationFromField(step, 'uses', 'action', executionGroup);
  const actionInputs = asRecord(step.with);
  const action = baseAction && actionInputs ? { ...baseAction, inputs: actionInputs } : baseAction;
  const shell = githubShellSemantics(step.shell ?? defaultShell, runner);
  const atRoot = githubWorkingDirectoryIsRoot(step['working-directory'] ?? defaultWorkingDirectory);
  const command =
    atRoot && shell.supported
      ? invocationFromField(step, 'run', 'command', executionGroup, shell.failFast)
      : null;
  if (!command && typeof step.run === 'string') {
    const configuredShell = step.shell ?? defaultShell;
    const shellReason = configuredShell === undefined ? 'shell' : 'explicit-shell';
    excludeCommand?.(atRoot ? shellReason : 'working-directory');
  }
  const invocations = [action, command].filter(
    (invocation): invocation is CiInvocation => invocation !== null,
  );
  return [...events].flatMap((event) =>
    invocations.map((invocation) => ({
      ...invocation,
      executionGroup: `${executionGroup}:event-${event}`,
    })),
  );
}

function invocationFromField(
  node: Record<string, unknown>,
  field: string,
  kind: CiInvocation['kind'],
  executionGroup: string,
  failFast?: boolean,
): CiInvocation | null {
  const value = node[field];
  return typeof value === 'string'
    ? {
        kind,
        value,
        executionGroup,
        ...(kind === 'command' && failFast !== undefined ? { failFast } : {}),
      }
    : null;
}

function gitlabIntegrationInvocations(document: Record<string, unknown>): CiInvocation[] {
  if (document.include !== undefined) return [];
  if (document.before_script !== undefined) return [];
  if (!validGitlabWorkflowShape(document.workflow)) return [];
  const workflow = asRecord(document.workflow);
  const hasWorkflowRules = asArray(workflow?.rules).length > 0;
  const workflowAllowsMergeRequests = hasGitlabMergeRequestRule(workflow?.rules);
  if (hasWorkflowRules && !workflowAllowsMergeRequests) return [];
  if (hasRiskyGitlabDefaults(document.default)) return [];
  return Object.entries(document).flatMap(([name, value]) =>
    gitlabJobInvocations(name, value, workflowAllowsMergeRequests, document.variables),
  );
}

function validGitlabWorkflowShape(value: unknown): boolean {
  if (value === undefined) return true;
  const workflow = asRecord(value);
  return workflow !== null && (workflow.rules === undefined || Array.isArray(workflow.rules));
}

function gitlabJobInvocations(
  name: string,
  value: unknown,
  workflowAllowsMergeRequests: boolean,
  globalVariables: unknown,
): CiInvocation[] {
  if (name.startsWith('.') || gitlabReservedKeys.has(name)) return [];
  const job = asRecord(value);
  if (!job || isDisabledCiNode(job)) return [];
  if (job.rules !== undefined && !Array.isArray(job.rules)) return [];
  if (
    job.before_script !== undefined ||
    job.extends !== undefined ||
    job.inherit !== undefined ||
    job.except !== undefined
  ) {
    return [];
  }
  if (!isSupportedBlockingGitlabWhen(job.when)) return [];
  if (!gitlabRepositoryAvailable(globalVariables, job.variables)) return [];
  const hasJobTriggerRules = asArray(job.rules).length > 0 || job.only !== undefined;
  const jobAllowsMergeRequests =
    hasGitlabMergeRequestRule(job.rules) ||
    hasUnconditionallyNamedTrigger(job.only, ['merge_requests']);
  if (hasJobTriggerRules ? !jobAllowsMergeRequests : !workflowAllowsMergeRequests) return [];
  return stringValues(job.script).map((command) => ({
    executionGroup: `gitlab:${name}`,
    kind: 'command',
    value: command,
  }));
}

function isSupportedBlockingGitlabWhen(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'string' && ['always', 'on_success'].includes(value.toLowerCase()))
  );
}

function gitlabRepositoryAvailable(globalValue: unknown, jobValue: unknown): boolean {
  const globalVariables = asRecord(globalValue);
  const jobVariables = asRecord(jobValue);
  const strategy = effectiveCiVariable(jobVariables, globalVariables, 'GIT_STRATEGY');
  const checkout = effectiveCiVariable(jobVariables, globalVariables, 'GIT_CHECKOUT');
  if (checkout === false || (typeof checkout === 'string' && checkout.toLowerCase() === 'false')) {
    return false;
  }
  return (
    strategy === undefined ||
    (typeof strategy === 'string' && ['clone', 'fetch'].includes(strategy.toLowerCase()))
  );
}

function effectiveCiVariable(
  primary: Record<string, unknown> | null,
  fallback: Record<string, unknown> | null,
  name: string,
): unknown {
  const keys = [name, name.toLowerCase()];
  for (const source of [primary, fallback]) {
    if (!source) continue;
    for (const key of keys) {
      if (Object.hasOwn(source, key)) return source[key];
    }
  }
  return undefined;
}

function hasRiskyGitlabDefaults(value: unknown): boolean {
  if (value === undefined) return false;
  const defaults = asRecord(value);
  if (!defaults) return true;
  if (Object.hasOwn(defaults, 'allow_failure') && defaults.allow_failure !== false) return true;
  return ['before_script', 'except', 'only', 'rules', 'script', 'when'].some((key) =>
    Object.hasOwn(defaults, key),
  );
}

function azureIntegrationInvocations(document: Record<string, unknown>): CiInvocation[] {
  if (!hasAzurePullRequestTrigger(document.pr)) return [];
  return collectAzureInvocations(document, 'root', 'azure:root');
}

type AzureNodeKind = 'root' | 'stage' | 'job' | 'step';

function collectAzureInvocations(
  node: Record<string, unknown>,
  kind: AzureNodeKind,
  executionGroup: string,
): CiInvocation[] {
  if (isDisabledCiNode(node) || azurePullRequestCondition(node.condition) !== 'allow') return [];
  if (kind === 'step') return azureStepInvocations(node, executionGroup);
  if (kind === 'stage') return azureChildInvocations(node.jobs, 'job', executionGroup);
  if (kind === 'job') return azureStepsInvocations(node.steps, executionGroup);
  const rootCollections = [
    { kind: 'stage' as const, value: node.stages },
    { kind: 'job' as const, value: node.jobs },
    { kind: 'step' as const, value: node.steps },
  ].filter((collection) => collection.value !== undefined);
  if (rootCollections.length !== 1) return [];
  const collection = rootCollections[0];
  if (!collection) return [];
  return collection.kind === 'step'
    ? azureStepsInvocations(collection.value, executionGroup)
    : azureChildInvocations(collection.value, collection.kind, executionGroup);
}

function azureChildInvocations(
  value: unknown,
  kind: AzureNodeKind,
  parentGroup: string,
): CiInvocation[] {
  return asArray(value).flatMap((childValue, index) => {
    const child = asRecord(childValue);
    return child ? collectAzureInvocations(child, kind, `${parentGroup}:${kind}-${index}`) : [];
  });
}

function azureStepInvocations(
  node: Record<string, unknown>,
  executionGroup: string,
): CiInvocation[] {
  const commandFields = ['script', 'bash', 'pwsh', 'powershell'].filter(
    (field) => typeof node[field] === 'string',
  );
  if (commandFields.length !== 1 || !azureWorkingDirectoryIsRoot(node.workingDirectory)) return [];
  const commandField = commandFields[0] ?? '';
  const value = node[commandField] as string;
  return [
    {
      executionGroup,
      kind: 'command',
      value,
      failFast: azureScriptIsFailFast(value, commandField),
    },
  ];
}

function azureScriptIsFailFast(value: string, commandField: string): boolean {
  if (['pwsh', 'powershell'].includes(commandField)) {
    return value
      .split(/\r?\n/)
      .some((line) => /^\s*\$erroractionpreference\s*=\s*['"]stop['"]\s*$/i.test(line));
  }
  return value
    .split(/\r?\n/)
    .some((line) => /^\s*set\s+(?:-e(?:o\s+pipefail)?|-o\s+errexit)\s*$/i.test(line));
}

function azureWorkingDirectoryIsRoot(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '');
  return [
    '.',
    './',
    '$(build.repository.localpath)',
    '$(build.sourcesdirectory)',
    '$(pipeline.workspace)/s',
    '$(system.defaultworkingdirectory)',
  ].includes(normalized);
}

function azureStepsInvocations(value: unknown, executionGroup: string): CiInvocation[] {
  const steps = asArray(value);
  let repositoryAvailable = !steps.some((stepValue) => {
    const step = asRecord(stepValue);
    return step !== null && Object.hasOwn(step, 'checkout');
  });
  return steps.flatMap((stepValue) => {
    const step = asRecord(stepValue);
    if (!step) return [];
    const condition = azurePullRequestCondition(step.condition);
    if (Object.hasOwn(step, 'checkout')) {
      if (condition === 'unknown') repositoryAvailable = false;
      else if (condition === 'allow') {
        repositoryAvailable =
          !isDisabledCiNode(step) &&
          typeof step.checkout === 'string' &&
          step.checkout.toLowerCase() === 'self';
      }
      return [];
    }
    if (condition !== 'allow' || isDisabledCiNode(step)) return [];
    return repositoryAvailable ? azureStepInvocations(step, executionGroup) : [];
  });
}

function hasNamedTrigger(value: unknown, names: string[]): boolean {
  if (typeof value === 'string') return names.includes(value.toLowerCase());
  if (Array.isArray(value)) {
    return value.some((entry) => typeof entry === 'string' && names.includes(entry.toLowerCase()));
  }
  const record = asRecord(value);
  if (!record) return false;
  if (names.some((name) => Object.hasOwn(record, name))) return true;
  return Object.hasOwn(record, 'refs') && hasNamedTrigger(record.refs, names);
}

function hasUnconditionallyNamedTrigger(value: unknown, names: string[]): boolean {
  if (typeof value === 'string' || Array.isArray(value)) return hasNamedTrigger(value, names);
  const record = asRecord(value);
  if (!record || Object.keys(record).some((key) => key !== 'refs')) return false;
  return hasNamedTrigger(record.refs, names);
}

function githubIntegrationTriggers(value: unknown): Set<string> {
  return new Set(
    ['pull_request', 'merge_group'].filter((name) => githubTriggerAllowsIntegration(value, name)),
  );
}

function githubTriggerAllowsIntegration(value: unknown, name: string): boolean {
  if (typeof value === 'string' || Array.isArray(value)) return hasNamedTrigger(value, [name]);
  const triggers = asRecord(value);
  if (!triggers || !Object.hasOwn(triggers, name)) return false;
  const configuration = triggers[name];
  if (configuration === null || configuration === undefined) return true;
  const trigger = asRecord(configuration);
  if (!trigger) return false;
  if (['paths', 'paths-ignore'].some((key) => Object.hasOwn(trigger, key))) return false;
  if (trigger.types === undefined) return true;
  const types = new Set(stringValues(trigger.types).map((type) => type.toLowerCase()));
  const requiredTypes =
    name === 'pull_request' ? ['opened', 'reopened', 'synchronize'] : ['checks_requested'];
  return requiredTypes.every((type) => types.has(type));
}

interface GitHubConditionEvents {
  certain: boolean;
  events: Set<string>;
}

interface GithubPriorStep {
  step: Record<string, unknown>;
  unconditional: boolean;
}

function stepIndexById(steps: GithubPriorStep[], id: string): number {
  return steps.findIndex(({ step }) => typeof step.id === 'string' && step.id.trim() === id);
}

/**
 * Recognises `steps.<id>.<hit output> != 'true'` on a step. Returns `qualified` only when `<id>` is
 * an earlier, unconditional cache step from a configured guard that restores the installed
 * dependency tree under a key bound to both a lockfile hash and the runtime; `unqualified` for any
 * other cache-miss guard; and null when the condition is not a cache-miss guard at all.
 */
function githubCacheMissGuard(
  value: unknown,
  priorSteps: GithubPriorStep[],
  options: GithubCiOptions,
  events: Set<string>,
): 'qualified' | 'unqualified' | null {
  if (options.cacheGuards.length === 0 || typeof value !== 'string' || events.size === 0) {
    return null;
  }
  const expression =
    /^\s*(?:\$\{\{\s*)?steps\.([a-z0-9_-]+)\.outputs\.([a-z0-9_-]+)\s*!=\s*(['"])true\3\s*(?:\}\}\s*)?$/i.exec(
      value,
    );
  if (!expression) return null;
  const [, stepId = '', output = ''] = expression;
  const cacheIndex = stepIndexById(priorSteps, stepId);
  const prior = priorSteps[cacheIndex];
  if (!prior?.unconditional || typeof prior.step.uses !== 'string') return 'unqualified';
  const identity = actionIdentity(prior.step.uses);
  const inputs = asRecord(prior.step.with);
  if (!inputs) return 'unqualified';
  const qualifies = options.cacheGuards
    .filter(
      ({ action, hit_output: hitOutput }) =>
        action.toLowerCase() === identity && hitOutput.toLowerCase() === output.toLowerCase(),
    )
    .some((guard) => githubCacheStepQualifies(guard, inputs, cacheIndex, priorSteps, options));
  return qualifies ? 'qualified' : 'unqualified';
}

function githubCacheStepQualifies(
  guard: GithubCiOptions['cacheGuards'][number],
  inputs: Record<string, unknown>,
  cacheIndex: number,
  priorSteps: GithubPriorStep[],
  options: GithubCiOptions,
): boolean {
  if (guard.lookup_only_input && githubInputIsEnabled(inputs[guard.lookup_only_input])) {
    return false;
  }
  const paths = inputs[guard.path_input];
  const key = inputs[guard.key_input];
  if (typeof paths !== 'string' || typeof key !== 'string') return false;
  const restoresInstalledTree = paths
    .split(/\r?\n/)
    .map((entry) => trimTrailingSlashes(entry.trim().replace(/^\.\//, '')))
    .some((entry) =>
      guard.installed_paths.some((installed) => entry === installed || entry === `**/${installed}`),
    );
  const hashedFiles = githubHashedFiles(key);
  const keyedOnLockfile = hashedFiles.some((file) => guard.lockfiles.includes(file));
  const keyedOnRuntime =
    hashedFiles.some(
      (file) =>
        guard.runtime_files.includes(file) &&
        priorSteps.some((prior) => setsUpRuntimeFrom(prior, file, options)),
    ) ||
    githubStepOutputReferences(key).some(({ stepId: setupId, output: setupOutput }) => {
      const setupIndex = stepIndexById(priorSteps, setupId);
      // A step's outputs are empty until it has run.
      if (setupIndex < 0 || setupIndex >= cacheIndex) return false;
      return runtimeSetup(priorSteps[setupIndex], options)?.version_outputs.some(
        (candidate) => candidate.toLowerCase() === setupOutput,
      );
    });
  return restoresInstalledTree && keyedOnLockfile && keyedOnRuntime;
}

/** The runtime setup that an earlier step surely runs, or undefined when it runs none. */
function runtimeSetup(
  prior: GithubPriorStep | undefined,
  options: GithubCiOptions,
): GithubCiOptions['runtimeSetups'][number] | undefined {
  if (!prior?.unconditional || typeof prior.step.uses !== 'string') return undefined;
  const identity = actionIdentity(prior.step.uses);
  return options.runtimeSetups.find(({ action }) => action.toLowerCase() === identity);
}

/** Whether a step installs the runtime that this file pins; a version of its own would win. */
function setsUpRuntimeFrom(
  prior: GithubPriorStep,
  file: string,
  options: GithubCiOptions,
): boolean {
  const setup = runtimeSetup(prior, options);
  const inputs = asRecord(prior.step.with);
  if (!setup || !inputs || setup.version_inputs.some((input) => inputs[input] !== undefined)) {
    return false;
  }
  return setup.version_file_inputs.some((input) => {
    const value = inputs[input];
    return typeof value === 'string' && value.trim().replace(/^\.\//, '') === file;
  });
}

function githubInputIsEnabled(value: unknown): boolean {
  if (value === true) return true;
  return typeof value === 'string' && value.trim().toLowerCase() !== 'false';
}

const githubLiteral = `'(?:[^']|'')*'`;

/**
 * The `${{ ... }}` expressions in a value that always contribute what they name. Text outside them
 * is constant, and one with an operator may choose another value.
 */
function githubExpressions(value: string): string[] {
  const expression = new RegExp(String.raw`\$\{\{((?:${githubLiteral}|[^'}])*)\}\}`, 'g');
  return [...value.matchAll(expression)]
    .map((match) => match[1] ?? '')
    .filter((body) => !/[&|!=<>]/.test(body.replace(new RegExp(githubLiteral, 'g'), '')));
}

/** What a pattern finds in a value's expressions, outside their quoted literals. */
function githubExpressionMatches(value: string, pattern: string): RegExpExecArray[] {
  return githubExpressions(value).flatMap((body) =>
    [...body.matchAll(new RegExp(`${githubLiteral}|${pattern}`, 'gi'))].filter(
      ([text]) => !text.startsWith("'"),
    ),
  );
}

function githubHashedFiles(key: string): string[] {
  const calls = githubExpressionMatches(
    key,
    String.raw`\bhashfiles\s*\(((?:${githubLiteral}|[^')])*)\)`,
  );
  return calls.flatMap(([, files = '']) =>
    (files.match(new RegExp(githubLiteral, 'g')) ?? [])
      .map((literal) => literal.slice(1, -1))
      .map((file) => file.replace(/^(?:\*\*\/)+/, '').replace(/^\.\//, ''))
      .filter((file) => file.length > 0 && !/[*?[\]{}]/.test(file)),
  );
}

function githubStepOutputReferences(key: string): Array<{ output: string; stepId: string }> {
  return githubExpressionMatches(
    key,
    String.raw`\bsteps\.([a-z0-9_-]+)\.outputs\.([a-z0-9_-]+)`,
  ).map(([, stepId = '', output = '']) => ({ stepId, output: output.toLowerCase() }));
}

function githubConditionEvents(value: unknown, parentEvents: Set<string>): GitHubConditionEvents {
  if (value === undefined || value === true) {
    return { certain: true, events: new Set(parentEvents) };
  }
  if (value === false) return { certain: true, events: new Set() };
  if (typeof value !== 'string') return { certain: false, events: new Set() };
  return githubStringConditionEvents(value, parentEvents);
}

function githubStringConditionEvents(
  value: string,
  parentEvents: Set<string>,
): GitHubConditionEvents {
  const condition = value.toLowerCase();
  const normalized = condition.replace(/[\s${}]/g, '');
  if (!condition.includes('github.event_name')) {
    return githubStatusConditionEvents(normalized, parentEvents);
  }
  const equals = [...condition.matchAll(/github\.event_name\s*==\s*['"]([^'"]+)['"]/g)].map(
    (match) => match[1] ?? '',
  );
  const excludes = [...condition.matchAll(/github\.event_name\s*!=\s*['"]([^'"]+)['"]/g)].map(
    (match) => match[1] ?? '',
  );
  if (equals.length === 0 && excludes.length === 0) {
    return { certain: false, events: new Set() };
  }
  const unsupported = condition
    .replace(/github\.event_name\s*(?:==|!=)\s*['"][^'"]+['"]/g, '')
    .replaceAll('!cancelled()', '')
    .replace(/\b(?:always|success)\(\)/g, '')
    .replace(/[\s${}()&|]/g, '');
  if (unsupported.length > 0) return { certain: false, events: new Set() };
  const hasConjunction = condition.includes('&&');
  const hasDisjunction = condition.includes('||');
  if (hasConjunction && hasDisjunction) return { certain: false, events: new Set() };
  if (new Set(equals).size > 1 && !hasDisjunction) {
    return { certain: true, events: new Set() };
  }
  const candidates =
    equals.length > 0 ? equals.filter((event) => parentEvents.has(event)) : [...parentEvents];
  return {
    certain: true,
    events: new Set(candidates.filter((event) => !excludes.includes(event))),
  };
}

function githubStatusConditionEvents(
  normalized: string,
  parentEvents: Set<string>,
): GitHubConditionEvents {
  if (['true', 'always()', 'success()', '!cancelled()'].includes(normalized)) {
    return { certain: true, events: new Set(parentEvents) };
  }
  if (['false', 'never'].includes(normalized)) return { certain: true, events: new Set() };
  return { certain: false, events: new Set() };
}

function hasGitlabMergeRequestRule(value: unknown): boolean {
  for (const ruleValue of asArray(value)) {
    const disposition = gitlabMergeRequestRuleDisposition(ruleValue);
    if (disposition === 'unsupported') return false;
    if (disposition === 'skip') continue;
    return disposition === 'allow';
  }
  return false;
}

type GitlabRuleDisposition = 'allow' | 'deny' | 'skip' | 'unsupported';

function gitlabMergeRequestRuleDisposition(value: unknown): GitlabRuleDisposition {
  const rule = asRecord(value);
  if (!rule || Object.keys(rule).some((key) => !supportedGitlabRuleKeys.has(key))) {
    return 'unsupported';
  }
  const applies = gitlabRuleAppliesToMergeRequest(rule.if);
  if (applies === null) return 'unsupported';
  if (!applies) return 'skip';
  if (!isSupportedBlockingGitlabRule(rule)) return 'deny';
  return 'allow';
}

function gitlabRuleAppliesToMergeRequest(value: unknown): boolean | null {
  if (value === undefined) return true;
  if (typeof value !== 'string') return null;
  const comparison = /^\s*\$?ci_pipeline_source\s*(==|!=)\s*['"]([^'"]+)['"]\s*$/i.exec(value);
  if (!comparison) return null;
  const event = comparison[2]?.toLowerCase();
  return comparison[1] === '==' ? event === 'merge_request_event' : event !== 'merge_request_event';
}

function isSupportedBlockingGitlabRule(rule: Record<string, unknown>): boolean {
  if (isDisabledCiNode(rule)) return false;
  if (rule.when === undefined) return true;
  return (
    typeof rule.when === 'string' && ['always', 'on_success'].includes(rule.when.toLowerCase())
  );
}

function hasAzurePullRequestTrigger(value: unknown): boolean {
  if (value === false || value === null || value === undefined) return false;
  if (typeof value === 'string') return !['none', 'false'].includes(value.toLowerCase());
  if (Array.isArray(value)) return value.length > 0;
  const trigger = asRecord(value);
  if (!trigger) return false;
  if (Object.hasOwn(trigger, 'paths')) return false;
  const branches = asRecord(trigger.branches);
  if (!branches) return true;
  const include = stringValues(branches.include).map((branch) => branch.toLowerCase());
  const exclude = stringValues(branches.exclude).map((branch) => branch.toLowerCase());
  if (exclude.includes('*')) return false;
  if (include.length > 0) return include.some((branch) => !['none', 'false'].includes(branch));
  return true;
}

type CiConditionDisposition = 'allow' | 'deny' | 'unknown';

function azurePullRequestCondition(value: unknown): CiConditionDisposition {
  if (value === undefined || value === true) return 'allow';
  if (value === false) return 'deny';
  if (typeof value !== 'string') return 'unknown';
  const condition = value.toLowerCase().replace(/\s+/g, '');
  if (['always()', 'succeeded()', 'succeededorfailed()'].includes(condition)) return 'allow';
  const direct = azureReasonComparison(condition);
  if (direct !== null) return direct ? 'allow' : 'deny';
  const conjunction = /^and\((?:always|succeeded|succeededorfailed)\(\),(.+)\)$/.exec(condition);
  if (!conjunction) return 'unknown';
  const nested = azureReasonComparison(conjunction[1] ?? '');
  if (nested === null) return 'unknown';
  return nested ? 'allow' : 'deny';
}

function azureReasonComparison(condition: string): boolean | null {
  const comparison = /^(eq|ne)\(variables\[['"]build\.reason['"]\],['"]([^'"]+)['"]\)$/.exec(
    condition,
  );
  if (!comparison) return null;
  const equalsPullRequest = comparison[2] === 'pullrequest';
  return comparison[1] === 'eq' ? equalsPullRequest : !equalsPullRequest;
}

function isDisabledCiNode(node: Record<string, unknown>): boolean {
  if (
    node.enabled === false ||
    configuredNonBlocking(node, ['allow_failure']) ||
    configuredNonBlocking(node, ['continue-on-error', 'continueonerror', 'continueOnError'])
  ) {
    return true;
  }
  if (typeof node.when === 'string' && ['never', 'manual'].includes(node.when.toLowerCase())) {
    return true;
  }
  return [node.if, node.condition].some((condition) => {
    if (condition === false) return true;
    if (typeof condition !== 'string') return false;
    const normalized = condition.toLowerCase().replace(/[\s${}]/g, '');
    return normalized === 'false' || normalized === '0' || normalized === 'never';
  });
}

function configuredNonBlocking(node: Record<string, unknown>, fields: string[]): boolean {
  return fields.some((field) => Object.hasOwn(node, field) && node[field] !== false);
}

function invocationMatchesTool(
  invocation: CiInvocation,
  tool: CiTool,
  bindings: RepositoryCommandBindings,
  grammar: CiInvocationGrammar,
): boolean {
  if (invocation.kind === 'action') {
    const action = /^([^@\s]+)@([^@\s]+)$/.exec(invocation.value.trim());
    if (!action) return false;
    const identity = action[1]?.toLowerCase() ?? '';
    return tool.actions.some((action) => action.toLowerCase() === identity);
  }
  return commandTextMatchesTool(
    invocation.value,
    tool,
    bindings,
    new Set(),
    grammar,
    invocation.failFast ?? false,
  );
}

function commandTextMatchesTool(
  value: string,
  tool: CiTool,
  bindings: RepositoryCommandBindings,
  visitedScripts: Set<string>,
  grammar: CiInvocationGrammar,
  failFast = false,
): boolean {
  return shellStatements(value, tool.requires_final_exit_status, failFast).some((statement) => {
    if (
      statement.includes('||') ||
      /(^|[^|])\|(?!\|)/.test(statement) ||
      /(^|[^&])&(?!&)/.test(statement)
    ) {
      return false;
    }
    const commands = statement.split('&&').map((command) => command.trim());
    for (const rawCommand of commands) {
      const command = rawCommand.replace(/^(?:[a-z_][a-z0-9_]*=[^\s]+\s+)*/i, '').trim();
      if (/^(?:false|exit)(?:\s|$)/i.test(command)) return false;
      if (/^(?:cd|chdir|pushd|popd|set-location)\b/i.test(command)) return false;
      if (missingPackageTaskPreventsContinuation(command, bindings, grammar)) return false;
      if (commandMatchesTool(command, tool, bindings, visitedScripts, grammar)) return true;
    }
    return false;
  });
}

function missingPackageTaskPreventsContinuation(
  command: string,
  bindings: RepositoryCommandBindings,
  grammar: CiInvocationGrammar,
): boolean {
  const tokens = command.split(/\s+/).filter(Boolean);
  return tokens.some((token, executableIndex) => {
    if (!['bun', 'npm', 'pnpm', 'yarn'].includes(executableIdentity(token))) return false;
    if (!isSupportedExecutablePosition(tokens, executableIndex, grammar)) return false;
    const invocation = packageScriptInvocation(tokens.slice(executableIndex));
    return invocation !== null && !bindings.packageScripts.has(invocation.task);
  });
}

function commandMatchesTool(
  command: string,
  tool: CiTool,
  bindings: RepositoryCommandBindings,
  visitedScripts: Set<string>,
  grammar: CiInvocationGrammar,
): boolean {
  if (!command || /^(?:echo|printf|write-host|write-output|cat|grep|rg|sed|awk)\b/i.test(command)) {
    return false;
  }
  const tokens = command.split(/\s+/).filter(Boolean);
  if (tokens.some(isNonExecutingCommandArgument)) return false;
  const packageMatch = packageScriptMatchesTool(tokens, tool, bindings, visitedScripts, grammar);
  if (packageMatch !== null) return packageMatch;
  return tokens.some(
    (token, executableIndex) =>
      (tool.standalone_executables.some((executable) =>
        unqualifiedExecutableTokenMatches(token, executable),
      ) ||
        tool.commands.some((signature) =>
          commandExecutableTokenMatches(token, signature, bindings),
        )) &&
      executablePositionMatchesTool(
        tokens,
        executableIndex,
        tool,
        bindings,
        visitedScripts,
        grammar,
      ),
  );
}

function commandExecutableTokenMatches(
  token: string,
  signature: CiTool['commands'][number],
  bindings: RepositoryCommandBindings,
): boolean {
  if (!/[\\/]/.test(token) && !token.startsWith('.')) {
    return signature.executables.some((executable) =>
      unqualifiedExecutableTokenMatches(token, executable),
    );
  }
  const path = normalizeCommandPath(token);
  if (!bindings.availableCommandPaths.has(path)) return false;
  return signature.repository_executables.some(
    (candidate) => normalizeCommandPath(candidate) === path,
  );
}

function unqualifiedExecutableTokenMatches(token: string, executable: string): boolean {
  if (/[\\/]/.test(token) || token.startsWith('.')) return false;
  return executableIdentity(token) === executable.toLowerCase();
}

function executablePositionMatchesTool(
  tokens: string[],
  executableIndex: number,
  tool: CiTool,
  bindings: RepositoryCommandBindings,
  visitedScripts: Set<string>,
  grammar: CiInvocationGrammar,
): boolean {
  if (!isSupportedExecutablePosition(tokens, executableIndex, grammar)) return false;
  const wrappedPackageMatch = packageScriptMatchesTool(
    tokens.slice(executableIndex),
    tool,
    bindings,
    visitedScripts,
    grammar,
  );
  if (wrappedPackageMatch !== null) return wrappedPackageMatch;
  const arguments_ = tokens.slice(executableIndex + 1).map(normalizeCommandArgument);
  const executableToken = tokens[executableIndex] ?? '';
  if (hasProhibitedArguments(tool, arguments_)) return false;
  if (
    tool.standalone_executables.some((standalone) =>
      unqualifiedExecutableTokenMatches(executableToken, standalone),
    )
  )
    return true;
  return tool.commands
    .filter((signature) => commandExecutableTokenMatches(executableToken, signature, bindings))
    .some((signature) => commandSignatureMatches(signature, arguments_, bindings));
}

function isNonExecutingCommandArgument(value: string): boolean {
  const normalized = value.toLowerCase();
  return (
    nonExecutingCommandArguments.has(normalized) ||
    normalized.startsWith('--help=') ||
    normalized.startsWith('--version=')
  );
}

function packageScriptMatchesTool(
  tokens: string[],
  tool: CiTool,
  bindings: RepositoryCommandBindings,
  visitedScripts: Set<string>,
  grammar: CiInvocationGrammar,
): boolean | null {
  const managerToken = tokens[0] ?? '';
  if (/[\\/]/.test(managerToken) || managerToken.startsWith('.')) return null;
  const manager = executableIdentity(managerToken);
  if (!['bun', 'npm', 'pnpm', 'yarn'].includes(manager)) return null;
  if (tokens.slice(1).some(isPackageContextOption)) return false;
  const invocation = packageScriptInvocation(tokens);
  if (!invocation) {
    if (manager !== 'npm' || isPackageExecutionWrapper(tokens)) return null;
    const arguments_ = tokens.slice(1);
    const subcommand = arguments_[skipPackageOptions(arguments_, 0)]?.toLowerCase() ?? '';
    return packageManagerDirectToolCommands.get(manager)?.has(subcommand) ? null : false;
  }
  if (invocation.manager === 'bun' && invocation.task === 'test') return null;
  if (invocation.hasForwardedArguments) return false;
  if (visitedScripts.has(invocation.task) || visitedScripts.size >= 4) return false;
  const script = bindings.packageScripts.get(invocation.task);
  if (!script) return false;
  return commandTextMatchesTool(
    script,
    tool,
    bindings,
    new Set(visitedScripts).add(invocation.task),
    grammar,
  );
}

function isPackageExecutionWrapper(tokens: string[]): boolean {
  const arguments_ = tokens.slice(1);
  const index = skipPackageOptions(arguments_, 0);
  return ['dlx', 'exec', 'x'].includes(arguments_[index]?.toLowerCase() ?? '');
}

function isPackageContextOption(value: string): boolean {
  return packageContextOptions.has(value.toLowerCase().split('=')[0] ?? '');
}

function isSupportedExecutablePosition(
  tokens: string[],
  executableIndex: number,
  grammar: CiInvocationGrammar,
): boolean {
  if (executableIndex === 0) return true;
  const wrapper = tokens[0] ?? '';
  const definition = grammar.wrappers.find(({ executable_patterns }) =>
    executable_patterns.some((pattern) => new RegExp(pattern, 'iu').test(wrapper)),
  );
  if (!definition) return false;
  const prefixIndex = wrapperCommandPrefixIndex(tokens, grammar.wrapper_options_with_values);
  return definition.command_prefixes.some(
    (prefix) =>
      executableIndex === prefixIndex + prefix.length &&
      prefix.every(
        (argument, offset) =>
          normalizeCommandArgument(tokens[prefixIndex + offset] ?? '') === argument.toLowerCase(),
      ),
  );
}

function wrapperCommandPrefixIndex(tokens: string[], optionsWithValues: string[]): number {
  const valueOptions = new Set(optionsWithValues.map((option) => option.toLowerCase()));
  let index = 1;
  while (index < tokens.length) {
    const argument = tokens[index]?.toLowerCase() ?? '';
    if (argument === '--') return index + 1;
    if (!argument.startsWith('-')) return index;
    const option = argument.split('=')[0] ?? '';
    index += 1;
    if (!argument.includes('=') && valueOptions.has(option)) index += 1;
  }
  return index;
}

function commandSignatureMatches(
  signature: CiTool['commands'][number],
  arguments_: string[],
  bindings: RepositoryCommandBindings,
): boolean {
  if (hasProhibitedArguments(signature, arguments_)) return false;
  if (signature.max_arguments !== undefined && arguments_.length > signature.max_arguments) {
    return false;
  }
  if (
    signature.required_argument_prefixes.length > 0 &&
    !signature.required_argument_prefixes.some((prefix) =>
      startsWithArgumentSequence(
        arguments_,
        prefix.map((argument) => argument.toLowerCase()),
      ),
    )
  ) {
    return false;
  }
  const argumentsMatch = signature.argument_groups.every((group) =>
    group.some((argument) => commandArgumentMatches(argument, arguments_, bindings)),
  );
  return argumentsMatch && commandSourceMatches(signature, arguments_, bindings);
}

interface ProhibitedCommandArguments {
  prohibited_arguments: string[];
  prohibited_argument_sequences: string[][];
}

function hasProhibitedArguments(
  configuration: ProhibitedCommandArguments,
  arguments_: string[],
): boolean {
  return (
    configuration.prohibited_arguments.some((argument) => {
      const prohibited = argument.toLowerCase();
      return arguments_.some(
        (actual) => actual === prohibited || actual.startsWith(`${prohibited}=`),
      );
    }) ||
    configuration.prohibited_argument_sequences.some((sequence) =>
      containsArgumentSequence(
        arguments_,
        sequence.map((argument) => argument.toLowerCase()),
      ),
    )
  );
}

function commandSourceMatches(
  signature: CiTool['commands'][number],
  arguments_: string[],
  bindings: RepositoryCommandBindings,
): boolean {
  if (
    signature.source_content_groups.length === 0 &&
    signature.source_pattern_groups.length === 0
  ) {
    return true;
  }
  const sourcePaths = signature.argument_groups
    .flat()
    .filter(isRepositoryCommandPath)
    .map(normalizeCommandPath)
    .filter((path) =>
      arguments_.some(
        (argument) => normalizeCommandPath(argument).toLowerCase() === path.toLowerCase(),
      ),
    );
  return sourcePaths.some((path) => {
    const source = bindings.commandSources.get(path);
    if (source === undefined) return false;
    const uncommented = stripSourceComments(source, path);
    if (hasUnresolvedJavascriptCallable(uncommented, path)) return false;
    if (hasObviouslyUnreachableBranch(uncommented, path)) return false;
    const reachableSource = executableValidationSource(uncommented, path);
    const executableSource = signature.resolve_computed_exit_codes
      ? resolveComputedExitCodes(reachableSource, path)
      : reachableSource;
    return (
      sourceGroupsAreCoLocated(
        executableSource,
        signature.source_content_groups,
        signature.source_max_span_lines,
      ) &&
      sourcePatternGroupsAreCoLocated(
        executableSource,
        signature.source_pattern_groups,
        signature.source_max_span_lines,
      )
    );
  });
}

interface SourceFunctionBlock {
  end: number;
  name: string;
  start: number;
}

/**
 * Rewrites `process.exit(run())`, `process.exitCode = run()`, `sys.exit(main())` and
 * `raise SystemExit(main())` to a literal non-zero exit when the named function, read without its
 * nested functions, has a `return` of a non-zero integer literal. Line count is preserved so the
 * co-location windows of the source checks are unchanged.
 */
function resolveComputedExitCodes(source: string, path: string): string {
  const lines = source.split(/\r?\n/);
  const blocks = sourceFunctionBlocks(lines, path);
  const python = /\.py$/i.test(path);
  const javascript = /\.[cm]?[jt]sx?$/i.test(path);
  if (!python && !javascript) return source;
  const returnsNonZero = (name: string): boolean =>
    blocks
      .filter((block) => block.name === name)
      .some((block) =>
        lines.slice(block.start, block.end + 1).some((line, offset) => {
          const index = block.start + offset;
          const nested = blocks.some(
            (other) =>
              other !== block &&
              other.start > block.start &&
              other.end <= block.end &&
              index >= other.start &&
              index <= other.end,
          );
          return !nested && returnsNonZeroLiteral(line);
        }),
      );
  const calls = javascript
    ? [
        {
          pattern: /\bprocess\.exit\s*\(\s*(?:await\s+)?([a-z_$][\w$]*)\s*\(\s*\)\s*\)/gi,
          replacement: 'process.exit(1)',
        },
        {
          pattern: /\bprocess\.exitcode\s*=\s*(?:await\s+)?([a-z_$][\w$]*)\s*\(\s*\)/gi,
          replacement: 'process.exitCode = 1',
        },
      ]
    : [
        {
          pattern: /\bsys\.exit\s*\(\s*([a-z_]\w*)\s*\(\s*\)\s*\)/gi,
          replacement: 'sys.exit(1)',
        },
        {
          pattern: /\braise\s+systemexit\s*\(\s*([a-z_]\w*)\s*\(\s*\)\s*\)/gi,
          replacement: 'sys.exit(1)',
        },
      ];
  return lines
    .map((line) =>
      calls.reduce(
        (current, { pattern, replacement }) =>
          current.replace(pattern, (match: string, name: string) =>
            returnsNonZero(name) ? replacement : match,
          ),
        line,
      ),
    )
    .join('\n');
}

/** True when a source line ends in `return <non-zero integer>`, optionally parenthesised. */
function returnsNonZeroLiteral(line: string): boolean {
  return /\breturn\s[\s(]*[-+]?[1-9]\d*[\s)]*;?$/.test(line.trim());
}

function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
}

function executableValidationSource(source: string, path: string): string {
  const lines = source.split(/\r?\n/);
  const blocks = sourceFunctionBlocks(lines, path);
  const reachable = reachableSourceFunctionNames(lines, blocks, path);
  return lines.filter((_, index) => sourceLineIsExecutable(index, blocks, reachable)).join('\n');
}

function sourceLineIsExecutable(
  index: number,
  blocks: SourceFunctionBlock[],
  reachable: Set<string>,
): boolean {
  const containingBlocks = blocks.filter((block) => index >= block.start && index <= block.end);
  return containingBlocks.every((block) => reachable.has(block.name));
}

function reachableSourceFunctionNames(
  lines: string[],
  blocks: SourceFunctionBlock[],
  path: string,
): Set<string> {
  const topLevelLines = topLevelSourceLines(lines, blocks);
  const reachable = new Set(
    blocks
      .filter((block) => sourceFunctionIsCalled(topLevelLines, block.name, path))
      .map(({ name }) => name),
  );
  const pending = [...reachable];
  while (pending.length > 0) {
    const callerName = pending.shift();
    const caller = blocks.find(({ name }) => name === callerName);
    if (!caller) continue;
    const body = sourceFunctionExecutionLines(lines, caller, blocks);
    for (const candidate of blocks) {
      if (reachable.has(candidate.name)) continue;
      if (!sourceFunctionIsCalled(body, candidate.name, path)) continue;
      reachable.add(candidate.name);
      pending.push(candidate.name);
    }
  }
  return reachable;
}

function sourceFunctionExecutionLines(
  lines: string[],
  caller: SourceFunctionBlock,
  blocks: SourceFunctionBlock[],
): string[] {
  return lines.filter(
    (_, index) =>
      index >= caller.start &&
      index <= caller.end &&
      blocks.every(
        (block) =>
          block === caller ||
          index < block.start ||
          index > block.end ||
          block.start < caller.start ||
          block.end > caller.end,
      ),
  );
}

function topLevelSourceLines(lines: string[], blocks: SourceFunctionBlock[]): string[] {
  return lines.filter((_, index) =>
    blocks.every((block) => index < block.start || index > block.end),
  );
}

function sourceFunctionBlocks(lines: string[], path: string): SourceFunctionBlock[] {
  if (/\.py$/i.test(path)) return pythonFunctionBlocks(lines);
  return braceDelimitedFunctionBlocks(lines, /\.[cm]?[jt]sx?$/i.test(path));
}

function hasUnresolvedJavascriptCallable(source: string, path: string): boolean {
  if (!/\.[cm]?[jt]sx?$/i.test(path)) return false;
  const method = String.raw`(?:^|[;{}])\s*(?:(?:abstract|async|get|override|private|protected|public|set|static)\s+)*(?!(?:catch|for|if|switch|while|with)\b)#?[a-z_$][a-z0-9_$]*\s*\([^)]*\)\s*\{`;
  const propertyArrow = String.raw`(?:^|[,;{}])\s*[a-z_$][a-z0-9_$]*\s*:\s*(?:async\s*)?(?:\([^)]*\)|[a-z_$][a-z0-9_$]*)\s*=>`;
  return source
    .split(/\r?\n/)
    .some(
      (line) =>
        executableSourcePatternMatches(line, method) ||
        executableSourcePatternMatches(line, propertyArrow),
    );
}

function braceDelimitedFunctionBlocks(lines: string[], javascript: boolean): SourceFunctionBlock[] {
  const blocks: SourceFunctionBlock[] = [];
  for (let start = 0; start < lines.length; start += 1) {
    const name = sourceFunctionName(lines[start] ?? '', javascript);
    if (!name) continue;
    let depth = unquotedBraceDelta(lines[start] ?? '');
    if (depth <= 0) {
      blocks.push({ end: start, name, start });
      continue;
    }
    for (let end = start + 1; end < lines.length; end += 1) {
      depth += unquotedBraceDelta(lines[end] ?? '');
      if (depth > 0) continue;
      blocks.push({ end, name, start });
      break;
    }
  }
  return blocks.filter(({ name }) => name.length > 0);
}

function sourceFunctionName(line: string, javascript: boolean): string | null {
  if (!javascript) return line.includes('{') ? shellFunctionName(line) : null;
  const declaration = /\bfunction\s+([a-z_$][a-z0-9_$]*)\s*\(/i.exec(line);
  if (declaration && line.includes('{')) return declaration[1] ?? null;
  const assignment = /\b(?:const|let|var)\s+([a-z_$][a-z0-9_$]*)\s*=/i.exec(line);
  if (!assignment) return null;
  const remainder = line.slice(assignment.index + assignment[0].length);
  return remainder.includes('=>') ? (assignment[1] ?? null) : null;
}

function shellFunctionName(line: string): string | null {
  let declaration = line.trim();
  if (declaration.startsWith('function ')) declaration = declaration.slice('function '.length);
  const parentheses = declaration.indexOf('()');
  if (
    parentheses < 1 ||
    !declaration
      .slice(parentheses + 2)
      .trimStart()
      .startsWith('{')
  ) {
    return null;
  }
  const name = declaration.slice(0, parentheses).trim();
  return /^[a-z_][a-z0-9_]*$/i.test(name) ? name : null;
}

function unquotedBraceDelta(line: string): number {
  const quoted = sourceQuotedIndices(line);
  let delta = 0;
  for (let index = 0; index < line.length; index += 1) {
    if (quoted[index] === 1) continue;
    if (line[index] === '{') delta += 1;
    else if (line[index] === '}') delta -= 1;
  }
  return delta;
}

function pythonFunctionBlocks(lines: string[]): SourceFunctionBlock[] {
  const blocks: SourceFunctionBlock[] = [];
  for (let start = 0; start < lines.length; start += 1) {
    const declaration = /^(\s*)def\s+([a-z_]\w*)\s*\(/i.exec(lines[start] ?? '');
    if (!declaration) continue;
    const indentation = (declaration[1] ?? '').length;
    let end = start;
    while (end + 1 < lines.length) {
      const next = lines[end + 1] ?? '';
      if (next.trim().length > 0 && leadingWhitespace(next) <= indentation) break;
      end += 1;
    }
    blocks.push({ end, name: declaration[2] ?? '', start });
  }
  return blocks.filter(({ name }) => name.length > 0);
}

function leadingWhitespace(value: string): number {
  return /^\s*/.exec(value)?.[0].length ?? 0;
}

function sourceFunctionIsCalled(lines: string[], functionName: string, path: string): boolean {
  const name = functionName.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const callPattern = /\.py$|\.[cm]?[jt]sx?$/i.test(path)
    ? String.raw`(?:^|[^\w$])${name}\s*\(`
    : String.raw`^\s*${name}(?:\s|$)`;
  return lines.some((line) => executableSourcePatternMatches(line, callPattern));
}

function hasObviouslyUnreachableBranch(source: string, path: string): boolean {
  let pattern = String.raw`^\s*if\s+(?:false|\[\s+(?:false|0)\s+\])\s*;?\s*then\b`;
  if (/\.[cm]?[jt]sx?$/i.test(path)) pattern = String.raw`\bif\s*\(\s*(?:false|0)\s*\)`;
  else if (/\.py$/i.test(path)) pattern = String.raw`^\s*if\s+(?:false|0)\s*:`;
  return source.split(/\r?\n/).some((line) => executableSourcePatternMatches(line, pattern));
}

function stripSourceComments(source: string, path: string): string {
  return /\.[cm]?[jt]sx?$/i.test(path) ? stripCStyleComments(source) : stripHashComments(source);
}

function stripCStyleComments(source: string): string {
  let output = '';
  let quote = '';
  let lineComment = false;
  let blockComment = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? '';
    const next = source[index + 1] ?? '';
    if (lineComment) {
      const update = cLineCommentUpdate(character);
      lineComment = update.active;
      output += update.output;
      continue;
    }
    if (blockComment) {
      const update = cBlockCommentUpdate(character, next);
      blockComment = update.active;
      output += update.output;
      index += update.advance;
      continue;
    }
    if (quote) {
      const update = quotedSourceUpdate(character, quote, escaped);
      output += quote === '`' && character !== '\n' && update.quote !== '' ? ' ' : character;
      quote = update.quote;
      escaped = update.escaped;
      continue;
    }
    const update = cCodeUpdate(character, next);
    lineComment = update.lineComment;
    blockComment = update.blockComment;
    quote = update.quote;
    output += update.output;
    index += update.advance;
  }
  return output;
}

interface CommentScanUpdate {
  active: boolean;
  advance: number;
  output: string;
}

interface CodeScanUpdate {
  advance: number;
  blockComment: boolean;
  lineComment: boolean;
  output: string;
  quote: string;
}

function cCodeUpdate(character: string, next: string): CodeScanUpdate {
  if (character === '/' && next === '/') {
    return { advance: 1, blockComment: false, lineComment: true, output: '', quote: '' };
  }
  if (character === '/' && next === '*') {
    return { advance: 1, blockComment: true, lineComment: false, output: '', quote: '' };
  }
  return {
    advance: 0,
    blockComment: false,
    lineComment: false,
    output: character,
    quote: ['"', "'", '`'].includes(character) ? character : '',
  };
}

function cLineCommentUpdate(character: string): CommentScanUpdate {
  return character === '\n'
    ? { active: false, advance: 0, output: character }
    : { active: true, advance: 0, output: '' };
}

function cBlockCommentUpdate(character: string, next: string): CommentScanUpdate {
  if (character === '*' && next === '/') return { active: false, advance: 1, output: '' };
  return { active: true, advance: 0, output: character === '\n' ? character : '' };
}

function quotedSourceUpdate(
  character: string,
  quote: string,
  escaped: boolean,
): { escaped: boolean; quote: string } {
  if (escaped) return { escaped: false, quote };
  if (character === '\\') return { escaped: true, quote };
  return { escaped: false, quote: character === quote ? '' : quote };
}

function stripHashComments(source: string): string {
  return source.split(/\r?\n/).map(stripHashComment).join('\n');
}

function stripHashComment(line: string): string {
  let quote = '';
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? '';
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = '';
      continue;
    }
    if (['"', "'", '`'].includes(character)) quote = character;
    else if (character === '#') return line.slice(0, index);
  }
  return line;
}

function sourceGroupsAreCoLocated(
  source: string,
  groups: string[][],
  maxSpanLines: number,
): boolean {
  const counts = groups.map(() => 0);
  const lines = source.split(/\r?\n/);
  const update = (line: string, direction: 1 | -1) => {
    const normalizedLine = line.toLowerCase();
    groups.forEach((terms, index) => {
      if (terms.some((term) => normalizedLine.includes(term.toLowerCase()))) {
        counts[index] = (counts[index] ?? 0) + direction;
      }
    });
  };
  for (let index = 0; index < lines.length; index += 1) {
    update(lines[index] ?? '', 1);
    if (index >= maxSpanLines) update(lines[index - maxSpanLines] ?? '', -1);
    if (counts.every((count) => count > 0)) return true;
  }
  return false;
}

function sourcePatternGroupsAreCoLocated(
  source: string,
  groups: string[][],
  maxSpanLines: number,
): boolean {
  if (groups.length === 0) return true;
  const counts = groups.map(() => 0);
  const lines = source.split(/\r?\n/);
  const update = (line: string, direction: 1 | -1) => {
    groups.forEach((patterns, index) => {
      if (patterns.some((pattern) => executableSourcePatternMatches(line, pattern))) {
        counts[index] = (counts[index] ?? 0) + direction;
      }
    });
  };
  for (let index = 0; index < lines.length; index += 1) {
    update(lines[index] ?? '', 1);
    if (index >= maxSpanLines) update(lines[index - maxSpanLines] ?? '', -1);
    if (counts.every((count) => count > 0)) return true;
  }
  return false;
}

function executableSourcePatternMatches(line: string, pattern: string): boolean {
  const expression = new RegExp(pattern, 'giu');
  const quoted = sourceQuotedIndices(line);
  for (const match of line.matchAll(expression)) {
    if (quoted[match.index] !== 1) return true;
  }
  return false;
}

function sourceQuotedIndices(line: string): Uint8Array {
  const quoted = new Uint8Array(line.length);
  let quote = '';
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? '';
    if (quote) quoted[index] = 1;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = '';
    } else if (['"', "'", '`'].includes(character)) {
      quote = character;
      quoted[index] = 1;
    }
  }
  return quoted;
}

function commandArgumentMatches(
  argument: string,
  actualArguments: string[],
  bindings: RepositoryCommandBindings,
): boolean {
  const normalizedArgument = argument.toLowerCase();
  const matchesArgument = isRepositoryCommandPath(argument)
    ? actualArguments.some(
        (candidate) => normalizeCommandPath(candidate) === normalizeCommandPath(normalizedArgument),
      )
    : actualArguments.includes(normalizedArgument);
  if (!matchesArgument) return false;
  return (
    !isRepositoryCommandPath(argument) ||
    bindings.availableCommandPaths.has(normalizeCommandPath(argument))
  );
}

function containsArgumentSequence(arguments_: string[], sequence: string[]): boolean {
  return arguments_.some((_, index) =>
    sequence.every((argument, offset) => arguments_[index + offset] === argument),
  );
}

function startsWithArgumentSequence(arguments_: string[], sequence: string[]): boolean {
  return sequence.every((argument, index) => arguments_[index] === argument);
}

function normalizeCommandArgument(value: string): string {
  let normalized = value.toLowerCase();
  const enclosingQuote = normalized[0];
  if (
    normalized.length >= 2 &&
    (enclosingQuote === '"' || enclosingQuote === "'") &&
    normalized.at(-1) === enclosingQuote
  ) {
    normalized = normalized.slice(1, -1);
  }
  return normalized.replace(/=(["'])([^"']*)\1$/, '=$2');
}

function packageScriptInvocation(
  tokens: string[],
): { hasForwardedArguments: boolean; manager: string; task: string } | null {
  const manager = executableIdentity(tokens[0] ?? '');
  if (!['bun', 'npm', 'pnpm', 'yarn'].includes(manager)) return null;
  const arguments_ = tokens.slice(1);
  let index = skipPackageOptions(arguments_, 0);
  const subcommand = arguments_[index]?.toLowerCase() ?? '';
  if (['dlx', 'exec', 'x'].includes(subcommand)) return null;
  if (packageManagerDirectToolCommands.get(manager)?.has(subcommand)) return null;
  if (['run', 'run-script'].includes(subcommand)) {
    index = skipPackageOptions(arguments_, index + 1);
  } else if (manager === 'npm') {
    const implicitTask = npmImplicitScripts.get(subcommand);
    return implicitTask
      ? {
          hasForwardedArguments: hasForwardedPackageArguments(arguments_, index),
          manager,
          task: implicitTask,
        }
      : null;
  }
  const task = packageTaskName(arguments_[index]);
  return task
    ? { hasForwardedArguments: hasForwardedPackageArguments(arguments_, index), manager, task }
    : null;
}

function packageTaskName(value: string | undefined): string | null {
  if (!value) return null;
  const quote = value[0];
  if (value.length >= 2 && ['"', "'"].includes(quote ?? '') && value.at(-1) === quote) {
    return value.slice(1, -1);
  }
  return value;
}

function hasForwardedPackageArguments(arguments_: string[], taskIndex: number): boolean {
  return arguments_.slice(taskIndex + 1).some((argument) => argument !== '--');
}

function skipPackageOptions(arguments_: string[], start: number): number {
  let index = start;
  while (index < arguments_.length) {
    const argument = arguments_[index]?.toLowerCase() ?? '';
    if (argument === '--') {
      index += 1;
      break;
    }
    if (!argument.startsWith('-')) break;
    const option = argument.split('=')[0] ?? '';
    index += 1;
    if (!argument.includes('=') && packageGlobalOptionsWithValues.has(option)) index += 1;
  }
  return index;
}

function executableIdentity(value: string): string {
  return (
    value
      .split('/')
      .at(-1)
      ?.replace(/\.exe$/i, '')
      .toLowerCase() ?? ''
  );
}

function shellStatements(
  value: string,
  requiresFinalExitStatus: boolean,
  failFast = false,
): string[] {
  if (value.includes(';') || hasUnsupportedShellStructure(value)) return [];
  const statements = value
    .split(/\r?\n/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0 && !statement.startsWith('#'));
  const terminatingIndex = statements.findIndex(hasUnconditionalShellTermination);
  const reachable = terminatingIndex < 0 ? statements : statements.slice(0, terminatingIndex + 1);
  if (failFast) return reachable;
  if (!requiresFinalExitStatus && reachable.length <= 1) return reachable;
  return reachable.length > 0 ? [reachable.at(-1) ?? ''] : [];
}

function hasUnconditionalShellTermination(value: string): boolean {
  return value
    .split('&&')
    .some((command) =>
      /^(?:[a-z_][a-z0-9_]*=[^\s]+\s+)*(?:exit|return)(?:\s|$)/i.test(command.trim()),
    );
}

function hasUnsupportedShellStructure(value: string): boolean {
  if (value.includes('<<')) return true;
  return value.split(/\r?\n/).some((line) => {
    const trimmed = line.trimEnd();
    return trimmed.endsWith('\\') || trimmed.endsWith('`');
  });
}

function stringValues(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return asArray(value).filter((entry): entry is string => typeof entry === 'string');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function strongestContentMatch(
  text: string,
  terms: string[],
  requiredTerms: string[],
  minTerms: number,
  maxSpanLines?: number,
): { matched: number; requiredMatched: number; qualifies: boolean } {
  if (!maxSpanLines) {
    const matched = terms.filter((term) => containsTerm(text, term)).length;
    const requiredMatched = requiredTerms.filter((term) => containsTerm(text, term)).length;
    return {
      matched,
      requiredMatched,
      qualifies: matched >= minTerms && (requiredTerms.length === 0 || requiredMatched > 0),
    };
  }

  const termCounts = terms.map(() => 0);
  const requiredCounts = requiredTerms.map(() => 0);
  const lines = text.split(/\r?\n/);
  let strongest = 0;
  let strongestRequired = 0;
  let qualifies = false;

  const update = (line: string, direction: 1 | -1) => {
    terms.forEach((term, index) => {
      if (containsTerm(line, term)) termCounts[index] = (termCounts[index] ?? 0) + direction;
    });
    requiredTerms.forEach((term, index) => {
      if (containsTerm(line, term)) {
        requiredCounts[index] = (requiredCounts[index] ?? 0) + direction;
      }
    });
  };

  for (let index = 0; index < lines.length; index += 1) {
    update(lines[index] ?? '', 1);
    if (index >= maxSpanLines) update(lines[index - maxSpanLines] ?? '', -1);
    const matched = termCounts.filter((count) => count > 0).length;
    const requiredMatched = requiredCounts.filter((count) => count > 0).length;
    strongest = Math.max(strongest, matched);
    strongestRequired = Math.max(strongestRequired, requiredMatched);
    if (matched >= minTerms && (requiredTerms.length === 0 || requiredMatched > 0)) {
      qualifies = true;
    }
  }

  return { matched: strongest, requiredMatched: strongestRequired, qualifies };
}

function containsTerm(text: string, term: string): boolean {
  const pattern = termPattern(term);
  return new RegExp(`(^|[^a-z0-9])${pattern}(?=$|[^a-z0-9])`, 'i').test(text);
}

function containsPositiveTerm(text: string, term: string): boolean {
  return termOccurrences(text, term).some(
    ({ prefix, suffix }) =>
      !hasNegativePrefix(prefix) &&
      !hasNegativeSuffix(suffix) &&
      !hasExplicitlyUnboundedQualifier(prefix, suffix) &&
      !hasPlaceholderQualifier(prefix, suffix) &&
      !hasNonHumanAuthorityPrefix(prefix, term),
  );
}

/** A statement about the term, affirmed or negated, that is not left as a placeholder. */
function containsStatedTerm(text: string, term: string): boolean {
  return termOccurrences(text, term).some(
    ({ prefix, suffix }) => !hasPlaceholderQualifier(prefix, suffix),
  );
}

function termOccurrences(text: string, term: string): Array<{ prefix: string; suffix: string }> {
  const pattern = termPattern(term);
  const expression = new RegExp(`(^|[^a-z0-9])(${pattern})(?=$|[^a-z0-9])`, 'gi');
  return [...text.matchAll(expression)].map((match) => {
    const termStart = match.index + (match[1]?.length ?? 0);
    return {
      prefix: containingClausePrefix(text, termStart),
      suffix: containingClauseSuffix(text, termStart + (match[2]?.length ?? 0)),
    };
  });
}

function hasExplicitlyUnboundedQualifier(prefix: string, suffix: string): boolean {
  const precedingQualifier = /\b(?:unbounded|unlimited)(?:\s+[a-z0-9_-]+){0,2}\s*$/i.test(prefix);
  const followingQualifier =
    /^\s*(?:(?:is|are|remains?|stays?|=|:)\s*)?(?:explicitly\s+)?(?:unbounded|unlimited)\b/i.test(
      suffix,
    );
  return precedingQualifier || followingQualifier;
}

function hasPlaceholderQualifier(prefix: string, suffix: string): boolean {
  return hasPrecedingPlaceholder(prefix) || hasFollowingPlaceholder(suffix);
}

function normalizedQualifierPhrase(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replaceAll(' / ', '/')
    .replaceAll('/ ', '/')
    .replaceAll(' /', '/');
}

function hasPrecedingPlaceholder(prefix: string): boolean {
  const normalized = normalizedQualifierPhrase(prefix);
  for (const placeholder of semanticPlaceholderQualifiers) {
    const index = normalized.lastIndexOf(placeholder);
    if (index < 0) continue;
    const preceding = normalized[index - 1] ?? '';
    if (/[a-z0-9_]/i.test(preceding)) continue;
    const trailingWords = normalized
      .slice(index + placeholder.length)
      .trim()
      .split(/\s+/);
    if (trailingWords.length <= 2 && trailingWords.every(isQualifierBridgeWord)) return true;
  }
  return false;
}

function isQualifierBridgeWord(value: string): boolean {
  return value.length === 0 || /^[a-z0-9_-]+$/i.test(value);
}

function hasFollowingPlaceholder(suffix: string): boolean {
  let normalized = normalizedQualifierPhrase(suffix);
  for (const link of [
    'remains ',
    'remain ',
    'stays ',
    'stay ',
    'are ',
    'is ',
    '= ',
    '=',
    ': ',
    ':',
  ]) {
    if (!normalized.startsWith(link)) continue;
    normalized = normalized.slice(link.length).trimStart();
    break;
  }
  if (normalized.startsWith('explicitly ')) normalized = normalized.slice('explicitly '.length);
  return semanticPlaceholderQualifiers.some(
    (placeholder) => normalized === placeholder || normalized.startsWith(`${placeholder} `),
  );
}

function hasNonHumanAuthorityPrefix(prefix: string, term: string): boolean {
  if (!/\b(?:maintainers?|owners?|reviewers?)\b/i.test(term)) return false;
  return /\b(?:ai|agents?|bots?|automated|automation)\s+$/i.test(prefix);
}

function hasNegativePrefix(value: string): boolean {
  const normalized = withoutRestrictiveUpperBound(value);
  const negativeWord =
    /\b(?:cannot|forbidden|lacks?|lacking|missing|never|no|not|prohibited|without)\b/i.test(
      normalized,
    );
  const negativeModal = /\b(?:can|do|does|may|must)\s+not\b/i.test(normalized);
  return negativeWord || negativeModal;
}

function hasNegativeSuffix(value: string): boolean {
  const normalized = withoutRestrictiveUpperBound(value);
  const negativeWord =
    /\b(?:absent|cannot|forbidden|lacking|missing|never|not|prohibited|unavailable|without)\b/i.test(
      normalized,
    );
  return negativeWord || /:\s*none\b/i.test(normalized);
}

function withoutRestrictiveUpperBound(value: string): string {
  return value.replace(/\b(?:cannot|may not|must not|shall not|should not)\s+exceed\b/gi, '');
}

function containingClausePrefix(text: string, end: number): string {
  const before = text.slice(0, end);
  const boundaries = [...before.matchAll(/[.;\n]|\bbut\b/gi)];
  const lastBoundary = boundaries.at(-1);
  return before.slice(lastBoundary ? lastBoundary.index + lastBoundary[0].length : 0);
}

function containingClauseSuffix(text: string, start: number): string {
  const after = text.slice(start);
  const boundary = /[.;\n]|\bbut\b/i.exec(after);
  return after.slice(0, boundary?.index ?? after.length);
}

function termPattern(term: string): string {
  return term
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\s_-]+');
}

async function evaluateMaxBytes(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'max_bytes' }>,
) {
  const paths = await matches(context, check.patterns);
  const sizes = await Promise.all(paths.map((path) => safeFileSize(context.metadata.root, path)));
  let total = 0;
  const inspected: string[] = [];
  paths.forEach((path, index) => {
    const size = sizes[index];
    if (size === null || size === undefined) return;
    total += size;
    inspected.push(path);
  });
  const passed = inspected.length > 0 && total <= check.max_bytes;
  return result(
    check.type,
    check.scope,
    passed ? 'met' : 'not_met',
    `${total} byte(s) across ${inspected.length} safe matching file(s); maximum ${check.max_bytes}`,
    inspected,
  );
}

function result(
  type: EvidenceCheck['type'],
  scope: EvidenceScope,
  status: EvidenceResult['status'],
  summary: string,
  references: string[],
): EvidenceResult {
  return { type, scope, status, summary, references };
}

/** Evidence a check may need beyond the repository: active session records and the clock. */
interface CheckSupplement {
  sessions: HarnessSession[];
  records: PlatformRecords;
  now: Date;
}

type RecordSource = 'agent-collected' | 'attested' | null;

export interface ActiveRecords<Entry> {
  records: Entry[];
  /** The weakest provenance behind the records. */
  source: RecordSource;
  /** What the records cite: a collector's references or an owner's evidence. */
  references: string[];
}

/** Active platform records of each kind. */
export interface PlatformRecords {
  mergeRules: ActiveRecords<MergeRulesRecord>;
  containment: ActiveRecords<ContainmentRecord>;
}

export const noPlatformRecords: PlatformRecords = {
  mergeRules: { records: [], source: null, references: [] },
  containment: { records: [], source: null, references: [] },
};

async function evaluateMergeRulesCheck(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'merge_rules' }>,
  { records, now }: CheckSupplement,
): Promise<EvidenceResult> {
  const { files, unread } = await trackedFiles(context, check.declarations);
  const outcome = evaluateMergeRules({
    contractFiles: files,
    unread: unread.map(unreadNote),
    records: records.mergeRules.records,
    now,
  });
  return recordResult(check, outcome, records.mergeRules);
}

async function evaluateContainmentCheck(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'containment' }>,
  { records }: CheckSupplement,
): Promise<EvidenceResult> {
  const paths = check.harnesses.flatMap(({ settings_files: files }) =>
    files.map(({ path }) => fg.escapePath(path)),
  );
  const outcome = evaluateContainment({
    records: records.containment.records,
    gaps: await undocumentedEnvironments(context, check, records.containment.records),
    harnesses: check.harnesses,
    settingsFiles:
      paths.length > 0 ? await readSearchableFiles(context, paths, undefined, true) : [],
  });
  return recordResult(check, outcome, records.containment);
}

/** The environments that the guidance lists for agents and no containment record names. */
async function undocumentedEnvironments(
  context: RepositoryContext,
  { environments }: Extract<EvidenceCheck, { type: 'containment' }>,
  records: ContainmentRecord[],
): Promise<string[]> {
  const declaration = environments?.declaration;
  if (!environments || !declaration) return [];
  const { files, unread } = await searchableFiles(
    context,
    declaration.files,
    declaration.max_files_per_pattern,
  );
  const passages = files.map(({ path, text }) => ({
    path,
    lines: unwrapped(passageLines(text, declaration)),
  }));
  const missing = environments.kinds.flatMap(({ name, terms }) => {
    const named = (text: string) => terms.some((term) => namesEnvironment(text, term));
    if (records.some(({ environment }) => named(environment))) return [];
    const source = passages.find(({ lines }) => lines.some(named));
    return source ? [`no active record names the ${name} that ${source.path} declares`] : [];
  });
  const unknown = unread
    .filter(({ path }) => /\.(?:adoc|mdx?|rst|txt)$/iu.test(path))
    .map((file) => `${unreadNote(file)}, so it may declare more environments`);
  return [...missing, ...unknown];
}

/** Whole clauses, split around an environment, that say agents do not run there. */
const agentsDoNotRunThere: Array<{ before: RegExp; after: RegExp }> = [
  {
    before:
      /^[^a-z]*(?:the\s+)?(?:(?:ai|coding)\s+)?(?:agents?\s+)?(?:(?:can|do|may|must|should|will)\s+)?(?:cannot|never|not)\s+(?:execute|operate|run|start|use|work)\s+(?:(?:an?|any|from|in|inside|on|the|within)\s+)*$/i,
    after: /^[^a-z]*$/i,
  },
  {
    before:
      /^[^a-z]*(?:there\s+(?:is|are)|(?:the|this)\s+(?:project|repository)\s+has|we\s+have)\s+no\s+$/i,
    after: /^[^a-z]*$/i,
  },
  {
    before: /^[^a-z]*(?:(?:an?|any|the)\s+)?$/i,
    after:
      /^\s+(?:is|are)\s+(?:(?:not|never)\s+(?:allowed|available|permitted|supported|used)|forbidden|prohibited|unavailable|unsupported)(?:\s+(?:by|for|to)\s+(?:the\s+)?(?:(?:ai|coding)\s+)?agents?)?[^a-z]*$/i,
  },
];

/**
 * Whether a line names an environment without saying that agents do not run there. Any other
 * wording counts as a limit: "agents cannot run tests on the CI runner" still names it.
 */
function namesEnvironment(text: string, term: string): boolean {
  return termOccurrences(text, term).some(
    ({ prefix, suffix }) =>
      !agentsDoNotRunThere.some(({ before, after }) => before.test(prefix) && after.test(suffix)) &&
      !hasPlaceholderQualifier(prefix, suffix),
  );
}

/** Whether a line goes on with the sentence of the line before it. */
const continuesSentence = /^[ \t]*[a-z(]/;

/** Lines with every sentence that is wrapped over several of them on one line. */
function unwrapped(lines: string[]): string[] {
  const sentences: string[][] = [];
  for (const line of lines) {
    const last = sentences.at(-1);
    if (last?.at(-1)?.trim() && continuesSentence.test(line)) last.push(line.trim());
    else sentences.push([line]);
  }
  return sentences.map((parts) => parts.join(' '));
}

/**
 * The lines of every passage that is short enough and matches enough groups, up to the end of the
 * sentence that the passage ends in.
 */
function passageLines(
  text: string,
  {
    groups,
    min_groups: minGroups,
    max_span_lines: maxSpanLines,
  }: Extract<EvidenceCheck, { type: 'content_groups' }>,
): string[] {
  const lines = text.split(/\r?\n/);
  const span = maxSpanLines ?? lines.length;
  const lastMatch = groups.map(() => Number.NEGATIVE_INFINITY);
  const inside: string[] = [];
  let next = 0;
  lines.forEach((line, index) => {
    groups.forEach((group, position) => {
      if (lineMatchesGroup(line, group)) lastMatch[position] = index;
    });
    const from = index - span + 1;
    if (lastMatch.filter((match) => match >= from).length < minGroups) return;
    let end = Math.max(next, index + 1);
    while (continuesSentence.test(lines[end] ?? '')) end += 1;
    inside.push(...lines.slice(Math.max(next, from, 0), end));
    next = end;
  });
  return inside;
}

/** An unresolved check names what to collect; a resolved one names where its record came from. */
function recordResult(
  check: Extract<EvidenceCheck, { type: 'merge_rules' | 'containment' }>,
  outcome: { status: EvidenceResult['status']; summary: string; references: string[] },
  { source, references }: Pick<ActiveRecords<unknown>, 'source' | 'references'>,
): EvidenceResult {
  const summary =
    outcome.status === 'unknown' ? `${outcome.summary}. ${check.prompt}` : outcome.summary;
  const cited = [...new Set([...outcome.references, ...references])];
  return {
    ...result(check.type, check.scope, outcome.status, summary, cited),
    ...(source && outcome.status !== 'unknown' ? { confirmed_by: source } : {}),
  };
}

async function evaluateHarnessConfig(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'harness_config' }>,
  supplement: CheckSupplement,
): Promise<EvidenceResult> {
  if (check.facet === 'permission-rules') {
    return result(
      'harness_config',
      check.scope,
      'unknown',
      'Harness permission rules are judged with the authority matrix of the same control',
      [],
    );
  }
  const unreadProviderFiles: UnreadFile[] = [];
  const providers = await Promise.all(
    check.providers.map(async ({ id, files: patterns }) => {
      const { files, unread } = await trackedFiles(context, patterns);
      unreadProviderFiles.push(...unread);
      return { id, files };
    }),
  );
  const unreadEntryPaths = unreadProviderFiles.map(unreadNote);
  if (check.facet === 'run-caps') {
    const scriptPaths = runCapScriptPaths(providers, check.run_cap_harnesses);
    const scripts = await trackedFilesAt(context, scriptPaths);
    const outcome = evaluateRunCaps({
      harnesses: check.run_cap_harnesses,
      providers,
      scripts: new Map(scripts.files.map(({ path, text }) => [path, text])),
      unread: [...unreadEntryPaths, ...scripts.unread.map(unreadNote)],
      roundTerms: check.round_terms,
      decisionTerms: check.decision_terms,
    });
    return {
      ...result('harness_config', check.scope, outcome.status, outcome.summary, outcome.references),
      ...(outcome.enforcement ? { enforcement: outcome.enforcement } : {}),
    };
  }
  const hookFiles = await trackedFilesAt(
    context,
    check.harnesses.flatMap(({ hook_files: files }) => files.map(({ path }) => path)),
  );
  const unsupportedFiles = await trackedFilesAt(
    context,
    check.harnesses.flatMap(({ unsupported_hook_files: files }) => files.map(({ path }) => path)),
  );
  const scriptPaths = parseHarnessHooks(check.harnesses, hookFiles.files).hooks.flatMap((hook) => {
    const resolution = hookCommandScript(hook.harness, hook.command);
    return 'script' in resolution ? [resolution.script] : [];
  });
  const scripts = await trackedFilesAt(context, [...new Set(scriptPaths)]);
  const outcome = evaluateHarnessPreflight({
    harnesses: check.harnesses,
    hookFiles: hookFiles.files,
    unsupportedFiles: unsupportedFiles.files,
    scripts: new Map(scripts.files.map(({ path, text }) => [path, text])),
    providers,
    unread: new Set(
      [hookFiles, unsupportedFiles, scripts]
        .flatMap(({ unread }) => unread)
        .map(({ path }) => path),
    ),
    unreadEntryPaths,
    sessions: supplement.sessions,
    now: supplement.now,
  });
  return {
    ...result('harness_config', check.scope, outcome.status, outcome.summary, outcome.references),
    ...(outcome.enforcement ? { enforcement: outcome.enforcement } : {}),
    ...(outcome.confirmed_by ? { confirmed_by: outcome.confirmed_by } : {}),
  };
}

async function evaluateCheck(
  context: RepositoryContext,
  check: EvidenceCheck,
  controlId: string,
  supplement: CheckSupplement,
): Promise<EvidenceResult> {
  switch (check.type) {
    case 'path_any':
      return evaluatePathAny(context, check);
    case 'path_all':
      return evaluatePathAll(context, check);
    case 'ownership_map':
      return evaluateOwnershipMap(context, check);
    case 'content_any':
    case 'content_all':
      return evaluateLegacyContent(context, check);
    case 'content_terms':
      return evaluateContentTerms(context, check);
    case 'content_groups':
      return evaluateContentGroups(context, check);
    case 'ci_command':
      return evaluateCiCommand(context, check, controlId);
    case 'harness_config':
      return evaluateHarnessConfig(context, check, supplement);
    case 'max_bytes':
      return evaluateMaxBytes(context, check);
    case 'merge_rules':
      return evaluateMergeRulesCheck(context, check, supplement);
    case 'containment':
      return evaluateContainmentCheck(context, check, supplement);
    case 'authority_matrix':
    case 'manual':
      return result(check.type, check.scope, 'unknown', check.prompt, []);
  }
}

/** What the scorer knows that a profile-bound authority control needs beyond the repository. */
export type AuthorityContext = Pick<
  AuthorityInput,
  'actions' | 'profiles' | 'targetProfile' | 'collected' | 'attested'
>;

async function readPermissionRuleFiles(
  context: RepositoryContext,
  check: Extract<EvidenceCheck, { type: 'harness_config' }>,
): Promise<PermissionRuleFile[]> {
  const files = await Promise.all(
    check.permission_harnesses.flatMap((harness) =>
      harness.rule_files.map(async ({ pattern, format }) => {
        const matching = await trackedFiles(context, [pattern]);
        return [
          ...matching.files.map(({ path, text }) => ({ harness, format, path, text })),
          ...matching.unread.map(({ path }) => ({ harness, format, path, text: null })),
        ];
      }),
    ),
  );
  return files.flat();
}

async function evaluateAuthorityControl(
  context: RepositoryContext,
  control: Control,
  authority: AuthorityContext | null,
  supplement: CheckSupplement,
): Promise<ControlResult> {
  if (!authority) {
    throw new Error(`${control.id} is profile-bound and needs the benchmark's authority actions`);
  }
  const permissionChecks = control.evidence.filter(
    (check): check is Extract<EvidenceCheck, { type: 'harness_config' }> =>
      check.type === 'harness_config' && check.facet === 'permission-rules',
  );
  const ruleFiles = (
    await Promise.all(
      permissionChecks.map(async (check) => readPermissionRuleFiles(context, check)),
    )
  ).flat();
  const actionCommands: Record<string, string[]> = {};
  for (const check of permissionChecks) {
    for (const [action, commands] of Object.entries(check.action_commands)) {
      actionCommands[action] = [...new Set([...(actionCommands[action] ?? []), ...commands])];
    }
  }
  const outcome = evaluateAuthority({
    ...authority,
    ruleFiles,
    actionCommands,
    sessions: supplement.sessions,
    now: supplement.now,
  });
  const evidence = control.evidence.map((check): EvidenceResult => {
    const side = check.type === 'authority_matrix' ? outcome.matrix : outcome.harness;
    return {
      ...result(check.type, check.scope, side.status, side.summary, side.references),
      ...(side.enforcement ? { enforcement: side.enforcement } : {}),
      ...(side.confirmed_by ? { confirmed_by: side.confirmed_by } : {}),
    };
  });
  return {
    id: control.id,
    dimension: control.dimension,
    level: control.level,
    title: control.title,
    outcome: control.outcome,
    risk: control.risk,
    status: outcome.status,
    confidence: outcome.confidence,
    evidence,
    agent_evidence: null,
    attestation: null,
    authority: outcome.result,
    remediation: control.remediation,
  };
}

function activeAttestation(
  control: Control,
  attestations: AttestationFile | null,
  now: Date,
): Attestation | null {
  if (!control.allow_attestation) return null;
  const attestation = attestations?.attestations[control.id];
  if (!attestation) return null;
  if (attestation.expires_at && new Date(attestation.expires_at) < now) return null;
  if (attestation.status === 'not_applicable' && !control.allow_not_applicable) return null;
  return attestation;
}

function activeAgentEvidence(
  control: Control,
  claim: AgentEvidenceClaim | null,
  now: Date,
): AgentEvidenceClaim | null {
  if (!claim || !control.allow_agent_evidence) return null;
  if (new Date(claim.expires_at) < now) return null;
  return claim;
}

/** v0.5: a trend reported as met without its measurement method leaves the control unresolved. */
function lacksMethod(control: Control, claim: Attestation | AgentEvidenceClaim | null): boolean {
  return control.requires_method === true && claim?.status === 'met' && !claim.method;
}

function measuredClaim<Claim extends Attestation | AgentEvidenceClaim>(
  control: Control,
  claim: Claim | null,
): Claim | null {
  return claim && lacksMethod(control, claim) ? { ...claim, status: 'unknown' } : claim;
}

/**
 * A blocking preflight is a session-level outcome. A claim that one exists counts only beside
 * session records that show it, and never against a hook or workflow the scanner has judged itself.
 */
function lacksSession(
  control: Control,
  evidence: EvidenceResult[],
  claim: AgentEvidenceClaim | null,
  { sessions, now }: CheckSupplement,
): boolean {
  const preflight = control.evidence.findIndex(
    (check) => check.type === 'harness_config' && check.facet === 'blocking-preflight',
  );
  const judged = evidence[preflight];
  if (!judged || claim?.status !== 'met') return false;
  const active = sessions.filter(({ expires_at: expiry }) => new Date(expiry) >= now);
  const shown = active.every(
    ({ project_settings_trusted: trusted, effective_hooks: hooks }) => trusted && hooks.length > 0,
  );
  const refuted = judged.status === 'not_met' && judged.references.length > 0;
  return active.length === 0 || !shown || refuted;
}

function withMissingSessionNote(evidence: EvidenceResult): EvidenceResult {
  if (evidence.type !== 'harness_config') return evidence;
  return {
    ...evidence,
    summary: `The supplied claim does not count without session records that show a trusted, blocking preflight. ${evidence.summary}`,
  };
}

function withMissingMethodNote(evidence: EvidenceResult): EvidenceResult {
  if (evidence.type !== 'manual') return evidence;
  return {
    ...evidence,
    summary: `The supplied claim cites no measurement method, so the trend stays unknown. ${evidence.summary}`,
  };
}

interface ControlResolution {
  confidence: ControlResult['confidence'];
  status: ControlResult['status'];
}

function evidenceChecksPass(control: Control, evidence: EvidenceResult[]): boolean {
  return control.evidence_mode === 'any'
    ? evidence.some(({ status }) => status === 'met')
    : evidence.every(({ status }) => status === 'met');
}

function repositoryEvidencePasses(
  control: Control,
  evidence: EvidenceResult[],
  checksPassed: boolean,
): boolean {
  const hasRepositoryMatch = evidence.some(
    ({ confirmed_by: confirmedBy, scope, status }) =>
      scope === 'repository' && status === 'met' && confirmedBy === undefined,
  );
  const hasManualCheck = control.evidence.some(({ type }) => type === 'manual');
  return checksPassed && hasRepositoryMatch && (!hasManualCheck || control.evidence_mode === 'any');
}

/**
 * A harness_config match that agent-collected session evidence confirms is not repository-detected:
 * it scores as agent-collected, and only when every check passes.
 */
function sessionConfirmedEvidencePasses(
  control: Control,
  evidence: EvidenceResult[],
  checksPassed: boolean,
): boolean {
  if (!checksPassed || control.evidence_mode === 'any') return false;
  if (control.evidence.some(({ type }) => type === 'manual')) return false;
  return evidence.some(
    ({ confirmed_by: confirmedBy, status }) =>
      status === 'met' && confirmedBy === 'agent-collected',
  );
}

function externalEvidenceConflicts(
  attestation: Attestation | null,
  agentEvidence: AgentEvidenceClaim | null,
): boolean {
  const attestationStatus =
    attestation?.status === 'unknown' ? null : (attestation?.status ?? null);
  return (
    agentEvidence !== null &&
    agentEvidence.status !== 'unknown' &&
    attestationStatus !== null &&
    agentEvidence.status !== attestationStatus
  );
}

function supplementalResolution(
  attestation: Attestation | null,
  agentEvidence: AgentEvidenceClaim | null,
): ControlResolution | null {
  if (externalEvidenceConflicts(attestation, agentEvidence)) {
    return { confidence: 'none', status: 'unknown' };
  }
  if (agentEvidence && agentEvidence.status !== 'unknown') {
    return { confidence: 'agent-collected', status: agentEvidence.status };
  }
  if (attestation && attestation.status !== 'unknown') {
    return { confidence: 'attested', status: attestation.status };
  }
  if (agentEvidence?.status === 'unknown' || attestation?.status === 'unknown') {
    return { confidence: 'none', status: 'unknown' };
  }
  return null;
}

function alternativeSupplementalResolution(
  evidence: EvidenceResult[],
  attestation: Attestation | null,
  agentEvidence: AgentEvidenceClaim | null,
): ControlResolution {
  if (attestation?.status === 'not_applicable') {
    return { confidence: 'attested', status: 'not_applicable' };
  }
  const statuses = evidence.map(({ status }) => status);
  const sources: Array<ControlResolution['confidence'] | null> = evidence.map(() => null);
  const agentIndexes = matchingAlternativeIndexes(evidence, agentEvidence?.scope ?? null);
  const attestationIndexes = manualAlternativeIndexes(evidence);
  if (
    alternativeSupplementalEvidenceConflicts(
      evidence,
      attestationIndexes,
      attestation,
      agentEvidence,
    )
  ) {
    return { confidence: 'none', status: 'unknown' };
  }

  applyAlternativeStatus(
    statuses,
    sources,
    agentIndexes,
    agentEvidence?.status ?? null,
    'agent-collected',
  );
  applyAlternativeStatus(
    statuses,
    sources,
    attestationIndexes,
    attestation?.status ?? null,
    'attested',
  );

  if (statuses.includes('met')) {
    return { confidence: decisiveAlternativeConfidence(statuses, sources, 'met'), status: 'met' };
  }
  if (statuses.every((status) => status === 'not_met')) {
    return {
      confidence: decisiveAlternativeConfidence(statuses, sources, 'not_met'),
      status: 'not_met',
    };
  }
  return { confidence: 'none', status: 'unknown' };
}

function matchingAlternativeIndexes(
  evidence: EvidenceResult[],
  scope: EvidenceScope | null,
): number[] {
  if (scope === null) return [];
  return evidence.flatMap(({ scope: candidate }, index) => (candidate === scope ? [index] : []));
}

function manualAlternativeIndexes(evidence: EvidenceResult[]): number[] {
  return evidence.flatMap(({ type }, index) => (type === 'manual' ? [index] : []));
}

function alternativeSupplementalEvidenceConflicts(
  evidence: EvidenceResult[],
  attestationIndexes: number[],
  attestation: Attestation | null,
  agentEvidence: AgentEvidenceClaim | null,
): boolean {
  if (!agentEvidence || agentEvidence.status === 'unknown') return false;
  if (!attestation || ['not_applicable', 'unknown'].includes(attestation.status)) return false;
  const sameAlternative = attestationIndexes.some(
    (index) => evidence[index]?.scope === agentEvidence.scope,
  );
  return sameAlternative && agentEvidence.status !== attestation.status;
}

function applyAlternativeStatus(
  statuses: EvidenceResult['status'][],
  sources: Array<ControlResolution['confidence'] | null>,
  indexes: number[],
  status: Attestation['status'] | AgentEvidenceClaim['status'] | null,
  source: Exclude<ControlResolution['confidence'], 'none' | 'repository-detected'>,
): void {
  if (status === null || status === 'not_applicable') return;
  for (const index of indexes) {
    statuses[index] = status;
    sources[index] = source;
  }
}

function decisiveAlternativeConfidence(
  statuses: EvidenceResult['status'][],
  sources: Array<ControlResolution['confidence'] | null>,
  decisiveStatus: 'met' | 'not_met',
): ControlResolution['confidence'] {
  const decisiveSources = sources.filter(
    (source, index) => statuses[index] === decisiveStatus && source !== null,
  );
  if (decisiveSources.includes('agent-collected')) return 'agent-collected';
  if (decisiveSources.includes('attested')) return 'attested';
  return 'none';
}

/**
 * A platform record is judged by the scanner, so a status claim can add to it but never replace
 * it: a failed or missing record decides the control before any claim is read.
 */
function platformRecordResolution(
  control: Control,
  evidence: EvidenceResult[],
  attestation: Attestation | null,
  agentEvidence: AgentEvidenceClaim | null,
): ControlResolution | null {
  const record = evidence.find(({ type }) => type === 'merge_rules' || type === 'containment');
  if (!record) return null;
  if (record.status === 'unknown') return { confidence: 'none', status: 'unknown' };
  const confidence = record.confirmed_by ?? 'none';
  if (record.status === 'not_met') return { confidence, status: 'not_met' };
  if (control.evidence.length === 1) return { confidence, status: 'met' };
  const claimed = supplementalResolution(attestation, agentEvidence);
  if (claimed?.status !== 'met') return claimed ?? { confidence: 'none', status: 'unknown' };
  // The control passes on the record and the claim together, so it is attested if either one is.
  return confidence === 'attested' ? { confidence, status: 'met' } : claimed;
}

function resolveControl(
  control: Control,
  evidence: EvidenceResult[],
  attestation: Attestation | null,
  agentEvidence: AgentEvidenceClaim | null,
): ControlResolution {
  const recorded = platformRecordResolution(control, evidence, attestation, agentEvidence);
  if (recorded) return recorded;
  const checksPassed = evidenceChecksPass(control, evidence);
  if (repositoryEvidencePasses(control, evidence, checksPassed)) {
    return { confidence: 'repository-detected', status: 'met' };
  }
  if (sessionConfirmedEvidencePasses(control, evidence, checksPassed)) {
    return { confidence: 'agent-collected', status: 'met' };
  }
  if (control.evidence_mode === 'any') {
    return alternativeSupplementalResolution(evidence, attestation, agentEvidence);
  }
  const supplemental = supplementalResolution(attestation, agentEvidence);
  if (supplemental) return supplemental;
  const hasUnknownCheck = evidence.some(({ status }) => status === 'unknown');
  if (hasUnknownCheck) return { confidence: 'none', status: 'unknown' };
  return { confidence: 'none', status: checksPassed ? 'met' : 'not_met' };
}

/** Structured records an assessment supplies beyond the claims for one control. */
export interface RecordedEvidence {
  sessions?: HarnessSession[];
  authority?: AuthorityContext | null;
  records?: PlatformRecords;
}

export async function evaluateControl(
  context: RepositoryContext,
  control: Control,
  attestations: AttestationFile | null,
  agentClaim: AgentEvidenceClaim | null,
  now = new Date(),
  { sessions = [], authority = null, records = noPlatformRecords }: RecordedEvidence = {},
): Promise<ControlResult> {
  const supplement: CheckSupplement = { sessions, records, now };
  if (control.evidence.some(({ type }) => type === 'authority_matrix')) {
    return evaluateAuthorityControl(context, control, authority, supplement);
  }
  const attestation = activeAttestation(control, attestations, now);
  const agentEvidence = activeAgentEvidence(control, agentClaim, now);
  const unmeasured = [attestation, agentEvidence].some((claim) => lacksMethod(control, claim));
  const checked = await Promise.all(
    control.evidence.map(async (check) => evaluateCheck(context, check, control.id, supplement)),
  );
  const unshown = lacksSession(control, checked, agentEvidence, supplement);
  const noted = unshown ? checked.map(withMissingSessionNote) : checked;
  const evidence = unmeasured ? noted.map(withMissingMethodNote) : noted;
  const { confidence, status } = resolveControl(
    control,
    evidence,
    measuredClaim(control, attestation),
    unshown ? null : measuredClaim(control, agentEvidence),
  );

  return {
    id: control.id,
    dimension: control.dimension,
    level: control.level,
    title: control.title,
    outcome: control.outcome,
    risk: control.risk,
    status,
    confidence,
    ...(control.evidence_mode === 'any' ? { evidence_mode: 'any' as const } : {}),
    evidence,
    agent_evidence: agentEvidence,
    attestation,
    remediation: control.remediation,
  };
}
