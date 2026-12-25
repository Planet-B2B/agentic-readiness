import type { HarnessLauncher } from './schema.js';
import {
  inlineShells,
  parseShell,
  printers,
  type ShellCommand,
  type ShellScript,
} from './shell.js';
import { baseName, shorterLimit, wrappedCommand } from './wrappers.js';

/** Finds the commands and CI actions that start an agent harness without a person watching. */

/** Anything a CI step can start: a harness adapter entry with its launchers. */
export interface Launchable {
  name: string;
  launchers: HarnessLauncher[];
}

export interface AgentLaunch<Entry extends Launchable> {
  harness: Entry;
  /** The launch command's words with quoting resolved, or null when an action starts the agent. */
  words: string[] | null;
  /** The position of the harness executable in `words`. */
  index: number;
  /** The minutes after which a `timeout` around the launch ends it, or null without a fixed limit. */
  timeLimit: number | null;
  /** False when the words are only a guess, or may be data for a command this check does not know. */
  readable: boolean;
  /** The text of the step's own command that runs the launch, or null when that is not known. */
  command: string | null;
}

/** Every agent launch in one CI step. */
export function stepLaunches<Entry extends Launchable>(
  step: Record<string, unknown>,
  harnesses: Entry[],
): AgentLaunch<Entry>[] {
  const action = actionLaunch(step, harnesses);
  if (action) {
    return [
      { harness: action, words: null, index: 0, timeLimit: null, readable: true, command: null },
    ];
  }
  return typeof step.run === 'string' ? commandLaunches(step.run, harnesses) : [];
}

function commandLaunches<Entry extends Launchable>(
  text: string,
  harnesses: Entry[],
): AgentLaunch<Entry>[] {
  const script = parseShell(text);
  return script ? scriptLaunches(script, harnesses, null) : lineLaunches(text, harnesses);
}

/** Launches found line by line, for text whose structure is not read: better one too many. */
export function lineLaunches<Entry extends Launchable>(
  text: string,
  harnesses: Entry[],
): AgentLaunch<Entry>[] {
  return joinedLines(text).flatMap((line) => {
    const words = line
      .trim()
      .split(/\s+/u)
      .map((token) => token.replace(/^['"]|['"]$/gu, ''));
    const match = launchPosition(words, harnesses);
    return match ? [{ ...match, words, timeLimit: null, readable: false, command: null }] : [];
  });
}

function scriptLaunches<Entry extends Launchable>(
  script: ShellScript,
  harnesses: Entry[],
  timeLimit: number | null,
): AgentLaunch<Entry>[] {
  return script.commands
    .filter(({ live }) => live)
    .flatMap((command) => {
      const run = wrappedCommand(command.words);
      const inside = shorterLimit(timeLimit, run.timeLimit);
      const own = ownLaunch(command, run.index, harnesses, inside);
      const nested = command.nested.flatMap((inner) => {
        // A substitution runs before the command that uses it, so only `sh -c` strings are wrapped.
        const limited = inner.substitution ? timeLimit : inside;
        const known = inner.substitution === true || runsInlineScript(command.words[run.index]);
        return scriptLaunches(inner, harnesses, limited).map((launch) => ({
          ...launch,
          readable: launch.readable && known,
          command: passesFailureOn(command, inner, launch.command) ? command.text : null,
        }));
      });
      return own ? [own, ...nested] : nested;
    });
}

/** Whether a command fails when the launch in its nested script does. */
function passesFailureOn(
  command: ShellCommand,
  inner: ShellScript,
  launch: string | null,
): boolean {
  // The status of a substitution is lost unless the command only assigns its output.
  if (inner.substitution && command.words.length > 0) return false;
  const last = inner.commands.at(-1);
  return last !== undefined && last.text === launch && !last.negated && last.blocks.length === 0;
}

/** A launch in a command's own words, where `run` is the position of the command that runs. */
function ownLaunch<Entry extends Launchable>(
  { words, text }: ShellCommand,
  run: number,
  harnesses: Entry[],
  timeLimit: number | null,
): AgentLaunch<Entry> | null {
  if (printers.has(baseName(words[run] ?? ''))) return null;
  const match = launchPosition(words, harnesses);
  if (!match) return null;
  return { ...match, words, timeLimit, readable: match.index === run, command: text };
}

function runsInlineScript(word = ''): boolean {
  return word === 'eval' || inlineShells.test(baseName(word));
}

function launchPosition<Entry extends Launchable>(
  words: string[],
  harnesses: Entry[],
): { harness: Entry; index: number } | null {
  for (const harness of harnesses) {
    for (const { executables, arguments: launchArguments } of harness.launchers) {
      const index = words.findIndex(
        (word, position) =>
          executables.includes(baseName(word).replace(/@[^@]*$/u, '')) &&
          (launchArguments.length === 0 ||
            optionWords(words, position + 1).some((option) => launchArguments.includes(option))),
      );
      if (index >= 0) return { harness, index };
    }
  }
  return null;
}

/** The words a command can read as options: those before a `--` that ends them. */
export function optionWords(words: string[], from: number): string[] {
  const rest = words.slice(from);
  const end = rest.indexOf('--');
  return end < 0 ? rest : rest.slice(0, end);
}

/** The harness a step's `uses` action starts, if an adapter names that action. */
function actionLaunch<Entry extends Launchable>(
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

/** Lines with backslash continuations joined, so an argument on a later line still counts. */
function joinedLines(text: string): string[] {
  return text.replace(/\\\r?\n/gu, ' ').split(/\r?\n/u);
}
