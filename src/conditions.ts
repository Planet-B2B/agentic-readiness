/**
 * Evaluates GitHub Actions `if` conditions for one supposed run state, such as "the pull request is
 * a draft" or "the preflight failed". Anything the state does not fix stays unknown, and an unknown
 * part decides the whole only when the result is the same either way.
 */

export type ConditionResult = 'runs' | 'skipped' | 'unknown';

export type KnownValue = string | number | boolean | null;

export interface ConditionState {
  /** What the status functions return: how the steps or needed jobs before this one ended. */
  outcome: 'success' | 'failure' | 'cancelled' | 'skipped';
  /** The value the state fixes for a lower-case dotted context path, or undefined for none. */
  value: (path: string) => KnownValue | undefined;
}

/** A value that is known, or known only to be truthy or falsy, or not known at all. */
type Value = { known: KnownValue } | { truthy: boolean } | null;

type Token =
  | { type: 'literal'; value: KnownValue }
  | { type: 'path'; value: string }
  | { type: 'operator'; value: string };

const statusFunctions = new Set(['always', 'cancelled', 'failure', 'success']);
const tokenPatterns: Array<[RegExp, (text: string) => Token]> = [
  [
    /'(?:[^']|'')*'/y,
    (text) => ({ type: 'literal', value: text.slice(1, -1).replaceAll("''", "'") }),
  ],
  [/0x[\da-f]+(?![\w.])/iy, numberToken],
  [/[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?(?![\w.])/iy, numberToken],
  [/[a-z_][\w-]*(?:\.(?:[a-z_][\w-]*|\*))*/iy, nameToken],
  [/&&|\|\||[=!<>]=|[!<>()[\],.]/y, (text) => ({ type: 'operator', value: text })],
];

class UnsupportedCondition extends Error {}

/** Deeper than anyone writes by hand, and far from exhausting the stack. */
const maxNesting = 64;

/** Whether a job or step with this `if` value runs in the given state. */
export function evaluateCondition(condition: unknown, state: ConditionState): ConditionResult {
  if (condition === undefined || condition === null || condition === '') {
    return state.outcome === 'success' ? 'runs' : 'skipped';
  }
  if (typeof condition === 'boolean') {
    return condition && state.outcome === 'success' ? 'runs' : 'skipped';
  }
  if (typeof condition !== 'string') return 'unknown';
  try {
    const reader = new ConditionReader(tokenize(unwrapped(condition)), state);
    const truthy = truthiness(reader.expression());
    // Without a status function, the platform puts `success() &&` in front of the condition.
    if (!reader.namesStatus && state.outcome !== 'success') return 'skipped';
    if (truthy === null) return 'unknown';
    return truthy ? 'runs' : 'skipped';
  } catch (error) {
    if (error instanceof UnsupportedCondition) return 'unknown';
    throw error;
  }
}

function unwrapped(condition: string): string {
  const text = condition.trim();
  const whole = text.length > 4 && text.startsWith('${{') && text.endsWith('}}');
  const expression = whole ? text.slice(3, -2) : text;
  // Text around an embedded expression turns the condition into a string, which is always true.
  if (expression.includes('${{') || expression.includes('}}')) throw new UnsupportedCondition();
  return expression.trim();
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let position = 0;
  while (position < text.length) {
    if (/\s/u.test(text.charAt(position))) {
      position += 1;
      continue;
    }
    const { token, end } = tokenAt(text, position);
    tokens.push(token);
    position = end;
  }
  return tokens;
}

function tokenAt(text: string, position: number): { token: Token; end: number } {
  for (const [pattern, read] of tokenPatterns) {
    pattern.lastIndex = position;
    const match = pattern.exec(text)?.[0];
    if (match !== undefined) return { token: read(match), end: position + match.length };
  }
  throw new UnsupportedCondition();
}

function numberToken(text: string): Token {
  return { type: 'literal', value: Number(text) };
}

function nameToken(text: string): Token {
  const name = text.toLowerCase();
  if (name === 'true' || name === 'false') return { type: 'literal', value: name === 'true' };
  if (name === 'null') return { type: 'literal', value: null };
  return { type: 'path', value: name };
}

