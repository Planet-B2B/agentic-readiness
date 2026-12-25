import { looksLikeCredential } from './authority.js';
import { parseSettings } from './containment.js';
import { asRecord } from './records.js';
import type { PackageLauncher, ToolServerFile } from './schema.js';
import { inlineShells, liveCommands, parseShell } from './shell.js';
import { wrappedCommand } from './wrappers.js';

/**
 * Reads tracked tool-server definitions and says which ones start an unpinned package or carry an
 * inline secret. Nothing is started, and a value that looks like a secret is never returned: only
 * the file, the server name and the key that holds it.
 */
export interface ToolServerReport {
  servers: number;
  issues: string[];
  /** Files the scanner could not read as declared. */
  problems: string[];
}

export interface ToolServerSource {
  path: string;
  text: string;
  definition: ToolServerFile;
}

const commandKeys = new Set(['command', 'args', 'cmd']);
/** Settings that hold the name of an environment variable instead of its value. */
const variableNameKeys = new Set(['bearer_token_env_var', 'env_http_headers', 'env_vars']);
const secretWords = new Set([
  'apikey',
  'auth',
  'authorization',
  'credential',
  'credentials',
  'passwd',
  'password',
  'pat',
  'secret',
  'token',
]);
const keyQualifiers = new Set(['access', 'api', 'auth', 'encryption', 'private', 'secret']);
const minSecretLength = 8;
const maxWrappers = 4;

export function inspectToolServers(
  sources: ToolServerSource[],
  launchers: PackageLauncher[],
): ToolServerReport {
  const report: ToolServerReport = { servers: 0, issues: [], problems: [] };
  for (const { path, text, definition } of sources) {
    const settings = parseSettings(text, definition.format);
    if (!settings) {
      report.problems.push(`${path} is not valid ${definition.format.toUpperCase()}`);
      continue;
    }
    const listed = settings[definition.servers_key];
    if (listed === undefined) continue;
    const servers = asRecord(listed);
    if (!servers) {
      report.problems.push(`${path} lists its servers in a form this check does not read`);
      continue;
    }
    for (const [name, value] of Object.entries(servers)) {
      const server = asRecord(value);
      const label = `${path} server "${name}"`;
      report.servers += 1;
      if (!server || !readableCommand(server)) {
        report.problems.push(`${label} is defined in a form this check does not read`);
      }
      if (!server) continue;
      const commands = launchedCommands(commandTokens(server), launchers);
      if (commands === null) report.problems.push(`${label} hides the command it runs`);
      const packages = (commands ?? []).flatMap(
        (command) => unpinnedPackage(command, launchers) ?? [],
      );
      for (const unpinned of new Set(packages)) report.issues.push(`${label} runs ${unpinned}`);
      const secrets = [...inlineSecretKeys(server), ...scriptSecretKeys(commandTokens(server))];
      for (const key of new Set(secrets)) {
        report.issues.push(`${label} carries an inline secret in ${key}`);
      }
    }
  }
  return report;
}

/** Whether the parts of a server that name what it runs have the types a harness accepts. */
function readableCommand(server: Record<string, unknown>): boolean {
  const isText = (value: unknown) => typeof value === 'string';
  const isTextList = (value: unknown) => Array.isArray(value) && value.every(isText);
  return (
    [server.command, server.cmd].every(
      (command) => command === undefined || isText(command) || isTextList(command),
    ) &&
    (server.args === undefined || isTextList(server.args))
  );
}

/** The command line a server starts with, however the harness spells it. */
function commandTokens(server: Record<string, unknown>): string[] {
  const command = server.command ?? server.cmd;
  const parts: unknown[] = Array.isArray(command) ? command : [command];
  const args: unknown[] = Array.isArray(server.args) ? server.args : [];
  const tokens = [...parts, ...args].filter((part): part is string => typeof part === 'string');
  const [first = '', ...rest] = tokens;
  return /\s/.test(first.trim()) && rest.length === 0 ? first.trim().split(/\s+/) : tokens;
}

