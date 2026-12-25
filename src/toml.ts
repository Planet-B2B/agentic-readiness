/**
 * Reads the part of TOML that tracked agent-harness settings use: tables, arrays of tables, dotted
 * and quoted keys, strings, booleans, numbers, arrays and inline tables. Dates stay strings.
 * Anything else throws, so a caller reports the file as unread instead of guessing.
 */
export function parseToml(text: string): Record<string, unknown> {
  const reader = new TomlReader(text);
  return reader.document();
}

type TomlTable = Record<string, unknown>;

const basicEscapes: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  b: '\b',
  e: '\u001b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};
const maxNesting = 32;

class TomlReader {
  private index = 0;
  private depth = 0;
  /** Tables that a header or a dotted key has defined, so no other header may define them again. */
  private readonly defined = new Set<object>();
  /** Inline tables and arrays, which nothing outside them may extend. */
  private readonly closed = new Set<object>();

  constructor(private readonly text: string) {}

  document(): TomlTable {
    const root = newTable();
    let current = root;
    for (;;) {
      this.skipBlank();
      if (this.index >= this.text.length) return root;
      if (this.peek() === '[') {
        current = this.tableHeader(root);
      } else {
        this.assignment(current);
      }
      this.endOfLine();
    }
  }

  private tableHeader(root: TomlTable): TomlTable {
    this.expect('[');
    const isArray = this.peek() === '[';
    if (isArray) this.index += 1;
    const path = this.keyPath();
    this.expect(']');
    if (isArray) this.expect(']');
    const parent = this.descend(root, path.slice(0, -1));
    const name = path.at(-1) ?? '';
    const table = isArray ? this.appendTable(parent, name) : this.descend(parent, [name]);
    if (this.defined.has(table)) throw new Error(`TOML table ${name} is defined twice`);
    this.defined.add(table);
    return table;
  }

  private appendTable(parent: TomlTable, name: string): TomlTable {
    const entries = parent[name] ?? [];
    if (!Array.isArray(entries) || this.closed.has(entries)) {
      throw new Error(`TOML key ${name} is already defined`);
    }
    const entry = newTable();
    entries.push(entry);
    parent[name] = entries;
    return entry;
  }

  private assignment(table: TomlTable): void {
    const path = this.keyPath();
    this.expect('=');
    this.skipSpaces();
    const value = this.value();
    const parents = path.slice(0, -1);
    const parent = this.descend(table, parents);
    parents.forEach((_name, level) =>
      this.defined.add(this.descend(table, parents.slice(0, level + 1))),
    );
    const name = path.at(-1) ?? '';
    if (Object.hasOwn(parent, name)) throw new Error(`TOML key ${name} is defined twice`);
    parent[name] = value;
  }

  private keyPath(): string[] {
    const path: string[] = [];
    for (;;) {
      this.skipSpaces();
      path.push(this.key());
      this.skipSpaces();
      if (this.peek() !== '.') return path;
      this.index += 1;
    }
  }

  private key(): string {
    const quote = this.peek();
    if (quote === '"' || quote === "'") return this.singleLineString(quote);
    const match = /^[A-Za-z0-9_-]+/.exec(this.text.slice(this.index, this.index + 200));
    if (!match) throw new Error('Unsupported TOML key');
    this.index += match[0].length;
    return match[0];
  }

  private value(): unknown {
    const next = this.peek();
    if (next === '"' || next === "'") return this.string(next);
    if (next === '[') return this.nested(() => this.array());
    if (next === '{') return this.nested(() => this.inlineTable());
    return this.scalar();
  }

  private nested<Value>(read: () => Value): Value {
    this.depth += 1;
    if (this.depth > maxNesting) throw new Error('TOML value is nested too deeply');
    const value = read();
    this.depth -= 1;
    return value;
  }

  private string(quote: string): string {
    return this.text.startsWith(quote.repeat(3), this.index)
      ? this.multiLineString(quote)
      : this.singleLineString(quote);
  }

  private singleLineString(quote: string): string {
    this.expect(quote);
    let value = '';
    for (;;) {
      const character = this.text[this.index];
      if (character === undefined || character === '\n') throw new Error('Unclosed TOML string');
      this.index += 1;
      if (character === quote) return value;
      value += character === '\\' && quote === '"' ? this.escape() : character;
    }
  }