class ConditionReader {
  namesStatus = false;
  private index = 0;
  private depth = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly state: ConditionState,
  ) {}

  expression(): Value {
    const value = this.disjunction();
    if (this.index < this.tokens.length) throw new UnsupportedCondition();
    return value;
  }

  private disjunction(): Value {
    let left = this.conjunction();
    while (this.accept('||')) left = either(left, this.conjunction());
    return left;
  }

  private conjunction(): Value {
    let left = this.comparison();
    while (this.accept('&&')) left = both(left, this.comparison());
    return left;
  }

  private comparison(): Value {
    let left = this.unary();
    for (;;) {
      const operator = ['==', '!=', '<=', '>=', '<', '>'].find((candidate) =>
        this.accept(candidate),
      );
      if (operator === undefined) return left;
      left = compared(left, operator, this.unary());
    }
  }

  private unary(): Value {
    // Every nested part of a condition passes through here.
    if (this.depth >= maxNesting) throw new UnsupportedCondition();
    this.depth += 1;
    const value = this.accept('!') ? inverted(this.unary()) : this.primary();
    this.depth -= 1;
    return value;
  }

  private primary(): Value {
    if (this.accept('(')) {
      const value = this.disjunction();
      this.require(')');
      return value;
    }
    const token = this.tokens[this.index];
    if (token === undefined || token.type === 'operator') throw new UnsupportedCondition();
    this.index += 1;
    if (token.type === 'literal') return { known: token.value };
    if (this.accept('(')) return this.call(token.value);
    return this.contextValue(token.value);
  }

  private call(name: string): Value {
    if (!this.accept(')')) {
      do this.disjunction();
      while (this.accept(','));
      this.require(')');
      if (statusFunctions.has(name)) throw new UnsupportedCondition();
      return null;
    }
    if (!statusFunctions.has(name)) return null;
    this.namesStatus = true;
    if (name === 'always') return { known: true };
    return { known: name === this.state.outcome };
  }

  private contextValue(path: string): Value {
    let name: string | null = path;
    for (;;) {
      let key: string | null;
      if (this.accept('[')) key = this.indexKey();
      else if (this.accept('.')) key = this.propertyKey();
      else break;
      name = name === null || key === null ? null : `${name}.${key}`;
    }
    const known = name === null ? undefined : this.state.value(name);
    return known === undefined ? null : { known };
  }

  /** The key inside `[...]`, or null when the state does not fix it. */
  private indexKey(): string | null {
    const key = this.disjunction();
    this.require(']');
    return key && 'known' in key ? String(key.known).toLowerCase() : null;
  }

  private propertyKey(): string {
    const token = this.tokens[this.index];
    if (token?.type !== 'path') throw new UnsupportedCondition();
    this.index += 1;
    return token.value;
  }

  private accept(operator: string): boolean {
    const token = this.tokens[this.index];
    if (token?.type !== 'operator' || token.value !== operator) return false;
    this.index += 1;
    return true;
  }

  private require(operator: string): void {
    if (!this.accept(operator)) throw new UnsupportedCondition();
  }
}

function inverted(value: Value): Value {
  const truthy = truthiness(value);
  return truthy === null ? null : { known: !truthy };
}

function truthiness(value: Value): boolean | null {
  if (value === null) return null;
  if ('truthy' in value) return value.truthy;
  return Boolean(value.known);
}

function both(left: Value, right: Value): Value {
  if (truthiness(left) === false) return left;
  if (truthiness(left) === true) return right;
  return truthiness(right) === false ? { truthy: false } : null;
}

function either(left: Value, right: Value): Value {
  if (truthiness(left) === true) return left;
  if (truthiness(left) === false) return right;
  return truthiness(right) === true ? { truthy: true } : null;
}

function compared(left: Value, operator: string, right: Value): Value {
  if (!left || !right || !('known' in left) || !('known' in right)) return null;
  const [first, second] = comparable(left.known, right.known);
  switch (operator) {
    case '==':
      return { known: first === second };
    case '!=':
      return { known: first !== second };
    case '<':
      return { known: first < second };
    case '<=':
      return { known: first <= second };
    case '>':
      return { known: first > second };
    default:
      return { known: first >= second };
  }
}

/** Strings compare without letter case; values of different types compare as numbers. */
function comparable(left: KnownValue, right: KnownValue): [string, string] | [number, number] {
  if (typeof left === 'string' && typeof right === 'string') {
    return [left.toLowerCase(), right.toLowerCase()];
  }
  return [Number(left ?? 0), Number(right ?? 0)];
}
