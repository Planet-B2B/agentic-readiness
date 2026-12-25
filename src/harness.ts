import { parse } from 'yaml';
import { evaluateCondition } from './conditions.js';
import { commandFailsStep, githubStepRun } from './githubrun.js';
import { lineLaunches, stepLaunches } from './launches.js';
import { asRecord, withNotes } from './records.js';
import type { CheckStatus, Harness, HarnessBlockingEvent, HarnessSession } from './schema.js';
import {
  inlinedCommands,
  outputTarget,
  parseShell,
  runsUnconditionally,
  type ShellCommand,
} from './shell.js';

/**
 * Read-only structural analysis for the `harness_config` evidence type. Nothing here executes a
 * hook or script: it parses tracked harness settings, follows a hook to the tracked script it runs,
 * and reads that script's failure paths against the blocking contract each harness adapter declares.
 * Unsupported syntax fails closed.
 */

export interface HarnessHook {
  harness: Harness;
  file: string;
  event: string;
  matcher: string | null;
  command: string;
}

export interface HarnessFile {
  path: string;
  text: string;
}

export interface HarnessProviderFiles {
  id: string;
  files: HarnessFile[];
}

export interface HarnessPreflightInput {
  harnesses: Harness[];
  hookFiles: HarnessFile[];
  unsupportedFiles: HarnessFile[];
  scripts: Map<string, string>;
  providers: HarnessProviderFiles[];
  /** Tracked hook files and scripts too large to read, and notes about such CI files. */
  unread?: Set<string>;
  unreadEntryPaths?: string[];
  sessions: HarnessSession[];
  now: Date;
}

export interface HarnessPreflightResult {
  status: CheckStatus;
  summary: string;
  references: string[];
  enforcement?: 'harness-enforced';
  confirmed_by?: 'agent-collected';
}

interface WiredPreflight {
  hook: HarnessHook;
  script: string;
  method: string;
}

type ScriptResolution = { script: string; shell: boolean } | { reason: string };

/** Something the scanner could not read about one harness. */
interface HarnessProblem {
  harness: string;
  text: string;
}

const describedPreflights = 4;

export function parseHarnessHooks(
  harnesses: Harness[],
  hookFiles: HarnessFile[],
): { hooks: HarnessHook[]; problems: HarnessProblem[] } {
  const hooks: HarnessHook[] = [];
  const problems: HarnessProblem[] = [];
  for (const harness of harnesses) {
    const paths = new Set(harness.hook_files.map(({ path }) => path));
    for (const file of hookFiles.filter(({ path }) => paths.has(path))) {
      const parsed = parseHooksJson(harness, file);
      hooks.push(...parsed.hooks);
      if (parsed.problem) problems.push({ harness: harness.id, text: parsed.problem });
    }
  }
  return { hooks, problems };
}

function parseHooksJson(
  harness: Harness,
  file: HarnessFile,
): { hooks: HarnessHook[]; problem: string | null } {
  const unsupported = (detail: string) => ({
    hooks: [],
    problem: `${file.path} has ${detail}, so its ${harness.name} hooks were not read`,
  });
  let document: unknown;
  try {
    document = JSON.parse(file.text);
  } catch {
    return unsupported('invalid JSON');
  }
  const root = asRecord(document);
  if (!root) return unsupported('a top level that is not an object');
  if (root.hooks === undefined) return { hooks: [], problem: null };
  const events = asRecord(root.hooks);
  if (!events) return unsupported('a hooks value that is not an object');
  const hooks: HarnessHook[] = [];
  for (const [event, groups] of Object.entries(events)) {
    const parsed = parseEventGroups(harness, file.path, event, groups);
    if (parsed === null) return unsupported(`an unsupported ${event} hook shape`);
    hooks.push(...parsed);
  }
  return { hooks, problem: null };
}

function parseEventGroups(
  harness: Harness,
  file: string,
  event: string,
  groups: unknown,
): HarnessHook[] | null {
  if (!Array.isArray(groups)) return null;
  const hooks: HarnessHook[] = [];
  for (const groupValue of groups) {
    const group = asRecord(groupValue);
    if (!group || !Array.isArray(group.hooks)) return null;
    if (group.matcher !== undefined && typeof group.matcher !== 'string') return null;
    const commands = handlerCommands(group.hooks);
    if (commands === null) return null;
    const matcher = typeof group.matcher === 'string' ? group.matcher : null;
    hooks.push(...commands.map((command) => ({ harness, file, event, matcher, command })));
  }
  return hooks;
}

