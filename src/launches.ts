import type { HarnessLauncher } from './schema.js';
import { parseShell, type ShellCommand, type ShellScript } from './shell.js';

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
  /** The words in front of the executable, and those of the commands that run this one. */
  wrappers: string[];
  /** False when the step's shell syntax could not be read, so the words are only a guess. */
  readable: boolean;
}

/** Commands that print their arguments instead of running them. */
const printers = new Set(['echo', 'printf']);

/** Every agent launch in one CI step. */
export function stepLaunches<Entry extends Launchable>(
  step: Record<string, unknown>,
  harnesses: Entry[],
): AgentLaunch<Entry>[] {
  const action = actionLaunch(step, harnesses);
  if (action) return [{ harness: action, words: null, index: 0, wrappers: [], readable: true }];
  return typeof step.run === 'string' ? commandLaunches(step.run, harnesses) : [];
}

function commandLaunches<Entry extends Launchable>(
  text: string,
  harnesses: Entry[],
): AgentLaunch<Entry>[] {
  const script = parseShell(text);
  return script ? scriptLaunches(script, harnesses, []) : lineLaunches(text, harnesses);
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
    return match ? [{ ...match, words, wrappers: [], readable: false }] : [];
  });
}

function scriptLaunches<Entry extends Launchable>(
  script: ShellScript,
  harnesses: Entry[],
  outer: string[],
): AgentLaunch<Entry>[] {
  return script.commands
    .filter(({ live }) => live)
    .flatMap((command) => {
      const own = ownLaunch(command, harnesses, outer);
      // A substitution runs before the command that uses it, so only `sh -c` strings are wrapped.
      const nested = command.nested.flatMap((inner) =>
        scriptLaunches(inner, harnesses, [...outer, ...command.words]),
      );
      return own ? [own, ...nested] : nested;
    });
}

function ownLaunch<Entry extends Launchable>(
  { words }: ShellCommand,
  harnesses: Entry[],
  outer: string[],
): AgentLaunch<Entry> | null {
  if (printers.has(words[0] ?? '')) return null;
  const match = launchPosition(words, harnesses);
  if (!match) return null;
  return {
    ...match,
    words,
    wrappers: [...outer, ...words.slice(0, match.index)],
    readable: true,
  };
}

function launchPosition<Entry extends Launchable>(
  words: string[],
  harnesses: Entry[],
): { harness: Entry; index: number } | null {
  for (const harness of harnesses) {
    for (const { executables, arguments: launchArguments } of harness.launchers) {
      const index = words.findIndex(
        (word, position) =>
          executables.includes(word.split('/').at(-1) ?? word) &&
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
