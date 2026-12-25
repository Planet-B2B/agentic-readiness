/**
 * Reads the structure of a POSIX or Bash script without running it: which simple commands it
 * contains, with quoting resolved, and whether each one can be reached. It exists so that comments,
 * quoted text, uncalled functions and dead branches never count as something a script does. Syntax
 * it does not follow makes the whole script unread (`null`), so callers fail closed.
 */

import { baseName, wrappedCommand } from './wrappers.js';

export type ShellConnector = '' | ';' | '&&' | '||' | '|' | '&';

export interface ShellRedirect {
  operator: string;
  target: string;
}

export interface ShellBlock {
  id: number;
  kind: 'branch' | 'loop' | 'subshell' | 'function';
  /** Shared by the alternative branches of one `if` or `case`, of which at most one runs. */
  choice: number;
  /** The function's name when `kind` is `function`. */
  name: string | null;
  /** Never entered, such as the body of `if false`. */
  dead: boolean;
  /** What a process of its own goes on to: the next command's input, or nothing that waits for it. */
  followedBy?: '|' | '&';
}

export interface ShellCommand {
  /** Words with quotes removed. References such as `$NAME` stay as written. */
  words: string[];
  /** `NAME=value` words in front of the command. */
  assignments: string[];
  /** The source text without comments, followed by any here-document it reads. */
  text: string;
  line: number;
  before: ShellConnector;
  after: ShellConnector;
  negated: boolean;
  /** Part of what an `if`, `while` or `until` tests, so its failure stops nothing. */
  condition: boolean;
  /** In a compound command that `&&`, `||`, `|` or `!` applies to, so its failure stops nothing. */
  continued: boolean;
  /** In the order they apply, starting with those of the enclosing compound commands. */
  redirects: ShellRedirect[];
  hereDocuments: string[];
  /** The same texts with a mark for each `$` and backtick that quoting makes literal. */
  templates: { words: string[]; assignments: string[]; hereDocuments: string[] };
  /** Enclosing blocks, outermost first. */
  blocks: ShellBlock[];
  /** Scripts in command substitutions, and strings given to `sh -c` or `eval`. */
  nested: ShellScript[];
  /** Whether running the script can reach this command. */
  live: boolean;
}

export interface ShellScript {
  commands: ShellCommand[];
  /** A command substitution, which runs before the command that uses its output. */
  substitution?: boolean;
}

type LexToken =
  | {
      type: 'word';
      value: string;
      start: number;
      end: number;
      quoted: boolean;
      substitutions: string[];
    }
  | { type: 'operator'; value: string; start: number; end: number }
  | { type: 'redirect'; redirect: ShellRedirect; body: string | null; start: number; end: number };

type WordToken = Extract<LexToken, { type: 'word' }>;
type RedirectToken = Extract<LexToken, { type: 'redirect' }>;

class UnsupportedShell extends Error {}

/** Commands that print their arguments instead of running them. */
export const printers = new Set(['echo', 'printf']);
/** Commands that run the string after `-c` as a script. */
export const inlineShells = /^(?:(?:ba|da|z|k)?sh|su|runuser|script|flock)$/u;

/** Stand in for a `$` and a backtick that quotes or a backslash keep the shell from expanding. */
const literalMarks: Record<string, string> = { $: '\u{E000}', '`': '\u{E001}' };