function unpinnedPackage(command: string[], launchers: PackageLauncher[]): string | null {
  const executable = executableName(command[0] ?? '');
  for (const launcher of launchers) {
    if (launcher.executable !== executable) continue;
    const start = 1 + launcher.subcommands.length;
    const subcommands = command.slice(1, start);
    if (subcommands.join(' ') !== launcher.subcommands.join(' ')) continue;
    const name = [executable, ...launcher.subcommands].join(' ');
    const packages = launchedPackages(command.slice(start), launcher);
    const unpinned = packages.find((spec) => !isPinned(spec, launcher.ecosystem));
    return unpinned === undefined ? null : `an unpinned package through ${name}`;
  }
  return null;
}

/**
 * Looks through wrappers such as `env`, `cmd /c` and `sh -c` to the commands they run, or returns
 * null when it cannot follow one.
 */
function launchedCommands(
  tokens: string[],
  launchers: PackageLauncher[],
  depth = 0,
): string[][] | null {
  const isLauncher = (name: string) => launchers.some(({ executable }) => executable === name);
  const executable = executableName(tokens[0] ?? '');
  if (isLauncher(executable)) return [tokens];
  if (depth === maxWrappers) return null;
  if (executable === 'cmd' && /^\/c$/i.test(tokens[1] ?? '')) {
    return launchedCommands(tokens.slice(2), launchers, depth + 1);
  }
  const flag = tokens.findIndex((token) => /^-[a-z]*c$/.test(token));
  if (inlineShells.test(executable) && flag > 0) {
    const script = parseShell(tokens[flag + 1] ?? '');
    if (!script) return null;
    const commands = liveCommands(script).map(({ words }) =>
      launchedCommands(words, launchers, depth + 1),
    );
    return commands.every((command) => command !== null) ? commands.flat() : null;
  }
  const run = wrappedCommand(tokens, (name) => !isLauncher(name));
  if (run.stopped) return null;
  return run.index === 0
    ? [tokens]
    : launchedCommands(tokens.slice(run.index), launchers, depth + 1);
}

function executableName(token: string): string {
  const name = token.split(/[\\/]/).at(-1) ?? token;
  return name.toLowerCase().replace(/\.(?:cmd|exe)$/, '');
}

/**
 * Packages named by an option, or else the first positional argument, and those that an option adds
 * beside it.
 */
function launchedPackages(tokens: string[], launcher: PackageLauncher): string[] {
  const named: string[] = [];
  const extra: string[] = [];
  let positional: string | null = null;
  for (let index = 0; index < tokens.length && positional === null; index += 1) {
    const token = tokens[index] ?? '';
    const [option, inlineValue] = splitOption(token);
    if (token === '--') {
      positional = tokens[index + 1] ?? null;
    } else if (!token.startsWith('-')) {
      positional = token;
    } else if (launcher.package_options.includes(option)) {
      named.push(inlineValue ?? tokens[index + 1] ?? '');
      if (inlineValue === undefined) index += 1;
    } else if (launcher.extra_package_options.includes(option)) {
      extra.push(...(inlineValue ?? tokens[index + 1] ?? '').split(','));
      if (inlineValue === undefined) index += 1;
    } else if (launcher.options_with_values.includes(option) && inlineValue === undefined) {
      index += 1;
    }
  }
  if (named.length === 0 && positional !== null) named.push(positional);
  return [...named, ...extra];
}

function splitOption(token: string): [string, string | undefined] {
  const equals = token.startsWith('-') ? token.indexOf('=') : -1;
  return equals < 0 ? [token, undefined] : [token.slice(0, equals), token.slice(equals + 1)];
}

/** A pin names one exact published version, digest or commit; local paths need none. */
function isPinned(spec: string, ecosystem: PackageLauncher['ecosystem']): boolean {
  const value = spec.trim();
  if (/^(?:\.{1,2}(?:[\\/]|$)|\/|~|file:)/.test(value)) return true;
  if (/^(?:git\+|github:|https?:|ssh:|git@)/i.test(value)) return /[@#][0-9a-f]{40}\b/i.test(value);
  switch (ecosystem) {
    case 'npm':
      return /^(?:@[^/\s]+\/)?[^@\s]+@v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(value);
    case 'python':
      return /^[\w.-]+(?:\[[\w,.\s-]*\])?(?:===?|@)\s*\d[-+.\w]*$/.test(value);
    case 'container':
      return /@sha256:[0-9a-f]{64}$/i.test(value) || /:v?\d+\.\d+\.\d[\w.-]*$/.test(value);
  }
}

function inlineSecretKeys(server: Record<string, unknown>): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(server)) {
    if (variableNameKeys.has(key)) continue;
    if (commandKeys.has(key)) {
      keys.push(...argumentSecretKeys(key, commandTokens(server)));
    } else if (typeof value === 'string') {
      if (isInlineSecret(key, value) || urlCarriesSecret(value)) keys.push(key);
    } else {
      keys.push(...nestedSecretKeys(key, asRecord(value) ?? {}));
    }
  }
  return keys;
}

