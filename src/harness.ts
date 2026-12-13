import { parse } from 'yaml';
import type { CheckStatus, Harness, HarnessBlockingEvent, HarnessSession } from './schema.js';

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

const noteLimit = 4;

export function parseHarnessHooks(
  harnesses: Harness[],
  hookFiles: HarnessFile[],
): { hooks: HarnessHook[]; problems: string[] } {
  const hooks: HarnessHook[] = [];
  const problems: string[] = [];
  for (const harness of harnesses) {
    const paths = new Set(harness.hook_files.map(({ path }) => path));
    for (const file of hookFiles.filter(({ path }) => paths.has(path))) {
      const parsed = parseHooksJson(harness, file);
      hooks.push(...parsed.hooks);
      if (parsed.problem) problems.push(parsed.problem);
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

export function unsupportedHookSyntax(harnesses: Harness[], files: HarnessFile[]): string[] {
  return harnesses.flatMap((harness) =>
    harness.unsupported_hook_files.flatMap(({ path, pattern, reason }) => {
      const file = files.find((candidate) => candidate.path === path);
      if (!file || !new RegExp(pattern, 'mu').test(file.text)) return [];
      return [`${path}: ${reason}`];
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
  line: number;
  code: number | null;
}

/** Reads a shell preflight's failure paths against one harness event's blocking contract. */
export function shellScriptBlocking(
  harness: Harness,
  contract: HarnessBlockingEvent,
  text: string,
): { method: string } | { reason: string } {
  const lines = executableShellLines(text);
  const exits = shellExits(lines);
  const code = harness.blocking_exit_code;
  if (exits.some(({ code: exitCode }) => exitCode === null)) {
    return { reason: 'exits with a computed status the scanner cannot read' };
  }
  const nonBlocking = exits.find(({ code: exitCode }) => exitCode !== 0 && exitCode !== code);
  if (nonBlocking) {
    return {
      reason: `exits ${nonBlocking.code}, which ${harness.name} treats as a non-blocking error on ${contract.event}`,
    };
  }
  const blockingExits = exits.filter(({ code: exitCode }) => exitCode === code);
  const decision = contract.json_decisions.find(({ field, value }) =>
    new RegExp(String.raw`\\?"${field}\\?"\s*:\s*\\?"${value}\\?"`, 'u').test(text),
  );
  if (blockingExits.length === 0) {
    if (decision) return { method: `a structured "${decision.field}": "${decision.value}" output` };
    const alternatives = contract.json_decisions.length > 0 ? ' or a structured decision' : '';
    return {
      reason: `has no failure path that ${harness.name} blocks on (exit ${code}${alternatives})`,
    };
  }
  if (harness.exit_requires_stderr_reason) {
    const blocks = shellFunctionBlocks(lines);
    if (blockingExits.some((exit) => !stderrReasonBefore(lines, blocks, exit.line))) {
      return {
        reason: `exits ${code} without writing a reason to stderr, which ${harness.name} does not block on`,
      };
    }
  }
  return { method: `exit ${code}${harness.exit_requires_stderr_reason ? ' with a reason' : ''}` };
}

function executableShellLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => {
    if (/^\s*#/.test(line)) return '';
    const comment = /\s#.*$/.exec(line);
    if (comment && !/['"]/.test(line.slice(0, comment.index))) return line.slice(0, comment.index);
    return line;
  });
}

function shellExits(lines: string[]): ShellExit[] {
  const exits: ShellExit[] = [];
  lines.forEach((line, index) => {
    for (const match of line.matchAll(
      /(?:^|[\s;&|{(])exit(?:\s+([^\s;&|)}]+))?(?=$|[\s;&|)}])/gu,
    )) {
      const value = match[1];
      if (value === undefined) {
        exits.push({ line: index, code: null });
      } else {
        exits.push({ line: index, code: /^\d+$/.test(value) ? Number(value) : null });
      }
    }
  });
  return exits;
}

interface ShellFunctionBlock {
  start: number;
  end: number;
}

function shellFunctionBlocks(lines: string[]): ShellFunctionBlock[] {
  const blocks: ShellFunctionBlock[] = [];
  lines.forEach((line, start) => {
    if (!/^\s*(?:function\s+)?[A-Za-z_][\w-]*\s*(?:\(\s*\)\s*)?\{/.test(line)) return;
    if (!/\(\s*\)|^\s*function\s/.test(line)) return;
    let depth = 0;
    for (let end = start; end < lines.length; end += 1) {
      depth += unquotedBraceDelta(lines[end] ?? '');
      if (depth <= 0) {
        blocks.push({ start, end });
        return;
      }
    }
  });
  return blocks;
}

function unquotedBraceDelta(line: string): number {
  const unquoted = line.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '');
  return (unquoted.match(/\{/g)?.length ?? 0) - (unquoted.match(/\}/g)?.length ?? 0);
}

const stderrWrite = /(?:^|[^0-9&])>&2(?!\d)|\b1>&2|>\s*\/dev\/stderr\b/u;

function stderrReasonBefore(
  lines: string[],
  blocks: ShellFunctionBlock[],
  exitLine: number,
): boolean {
  const line = lines[exitLine] ?? '';
  const exitIndex = line.search(/(?:^|[\s;&|{(])exit\b/u);
  if (stderrWrite.test(line.slice(0, Math.max(exitIndex, 0)))) return true;
  const block = blocks.find(({ start, end }) => start <= exitLine && exitLine <= end);
  if (!block) return false;
  return lines.slice(block.start, exitLine).some((candidate) => stderrWrite.test(candidate));
}

/** CI steps that start an agent without first running a wired preflight in the same job. */
export function entryPathGaps(
  providers: HarnessProviderFiles[],
  harnesses: Harness[],
  preflightScripts: Set<string>,
): { gaps: string[]; problems: string[] } {
  const gaps: string[] = [];
  const problems: string[] = [];
  for (const provider of providers) {
    for (const file of provider.files) {
      if (provider.id === 'github-actions') {
        const result = githubEntryPathGaps(file, harnesses, preflightScripts);
        gaps.push(...result.gaps);
        if (result.problem) problems.push(result.problem);
      } else if (file.text.split(/\r?\n/).some((line) => launchMatch(line, harnesses))) {
        problems.push(
          `${file.path} starts an agent through a CI provider this check does not parse`,
        );
      }
    }
  }
  return { gaps, problems };
}

function githubEntryPathGaps(
  file: HarnessFile,
  harnesses: Harness[],
  preflightScripts: Set<string>,
): { gaps: string[]; problem: string | null } {
  let document: unknown;
  try {
    document = parse(file.text, { maxAliasCount: 50 });
  } catch {
    return { gaps: [], problem: `${file.path} is not valid YAML` };
  }
  const jobs = asRecord(asRecord(document)?.jobs);
  if (!jobs) return { gaps: [], problem: null };
  const gaps = Object.entries(jobs).flatMap(([jobId, job]) =>
    githubJobGaps(`${file.path} job ${jobId}`, job, harnesses, preflightScripts),
  );
  return { gaps, problem: null };
}

function githubJobGaps(
  location: string,
  jobValue: unknown,
  harnesses: Harness[],
  preflightScripts: Set<string>,
): string[] {
  const steps = Array.isArray(asRecord(jobValue)?.steps)
    ? (asRecord(jobValue)?.steps as unknown[])
    : [];
  let preflightRan = false;
  const gaps: string[] = [];
  steps.forEach((stepValue, index) => {
    const step = asRecord(stepValue);
    if (!step) return;
    const label =
      typeof step.name === 'string' ? `step "${step.name.trim()}"` : `step ${index + 1}`;
    const launched = githubStepLaunch(step, harnesses);
    if (launched && !preflightRan) {
      gaps.push(
        `${location}, ${label} starts ${launched.name} without running the preflight first`,
      );
    }
    if (githubStepRunsPreflight(step, harnesses, preflightScripts)) preflightRan = true;
  });
  return gaps;
}

/** Anything a CI step can start: a harness adapter entry with its launchers. */
export interface Launchable {
  name: string;
  launchers: Harness['launchers'];
}

/** A command line that starts a harness, with the line's tokens and the executable's position. */
export interface LaunchMatch<Entry extends Launchable> {
  harness: Entry;
  tokens: string[];
  index: number;
}

export function githubStepLaunch<Entry extends Launchable>(
  step: Record<string, unknown>,
  harnesses: Entry[],
): Entry | null {
  const action = actionLaunch(step, harnesses);
  if (action) return action;
  if (typeof step.run !== 'string') return null;
  for (const line of step.run.split(/\r?\n/)) {
    const match = launchMatch(line, harnesses);
    if (match) return match.harness;
  }
  return null;
}

/** The harness a step's `uses` action starts, if an adapter names that action. */
export function actionLaunch<Entry extends Launchable>(
  step: Record<string, unknown>,
  harnesses: Entry[],
): Entry | null {
  if (typeof step.uses !== 'string') return null;
  const identity = step.uses.split('@')[0]?.toLowerCase() ?? '';
  return (
    harnesses.find(({ launchers }) =>
      launchers.some(({ actions }) => actions.some((action) => action.toLowerCase() === identity)),
    ) ?? null
  );
}

export function launchMatch<Entry extends Launchable>(
  line: string,
  harnesses: Entry[],
): LaunchMatch<Entry> | null {
  const tokens = line
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/^['"]|['"]$/g, ''));
  for (const harness of harnesses) {
    for (const { executables, arguments: launchArguments } of harness.launchers) {
      const index = tokens.findIndex((token, position) => {
        const executable = token.split('/').pop() ?? token;
        if (!executables.includes(executable)) return false;
        if (launchArguments.length === 0) return true;
        return tokens.slice(position + 1).some((argument) => launchArguments.includes(argument));
      });
      if (index >= 0) return { harness, tokens, index };
    }
  }
  return null;
}

function githubStepRunsPreflight(
  step: Record<string, unknown>,
  harnesses: Harness[],
  preflightScripts: Set<string>,
): boolean {
  if (typeof step.run !== 'string' || step.if !== undefined) return false;
  if (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) return false;
  return step.run.split(/\r?\n/).some((line) =>
    harnesses.some((harness) => {
      const resolution = hookCommandScript(harness, line);
      return 'script' in resolution && preflightScripts.has(resolution.script);
    }),
  );
}

type SessionDisposition = 'confirmed' | 'not-observed' | 'none';

function sessionDisposition(
  wired: WiredPreflight[],
  sessions: HarnessSession[],
  now: Date,
): { disposition: SessionDisposition; session: HarnessSession | null } {
  const active = sessions.filter(({ expires_at: expiresAt }) => new Date(expiresAt) >= now);
  if (active.length === 0) return { disposition: 'none', session: null };
  for (const session of active) {
    if (!session.project_settings_trusted) continue;
    const confirmed = wired.some(
      ({ hook }) =>
        (session.harness === undefined || session.harness === hook.harness.id) &&
        session.effective_hooks.some(
          ({ event, command }) =>
            event === hook.event && normalizedCommand(command) === normalizedCommand(hook.command),
        ),
    );
    if (confirmed) return { disposition: 'confirmed', session };
  }
  return { disposition: 'not-observed', session: active[0] ?? null };
}

function normalizedCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

function wirePreflights(
  hooks: HarnessHook[],
  scripts: Map<string, string>,
): { wired: WiredPreflight[]; notes: string[]; unsupported: string[] } {
  const wired: WiredPreflight[] = [];
  const notes: string[] = [];
  const unsupported: string[] = [];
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
    if (text === undefined) {
      notes.push(`${where}, which is not a tracked file`);
      continue;
    }
    if (!resolution.shell) {
      unsupported.push(`${where}, a script language this check does not analyse`);
      continue;
    }
    const blocking = shellScriptBlocking(hook.harness, contract, text);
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

/** Judges ENV-006's harness side: a blocking preflight on every entry path, confirmed by a session. */
export function evaluateHarnessPreflight(input: HarnessPreflightInput): HarnessPreflightResult {
  const parsed = parseHarnessHooks(input.harnesses, input.hookFiles);
  const problems = [
    ...parsed.problems,
    ...unsupportedHookSyntax(input.harnesses, input.unsupportedFiles),
  ];
  const { wired, notes, unsupported } = wirePreflights(parsed.hooks, input.scripts);
  const references = [
    ...new Set([...input.hookFiles.map(({ path }) => path), ...wired.map(({ script }) => script)]),
  ];
  const explanation = [
    ...problems,
    ...unsupported,
    ...neutralisedHookNotes(parsed.hooks),
    ...notes,
  ];
  if (wired.length === 0) {
    return {
      status: problems.length > 0 || unsupported.length > 0 ? 'unknown' : 'not_met',
      summary: withNotes(
        'No agent-harness hook runs a tracked preflight that can block work before it starts',
        explanation,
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
  return sessionResult(wired, wiredSummary, references, input);
}

function sessionResult(
  wired: WiredPreflight[],
  wiredSummary: string,
  references: string[],
  input: HarnessPreflightInput,
): HarnessPreflightResult {
  const { disposition, session } = sessionDisposition(wired, input.sessions, input.now);
  const boundary =
    'Harness-enforced: counts for session-level outcomes only, never as merge-gate or platform enforcement';
  if (disposition === 'confirmed' && session) {
    return {
      status: 'met',
      summary: `${wiredSummary}; agent-collected session evidence (${session.entry_path}, expires ${session.expires_at}) confirms the hook was trusted and ran. ${boundary}`,
      references,
      enforcement: 'harness-enforced',
      confirmed_by: 'agent-collected',
    };
  }
  if (disposition === 'not-observed') {
    return {
      status: 'not_met',
      summary: `${wiredSummary}, but the agent-collected session evidence shows it was not trusted or did not run`,
      references,
      enforcement: 'harness-enforced',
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
    .slice(0, noteLimit)
    .map(
      ({ hook, script, method }) =>
        `${hook.harness.name} runs ${script} on ${hook.event} (${hook.file}) and blocks on ${method}`,
    );
  return shown.join('; ');
}

export function withNotes(lead: string, notes: string[]): string {
  if (notes.length === 0) return lead;
  const shown = notes.slice(0, noteLimit);
  const more = notes.length > noteLimit ? `; and ${notes.length - noteLimit} more` : '';
  return `${lead}: ${shown.join('; ')}${more}`;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