function markLiterals(text: string): string {
  return text.replace(/[$`]/gu, (character) => literalMarks[character] ?? character);
}

/** Turns the marks of literal characters back into the characters. */
export function plainText(template: string): string {
  return template.replaceAll('\u{E000}', '$').replaceAll('\u{E001}', '`');
}

const maxNestedScripts = 8;
/** Far more levels than a script has in practice, and far from exhausting the stack. */
const maxNestedBlocks = 100;
const assignmentPattern = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/u;
const operators = ['&&', '||', ';;&', ';;', ';&', '|&', ';', '&', '|', '(', ')', '\n'];
const redirectPattern = /(?:\d+|\{\w+\})?(?:<<<|<<-?|<>|<&|>>|>\||>&|<|>)|&>>?/uy;

export function parseShell(text: string, depth = 0): ShellScript | null {
  if (depth > maxNestedScripts) return null;
  try {
    const source = text.replaceAll('\r\n', '\n');
    const commands = new StructureReader(source, new Lexer(source).tokens(), depth).commands();
    markUnreachable(commands);
    return commands.some((command) => replacesStatus(command, commands, depth))
      ? null
      : { commands };
  } catch (error) {
    if (error instanceof UnsupportedShell) return null;
    throw error;
  }
}

/** Every command the script can reach, including the ones inside substitutions and `sh -c`. */
export function liveCommands(script: ShellScript): ShellCommand[] {
  return script.commands
    .filter(({ live }) => live)
    .flatMap((command) => [command, ...command.nested.flatMap(liveCommands)]);
}

/** Whether a command runs every time its block runs, in the script's own process. */
export function runsUnconditionally(command: ShellCommand): boolean {
  return (
    command.before !== '&&' &&
    command.before !== '||' &&
    command.before !== '|' &&
    command.after !== '|' &&
    command.after !== '&'
  );
}

function continuesList(connector: ShellConnector): boolean {
  return connector === '&&' || connector === '||' || connector === '|';
}

/** The first command of the `&&` and `||` list that the command at this position belongs to. */
export function listStart(commands: ShellCommand[], position: number): number {
  let start = position;
  while (start > 0 && ['&&', '||'].includes(commands[start]?.before ?? '')) start -= 1;
  return start;
}

const declarations = new Set(['declare', 'export', 'local', 'readonly', 'typeset']);

export function isDeclaration({ words }: ShellCommand): boolean {
  return declarations.has(words[0] ?? '');
}

export interface VariableChange {
  name: string;
  /** Null when the script does not spell the value out. */
  value: string | null;
  append: boolean;
}

/** The variables a command sets for the commands after it, with their values as templates. */
export function variableChanges(command: ShellCommand): VariableChange[] {
  const { words, assignments } = command.templates;
  const [name = '', ...rest] = words;
  const filled = name === 'printf' && rest[0] === '-v' ? rest.slice(1, 2) : rest;
  if (['mapfile', 'read', 'readarray', 'unset'].includes(name) || filled !== rest) {
    return filled
      .filter((word) => /^\w+$/u.test(word))
      .map((variable) => ({ name: variable, value: null, append: false }));
  }
  // Assignments in front of a command hold for that command only.
  const declared = isDeclaration(command) ? rest : [];
  return (words.length === 0 ? assignments : declared).flatMap((assignment) => {
    const [, variable, append, value = ''] = /^(\w+)(\+?)=([\s\S]*)$/u.exec(assignment) ?? [];
    return variable === undefined ? [] : [{ name: variable, value, append: append !== '' }];
  });
}

/**
 * Replaces references to variables with a known value; the others stay as written. In a template,
 * the marked literal characters are no references.
 */
export function expandVariables(
  text: string,
  variables: ReadonlyMap<string, string | null>,
): string {
  return text.replace(/\$(?:\{(\w+)\}|(\w+))/gu, (reference, braced?: string, plain?: string) => {
    return variables.get(braced ?? plain ?? '') ?? reference;
  });
}

/** Where a command's standard output goes once its redirections apply. */
export function outputTarget({ redirects, after, blocks }: ShellCommand): string {
  const piped = after === '|' || blocks.some(({ followedBy }) => followedBy === '|');
  let output = piped ? 'pipe' : 'stdout';
  let errors = 'stderr';
  // A number names a descriptor only after `>&`; `> 1` writes to a file with that name.
  const destination = (operator: string, target: string): string => {
    const descriptor = operator.endsWith('>&') ? target : null;
    if (descriptor === '1' || target === '/dev/stdout') return output;
    return descriptor === '2' || target === '/dev/stderr' ? errors : `file ${target}`;
  };
  for (const { operator, target } of redirects) {
    if (operator.startsWith('&>')) {
      output = destination(operator, target);
      errors = output;
    } else if (/^1?>/u.test(operator)) {
      output = destination(operator, target);
    } else if (operator.startsWith('2>')) {
      errors = destination(operator, target);
    }
  }
  return output;
}

/**
 * The text a command prints, with references such as `$NAME` as written, or null when it does not
 * come from the command's own words.
 */
export function printedText({ words, hereDocuments }: ShellCommand): string | null {
  const [name, ...rest] = words;
  if (name === 'cat' && rest.every((word) => word === '-')) return hereDocuments.at(-1) ?? null;
  if (name === 'echo') {
    const from = rest.findIndex((word) => !/^-[neE]+$/u.test(word));
    if (from < 0) return '';
    const text = rest.slice(from).join(' ');
    // The escapes that `-e` switches on are not worked out here.
    return rest.slice(0, from).some((word) => word.includes('e')) && text.includes('\\')
      ? null
      : text;
  }
  if (name !== 'printf') return null;
  const [format = '', ...values] = rest[0] === '--' ? rest.slice(1) : rest;
  return format.startsWith('-') ? null : formattedText(format, values);
}

/**
 * What `printf` makes of plain `%s` and `%b`; it repeats the format while values are left. Null for
 * other conversions, and for the escapes that `%b` reads in its values.
 */
function formattedText(format: string, values: string[]): string | null {
  const conversions: string[] = format.match(/%./gu) ?? [];
  if (conversions.some((conversion) => !['%%', '%s', '%b'].includes(conversion))) return null;
  if (conversions.includes('%b') && values.some((value) => value.includes('\\'))) return null;
  const perPass = conversions.filter((conversion) => conversion !== '%%').length;
  const passes = perPass === 0 ? 1 : Math.max(1, Math.ceil(values.length / perPass));
  const text = format.replace(/\\([\\"nt])/gu, (_match, escaped: string) => {
    return { n: '\n', t: '\t' }[escaped] ?? escaped;
  });
  let next = 0;
  return text.repeat(passes).replace(/%./gu, (conversion) => {
    if (conversion === '%%') return '%';
    next += 1;
    return values[next - 1] ?? '';
  });
}

/** Splits an argument string into words the way a shell quotes them; null when a quote is open. */
export function quotedWords(text: string): string[] | null {
  const words = text.match(/(?:[^\s'"\\]|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|['"])+/gu) ?? [];
  const plain = words.map((word) =>
    word.replace(
      /\\([\s\S])|'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"/gu,
      (_match, escaped?: string, single?: string, double?: string) =>
        escaped ?? single ?? (double ?? '').replace(/\\(["\\$`])/gu, '$1'),
    ),
  );
  const open = words.some((word) =>
    /['"]/u.test(word.replace(/\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"/gu, '')),
  );
  return open ? null : plain;
}

// ---------------------------------------------------------------------------------------------
// Words, operators and redirections

class Lexer {
  private index = 0;
  private nesting = 0;
  private readonly found: LexToken[] = [];
  private readonly pendingBodies: Array<{
    token: RedirectToken;
    delimiter: string;
    quoted: boolean;
  }> = [];

  constructor(private readonly text: string) {}

  tokens(): LexToken[] {
    while (this.index < this.text.length) this.next();
    if (this.pendingBodies.length > 0) throw new UnsupportedShell();
    return this.found;
  }

  private next(): void {
    const character = this.text[this.index] ?? '';
    if (/[^\S\n]/u.test(character)) {
      this.index += 1;
    } else if (character === '\\' && this.text[this.index + 1] === '\n') {
      this.index += 2;
    } else if (character === '#') {
      const end = this.text.indexOf('\n', this.index);
      this.index = end < 0 ? this.text.length : end;
    } else if (this.redirect() || this.arithmetic() || this.operator()) {
      return;
    } else {
      const word = this.word();
      if (word.value === '[[' && !word.quoted) this.finishTest(word);
      this.found.push(word);
    }
  }

  private redirect(): boolean {
    redirectPattern.lastIndex = this.index;
    const match = redirectPattern.exec(this.text);
    if (!match) return false;
    const following = this.text[redirectPattern.lastIndex] ?? '';
    if (following === '(' && /[<>]$/u.test(match[0])) return false;
    const start = this.index;
    this.index = redirectPattern.lastIndex;
    while (/[ \t]/u.test(this.text[this.index] ?? '')) this.index += 1;
    const target = this.word();
    if (target.value === '' && !target.quoted) throw new UnsupportedShell();
    const token: RedirectToken = {
      type: 'redirect',
      redirect: { operator: match[0], target: plainText(target.value) },
      body: match[0].endsWith('<<<') ? target.value : null,
      start,
      end: this.index,
    };
    if (/<<-?$/u.test(match[0]) && !match[0].endsWith('<<<')) {
      const { value, quoted } = target;
      this.pendingBodies.push({ token, delimiter: plainText(value), quoted });
    }
    this.found.push(token);
    return true;
  }

  /** `(( ... ))` is one command whose text is an expression, not a nested subshell. */
  private arithmetic(): boolean {
    if (!this.text.startsWith('((', this.index)) return false;
    const end = this.text.indexOf('))', this.index);
    if (end < 0) throw new UnsupportedShell();
    const start = this.index;
    this.index = end + 2;
    const value = this.text.slice(start, this.index);
    this.found.push({
      type: 'word',
      value,
      start,
      end: this.index,
      quoted: true,
      substitutions: [],
    });
    return true;
  }

  private operator(): boolean {
    const value = operators.find((candidate) => this.text.startsWith(candidate, this.index));
    if (value === undefined) return false;
    const start = this.index;
    this.index += value.length;
    this.found.push({ type: 'operator', value, start, end: this.index });
    if (value === '\n') this.readBodies();
    return true;
  }

  private readBodies(): void {
    for (const { token, delimiter, quoted } of this.pendingBodies.splice(0)) {
      const lines: string[] = [];
      for (;;) {
        if (this.index >= this.text.length) throw new UnsupportedShell();
        const newline = this.text.indexOf('\n', this.index);
        const end = newline < 0 ? this.text.length : newline;
        const line = this.text.slice(this.index, end);
        this.index = Math.min(end + 1, this.text.length);
        const stripped = token.redirect.operator.endsWith('-') ? line.replace(/^\t+/u, '') : line;
        if (stripped === delimiter) break;
        lines.push(stripped);
      }
      const body = lines.join('\n');
      // A quoted delimiter switches every expansion off; otherwise a backslash does so for one.
      token.body = quoted
        ? markLiterals(body)
        : body.replace(/\\([$`])/gu, (_match, escaped: string) => markLiterals(escaped));
    }
  }

  private finishTest(word: WordToken): void {
    const end = /\s\]\](?=[\s;&|)]|$)/u.exec(this.text.slice(this.index));
    if (!end) throw new UnsupportedShell();
    this.index += end.index + end[0].length;
    word.value = this.text.slice(word.start, this.index);
    word.end = this.index;
    word.quoted = true;
  }

  private word(): WordToken {
    const start = this.index;
    const word: WordToken = {
      type: 'word',
      value: '',
      start,
      end: start,
      quoted: false,
      substitutions: [],
    };
    while (this.index < this.text.length) {
      const character = this.text[this.index] ?? '';
      if (/[\s;&|()]/u.test(character)) break;
      if ((character === '<' || character === '>') && this.text[this.index + 1] !== '(') break;
      this.wordPart(word, character);
    }
    word.end = this.index;
    return word;
  }

  private wordPart(word: WordToken, character: string): void {
    if (character === "'") {
      word.value += markLiterals(this.until("'", this.index + 1));
      word.quoted = true;
    } else if (character === '"') {
      this.index += 1;
      word.quoted = true;
      this.doubleQuoted(word);
    } else if (character === '\\') {
      const escaped = this.text[this.index + 1] ?? '';
      if (escaped !== '\n') word.value += markLiterals(escaped);
      word.quoted = true;
      this.index += 2;
    } else if (character === '$' && this.text[this.index + 1] === "'") {
      word.value += markLiterals(this.ansiString());
      word.quoted = true;
    } else if (character === '<' || character === '>') {
      word.value += character;
      this.index += 1;
      this.substitution(word);
    } else {
      this.expansionOrCharacter(word, character);
    }
  }

  private doubleQuoted(word: WordToken): void {
    for (;;) {
      const character = this.text[this.index];
      if (character === undefined) throw new UnsupportedShell();
      if (character === '"') {
        this.index += 1;
        return;
      }
      if (character === '\\') {
        const escaped = this.text[this.index + 1] ?? '';
        const special = /["\\$`]/u.test(escaped);
        if (escaped !== '\n') word.value += special ? markLiterals(escaped) : `\\${escaped}`;
        this.index += 2;
      } else {
        this.expansionOrCharacter(word, character);
      }
    }
  }

  private expansionOrCharacter(word: WordToken, character: string): void {
    if (character === '`') {
      const body = this.until('`', this.index + 1);
      word.value += `\`${body}\``;
      word.substitutions.push(body);
    } else if (this.text.startsWith('${{', this.index)) {
      word.value += this.through('}}');
    } else if (this.text.startsWith('$((', this.index)) {
      word.value += this.through('))');
    } else if (this.text.startsWith('${', this.index)) {
      word.value += this.through('}');
    } else if (this.text.startsWith('$(', this.index)) {
      word.value += '$';
      this.index += 1;
      this.substitution(word);
    } else {
      word.value += character;
      this.index += 1;
    }
  }

  /** Reads `( ... )` as a nested script, whose own quotes may contain parentheses. */
  private substitution(word: WordToken): void {
    const start = this.index;
    let open = 0;
    this.nesting += 1;
    if (this.nesting > maxNestedBlocks) throw new UnsupportedShell();
    while (this.index < this.text.length) {
      const character = this.text[this.index] ?? '';
      if (character === "'") {
        this.until("'", this.index + 1);
        continue;
      }
      if (character === '"') {
        this.index += 1;
        this.doubleQuoted({ ...word, substitutions: [] });
        continue;
      }
      this.index += character === '\\' ? 2 : 1;
      if (character === '(') open += 1;
      else if (character === ')') open -= 1;
      if (open === 0) {
        this.nesting -= 1;
        word.value += this.text.slice(start, this.index);
        word.substitutions.push(this.text.slice(start + 1, this.index - 1));
        return;
      }
    }
    throw new UnsupportedShell();
  }

  private ansiString(): string {
    const start = this.index + 2;
    const match = /^(?:[^'\\]|\\[\s\S])*'/u.exec(this.text.slice(start));
    if (!match) throw new UnsupportedShell();
    this.index = start + match[0].length;
    return match[0].slice(0, -1);
  }

  private until(delimiter: string, from: number): string {
    const end = this.text.indexOf(delimiter, from);
    if (end < 0) throw new UnsupportedShell();
    this.index = end + delimiter.length;
    return this.text.slice(from, end);
  }

  private through(delimiter: string): string {
    const start = this.index;
    this.until(delimiter, start + 2);
    return this.text.slice(start, this.index);
  }
}

// ---------------------------------------------------------------------------------------------
// Commands and the blocks around them

interface Frame {
  closes: 'fi' | 'done' | 'esac' | '}' | ')';
  /** Blocks that enclose the whole compound command, then the branch being read. */
  outer: ShellBlock[];
  branch: ShellBlock | null;
  /** Where the commands of the current condition start. */
  conditionFrom: number;
  /** Where the commands of the whole compound command start. */
  from: number;
  /** Where the list that the compound command belongs to starts. */
  listFrom: number;
  choice: number;
  negated: boolean;
  kind: 'if' | 'while' | 'until' | 'for' | 'case' | 'group';
}

const compoundOpeners: Record<string, { closes: Frame['closes']; kind: Frame['kind'] }> = {
  if: { closes: 'fi', kind: 'if' },
  while: { closes: 'done', kind: 'while' },
  until: { closes: 'done', kind: 'until' },
  for: { closes: 'done', kind: 'for' },
  select: { closes: 'done', kind: 'for' },
  case: { closes: 'esac', kind: 'case' },
  '{': { closes: '}', kind: 'group' },
};

class StructureReader {
  private position = 0;
  private blockCount = 0;
  private connector: ShellConnector = '';
  private pendingFunction: string | null = null;
  private readonly functions = new Set<string>();
  private negated = false;
  /** The fixed result of the `&&`/`||` list read so far, if it has one. */
  private listResult: boolean | null = null;
  private lastCommand: ShellCommand | null = null;
  private lastCompound: { from: number } | null = null;
  /** Where the commands of the current list start. */
  private listFrom = 0;
  private readonly frames: Frame[] = [];
  private readonly found: ShellCommand[] = [];
  private readonly lineStarts: number[];

  constructor(
    private readonly source: string,
    private readonly tokens: LexToken[],
    private readonly depth: number,
  ) {
    this.lineStarts = [0, ...[...source.matchAll(/\n/gu)].map(({ index }) => index + 1)];
  }

  commands(): ShellCommand[] {
    while (this.position < this.tokens.length) this.next();
    if (this.frames.length > 0 || this.pendingFunction !== null) throw new UnsupportedShell();
    return this.found;
  }

  private next(): void {
    const token = this.tokens[this.position];
    if (!token) return;
    if (token.type === 'operator') this.operator(token.value);
    else if (token.type === 'word' && !token.quoted && this.keyword(token)) return;
    else this.simpleCommand();
  }

  private operator(value: string): void {
    this.position += 1;
    if (value === '(') {
      this.open({ closes: ')', kind: 'group' }, 'subshell');
    } else if (value === ')') {
      this.close(')');
    } else if (value === ';;' || value === ';&' || value === ';;&') {
      this.nextCasePattern();
    } else if (value === '\n') {
      // A newline after `&&`, `||` or `|` continues the list.
      if (!['&&', '||', '|'].includes(this.connector)) this.connect(';');
    } else {
      this.connect(value === '|&' ? '|' : (value as ShellConnector));
    }
  }

  private connect(connector: ShellConnector): void {
    if (this.lastCommand) this.lastCommand.after = connector;
    if (this.lastCompound && continuesList(connector)) this.markContinued(this.lastCompound.from);
    // Each part of a pipeline and a whole background list run in a process of their own, so an
    // `exit` there does not end the script.
    if (this.lastCompound && connector === '|') this.separateProcess(this.lastCompound.from, '|');
    if (connector === '&') this.separateProcess(this.listFrom, '&');
    if (connector === '&' || connector === ';') this.listFrom = this.found.length;
    this.lastCommand = null;
    this.lastCompound = null;
    this.connector = connector;
  }

  private markContinued(from: number): void {
    for (const command of this.found.slice(from)) command.continued = true;
  }

  private separateProcess(from: number, followedBy: '|' | '&'): void {
    const process = this.block('subshell', { followedBy });
    const level = this.blocks().length;
    for (const { blocks } of this.found.slice(from)) blocks.splice(level, 0, process);
  }

  /** Handles a reserved word in command position; returns false for an ordinary command. */
  private keyword(token: WordToken): boolean {
    const { value } = token;
    const opener = Object.hasOwn(compoundOpeners, value) ? compoundOpeners[value] : undefined;
    if (opener) return this.openKeyword(value, opener);
    switch (value) {
      case 'then':
      case 'do':
        this.position += 1;
        this.enterBranch(value);
        return true;
      case 'elif':
      case 'else':
        this.position += 1;
        this.alternative(value);
        return true;
      case 'fi':
      case 'done':
      case 'esac':
      case '}':
        this.position += 1;
        this.close(value);
        return true;
      case '!':
        this.position += 1;
        this.negated = !this.negated;
        return true;
      case 'time':
        this.position += 1;
        return true;
      case 'function':
        this.position += 1;
        this.functionName();
        return true;
      default:
        return this.functionDefinition(value);
    }
  }

  private openKeyword(
    value: string,
    opener: { closes: Frame['closes']; kind: Frame['kind'] },
  ): boolean {
    this.position += 1;
    this.open(opener, 'group');
    if (value === 'for' || value === 'select') this.skipHeader();
    if (value === 'case') this.caseHeader();
    return true;
  }

  private open(
    { closes, kind }: { closes: Frame['closes']; kind: Frame['kind'] },
    group: 'group' | 'subshell',
  ): void {
    if (this.frames.length >= maxNestedBlocks) throw new UnsupportedShell();
    const outer = this.blocks();
    if (this.pendingFunction !== null) {
      outer.push(this.block('function', { name: this.pendingFunction }));
      this.pendingFunction = null;
    } else if (this.connector === '&&' || this.connector === '||') {
      outer.push(this.block('branch', { dead: this.skippedInList() }));
    }
    if (this.connector === '|' || group === 'subshell') outer.push(this.block('subshell'));
    const from = this.found.length;
    this.blockCount += 1;
    this.frames.push({
      closes,
      kind,
      outer,
      branch: null,
      conditionFrom: from,
      from,
      listFrom: this.listFrom,
      choice: this.blockCount,
      negated: this.negated,
    });
    this.startList();
    this.negated = false;
  }

  private close(closer: Frame['closes']): void {
    const frame = this.frames.pop();
    if (frame?.closes !== closer) throw new UnsupportedShell();
    if (frame.negated) this.markContinued(frame.from);
    this.startList();
    this.listFrom = frame.listFrom;
    this.lastCompound = { from: frame.from };
  }

  private startList(): void {
    this.connector = ';';
    this.listResult = null;
    this.lastCommand = null;
    this.lastCompound = null;
    this.listFrom = this.found.length;
  }

  private enterBranch(word: 'then' | 'do'): void {
    const frame = this.frames.at(-1);
    const expected = word === 'then' ? ['if'] : ['while', 'until', 'for'];
    if (!frame || !expected.includes(frame.kind)) throw new UnsupportedShell();
    const constant = this.constantCondition(frame);
    const dead = frame.kind === 'until' ? constant === true : constant === false;
    const { choice } = frame;
    frame.branch = this.block(word === 'then' ? 'branch' : 'loop', { dead, choice });
    this.startList();
  }

  private alternative(word: 'elif' | 'else'): void {
    const frame = this.frames.at(-1);
    if (frame?.kind !== 'if' || !frame.branch) throw new UnsupportedShell();
    const settings = { dead: this.constantCondition(frame) === true, choice: frame.choice };
    // An `elif` condition runs only when the earlier branches did not.
    if (word === 'elif') frame.outer = [...frame.outer, this.block('branch', settings)];
    frame.branch = word === 'else' ? this.block('branch', settings) : null;
    if (word === 'elif') frame.conditionFrom = this.found.length;
    this.startList();
  }

  /** The fixed result of `true`, `:` or `false` as a whole condition. */
  private constantCondition(frame: Frame): boolean | null {
    const branchDepth = frame.outer.length;
    const condition = this.found
      .slice(frame.conditionFrom)
      .filter(({ blocks }) => blocks.length === branchDepth);
    const [only] = condition;
    if (condition.length !== 1 || !only) return null;
    return constantResult(only);
  }

  /** Whether `false &&` or `true ||` earlier in the list skips what comes next. */
  private skippedInList(): boolean {
    if (this.connector === '&&') return this.listResult === false;
    return this.connector === '||' && this.listResult === true;
  }

  private skipHeader(): void {
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      if (token?.type === 'operator' && token.value !== '(' && token.value !== ')') return;
      if (token?.type === 'word' && token.value === 'do' && !token.quoted) return;
      this.position += 1;
    }
  }

  private caseHeader(): void {
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      this.position += 1;
      if (token?.type === 'word' && token.value === 'in' && !token.quoted) {
        this.nextCasePattern();
        return;
      }
    }
    throw new UnsupportedShell();
  }

  private nextCasePattern(): void {
    const frame = this.frames.at(-1);
    if (frame?.kind !== 'case') throw new UnsupportedShell();
    this.startList();
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      if (token?.type === 'word' && token.value === 'esac' && !token.quoted) return;
      this.position += 1;
      if (token?.type === 'operator' && token.value === ')') {
        frame.branch = this.block('branch', { choice: frame.choice });
        return;
      }
    }
    throw new UnsupportedShell();
  }

  private functionName(): void {
    const token = this.tokens[this.position];
    if (token?.type !== 'word') throw new UnsupportedShell();
    this.position += 1;
    this.skipParentheses();
    this.expectBody(token.value);
  }

  private functionDefinition(name: string): boolean {
    const [open, close] = this.tokens.slice(this.position + 1, this.position + 3);
    if (open?.type !== 'operator' || open.value !== '(') return false;
    if (close?.type !== 'operator' || close.value !== ')') throw new UnsupportedShell();
    this.position += 3;
    this.expectBody(name);
    return true;
  }

  private skipParentheses(): void {
    const [open, close] = this.tokens.slice(this.position, this.position + 2);
    if (open?.type === 'operator' && open.value === '(') {
      if (close?.type !== 'operator' || close.value !== ')') throw new UnsupportedShell();
      this.position += 2;
    }
  }

  private expectBody(name: string): void {
    let token = this.tokens[this.position];
    while (token?.type === 'operator' && token.value === '\n') {
      this.position += 1;
      token = this.tokens[this.position];
    }
    const opens =
      (token?.type === 'word' && token.value === '{') ||
      (token?.type === 'operator' && token.value === '(');
    // Which of two definitions a call runs depends on the path the script takes.
    if (!opens || this.functions.has(name)) throw new UnsupportedShell();
    this.functions.add(name);
    this.pendingFunction = name;
  }

  private simpleCommand(): void {
    if (this.pendingFunction !== null) throw new UnsupportedShell();
    const first = this.tokens[this.position];
    const words: WordToken[] = [];
    const redirects: RedirectToken[] = [];
    let end = first?.end ?? 0;
    for (;;) {
      const token = this.tokens[this.position];
      if (!token || token.type === 'operator') break;
      if (token.type === 'word') words.push(token);
      else redirects.push(token);
      end = token.end;
      this.position += 1;
    }
    if (words.length === 0) {
      this.redirectCompound(redirects);
      return;
    }
    const command = this.command(words, redirects, first?.start ?? 0, end);
    if (this.skippedInList()) command.blocks.push(this.block('branch', { dead: true }));
    else this.listResult = constantResult(command);
    this.found.push(command);
    this.lastCommand = command;
    this.lastCompound = null;
    this.connector = '';
    this.negated = false;
  }

  /** Redirections after `fi`, `done` or `}` apply to every command of that compound command. */
  private redirectCompound(redirects: RedirectToken[]): void {
    if (!this.lastCompound) return;
    for (const command of this.found.slice(this.lastCompound.from)) {
      command.redirects.unshift(...redirects.map(({ redirect }) => redirect));
    }
  }

  private command(
    words: WordToken[],
    redirects: RedirectToken[],
    start: number,
    end: number,
  ): ShellCommand {
    const from = words.findIndex((word) => !assignmentPattern.test(word.value));
    const split = from < 0 ? words.length : from;
    const bodies = redirects.flatMap(({ body }) => (body === null ? [] : [body]));
    const values = words.map(({ value }) => value);
    const templates = {
      words: values.slice(split),
      assignments: values.slice(0, split),
      hereDocuments: bodies,
    };
    const own = templates.words.map(plainText);
    const hereDocuments = bodies.map(plainText);
    return {
      words: own,
      assignments: templates.assignments.map(plainText),
      text: [this.source.slice(start, end), ...hereDocuments].join('\n'),
      line: this.lineAt(start),
      before: this.connector,
      after: ';',
      negated: this.negated,
      condition: this.frames.some(
        ({ branch, kind }) => branch === null && ['if', 'while', 'until'].includes(kind),
      ),
      continued: false,
      redirects: redirects.map(({ redirect }) => redirect),
      hereDocuments,
      templates,
      blocks: this.blocks(),
      nested: this.nestedScripts(words, own),
      live: true,
    };
  }

  /** The number of line ends in front of a position. */
  private lineAt(position: number): number {
    let low = 0;
    let high = this.lineStarts.length;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if ((this.lineStarts[middle] ?? 0) <= position) low = middle;
      else high = middle;
    }
    return low;
  }

  private nestedScripts(words: WordToken[], own: string[]): ShellScript[] {
    const read = (source: string): ShellScript => {
      const script = parseShell(source, this.depth + 1);
      if (!script) throw new UnsupportedShell();
      return script;
    };
    const substituted = words
      .flatMap(({ substitutions }) => substitutions)
      .map((source) => ({ ...read(source), substitution: true }));
    const inline = inlineScript(own);
    return inline === null ? substituted : [...substituted, read(inline)];
  }

  private blocks(): ShellBlock[] {
    const frame = this.frames.at(-1);
    if (!frame) return [];
    return frame.branch ? [...frame.outer, frame.branch] : [...frame.outer];
  }

  private block(
    kind: ShellBlock['kind'],
    settings: Partial<Pick<ShellBlock, 'dead' | 'choice' | 'name' | 'followedBy'>> = {},
  ): ShellBlock {
    this.blockCount += 1;
    const id = this.blockCount;
    return { id, kind, choice: id, name: null, dead: false, ...settings };
  }
}

function constantResult({ words, negated }: ShellCommand): boolean | null {
  if (words.length !== 1) return null;
  const result = { true: true, ':': true, false: false }[words[0] ?? ''];
  if (result === undefined) return null;
  return negated ? !result : result;
}

/** The script a command line passes as text, as in `timeout 5m bash -lc "..."` or `eval "..."`. */
function inlineScript(words: string[]): string | null {
  const first = wrappedCommand(words).index;
  if (words[first] === 'eval') return words.slice(first + 1).join(' ');
  if (printers.has(baseName(words[first] ?? ''))) return null;
  for (const [index, word] of words.entries()) {
    if (index < first || !inlineShells.test(baseName(word))) continue;
    const flag = words.findIndex((candidate, at) => at > index && /^-[a-z]*c$/u.test(candidate));
    if (flag > index) return words[flag + 1] ?? null;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Reachability

function markUnreachable(commands: ShellCommand[]): void {
  for (const command of commands) {
    if (command.blocks.some(({ dead }) => dead)) command.live = false;
  }
  const defined = functionPositions(commands);
  let exiting = new Set<string>();
  let known = -1;
  while (known !== exiting.size) {
    known = exiting.size;
    commands.forEach((command, index) => {
      if (!command.live || !endsBlock(command, exiting)) return;
      if (exiting.has(command.words[0] ?? '') && callsTooEarly(command, index, defined)) return;
      const chain = command.blocks.map(({ id }) => id);
      for (const later of commands.slice(index + 1)) {
        if (chain.every((id, level) => later.blocks[level]?.id === id)) later.live = false;
      }
    });
    exiting = exitingFunctions(commands, exiting);
  }
  const called = calledFunctions(commands, defined);
  for (const command of commands) {
    const name = enclosingFunction(command);
    if (name !== null && !called.has(name)) command.live = false;
  }
}

function endsBlock(command: ShellCommand, exiting: ReadonlySet<string>): boolean {
  return (
    (command.words[0] === 'return' || endsScript(command, exiting)) && runsUnconditionally(command)
  );
}

/** Whether a command ends the whole script: by itself, or as a call to a function that does. */
function endsScript({ words }: ShellCommand, exiting: ReadonlySet<string>): boolean {
  const [name = ''] = words;
  return name === 'exit' || (name === 'exec' && words.length > 1) || exiting.has(name);
}

/** The functions that end the script whenever they are called. */
function exitingFunctions(commands: ShellCommand[], known: ReadonlySet<string>): Set<string> {
  const exiting = new Set<string>();
  const returning = new Set<string>();
  for (const command of commands.filter(({ live }) => live)) {
    const block = command.blocks.filter(({ kind }) => kind === 'function').at(-1);
    if (!block?.name) continue;
    // A `return` that may run first leaves the function without ending the script.
    if (command.words[0] === 'return') returning.add(block.name);
    const direct = command.blocks.at(-1) === block && runsUnconditionally(command);
    if (direct && !returning.has(block.name) && endsScript(command, known)) exiting.add(block.name);
  }
  return exiting;
}

function enclosingFunction({ blocks }: ShellCommand): string | null {
  return blocks.filter(({ kind }) => kind === 'function').at(-1)?.name ?? null;
}

/** Where each function's body starts: the shell knows a function only once it gets there. */
function functionPositions(commands: ShellCommand[]): Map<string, number> {
  const positions = new Map<string, number>();
  commands.forEach((command, index) => {
    for (const { kind, name } of command.blocks) {
      if (kind === 'function' && name && !positions.has(name)) positions.set(name, index);
    }
  });
  return positions;
}

/** Whether a command outside every function names one that the script defines only later. */
function callsTooEarly(
  command: ShellCommand,
  index: number,
  defined: ReadonlyMap<string, number>,
): boolean {
  if (enclosingFunction(command) !== null) return false;
  return (defined.get(command.words[0] ?? '') ?? -1) > index;
}

function calledFunctions(
  commands: ShellCommand[],
  defined: ReadonlyMap<string, number>,
): Set<string> {
  const called = new Set<string>();
  let size = -1;
  while (size !== called.size) {
    size = called.size;
    for (const [index, command] of commands.entries()) {
      const inside = enclosingFunction(command);
      if (!command.live || (inside !== null && !called.has(inside))) continue;
      if (callsTooEarly(command, index, defined)) continue;
      calledNames(command).forEach((name) => called.add(name));
    }
  }
  return called;
}

/** A command calls the function it is named after; `trap` may call any its first argument names. */
function calledNames(command: ShellCommand): string[] {
  const [name = ''] = command.words;
  const nested = command.nested.flatMap(({ commands }) => commands.flatMap(calledNames));
  const [handler = ''] = name === 'trap' ? trapArguments(command) : [];
  return [name, ...handler.split(/[\s;&|(){}'"\\]+/u).filter(Boolean), ...nested];
}

/** What a `trap` command runs, and then the signals it runs that for. */
function trapArguments({ words }: ShellCommand): string[] {
  return words.slice(words[1] === '--' ? 2 : 1);
}

/**
 * The live commands a script runs in its own process, in order, with each call to one of its own
 * functions replaced by the function's body. Substitutions and `sh -c` strings are left out,
 * because what they do to variables or exits stays in their own process.
 */
export function inlinedCommands(script: ShellScript): ShellCommand[] {
  const bodies = new Map<string, ShellCommand[]>();
  for (const command of script.commands) {
    const name = enclosingFunction(command);
    if (name !== null && command.live) bodies.set(name, [...(bodies.get(name) ?? []), command]);
  }
  let lastId = Math.max(0, ...script.commands.flatMap(({ blocks }) => blocks.map(({ id }) => id)));
  const nextId = () => {
    lastId += 1;
    return lastId;
  };
  const defined = functionPositions(script.commands);
  const expand = (command: ShellCommand, calling: string[], from: number): ShellCommand[] => {
    const [name = ''] = command.words;
    const body = (defined.get(name) ?? 0) < from ? bodies.get(name) : undefined;
    if (!body || calling.includes(name) || calling.length >= maxNestedScripts) return [command];
    const renamed = new Map<number, number>();
    const fresh = (id: number): number => {
      const known = renamed.get(id) ?? nextId();
      renamed.set(id, known);
      return known;
    };
    return body.flatMap((part) => {
      const start = part.blocks.findIndex((block) => block.name === name);
      const inner = part.blocks
        .slice(start)
        .map((block) => ({ ...block, id: fresh(block.id), choice: fresh(block.choice) }));
      const blocks = [...callerBlocks(command, fresh), ...inner];
      const redirects = [...command.redirects, ...part.redirects];
      const condition = command.condition || part.condition;
      const continued =
        command.continued || part.continued || command.negated || continuesList(command.after);
      const inlined = { ...part, blocks, redirects, condition, continued };
      return expand(inlined, [...calling, name], from);
    });
  };
  return script.commands.flatMap((command, position) =>
    command.live && enclosingFunction(command) === null ? expand(command, [], position) : [],
  );
}

/** What a trap handler may do without ending the script or changing the status it ends with. */
const harmlessInTrap = new Set([
  '',
  ':',
  '[',
  '[[',
  'cd',
  'echo',
  'local',
  'popd',
  'printf',
  'rm',
  'rmdir',
  'test',
  'true',
]);

/**
 * Whether a trap may give the script another status than the one it was about to end with. Any
 * handler that does more than clean up, report, or exit with the status it saved may do so, and so
 * may any `exit` in a handler that runs before the script ends.
 */
function replacesStatus(trap: ShellCommand, commands: ShellCommand[], depth: number): boolean {
  if (!trap.live || trap.words[0] !== 'trap') return false;
  const [handler = '', ...signals] = trapArguments(trap);
  const runsAtEnd = signals.some((signal) =>
    /^(?:(?:SIG)?(?:DEBUG|ERR|EXIT|RETURN)|0+)$|\$/iu.test(signal),
  );
  if (!runsAtEnd || handler === '-') return false;
  const onlyAtExit = signals.every((signal) => /^(?:(?:SIG)?EXIT|0+)$/iu.test(signal));
  const script = parseShell(handler, depth + 1);
  if (!script) return true;
  const functions = commands.filter((command) => enclosingFunction(command) !== null);
  const steps = inlinedCommands({ commands: [...functions, ...script.commands] });
  const saved = savedStatus(steps);
  return !steps.every(({ words: [name = '', status] }, position) => {
    if (name !== 'exit') return harmlessInTrap.has(name);
    if (!onlyAtExit) return false;
    // Without a status, `exit` in a trap keeps the one from before the trap.
    if (status === undefined || (status === '$?' && position === 0)) return true;
    return saved !== null && ['$' + saved, '${' + saved + '}'].includes(status);
  });
}

/** The variable that keeps the status from before a trap, unless a later command changes it. */
function savedStatus([first, ...others]: ShellCommand[]): string | null {
  const [kept, ...more] = first ? variableChanges(first) : [];
  if (kept?.value !== '$?') return null;
  const later = [...more, ...others.flatMap(variableChanges)];
  return later.some(({ name }) => name === kept.name) ? null : kept.name;
}

/** The blocks around a function call: a call in a list or pipeline adds one of its own. */
function callerBlocks(call: ShellCommand, fresh: (id: number) => number): ShellBlock[] {
  const blocks = [...call.blocks];
  // Negative ids cannot clash with the ids of the blocks in the function's body.
  const add = (kind: ShellBlock['kind'], key: number, settings: Partial<ShellBlock> = {}) => {
    const id = fresh(key);
    blocks.push({ id, kind, choice: id, name: null, dead: false, ...settings });
  };
  if (call.before === '&&' || call.before === '||') add('branch', -1);
  if (call.after === '|' || call.after === '&') add('subshell', -2, { followedBy: call.after });
  else if (call.before === '|') add('subshell', -2);
  return blocks;
}
