/**
 * Minimal TOML reader for Codex `config.toml`: enough of TOML 1.0 to read a whole real config
 * (tables, arrays of tables, dotted and quoted keys, basic/literal/multi-line strings, numbers,
 * booleans, dates kept as text, arrays and inline tables) so `[mcp_servers.*]` and
 * `[projects."<path>"]` can be read from it.
 *
 * Errors carry a line number only. They never quote the file, because a config line can hold a
 * token.
 */

export type TomlResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: 'syntax'; line: number };

class TomlError extends Error {
  constructor(readonly line: number) {
    super(`TOML syntax error on line ${line}`);
  }
}

type Table = Record<string, unknown>;

const BARE_KEY = /[A-Za-z0-9_-]/;

function isTable(v: unknown): v is Table {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

class Parser {
  private i = 0;
  private line = 1;
  private readonly root: Table = {};
  private current: Table = this.root;
  /** Tables created by a `[header]`, so the same header twice is an error as in TOML. */
  private readonly defined = new Set<Table>();

  constructor(private readonly s: string) {}

  parse(): Table {
    while (this.i < this.s.length) {
      this.skipWsAndComments(true);
      if (this.i >= this.s.length) break;
      const ch = this.s[this.i];
      if (ch === '[') this.header();
      else this.keyValue(this.current);
      this.endOfLine();
    }
    return this.root;
  }

  private fail(): never {
    throw new TomlError(this.line);
  }

  private peek(offset = 0): string | undefined {
    return this.s[this.i + offset];
  }

  private skipWsAndComments(newlines: boolean): void {
    while (this.i < this.s.length) {
      const ch = this.s[this.i]!;
      if (ch === ' ' || ch === '\t' || ch === '\r') this.i++;
      else if (ch === '\n' && newlines) {
        this.i++;
        this.line++;
      } else if (ch === '#') {
        while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++;
      } else break;
    }
  }

  private endOfLine(): void {
    this.skipWsAndComments(false);
    if (this.i >= this.s.length) return;
    if (this.s[this.i] !== '\n') this.fail();
    this.i++;
    this.line++;
  }

  private header(): void {
    const isArray = this.peek(1) === '[';
    this.i += isArray ? 2 : 1;
    this.skipWsAndComments(false);
    const keys = this.dottedKey();
    this.skipWsAndComments(false);
    if (this.s[this.i] !== ']') this.fail();
    this.i++;
    if (isArray) {
      if (this.s[this.i] !== ']') this.fail();
      this.i++;
    }
    const parent = this.walk(this.root, keys.slice(0, -1));
    const last = keys[keys.length - 1]!;
    if (isArray) {
      const existing = parent[last];
      const list = existing === undefined ? [] : existing;
      if (!Array.isArray(list)) this.fail();
      const table: Table = {};
      list.push(table);
      parent[last] = list;
      this.current = table;
      return;
    }
    const existing = parent[last];
    if (existing === undefined) {
      const table: Table = {};
      parent[last] = table;
      this.current = table;
    } else if (isTable(existing) && !this.defined.has(existing)) {
      this.current = existing;
    } else this.fail();
    this.defined.add(this.current);
  }

  /** Descends through `keys`, creating tables; an array of tables resolves to its last entry. */
  private walk(from: Table, keys: string[]): Table {
    let t = from;
    for (const k of keys) {
      const next = t[k];
      if (next === undefined) {
        const created: Table = {};
        t[k] = created;
        t = created;
      } else if (isTable(next)) t = next;
      else if (Array.isArray(next) && isTable(next[next.length - 1])) {
        t = next[next.length - 1] as Table;
      } else this.fail();
    }
    return t;
  }

  private keyValue(into: Table): void {
    const keys = this.dottedKey();
    this.skipWsAndComments(false);
    if (this.s[this.i] !== '=') this.fail();
    this.i++;
    this.skipWsAndComments(false);
    const value = this.value();
    const target = this.walk(into, keys.slice(0, -1));
    const last = keys[keys.length - 1]!;
    if (Object.prototype.hasOwnProperty.call(target, last)) this.fail();
    target[last] = value;
  }

  private dottedKey(): string[] {
    const keys: string[] = [];
    for (;;) {
      this.skipWsAndComments(false);
      keys.push(this.simpleKey());
      this.skipWsAndComments(false);
      if (this.s[this.i] !== '.') return keys;
      this.i++;
    }
  }

  private simpleKey(): string {
    const ch = this.s[this.i];
    if (ch === '"') return this.basicString();
    if (ch === "'") return this.literalString();
    const start = this.i;
    while (this.i < this.s.length && BARE_KEY.test(this.s[this.i]!)) this.i++;
    if (this.i === start) this.fail();
    return this.s.slice(start, this.i);
  }

  private value(): unknown {
    const ch = this.s[this.i];
    if (ch === '"') {
      return this.s.startsWith('"""', this.i) ? this.multilineBasic() : this.basicString();
    }
    if (ch === "'") {
      return this.s.startsWith("'''", this.i) ? this.multilineLiteral() : this.literalString();
    }
    if (ch === '[') return this.array();
    if (ch === '{') return this.inlineTable();
    return this.scalar();
  }

  private basicString(): string {
    this.i++;
    let out = '';
    while (this.i < this.s.length) {
      const ch = this.s[this.i]!;
      if (ch === '"') {
        this.i++;
        return out;
      }
      if (ch === '\n') this.fail();
      if (ch === '\\') {
        out += this.escape();
        continue;
      }
      out += ch;
      this.i++;
    }
    return this.fail();
  }

  private escape(): string {
    const e = this.s[this.i + 1];
    this.i += 2;
    switch (e) {
      case 'b':
        return '\b';
      case 't':
        return '\t';
      case 'n':
        return '\n';
      case 'f':
        return '\f';
      case 'r':
        return '\r';
      case 'e':
        return '\x1b';
      case '"':
        return '"';
      case '\\':
        return '\\';
      case 'u':
      case 'U': {
        const len = e === 'u' ? 4 : 8;
        const hex = this.s.slice(this.i, this.i + len);
        if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== len) this.fail();
        this.i += len;
        const code = parseInt(hex, 16);
        if (code > 0x10ffff) this.fail();
        return String.fromCodePoint(code);
      }
      default:
        return this.fail();
    }
  }

  private literalString(): string {
    this.i++;
    const end = this.s.indexOf("'", this.i);
    const nl = this.s.indexOf('\n', this.i);
    if (end < 0 || (nl >= 0 && nl < end)) this.fail();
    const out = this.s.slice(this.i, end);
    this.i = end + 1;
    return out;
  }

  private multilineBasic(): string {
    this.i += 3;
    if (this.s[this.i] === '\r') this.i++;
    if (this.s[this.i] === '\n') {
      this.i++;
      this.line++;
    }
    let out = '';
    while (this.i < this.s.length) {
      if (this.s.startsWith('"""', this.i)) {
        let quotes = 3;
        while (this.s[this.i + quotes] === '"' && quotes < 5) quotes++;
        out += '"'.repeat(quotes - 3);
        this.i += quotes;
        return out;
      }
      const ch = this.s[this.i]!;
      if (ch === '\\') {
        const rest = /^\\[ \t]*\r?\n/.exec(this.s.slice(this.i));
        if (rest) {
          this.i += rest[0].length;
          this.line++;
          while (this.i < this.s.length && /\s/.test(this.s[this.i]!)) {
            if (this.s[this.i] === '\n') this.line++;
            this.i++;
          }
          continue;
        }
        out += this.escape();
        continue;
      }
      if (ch === '\n') this.line++;
      out += ch;
      this.i++;
    }
    return this.fail();
  }

  private multilineLiteral(): string {
    this.i += 3;
    if (this.s[this.i] === '\r') this.i++;
    if (this.s[this.i] === '\n') {
      this.i++;
      this.line++;
    }
    const end = this.s.indexOf("'''", this.i);
    if (end < 0) this.fail();
    let close = end + 3;
    while (this.s[close] === "'" && close - end < 5) close++;
    const out = this.s.slice(this.i, close - 3);
    for (const c of out) if (c === '\n') this.line++;
    this.i = close;
    return out;
  }

  private array(): unknown[] {
    this.i++;
    const out: unknown[] = [];
    for (;;) {
      this.skipWsAndComments(true);
      if (this.s[this.i] === ']') {
        this.i++;
        return out;
      }
      if (this.i >= this.s.length) this.fail();
      out.push(this.value());
      this.skipWsAndComments(true);
      if (this.s[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.s[this.i] === ']') {
        this.i++;
        return out;
      }
      this.fail();
    }
  }

  /** TOML 1.0 keeps inline tables on one line; newlines are tolerated as TOML 1.1 allows. */
  private inlineTable(): Table {
    this.i++;
    const out: Table = {};
    for (;;) {
      this.skipWsAndComments(true);
      if (this.s[this.i] === '}') {
        this.i++;
        return out;
      }
      if (this.i >= this.s.length) this.fail();
      this.keyValue(out);
      this.skipWsAndComments(true);
      if (this.s[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.s[this.i] === '}') {
        this.i++;
        return out;
      }
      this.fail();
    }
  }

  private scalar(): unknown {
    const start = this.i;
    while (this.i < this.s.length && !/[,\]}\n#]/.test(this.s[this.i]!)) this.i++;
    const raw = this.s.slice(start, this.i).trim();
    this.i = start + this.s.slice(start, this.i).replace(/[ \t\r]+$/, '').length;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (/^[+-]?(inf|nan)$/.test(raw)) {
      return raw.endsWith('nan') ? NaN : raw.startsWith('-') ? -Infinity : Infinity;
    }
    const digits = raw.replace(/_/g, '');
    if (/^0x[0-9A-Fa-f]+$/.test(digits)) return parseInt(digits.slice(2), 16);
    if (/^0o[0-7]+$/.test(digits)) return parseInt(digits.slice(2), 8);
    if (/^0b[01]+$/.test(digits)) return parseInt(digits.slice(2), 2);
    if (/^[+-]?\d+$/.test(digits)) return Number(digits);
    if (/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(digits)) return Number(digits);
    if (/^\d{4}-\d{2}-\d{2}([Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|z|[+-]\d{2}:\d{2})?)?$/.test(raw)) {
      return raw;
    }
    if (/^\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) return raw;
    return this.fail();
  }
}

export function parseToml(text: string): TomlResult {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return { ok: true, value: new Parser(body).parse() };
  } catch (err) {
    if (err instanceof TomlError) return { ok: false, reason: 'syntax', line: err.line };
    throw err;
  }
}
