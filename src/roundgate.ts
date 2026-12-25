import type { ConditionState } from './conditions.js';
import { failFastAt, leftDirectory } from './githubrun.js';
import {
  expandVariables,
  inlinedCommands,
  inlineShells,
  isDeclaration,
  parseShell,
  plainText,
  printedText,
  printers,
  type ShellCommand,
  type ShellScript,
  variableChanges,
} from './shell.js';
import { baseName, wrappedCommand } from './wrappers.js';

/**
 * Follows a round gate from the command that names the decision to the end of its step, and says how
 * the step leaves things when the round budget is reached: whether it fails and what it writes to
 * its step outputs. It reads scripts and never runs them; what it cannot follow stays unknown.
 */

export interface GateResult {
  outcome: 'success' | 'failure';
  /** Step outputs written on the way, by lower-case name; null for a value that is not fixed. */
  outputs: Map<string, string | null>;
  /** Whether something else may have written step outputs that this check could not read. */
  opaque: boolean;
}

export interface GateStep {
  script: ShellScript;
  failFast: boolean;
  /** Literal environment values of the step, by name. */
  variables: Map<string, string>;
  /** Tracked scripts by repository path, and the path a command word names, if it is one. */
  scripts: Map<string, string>;
  scriptPath: (word: string) => string | null;
  namesDecision: (text: string) => boolean;
}

/** Results this check could not narrow down: the step may stop or go on, with any output. */
export const unreadGate: GateResult[] = [
  { outcome: 'success', outputs: new Map(), opaque: true },
  { outcome: 'failure', outputs: new Map(), opaque: true },
];

const outputFile = /^\$(?:GITHUB_OUTPUT|\{GITHUB_OUTPUT\})$/u;
const shellScript = /\.(?:ba)?sh$/iu;
/** Options of a shell that still runs the script after them; `-n`, for one, only checks it. */
const shellOptions = /^(?:-[aefhlux]*(?:o pipefail)?(?: |$))*$/u;
/** Commands that read or change the files they name and run none of them. */
const fileCommands = new Set([
  '[',
  '[[',
  'cat',
  'chmod',
  'cp',
  'git',
  'grep',
  'head',
  'ls',
  'rm',
  'sha256sum',
  'shellcheck',
  'tail',
  'test',
  'wc',
]);

type Relation = 'runs' | 'maybe' | 'excluded';
type Status = 'success' | 'failure';
type Variables = Map<string, string | null>;

interface PathStatus {
  /** The status so far of the `&&` or `||` list the decision is in, or null after that list. */
  list: Status | null;
  last: Status;
}

/** The ways this step can end once its budget is reached, for every decision it names. */
export function gateResults(step: GateStep): GateResult[] {
  const commands = inlinedCommands(step.script);
  const variables = (): Variables => new Map(step.variables);
  return commands.flatMap((command, position) => {
    const direct = namesDecisionAt(commands, position, variables(), step)
      ? new Walk(commands, position, variables(), step, step.failFast).results('success')
      : [];
    const inside = calledResults(commands, position, step);
    if (!inside) return direct;
    return [
      ...direct,
      ...inside.flatMap((result) =>
        new Walk(commands, position, variables(), step, step.failFast, result).results(
          result.outcome,
        ),
      ),
    ];
  });
}

interface InvokedScript {
  path: string;
  /** The position of the script among the command's words. */
  position: number;
  /** Whether the command surely runs the script, in a shell of its own. */
  certain: boolean;
  /** Whether it starts in another directory, so that the name may stand for another file. */
  elsewhere: boolean;
  failFast: boolean;
}

/** The tracked script that a command runs or may run; naming one in an argument runs nothing. */
function invokedScript({ words }: ShellCommand, step: GateStep): InvokedScript | null {
  const { index: run, elsewhere } = wrappedCommand(words);
  const name = baseName(words[run] ?? '');
  if (printers.has(name) || fileCommands.has(name)) return null;
  const position = words.findIndex((word, index) => index >= run && step.scriptPath(word) !== null);
  const path = step.scriptPath(words[position] ?? '');
  if (path === null) return null;
  const options = words.slice(run + 1, position).join(' ');
  const certain = position === run || (inlineShells.test(name) && shellOptions.test(options));
  return { path, position, certain, elsewhere, failFast: /(?:^| )-[a-z]*e/u.test(options) };
}

function calledResults(
  commands: ShellCommand[],
  position: number,
  step: GateStep,
): GateResult[] | null {
  const command = commands[position];
  const invoked = command ? invokedScript(command, step) : null;
  const text = invoked ? step.scripts.get(invoked.path) : undefined;
  if (!command || !invoked || text === undefined || !step.namesDecision(text)) return null;
  const here = !invoked.elsewhere && !leftDirectory(commands, position);
  const readable = here && invoked.certain && shellScript.test(invoked.path);
  const script = readable ? parseShell(text) : null;
  return script ? scriptResults(script, command, invoked, step) : unreadGate;
}