  private multiLineString(quote: string): string {
    const delimiter = quote.repeat(3);
    this.index += delimiter.length;
    if (this.text.startsWith('\r\n', this.index)) this.index += 2;
    else if (this.peek() === '\n') this.index += 1;
    let value = '';
    while (!this.text.startsWith(delimiter, this.index)) {
      const character = this.text[this.index];
      if (character === undefined) throw new Error('Unclosed TOML string');
      this.index += 1;
      if (character !== '\\' || quote === "'") value += character;
      else if (/\s/.test(this.peek())) this.skipWhitespace();
      else value += this.escape();
    }
    this.index += delimiter.length;
    while (this.peek() === quote) {
      value += quote;
      this.index += 1;
    }
    return value;
  }

  private escape(): string {
    const character = this.peek();
    this.index += 1;
    const simple = basicEscapes[character];
    if (simple !== undefined) return simple;
    const length = { u: 4, U: 8, x: 2 }[character];
    const digits = this.text.slice(this.index, this.index + (length ?? 0));
    if (!length || !/^[0-9a-f]+$/i.test(digits) || digits.length !== length) {
      throw new Error('Unsupported TOML escape');
    }
    this.index += length;
    return String.fromCodePoint(Number.parseInt(digits, 16));
  }

  private array(): unknown[] {
    this.expect('[');
    const values: unknown[] = [];
    for (;;) {
      this.skipBlank();
      if (this.peek() === ']') break;
      values.push(this.value());
      this.skipBlank();
      if (this.peek() !== ',') break;
      this.index += 1;
    }
    this.expect(']');
    this.closed.add(values);
    return values;
  }

  private inlineTable(): TomlTable {
    this.expect('{');
    const table = newTable();
    for (;;) {
      this.skipBlank();
      if (this.peek() === '}') break;
      this.assignment(table);
      this.skipBlank();
      if (this.peek() !== ',') break;
      this.index += 1;
    }
    this.expect('}');
    this.closed.add(table);
    return table;
  }

  private scalar(): boolean | number | string {
    const match = /^[A-Za-z0-9+\-.:_]+/.exec(this.text.slice(this.index, this.index + 200));
    if (!match) throw new Error('Unsupported TOML value');
    this.index += match[0].length;
    if (match[0] === 'true' || match[0] === 'false') return match[0] === 'true';
    const number = Number(match[0].replaceAll('_', ''));
    if (!Number.isNaN(number)) return number;
    if (/^\d/.test(match[0])) return match[0];
    throw new Error('Unsupported TOML value');
  }

  private descend(table: TomlTable, path: string[]): TomlTable {
    let current = table;
    for (const name of path) {
      const existing = current[name];
      const next: unknown = Array.isArray(existing) ? existing.at(-1) : (existing ?? newTable());
      if (typeof next !== 'object' || next === null) {
        throw new Error(`TOML key ${name} is not a table`);
      }
      if (this.closed.has(next) || (Array.isArray(existing) && this.closed.has(existing))) {
        throw new Error(`TOML key ${name} is already defined`);
      }
      if (existing === undefined) current[name] = next;
      current = next as TomlTable;
    }
    return current;
  }

  private endOfLine(): void {
    this.skipSpaces();
    if (this.peek() === '#') this.skipComment();
    if (this.index < this.text.length && !/[\r\n]/.test(this.peek())) {
      throw new Error('Unexpected TOML content after a value');
    }
  }

  private skipBlank(): void {
    for (;;) {
      this.skipWhitespace();
      if (this.peek() !== '#') return;
      this.skipComment();
    }
  }

  private skipWhitespace(): void {
    while (this.index < this.text.length && /\s/.test(this.peek())) this.index += 1;
  }

  private skipSpaces(): void {
    while (this.peek() === ' ' || this.peek() === '\t') this.index += 1;
  }

  private skipComment(): void {
    while (this.index < this.text.length && this.peek() !== '\n') this.index += 1;
  }

  private expect(character: string): void {
    if (this.peek() !== character) throw new Error(`Expected ${character} in TOML`);
    this.index += 1;
  }

  private peek(): string {
    return this.text[this.index] ?? '';
  }
}

/** A table without a prototype, so a key such as `__proto__` is only a key. */
function newTable(): TomlTable {
  return Object.create(null) as TomlTable;
}
