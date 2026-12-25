import { asRecord } from './records.js';
import type { HarnessBlockingEvent } from './schema.js';
import {
  expandVariables,
  listStart,
  outputTarget,
  plainText,
  printedText,
  runsUnconditionally,
  type ShellCommand,
  variableChanges,
} from './shell.js';

/**
 * Reads whether a shell script prints a structured decision that a harness blocks on. The scanner
 * works out what the script prints from its text and never runs it.
 */

type JsonDecision = HarnessBlockingEvent['json_decisions'][number];
export type DecisionOutput = 'printed' | 'unclear' | 'absent';

/** Commands that print nothing when they work. */
export const silentCommands = new Set([
  '',
  ':',
  '[',
  '[[',
  'cd',
  'declare',
  'exit',
  'export',
  'false',
  'local',
  'readonly',
  'set',
  'test',
  'true',
]);

/** More commands that print nothing on standard output, at least in the way scripts use them. */
const quietCommands = new Set([
  ...silentCommands,
  'break',
  'chmod',
  'continue',
  'cp',
  'kill',
  'let',
  'ln',
  'mapfile',
  'mkdir',
  'mv',
  'read',
  'readarray',
  'return',
  'rm',
  'rmdir',
  'shift',
  'shopt',
  'sleep',
  'touch',
  'trap',
  'typeset',
  'umask',
  'unset',
  'wait',
]);

/** A value the scanner could not work out, because the script computes it. */
const computed = /[$`]/u;
const variableReference = /\$(?:\{(\w+)\}|(\w+))/gu;
/** How many combinations of possible variable values are tried for one command. */
const maxCombinations = 16;

/** Whether a command the script can reach prints the decision to the harness on standard output. */
export function decisionOutput(
  commands: ShellCommand[],
  decision: JsonDecision,
  event: string,
): DecisionOutput {
  const outputs = commands.map((command, position): DecisionOutput => {
    const target = outputTarget(command);
    if (silentCommands.has(command.words[0] ?? '') || !['stdout', 'pipe'].includes(target)) {
      return 'absent';
    }
    const results = new Set(
      expandedCommands(commands, position).map((expanded) =>
        printedDecision(expanded, decision, event),
      ),
    );
    if (results.size === 1 && results.has('absent')) return 'absent';
    const certain = results.size === 1 && results.has('printed') && target === 'stdout';
    return certain && !printsMore(commands, position) ? 'printed' : 'unclear';
  });
  if (outputs.includes('printed')) return 'printed';
  return outputs.includes('unclear') ? 'unclear' : 'absent';
}

/**
 * Whether another command that surely runs may print around what this command prints, so that the
 * output may be no JSON object. A command whose output the scanner cannot tell counts as printing.
 */
function printsMore(commands: ShellCommand[], position: number): boolean {
  const { blocks } = commands[position] ?? { blocks: [] };
  return commands.some((other, index) => {
    if (outputTarget(other) !== 'stdout' || printsNothing(other)) return false;
    if (index < position) return relation(commands, index, position) === 'certain';
    const sameBlock =
      other.blocks.length === blocks.length &&
      other.blocks.every(({ id }, level) => id === blocks[level]?.id);
    return index > position && sameBlock && runsUnconditionally(other);
  });
}

function printsNothing(command: ShellCommand): boolean {
  const [name = '', ...rest] = command.words;
  // A whole `[[ ... ]]` or `(( ... ))` test is one word.
  if (quietCommands.has(name) || name.startsWith('[[') || name.startsWith('((')) return true;
  if (/^(?:[efz]?grep|rg)$/u.test(name) && rest.some((word) => /^-\w*q|^--quiet$/u.test(word))) {
    return true;
  }
  if (name === 'git' && rest.includes('--quiet')) return true;
  return printedText(command)?.trim() === '';
}

function printedDecision(
  command: ShellCommand,
  { path, value, event_path: eventPath }: JsonDecision,
  event: string,
): DecisionOutput {
  const text = printedText(command);
  const said = text ?? [...command.words, ...command.hereDocuments].join(' ');
  const field = path.split('.').at(-1) ?? path;
  const mention = String.raw`\b${field}\\?"?\s*:\s*\\?"?(?:${value}\b|[^",}]*[$\x60])`;
  if (!new RegExp(mention, 'u').test(said)) return 'absent';
  const object = parsedObject(command.words[0] === 'jq' ? jqObject(command.words) : text);
  if (!object) return 'unclear';
  const checks = [matches(object, path, value)];
  if (eventPath !== undefined) checks.push(matches(object, eventPath, event));
  if (checks.includes('absent')) return 'absent';
  return checks.includes('unclear') ? 'unclear' : 'printed';
}

function matches(object: Record<string, unknown>, path: string, wanted: string): DecisionOutput {
  let value: unknown = object;
  for (const key of path.split('.')) {
    const record = asRecord(value);
    value = record && Object.hasOwn(record, key) ? record[key] : undefined;
  }
  if (value === wanted) return 'printed';
  return typeof value === 'string' && computed.test(value) ? 'unclear' : 'absent';
}

function parsedObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// jq

/** Options of `jq` that change only how it prints, and those that take values. */
const jqFlags = /^(?:-[acnrjS]+|--(?:ascii|compact|raw)-output|--null-input|--sort-keys|--tab)$/u;
const jqValueOptions = new Map([
  ['--arg', 2],
  ['--argjson', 2],
  ['--indent', 1],
  ['--rawfile', 2],
  ['--slurpfile', 2],
]);

/**
 * The JSON of a `jq` program that only writes an object out, with its `--arg` values filled in.
 * Any other program gives text that is not JSON, or null when the program reads input.
 */
function jqObject(words: string[]): string | null {
  const variables = new Map<string, string>();
  let withoutInput = false;
  let position = 1;
  while (words[position]?.startsWith('-')) {
    const option = words[position] ?? '';
    const values = jqValueOptions.get(option);
    if (values === undefined && !jqFlags.test(option)) return null;
    withoutInput ||= option === '--null-input' || /^-\w*n/u.test(option);
    if (option === '--arg') variables.set(words[position + 1] ?? '', words[position + 2] ?? '');
    position += 1 + (values ?? 0);
  }
  if (!withoutInput) return null;
  const token = /"(?:[^"\\]|\\[\s\S])*"|\$(\w+)|([A-Za-z_]\w*)(?=\s*:)/gu;
  return (words[position] ?? '').replace(token, (part, variable?: string, key?: string) => {
    if (key !== undefined) return JSON.stringify(key);
    if (variable === undefined) return part;
    const value = variables.get(variable);
    return value === undefined ? part : JSON.stringify(value);
  });
}