/** The commands of `type: command` handlers; null when a handler has an unsupported shape. */
function handlerCommands(handlers: unknown[]): string[] | null {
  const commands: string[] = [];
  for (const handlerValue of handlers) {
    const handler = asRecord(handlerValue);
    if (!handler || typeof handler.type !== 'string') return null;
    if (handler.type !== 'command') continue;
    if (typeof handler.command !== 'string') return null;
    commands.push(handler.command);
  }
  return commands;
}

function unsupportedHookSyntax(harnesses: Harness[], files: HarnessFile[]): HarnessProblem[] {
  return harnesses.flatMap((harness) =>
    harness.unsupported_hook_files.flatMap(({ path, pattern, reason }) => {
      const file = files.find((candidate) => candidate.path === path);
      if (!file || !new RegExp(pattern, 'mu').test(file.text)) return [];
      return [{ harness: harness.id, text: `${path}: ${reason}` }];
    }),
  );
}

/** Resolves a hook command to the tracked script it runs, or says why it cannot be counted. */
export function hookCommandScript(harness: Harness, command: string): ScriptResolution {
  const trimmed = command.trim();
  if (/\|\||&&|[;|&\n`<>]|\$\(/.test(trimmed)) {
    return {
      reason: /\|\|/.test(trimmed)
        ? 'replaces or discards the script exit status'
        : 'is compound or redirects output, so the script exit status may not reach the harness',
    };
  }
  const tokens = shellWords(stripProjectDirPrefix(trimmed, harness.project_dir_variables));
  if (!tokens) return { reason: 'has quoting the scanner does not parse' };
  if (tokens.some((token) => token.includes('$'))) {
    return { reason: 'uses a variable the scanner cannot resolve' };
  }
  const interpreter = /^(?:\/(?:usr\/)?bin\/)?(?:ba)?sh$/.test(tokens[0] ?? '');
  const otherInterpreter = /^(?:python3?|node|tsx|ruby|perl|pwsh|deno|bun)$/.test(tokens[0] ?? '');
  if (otherInterpreter) {
    const script = (tokens[1] ?? '').replace(/^\.\//, '');
    return isRepositoryRelativePath(script) && !script.startsWith('-')
      ? { script, shell: false }
      : { reason: 'does not name a script file' };
  }
  const path = interpreter ? tokens[1] : tokens[0];
  if (!path || path.startsWith('-')) return { reason: 'does not name a script file' };
  const script = path.replace(/^\.\//, '');
  if (!isRepositoryRelativePath(script) || (!interpreter && !path.includes('/'))) {
    return { reason: 'does not run a repository-relative script' };
  }
  return { script, shell: interpreter || /\.(?:ba)?sh$/i.test(script) };
}

function stripProjectDirPrefix(command: string, variables: string[]): string {
  let result = command;
  for (const variable of variables) {
    const prefix = new RegExp(String.raw`^"?\$(?:\{${variable}\}|${variable}\b)"?/`, 'u');
    result = result
      .split(/\s+/)
      .map((token) => token.replace(/^"(.*)"$/u, '$1').replace(prefix, ''))
      .join(' ');
  }
  return result;
}

function shellWords(command: string): string[] | null {
  const words: string[] = [];
  for (const raw of command.split(/\s+/).filter(Boolean)) {
    const quoted = /^(['"])(.*)\1$/u.exec(raw);
    const word = quoted ? (quoted[2] ?? '') : raw;
    if (/['"]/.test(word)) return null;
    words.push(word);
  }
  return words;
}

function isRepositoryRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') || path.startsWith('~')) return false;
  return !path.split(/[\\/]+/).some((segment) => segment === '..' || segment === '');
}

export function eventContract(hook: HarnessHook): HarnessBlockingEvent | null {
  const contract = hook.harness.blocking_events.find(({ event }) => event === hook.event);
  if (!contract) return null;
  if (contract.matcher_must_cover_all && !matcherCoversAll(hook.matcher)) return null;
  return contract;
}

function matcherCoversAll(matcher: string | null): boolean {
  return matcher === null || ['', '*', '.*'].includes(matcher.trim());
}

interface ShellExit {
  command: ShellCommand;
  position: number;
  /** Null for a computed status. */
  code: number | null;
}

/** Commands that print nothing when they work. */
const silentCommands = new Set([
  '',
  ':',
  '[',
  '[[',
  'cd',
  'exit',
  'export',
  'false',
  'set',
  'test',
  'true',
]);

type BlockingResult = { method: string } | { reason: string } | { unread: string };

/** Reads a shell preflight's failure paths against one harness event's blocking contract. */
export function shellScriptBlocking(
  harness: Harness,
  contract: HarnessBlockingEvent,
  text: string,
): BlockingResult {
  const script = parseShell(text);
  if (!script) return { unread: 'has shell syntax this check does not read' };
  const commands = inlinedCommands(script);
  const exits = shellExits(commands);
  const code = harness.blocking_exit_code;
  if (exits.some(({ code: exitCode }) => exitCode === null)) {
    return { unread: 'exits with a computed status the scanner cannot read' };
  }
  const nonBlocking = exits.find(({ code: exitCode }) => exitCode !== 0 && exitCode !== code);
  if (nonBlocking) {
    return {
      reason: `exits ${nonBlocking.code}, which ${harness.name} treats as a non-blocking error on ${contract.event}`,
    };
  }
  const blockingExits = exits.filter(({ code: exitCode }) => exitCode === code);
  if (blockingExits.length === 0) {
    const decision = contract.json_decisions.find((candidate) =>
      printsDecision(commands, candidate),
    );
    if (decision) return { method: `a structured "${decision.field}": "${decision.value}" output` };
    const alternatives = contract.json_decisions.length > 0 ? ' or a structured decision' : '';
    return {
      reason: `has no failure path that ${harness.name} blocks on (exit ${code}${alternatives})`,
    };
  }
  if (harness.exit_requires_stderr_reason) {
    const reasons = blockingExits.map((exit) => reasonBefore(commands, exit));
    if (reasons.includes('missing')) {
      return {
        reason: `exits ${code} without writing a reason to stderr, which ${harness.name} does not block on`,
      };
    }
    if (reasons.includes('unclear')) {
      return {
        unread: `exits ${code} after a command that may or may not write the reason to stderr that ${harness.name} needs`,
      };
    }
  }
  return { method: `exit ${code}${harness.exit_requires_stderr_reason ? ' with a reason' : ''}` };
}

/** The `exit` commands that end the script itself, not a subshell or part of a pipeline. */
function shellExits(commands: ShellCommand[]): ShellExit[] {
  return commands.flatMap((command, position) => {
    const [name, status] = command.words;
    const inProcess =
      command.before !== '|' &&
      command.after !== '|' &&
      command.after !== '&' &&
      command.blocks.every(({ kind }) => kind !== 'subshell');
    if (name !== 'exit' || !inProcess) return [];
    const code = status !== undefined && /^\d+$/u.test(status) ? Number(status) : null;
    return [{ command, position, code }];
  });
}

/** Whether a command the script can reach prints the decision to the harness on standard output. */
function printsDecision(
  commands: ShellCommand[],
  { field, value }: HarnessBlockingEvent['json_decisions'][number],
): boolean {
  const quoted = new RegExp(String.raw`\\?"${field}\\?"\s*:\s*\\?"${value}\\?"`, 'u');
  const jqObject = new RegExp(String.raw`(?:"${field}"|\b${field})\s*:\s*"${value}"`, 'u');
  const variables = new Map(
    commands
      .flatMap(({ assignments }) => assignments)
      .map((assignment) => {
        const split = assignment.indexOf('=');
        return [assignment.slice(0, split), assignment.slice(split + 1)] as const;
      })
      .filter(([, assigned]) => quoted.test(assigned)),
  );
  return commands.some((command) => {
    const [name = '', ...rest] = command.words;
    if (!['echo', 'printf', 'cat', 'jq'].includes(name)) return false;
    if (outputTarget(command) !== 'stdout') return false;
    const printed = [...rest, ...command.hereDocuments]
      .join(' ')
      .replace(/\$\{?(\w+)\}?/gu, (reference, variable: string) => {
        return variables.get(variable) ?? reference;
      });
    return (name === 'jq' ? jqObject : quoted).test(printed);
  });
}

type StderrReason = 'written' | 'unclear' | 'missing';

/** Whether a command that always runs before this exit writes a reason to standard error. */
function reasonBefore(commands: ShellCommand[], { command, position }: ShellExit): StderrReason {
  const conditional = !runsUnconditionally(command);
  const from = conditional ? listStart(commands, position) : 0;
  const reasons = commands
    .slice(from, position)
    .filter((candidate) => {
      if (outputTarget(candidate) !== 'stderr') return false;
      if (conditional) return candidate.after === '&&';
      return runsUnconditionally(candidate) && sharesPath(candidate, command);
    })
    .map(writtenReason);
  if (reasons.includes('written')) return 'written';
  return reasons.includes('unclear') ? 'unclear' : 'missing';
}

/** Whether a command prints something: `true >&2` redirects its output but has none. */
function writtenReason({ words, hereDocuments }: ShellCommand): StderrReason {
  const [name = '', ...rest] = words;
  if (silentCommands.has(name)) return 'missing';
  if (!['echo', 'printf', 'cat'].includes(name)) return 'unclear';
  const text = rest.filter((word) => !/^-[a-z]+$/iu.test(word)).concat(hereDocuments);
  return text.some((part) => part.trim() !== '') ? 'written' : 'missing';
}

/** The first command of the `&&` and `||` list that the command at this position belongs to. */
function listStart(commands: ShellCommand[], position: number): number {
  let start = position;
  while (start > 0 && ['&&', '||'].includes(commands[start]?.before ?? '')) start -= 1;
  return start;
}

/** Whether both commands run in one block, or in one function on the way to the second command. */
function sharesPath(first: ShellCommand, second: ShellCommand): boolean {
  if (!first.blocks.every(({ id }, level) => second.blocks[level]?.id === id)) return false;
  const inFunction = first.blocks.some(({ kind }) => kind === 'function');
  return inFunction || first.blocks.length === second.blocks.length;
}

/** CI steps that start an agent without a wired preflight that stops them in the same job. */
function entryPathGaps(
  providers: HarnessProviderFiles[],
  harnesses: Harness[],
  preflightScripts: Set<string>,
): EntryPathResult {
  const results = providers.flatMap((provider) =>
    provider.files.map((file): EntryPathResult => {
      if (provider.id === 'github-actions') {
        return githubEntryPathGaps(file, harnesses, preflightScripts);
      }
      const problem = `${file.path} starts an agent through a CI provider this check does not parse`;
      const starts = lineLaunches(file.text, harnesses).length > 0;
      return { gaps: [], problems: starts ? [problem] : [] };
    }),
  );
  return {
    gaps: results.flatMap(({ gaps }) => gaps),
    problems: results.flatMap(({ problems }) => problems),
  };
}

interface EntryPathResult {
  gaps: string[];
  problems: string[];
}

function githubEntryPathGaps(
  file: HarnessFile,
  harnesses: Harness[],
  preflightScripts: Set<string>,
): EntryPathResult {
  let document: unknown;
  try {
    document = parse(file.text, { maxAliasCount: 50 });
  } catch {
    return { gaps: [], problems: [`${file.path} is not valid YAML`] };
  }
  const result: EntryPathResult = { gaps: [], problems: [] };
  const workflow = asRecord(document) ?? {};
  for (const [jobId, jobValue] of Object.entries(asRecord(workflow.jobs) ?? {})) {
    const job = asRecord(jobValue) ?? {};
    const steps = Array.isArray(job.steps) ? job.steps.map((step) => asRecord(step) ?? {}) : [];
    const preflights: Record<string, unknown>[] = [];
    steps.forEach((step, index) => {
      const [launch] = stepLaunches(step, harnesses);
      if (launch) {
        const label =
          typeof step.name === 'string' ? `step "${step.name.trim()}"` : `step ${index + 1}`;
        const where = `${file.path} job ${jobId}, ${label}`;
        judgeEntryStep(where, launch.harness.name, step, preflights, result);
      }
      if (githubStepRunsPreflight(step, job, workflow, harnesses, preflightScripts)) {
        preflights.push(step);
      }
    });
  }
  return result;
}

/** Records why a step that starts an agent is not stopped when an earlier preflight step fails. */
function judgeEntryStep(
  where: string,
  harness: string,
  step: Record<string, unknown>,
  preflights: Record<string, unknown>[],
  result: EntryPathResult,
): void {
  if (preflights.length === 0) {
    result.gaps.push(`${where} starts ${harness} without running the preflight first`);
    return;
  }
  const afterFailure = preflights.map((preflight) => conditionAfterFailure(step.if, preflight));
  if (afterFailure.includes('skipped')) return;
  if (afterFailure.includes('unknown')) {
    result.problems.push(
      `${where} starts ${harness} under a condition this check cannot evaluate for a failed preflight`,
    );
  } else {
    result.gaps.push(`${where} starts ${harness} even when the preflight fails`);
  }
}

function conditionAfterFailure(condition: unknown, failed: Record<string, unknown>) {
  const step = typeof failed.id === 'string' ? `steps.${failed.id.toLowerCase()}` : null;
  const results = new Set(step ? [`${step}.outcome`, `${step}.conclusion`] : []);
  return evaluateCondition(condition, {
    outcome: 'failure',
    value: (path) => (results.has(path) ? 'failure' : undefined),
  });
}

/** Whether a step always runs a wired preflight and fails when that preflight fails. */
function githubStepRunsPreflight(
  step: Record<string, unknown>,
  job: Record<string, unknown>,
  workflow: Record<string, unknown>,
  harnesses: Harness[],
  preflightScripts: Set<string>,
): boolean {
  if (step.if !== undefined) return false;
  if (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) return false;
  const run = githubStepRun(step, job, workflow);
  if (!run?.script || !run.atRoot) return false;
  const commands = inlinedCommands(run.script);
  return commands.some(
    (command, position) =>
      commandFailsStep(commands, position, run.failFast) &&
      harnesses.some((harness) => {
        const resolution = hookCommandScript(harness, command.text.replaceAll('\\\n', ' '));
        return 'script' in resolution && preflightScripts.has(resolution.script);
      }),
  );
}

/** Whether a session trusted the project settings and ran a wired hook of its harness. */
function sessionConfirms(session: HarnessSession, wired: WiredPreflight[]): boolean {
  return (
    session.project_settings_trusted &&
    wired.some(
      ({ hook }) =>
        (session.harness === undefined || session.harness === hook.harness.id) &&
        session.effective_hooks.some(
          ({ event, command }) =>
            event === hook.event && normalizedCommand(command) === normalizedCommand(hook.command),
        ),
    )
  );
}

function normalizedCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

function wirePreflights(
  hooks: HarnessHook[],
  scripts: Map<string, string>,
  unread: Set<string>,
): { wired: WiredPreflight[]; notes: string[]; unsupported: HarnessProblem[] } {
  const wired: WiredPreflight[] = [];
  const notes: string[] = [];
  const unsupported: HarnessProblem[] = [];
  for (const hook of hooks) {
    const resolution = hookCommandScript(hook.harness, hook.command);
    if (!('script' in resolution)) continue;
    const where = `${hook.event} hook in ${hook.file} runs ${resolution.script}`;
    const contract = eventContract(hook);
    if (!contract) {
      notes.push(`${where}, but ${hook.harness.name} cannot block work on that hook`);
      continue;
    }
    const text = scripts.get(resolution.script);
    if (unread.has(resolution.script)) {
      unsupported.push({ harness: hook.harness.id, text: `${where}, which is too large to read` });
      continue;
    }
    if (text === undefined) {
      notes.push(`${where}, which is not a tracked file`);
      continue;
    }
    if (!resolution.shell) {
      unsupported.push({
        harness: hook.harness.id,
        text: `${where}, a script language this check does not analyse`,
      });
      continue;
    }
    const blocking = shellScriptBlocking(hook.harness, contract, text);
    if ('unread' in blocking) {
      unsupported.push({ harness: hook.harness.id, text: `${where}, which ${blocking.unread}` });
      continue;
    }
    if ('reason' in blocking) {
      notes.push(`${where}, which ${blocking.reason}`);
      continue;
    }
    wired.push({ hook, script: resolution.script, method: blocking.method });
  }
  return { wired, notes, unsupported };
}

function neutralisedHookNotes(hooks: HarnessHook[]): string[] {
  return hooks.flatMap((hook) => {
    const resolution = hookCommandScript(hook.harness, hook.command);
    if ('script' in resolution || !/\.(?:ba)?sh\b|scripts?\//u.test(hook.command)) return [];
    return [`${hook.event} hook in ${hook.file} ${resolution.reason}`];
  });
}

function unreadHookFiles({ harnesses, unread }: HarnessPreflightInput): HarnessProblem[] {
  return harnesses.flatMap(({ id, hook_files: files, unsupported_hook_files: unsupported }) =>
    [...files, ...unsupported]
      .filter(({ path }) => unread?.has(path))
      .map(({ path }) => ({ harness: id, text: `${path} is too large to read` })),
  );
}

/** Judges ENV-006's harness side: a blocking preflight on every entry path, confirmed by a session. */
export function evaluateHarnessPreflight(input: HarnessPreflightInput): HarnessPreflightResult {
  const parsed = parseHarnessHooks(input.harnesses, input.hookFiles);
  const { wired, notes, unsupported } = wirePreflights(
    parsed.hooks,
    input.scripts,
    input.unread ?? new Set(),
  );
  const problems = [
    ...parsed.problems,
    ...unreadHookFiles(input),
    ...unsupportedHookSyntax(input.harnesses, input.unsupportedFiles),
    ...unsupported,
  ];
  const references = [
    ...new Set([...input.hookFiles.map(({ path }) => path), ...wired.map(({ script }) => script)]),
  ];
  if (wired.length === 0) {
    return {
      status: problems.length > 0 ? 'unknown' : 'not_met',
      summary: withNotes(
        'No agent-harness hook runs a tracked preflight that can block work before it starts',
        [...problems.map(({ text }) => text), ...neutralisedHookNotes(parsed.hooks), ...notes],
      ),
      references,
    };
  }
  const wiredSummary = describeWired(wired);
  const entry = entryPathGaps(
    input.providers,
    input.harnesses,
    new Set(wired.map(({ script }) => script)),
  );
  entry.problems.push(...(input.unreadEntryPaths ?? []));
  if (entry.gaps.length > 0 || entry.problems.length > 0) {
    return {
      status: entry.gaps.length > 0 ? 'not_met' : 'unknown',
      summary: withNotes(`${wiredSummary}, but not every entry path runs it`, [
        ...entry.gaps,
        ...entry.problems,
      ]),
      references: [...references, ...entry.gaps.map((gap) => gap.split(' job ')[0] ?? gap)],
      enforcement: 'harness-enforced',
    };
  }
  // Another harness's preflight says nothing about a harness whose own hooks could not be read.
  const unjudged = problems
    .filter(({ harness }) => !wired.some(({ hook }) => hook.harness.id === harness))
    .map(({ text }) => text);
  return sessionResult(wired, wiredSummary, references, unjudged, input);
}

function sessionResult(
  wired: WiredPreflight[],
  wiredSummary: string,
  references: string[],
  unjudged: string[],
  input: HarnessPreflightInput,
): HarnessPreflightResult {
  const sessions = input.sessions.filter(
    ({ expires_at: expiresAt }) => new Date(expiresAt) >= input.now,
  );
  const failing = sessions.filter((session) => !sessionConfirms(session, wired));
  if (failing.length > 0) {
    const paths = [...new Set(failing.map(({ entry_path: path }) => path))].join(', ');
    return {
      status: 'not_met',
      summary: `${wiredSummary}, but the agent-collected session evidence for ${paths} shows it was not trusted or did not run`,
      references,
      enforcement: 'harness-enforced',
    };
  }
  if (unjudged.length > 0) {
    return {
      status: 'unknown',
      summary: withNotes(
        `${wiredSummary}, but the hooks of another harness could not be read`,
        unjudged,
      ),
      references,
      enforcement: 'harness-enforced',
    };
  }
  if (sessions.length > 0) {
    const confirmed = sessions
      .map(({ entry_path: path, expires_at: expires }) => `${path}, expires ${expires}`)
      .join('; ');
    return {
      status: 'met',
      summary: `${wiredSummary}; agent-collected session evidence (${confirmed}) confirms the hook was trusted and ran. Harness-enforced: counts for session-level outcomes only, never as merge-gate or platform enforcement`,
      references,
      enforcement: 'harness-enforced',
      confirmed_by: 'agent-collected',
    };
  }
  return {
    status: 'unknown',
    summary: `${wiredSummary}. This is a declared default: committed project hooks take effect only after a local trust step, so it does not score until unexpired agent-collected session evidence confirms the effective hooks`,
    references,
    enforcement: 'harness-enforced',
  };
}

function describeWired(wired: WiredPreflight[]): string {
  const shown = wired
    .slice(0, describedPreflights)
    .map(
      ({ hook, script, method }) =>
        `${hook.harness.name} runs ${script} on ${hook.event} (${hook.file}) and blocks on ${method}`,
    );
  return shown.join('; ');
}