function scriptResults(
  script: ShellScript,
  call: ShellCommand,
  { position: scriptAt, failFast }: InvokedScript,
  step: GateStep,
): GateResult[] {
  const commands = inlinedCommands(script);
  const variables = new Map<string, string | null>(step.variables);
  call.words.slice(scriptAt + 1).forEach((word, index) => {
    variables.set(String(index + 1), /[$`]/u.test(word) ? null : word);
  });
  return commands.flatMap((_command, position) =>
    namesDecisionAt(commands, position, variables, step)
      ? new Walk(commands, position, new Map(variables), step, failFast).results('success')
      : [],
  );
}

/** Whether a command acts on a decision, rather than testing for one or storing its name. */
function namesDecisionAt(
  commands: ShellCommand[],
  position: number,
  variables: Variables,
  step: GateStep,
): boolean {
  const command = commands[position];
  if (!command || command.words.length === 0 || command.condition) return false;
  if (isDeclaration(command)) return false;
  const known = new Map(variables);
  for (const earlier of commands.slice(0, position)) assign(earlier, known, 'runs');
  const { words, hereDocuments } = command.templates;
  const text = expandVariables([...words, ...hereDocuments].join(' '), known);
  return step.namesDecision(plainText(text));
}

/** One pass over a script's commands along the path that reaches the decision. */
class Walk {
  private readonly outputs = new Map<string, string | null>();
  private opaque = false;
  /** Statuses of exits that may have been taken before the end of the path. */
  private readonly possibleExits = new Set<Status>();

  constructor(
    private readonly commands: ShellCommand[],
    private readonly decision: number,
    private readonly variables: Variables,
    private readonly step: GateStep,
    private readonly failFast: boolean,
    private readonly called?: Pick<GateResult, 'outputs' | 'opaque'>,
  ) {}

  results(status: Status): GateResult[] {
    for (let position = 0; position < this.decision; position += 1) {
      this.apply(position, this.beforeDecision(position));
    }
    this.apply(this.decision, 'runs');
    this.called?.outputs.forEach((value, name) => this.outputs.set(name, value));
    this.opaque ||= this.called?.opaque ?? false;
    const ending = this.afterDecision(status);
    const outcomes = new Set<Status>([...this.possibleExits, ...ending]);
    return [...outcomes].map((outcome) => ({
      outcome,
      outputs: this.outputs,
      opaque: this.opaque,
    }));
  }

  /** What ran before the decision: a branch that ends the script cannot have. */
  private beforeDecision(position: number): Relation {
    const relation = this.relation(position);
    if (relation !== 'maybe') return relation;
    const { blocks } = this.commandAt(position);
    const level = this.divergence(position);
    const branch = blocks[level];
    const ends = this.commands.some(
      (other) =>
        other.words[0] === 'exit' &&
        other.blocks.length === level + 1 &&
        other.blocks[level]?.id === branch?.id,
    );
    return branch && ends ? 'excluded' : 'maybe';
  }

  /** Follows the rest of the script and returns the ways it can end. */
  private afterDecision(status: Status): Status[] {
    const decision = this.commandAt(this.decision);
    const piped = decision.after === '|' || decision.after === '&';
    // A failing test or pipeline part may or may not stop the script, so both ways stay open.
    if (status === 'failure' && (piped || decision.condition)) return ['success', 'failure'];
    const initial = decision.negated ? opposite(status) : status;
    const stops =
      decision.after === ';' &&
      !decision.continued &&
      failFastAt(this.commands, this.decision, this.failFast);
    if (initial === 'failure' && stops) return ['failure'];
    const path: PathStatus = { list: initial, last: initial };
    for (let position = this.decision + 1; position < this.commands.length; position += 1) {
      const ended = this.follow(position, path);
      if (ended) return ended;
    }
    return [path.last];
  }

  /** Takes one command after the decision, and returns the script's status if it ends there. */
  private follow(position: number, path: PathStatus): Status[] | null {
    const command = this.commandAt(position);
    if (command.before !== '&&' && command.before !== '||') path.list = null;
    const relation = this.relationAfter(position, path.list);
    if (relation === 'excluded') return null;
    const exit = exitStatus(command, this.variables);
    if (exit) {
      if (relation === 'runs') return exit;
      exit.forEach((possible) => this.possibleExits.add(possible));
      return null;
    }
    this.apply(position, relation);
    if (relation === 'runs') {
      path.last = 'success';
      if (path.list !== null) path.list = 'success';
    }
    return null;
  }

  private relationAfter(position: number, listStatus: Status | null): Relation {
    const relation = this.relation(position);
    const { before, blocks } = this.commandAt(position);
    if (listStatus === null) return relation;
    // The rest of the decision's own `&&` or `||` list runs by the status so far.
    const wanted = before === '&&' ? 'success' : 'failure';
    if (listStatus !== wanted) return 'excluded';
    const sameBlock = blocks.length === this.commandAt(this.decision).blocks.length;
    return sameBlock ? 'runs' : relation;
  }

  /** Whether a command runs on the path through the decision, judged by the blocks around both. */
  private relation(position: number): Relation {
    const command = this.commandAt(position);
    const level = this.divergence(position);
    const own = command.blocks[level];
    const other = this.commandAt(this.decision).blocks[level];
    if (own && other && own.choice === other.choice) return 'excluded';
    const entered = command.blocks
      .slice(level)
      .every(({ kind }) => kind === 'function' || kind === 'subshell');
    const listed = command.before === '&&' || command.before === '||';
    return entered && !listed ? 'runs' : 'maybe';
  }

  private divergence(position: number): number {
    const target = this.commandAt(this.decision).blocks;
    const { blocks } = this.commandAt(position);
    let level = 0;
    while (blocks[level] && blocks[level]?.id === target[level]?.id) level += 1;
    return level;
  }

  private apply(position: number, relation: Relation): void {
    if (relation === 'excluded') return;
    const command = this.commandAt(position);
    assign(command, this.variables, relation);
    if (this.touchesOutputs(command, position)) this.write(position, relation);
  }

  private touchesOutputs(command: ShellCommand, position: number): boolean {
    if (command.redirects.some(({ target }) => outputFile.test(target))) return true;
    if (command.words[0] === 'tee') return command.words.some((word) => outputFile.test(word));
    // Another script the path runs may write outputs of its own.
    const invoked = invokedScript(command, this.step);
    if (!invoked || command === this.commands[this.decision]) return false;
    if (invoked.elsewhere || leftDirectory(this.commands, position)) return true;
    return this.step.scripts.get(invoked.path)?.includes('GITHUB_OUTPUT') ?? true;
  }

  private write(position: number, relation: Relation): void {
    const command = this.commandAt(position);
    const source = command.words[0] === 'tee' ? this.commands[position - 1] : command;
    const text = source ? printedText({ ...source, ...source.templates }) : null;
    if (text === null) {
      this.opaque = true;
      return;
    }
    for (const line of nonEmptyLines(text)) {
      const output = expandVariables(line, this.variables);
      const split = output.indexOf('=');
      const name = output.slice(0, split).trim().toLowerCase();
      if (split < 1 || !/^[\w-]+$/u.test(name)) {
        this.opaque = true;
        continue;
      }
      const value = output.slice(split + 1);
      const fixed = /[$`]/u.test(value) ? null : plainText(value);
      const certain = relation === 'runs' && this.possibleExits.size === 0;
      this.outputs.set(name, certain || this.outputs.get(name) === fixed ? fixed : null);
    }
  }

  private commandAt(position: number): ShellCommand {
    const command = this.commands[position];
    if (!command) throw new RangeError(`No command at position ${position}`);
    return command;
  }
}

function opposite(status: Status): Status {
  return status === 'success' ? 'failure' : 'success';
}

/** The statuses an `exit` can end the script with, or null when the command does not end it. */
function exitStatus(command: ShellCommand, variables: Variables): Status[] | null {
  const [name, argument = ''] = command.words;
  const inSubshell = command.blocks.some(({ kind }) => kind === 'subshell');
  if (!['exit', 'return', 'exec'].includes(name ?? '') || inSubshell) return null;
  // `exec` with nothing but redirections changes this shell's files and goes on.
  if (name === 'exec' && command.words.length === 1) return null;
  // Leaving a function with a status, or handing over to another program, is not followed.
  if (name === 'return') return argument === '' || argument === '0' ? null : ['success', 'failure'];
  const text = expandVariables(argument, variables);
  if (name === 'exec' || !/^\d+$/u.test(text)) return ['success', 'failure'];
  return [Number(text) === 0 ? 'success' : 'failure'];
}

function assign(command: ShellCommand, variables: Variables, relation: Relation): void {
  const isolated = command.blocks.some(({ kind }) => kind === 'subshell');
  if (relation === 'excluded' || isolated) return;
  for (const { name, value, append } of variableChanges(command)) {
    const text = value === null || append ? null : expandVariables(value, variables);
    const fixed = relation === 'runs' && text !== null && !/[$`]/u.test(text);
    variables.set(name, fixed ? text : null);
  }
}

function nonEmptyLines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim() !== '');
}

/** The run state a gate step leaves for the conditions of what follows it. */
export function gateState(
  { outcome, outputs, opaque }: GateResult,
  reference: string | null,
  mapped: (path: string) => string | null,
): ConditionState {
  return {
    outcome,
    value: (path) => {
      if (reference === null || !path.startsWith(`${reference}.`)) return undefined;
      const property = path.slice(reference.length + 1);
      if (['outcome', 'conclusion', 'result'].includes(property)) return outcome;
      const name = /^outputs\.([\w-]+)$/u.exec(property)?.[1];
      const output = name === undefined ? null : mapped(name);
      if (output === null || opaque) return undefined;
      return outputs.has(output) ? (outputs.get(output) ?? undefined) : '';
    },
  };
}