// ---------------------------------------------------------------------------------------------
// Variables

/** A command with every combination of the values its variables may hold when it runs. */
function expandedCommands(commands: ShellCommand[], position: number): ShellCommand[] {
  const command = commands[position];
  if (!command) return [];
  const values = valuesBefore(commands, position);
  const { words, hereDocuments } = command.templates;
  return combinations([...words, ...hereDocuments].join('\n'), values).map((known) => ({
    ...command,
    words: words.map((word) => plainText(expandVariables(word, known))),
    hereDocuments: hereDocuments.map((body) => plainText(expandVariables(body, known))),
  }));
}

/** The values each variable may hold when the script reaches a command. */
function valuesBefore(commands: ShellCommand[], position: number): Map<string, string[]> {
  const values = new Map<string, string[]>();
  commands.slice(0, position).forEach((command, index) => {
    const relationToOutput = relation(commands, index, position);
    if (relationToOutput === 'none') return;
    for (const { name, value, append } of variableChanges(command)) {
      const before = values.get(name) ?? [''];
      const own = value ?? `$${name}`;
      const added = combinations(own, values).map((known) => expandVariables(own, known));
      const after = append ? before.flatMap((start) => added.map((end) => start + end)) : added;
      const possible = new Set(relationToOutput === 'certain' ? after : [...before, ...after]);
      values.set(name, limited([...possible], `$${name}`));
    }
  });
  return values;
}

function combinations(text: string, values: Map<string, string[]>): Map<string, string>[] {
  const names = [...text.matchAll(variableReference)].map(
    ([, braced, plain]) => braced ?? plain ?? '',
  );
  let known = [new Map<string, string>()];
  for (const name of new Set(names)) {
    const possible = values.get(name);
    if (!possible) continue;
    const next = known.flatMap((earlier) =>
      possible.map((value) => new Map([...earlier, [name, value] as const])),
    );
    known = limited(next, new Map<string, string>());
  }
  return known;
}

/** Keeps the first entries of a long list, and one that stands for the rest. */
function limited<Entry>(entries: Entry[], rest: Entry): Entry[] {
  return entries.length > maxCombinations ? [...entries.slice(0, maxCombinations), rest] : entries;
}

/** Whether a command has run in the script's own process when a later one is reached. */
function relation(
  commands: ShellCommand[],
  position: number,
  later: number,
): 'certain' | 'possible' | 'none' {
  const command = commands[position];
  const target = commands[later]?.blocks ?? [];
  if (!command) return 'none';
  const { blocks } = command;
  let level = 0;
  while (blocks[level] && blocks[level]?.id === target[level]?.id) level += 1;
  const apart = blocks.slice(level);
  // Another branch of the same `if` or `case`, or a process of its own.
  if (apart[0] && apart[0].choice === target[level]?.choice) return 'none';
  if (apart.some(({ kind }) => kind === 'subshell')) return 'none';
  const inList =
    listStart(commands, later) <= position &&
    commands.slice(position, later).every(({ after }) => after === '&&');
  const runs = runsUnconditionally(command) || inList;
  return runs && apart.every(({ kind }) => kind === 'function') ? 'certain' : 'possible';
}