/** Secrets in the commands of a script given to `sh -c`, which are one argument of the server. */
function scriptSecretKeys(tokens: string[]): string[] {
  const shell = tokens.findIndex((token) => inlineShells.test(executableName(token)));
  const flag = tokens.findIndex((token, index) => index > shell && /^-[a-z]*c$/.test(token));
  const script = shell < 0 || flag < 0 ? null : parseShell(tokens[flag + 1] ?? '');
  if (!script) return [];
  return liveCommands(script).flatMap(({ assignments, words }) =>
    argumentSecretKeys('args', [...assignments, ...words]),
  );
}

function nestedSecretKeys(key: string, settings: Record<string, unknown>): string[] {
  return Object.entries(settings)
    .filter(
      ([name, entry]) =>
        typeof entry === 'string' && (isInlineSecret(name, entry) || urlCarriesSecret(entry)),
    )
    .map(([name]) => `${key}.${name}`);
}

function argumentSecretKeys(key: string, tokens: string[]): string[] {
  return tokens.flatMap((token, index) => {
    const [option, inlineValue] = splitOption(token);
    if (token.startsWith('-')) {
      const value = inlineValue ?? tokens[index + 1] ?? '';
      const literal = inlineValue !== undefined || !value.startsWith('-');
      return literal && isInlineSecret(option, value) ? [option] : [];
    }
    const assignment = /^([A-Za-z_]\w*)=(.+)$/.exec(token);
    if (assignment && isInlineSecret(assignment[1] ?? '', assignment[2] ?? '')) {
      return [assignment[1] ?? key];
    }
    return urlCarriesSecret(token) || (isLiteral(token) && hasCredentialPrefix(token)) ? [key] : [];
  });
}

/** Long identifiers and paths are common in arguments, so only a known token prefix counts there. */
function hasCredentialPrefix(value: string): boolean {
  return looksLikeCredential(value.slice(0, 20)) && !value.includes('/');
}

function isInlineSecret(key: string, value: string): boolean {
  if (!isLiteral(value)) return false;
  const secret = value.replace(/^(?:basic|bearer|token)\s+/i, '');
  if (secret.length < minSecretLength) return false;
  return namesSecret(key) || hasCredentialPrefix(secret);
}

/** Judges the last word of a key, so `API_TOKEN` counts while `TOKEN_FILE` and `MAX_TOKENS` do not. */
function namesSecret(key: string): boolean {
  const words = key
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter(Boolean);
  const last = words.at(-1) ?? '';
  if (secretWords.has(last)) return true;
  return last === 'key' && keyQualifiers.has(words.at(-2) ?? '');
}

/** Words that only ask for a value, such as `your-api-key`, `changeme` or `replace_with_token`. */
const placeholder =
  /^(?:your|my|insert|replace|change)(?:(?:[-_ ][a-z]+)+|(?:api|auth|here|it|key|me|password|secret|token|this|value|with)+)$/i;

/** A reference or a template marker is resolved outside the file, so it is not an inline value. */
function isLiteral(value: string): boolean {
  const text = value.trim();
  if (text === '') return false;
  if (/\$\{?\w|\{\{|\{(?:env|file|input):|%\w+%|<[^<>]+>|\$\(|op:\/\//i.test(text)) return false;
  return !/^(?:x+|\*+|\.{3})$/i.test(text) && !placeholder.test(text);
}

function urlCarriesSecret(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const password = decodeSafely(url.password);
  if (password.length >= minSecretLength && isLiteral(password)) return true;
  return [...url.searchParams].some(([name, entry]) => isInlineSecret(name, entry));
}

function decodeSafely(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
