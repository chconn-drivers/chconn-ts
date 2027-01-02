import { DecodeError } from "../errors.js";

export type TypeNode = { name: string; args: TypeArg[] };

export type TypeArg =
  | { kind: "type"; node: TypeNode }
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "named"; name: string; node: TypeNode }
  | { kind: "enum"; name: string; value: number }
  /** `name=value`: Dynamic(max_types=N), JSON(max_dynamic_paths=N, max_dynamic_types=N). */
  | { kind: "setting"; name: string; value: number }
  /** JSON(SKIP path) and JSON(SKIP REGEXP 're'). */
  | { kind: "skip"; regexp: boolean; value: string }
  /** The function of an AggregateFunction, with any parameters: `uniq`, `quantiles(0.5, 0.9)`. */
  | { kind: "function"; name: string };

/** Deepest type nesting accepted; deeper input is a DecodeError, not a stack overflow. */
export const MAX_TYPE_DEPTH = 64;

const isIdentStart = (c: string | undefined): boolean => c !== undefined && /[A-Za-z_]/.test(c);
const isIdentPart = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_]/.test(c);
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";

/** ClickHouse backslash escapes in quoted strings and names; any other escaped character is itself. */
const UNESCAPE: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  "0": "\0",
  b: "\b",
  f: "\f",
  a: "\x07",
  e: "\x1b",
  v: "\v",
  N: "", // as the server reads it
  "\\": "\\",
  "'": "'",
  '"': '"',
  "`": "`",
  "/": "/",
  "=": "=",
};
const ESCAPE: Record<string, string> = {
  "\n": "\\n",
  "\t": "\\t",
  "\r": "\\r",
  "\0": "\\0",
  "\b": "\\b",
  "\f": "\\f",
  "\\": "\\\\",
  "'": "\\'",
};

class Parser {
  private pos = 0;
  private depth = 0;

  /** `sent`: `src` was written by a server. */
  constructor(
    private readonly src: string,
    private readonly sent: boolean,
  ) {}

  parseAll(): TypeNode {
    const node = this.type();
    this.ws();
    if (this.pos < this.src.length) this.fail("unexpected trailing input");
    return node;
  }

  private fail(msg: string): never {
    throw new DecodeError(`invalid type "${this.src}": ${msg} at offset ${this.pos}`);
  }

  private ws(): void {
    while (this.src[this.pos] === " " || this.src[this.pos] === "\t") this.pos++;
  }

  private ident(): string {
    const start = this.pos;
    if (!isIdentStart(this.src[this.pos])) this.fail("expected identifier");
    while (isIdentPart(this.src[this.pos])) this.pos++;
    return this.src.slice(start, this.pos);
  }

  private expect(ch: string): void {
    this.ws();
    if (this.src[this.pos] !== ch) this.fail(`expected '${ch}'`);
    this.pos++;
  }

  private type(): TypeNode {
    this.ws();
    return this.afterName(this.ident());
  }

  /** The rest of a JSON path after its first part: `.part` repeated, each an identifier or quoted. */
  private path(first: string): string {
    let path = first;
    while (this.src[this.pos] === ".") {
      this.pos++;
      path += `.${this.src[this.pos] === "`" ? this.quoted("`") : this.ident()}`;
    }
    return path;
  }

  private arg(parent: string): TypeArg {
    this.ws();
    const c = this.src[this.pos];
    if (c === "`") {
      const name = this.path(this.quoted("`"));
      return { kind: "named", name, node: this.type() };
    }
    if (c === "'") {
      const value = this.quoted("'");
      this.ws();
      if (this.src[this.pos] === "=") {
        this.pos++;
        this.ws();
        return { kind: "enum", name: value, value: this.int() };
      }
      return { kind: "string", value };
    }
    if (isDigit(c) || c === "-") return { kind: "number", value: this.int() };
    if (parent !== "JSON") {
      const name = this.ident();
      this.ws();
      if (this.src[this.pos] === "=") {
        this.pos++;
        this.ws();
        return { kind: "setting", name, value: this.int() };
      }
      if (isIdentStart(this.src[this.pos])) {
        return { kind: "named", name, node: this.type() };
      }
      return { kind: "type", node: this.afterName(name) };
    }
    const first = this.ident();
    // A server writes the keyword in capitals, and before 25.8 a typed path `skip` without quotes.
    if (first === "SKIP" || (!this.sent && first.toUpperCase() === "SKIP")) {
      this.ws();
      const begin = this.pos;
      const next = this.src[this.pos];
      if (next === "`" || isIdentStart(next)) {
        if (next !== "`") {
          const at = this.pos;
          const word = this.ident();
          this.ws();
          if (word.toUpperCase() === "REGEXP" && this.src[this.pos] === "'") {
            return { kind: "skip", regexp: true, value: this.quoted("'") };
          }
          this.pos = at;
        }
        const p = this.path(next === "`" ? this.quoted("`") : this.ident());
        this.ws();
        if (!this.sent || this.src[this.pos] !== "(") {
          return { kind: "skip", regexp: false, value: p };
        }
        this.pos = begin; // the type of a typed path
      }
    }
    const name = this.path(first);
    this.ws();
    if (this.src[this.pos] === "=") {
      this.pos++;
      this.ws();
      return { kind: "setting", name, value: this.int() };
    }
    if (isIdentStart(this.src[this.pos])) {
      return { kind: "named", name, node: this.type() };
    }
    return { kind: "type", node: this.afterName(name) };
  }

  /** AggregateFunction's version, if it has one (`1, sumMap, ...`), then its function. */
  private aggregate(args: TypeArg[]): void {
    this.ws();
    if (isDigit(this.src[this.pos])) {
      args.push({ kind: "number", value: this.int() });
      this.expect(",");
      this.ws();
    }
    const written = this.ident();
    let name = FUNCTIONS.get(written.toLowerCase()) ?? written;
    this.ws();
    if (this.src[this.pos] === "(") name += this.parameters();
    args.push({ kind: "function", name });
  }

  /** The parameters of a function with their parentheses, as a server writes them. */
  private parameters(): string {
    const list = this.literals(")");
    return list === "()" ? "" : list;
  }

  /** A list of literals up to `close`, with its brackets. */
  private literals(close: ")" | "]"): string {
    if (++this.depth > MAX_TYPE_DEPTH) this.fail(`nesting deeper than ${MAX_TYPE_DEPTH}`);
    let out = this.src[this.pos++] as string;
    this.ws();
    if (this.src[this.pos] !== close) {
      for (;;) {
        out += this.literal();
        this.ws();
        if (this.src[this.pos] !== ",") break;
        this.pos++;
        this.ws();
        out += ", ";
      }
    }
    this.expect(close);
    this.depth--;
    return out + close;
  }

  private literal(): string {
    const c = this.src[this.pos];
    if (c === "'") return quote(this.quoted("'"));
    if (c === "(") return this.literals(")");
    if (c === "[") return this.literals("]");
    if (this.src.startsWith("tuple(", this.pos)) {
      this.pos += "tuple".length; // how a server writes a tuple of one
      return `tuple${this.literals(")")}`;
    }
    LITERAL.lastIndex = this.pos;
    const m = LITERAL.exec(this.src);
    if (m === null) this.fail("expected a parameter");
    this.pos += m[0].length;
    const [, sign, word, number] = m as unknown as [string, string, string?, string?];
    if (number === undefined) return sign + word;
    if (/^\d+$/.test(number)) return String(BigInt(sign + number)); // -0 is 0
    return sign + formatFloat(Number(number));
  }

  /** Parse the optional argument list of a type whose name was already consumed. */
  private afterName(name: string): TypeNode {
    this.ws();
    const args: TypeArg[] = [];
    if (this.src[this.pos] === "(") {
      if (++this.depth > MAX_TYPE_DEPTH) this.fail(`nesting deeper than ${MAX_TYPE_DEPTH}`);
      this.pos++;
      this.ws();
      // `Tuple()`: the empty tuple is the only type written with empty parentheses.
      if (this.src[this.pos] === ")") {
        this.pos++;
        this.depth--;
        return { name, args };
      }
      if (name === "AggregateFunction") this.aggregate(args);
      else args.push(this.arg(name));
      for (;;) {
        this.ws();
        const c = this.src[this.pos];
        if (c === ",") {
          this.pos++;
          args.push(this.arg(name));
        } else if (c === ")") {
          this.pos++;
          break;
        } else {
          this.fail("expected ',' or ')'");
        }
      }
      this.depth--;
    }
    return { name, args };
  }

  private int(): number {
    const start = this.pos;
    if (this.src[this.pos] === "-") this.pos++;
    const digits = this.pos;
    while (isDigit(this.src[this.pos])) this.pos++;
    if (this.pos === digits) this.fail("expected integer");
    return Number(this.src.slice(start, this.pos));
  }

  /** The text of a run of `\xHH`, from after its first `\x`: a character may take several. */
  private hexBytes(): string {
    HEX_BYTES.lastIndex = this.pos;
    const run = HEX_BYTES.exec(this.src)?.[0];
    if (run === undefined) this.fail("expected two hex digits");
    const bytes = Uint8Array.from(run.split("\\x"), (h) => Number.parseInt(h, 16));
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      this.pos += run.length;
      return text;
    } catch {
      return this.fail("escaped bytes that are not UTF-8");
    }
  }

  /**
   * A `q`-quoted string: backslash escapes (UNESCAPE, `\xHH`) and a doubled `q` stand for one
   * character. The backslash of any other escape is kept, as the server does.
   */
  private quoted(q: string): string {
    this.expect(q);
    let out = "";
    for (;;) {
      const c = this.src[this.pos];
      if (c === undefined) this.fail("unterminated string");
      this.pos++;
      if (c === q) {
        if (this.src[this.pos] !== q) return out;
        out += q;
        this.pos++;
      } else if (c === "\\") {
        const next = this.src[this.pos];
        if (next === undefined) this.fail("unterminated string");
        this.pos++;
        if (next === "x") {
          out += this.hexBytes();
        } else {
          out += UNESCAPE[next] ?? `\\${next}`;
        }
      } else {
        out += c;
      }
    }
  }
}

/** The server's names of common functions that are written in any case, as in `SUM`. */
const FUNCTIONS = new Map([
  ["count", "count"],
  ["sum", "sum"],
  ["avg", "avg"],
  ["min", "min"],
  ["max", "max"],
  ["any_value", "any"],
  ["first_value", "any"],
  ["last_value", "anyLast"],
]);

const HEX_BYTES = /[0-9a-fA-F]{2}(?:\\x[0-9a-fA-F]{2})*/y;

/** A parameter that is not a string or a list: its sign, then a word or a number. */
const LITERAL =
  /(-?)(?:(true|false|NULL|inf|nan)|((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?))(?![\w.])/y;

/** A Float64 as the server writes it: as JavaScript does, but for `1.` and `1e21`. */
function formatFloat(n: number): string {
  const s = String(n).replace("e+", "e");
  return /^\d+$/.test(s) ? `${s}.` : s;
}

const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

/** @internal RangeError when `s` has an unpaired surrogate: UTF-8 has none, it would be changed. */
export function checkText(s: string, what: string): void {
  if (UNPAIRED_SURROGATE.test(s))
    throw new RangeError(`${what} ${JSON.stringify(s)} has an unpaired surrogate`);
}

export function parseType(type: string): TypeNode {
  checkText(type, "type");
  return new Parser(type, false).parseAll();
}

/** @internal `parseType` for a type that a server wrote: see `Parser.arg` for JSON's `skip`. */
export function parseSentType(type: string): TypeNode {
  checkText(type, "type");
  return new Parser(type, true).parseAll();
}

/** Single-quotes `s` as ClickHouse writes it in type strings (see UNESCAPE). */
export function quote(s: string): string {
  checkText(s, "name");
  let out = "'";
  for (const c of s) out += ESCAPE[c] ?? c;
  return `${out}'`;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The identifiers that a server (26.8; older ones have fewer) writes in back quotes. */
const QUOTED = /^(?:all|distinct|from|null|select|table|values)$/i;

/**
 * A Tuple element name: as is when the server writes it so, otherwise backtick-quoted. `bare` are
 * words (lower case) that an older server has without quotes.
 */
export const quoteIdent = (s: string, bare: readonly string[] = []): string => {
  if (IDENT.test(s) && (!QUOTED.test(s) || bare.includes(s.toLowerCase()))) return s;
  checkText(s, "name");
  return `\`${s.replace(/[\\`]/g, "\\$&")}\``;
};

/** A JSON typed path: quoted as `quoteIdent` does, and also when it reads as the SKIP keyword. */
export const quoteJsonPath = (s: string, bare: readonly string[] = []): string =>
  s.toUpperCase() === "SKIP" && !bare.includes("skip") ? `\`${s}\`` : quoteIdent(s, bare);

function formatArg(arg: TypeArg, parent: string, bare: readonly string[]): string {
  switch (arg.kind) {
    case "type":
      return formatTypeAs(arg.node, bare);
    case "number":
      return String(arg.value);
    case "string":
      return quote(arg.value);
    case "named":
      return `${(parent === "JSON" ? quoteJsonPath : quoteIdent)(arg.name, bare)} ${formatTypeAs(arg.node, bare)}`;
    case "enum":
      return `${quote(arg.name)} = ${arg.value}`;
    case "setting":
      return `${arg.name}=${arg.value}`;
    case "function":
      return arg.name;
    case "skip":
      return arg.regexp ? `SKIP REGEXP ${quote(arg.value)}` : `SKIP ${quoteIdent(arg.value, bare)}`;
  }
}

export function formatType(node: TypeNode): string {
  return formatTypeAs(node, []);
}

/** @internal `formatType` for a server that writes the words `bare` (see quoteIdent) without quotes. */
export function formatTypeAs(node: TypeNode, bare: readonly string[]): string {
  if (node.args.length === 0) return node.name === "Tuple" ? "Tuple()" : node.name;
  return `${node.name}(${node.args.map((a) => formatArg(a, node.name, bare)).join(", ")})`;
}

/** @internal `t` with the values of its Enums by number, as an EnumColumn names itself. */
export function sortEnums(t: TypeNode): TypeNode {
  const args = t.args.map((a) =>
    a.kind === "type" || a.kind === "named" ? { ...a, node: sortEnums(a.node) } : a,
  );
  const value = (a: TypeArg): number => (a.kind === "enum" ? a.value : 0);
  if (t.name.startsWith("Enum")) args.sort((a, b) => value(a) - value(b));
  return { name: t.name, args };
}

/** @internal Whether the server lists the values of an Enum in the type string `type` otherwise. */
export function hasUnsortedEnum(type: string): boolean {
  if (!type.includes("Enum")) return false;
  const t = parseSentType(type);
  return formatType(sortEnums(t)) !== formatType(t);
}

/** The levels the geo types that are Arrays take, themselves included. */
const GEO_LEVELS: Record<string, number> = {
  Ring: 2,
  LineString: 2,
  MultiLineString: 3,
  Polygon: 3,
  MultiPolygon: 4,
};

function levels(t: TypeNode): number {
  let below = 0;
  for (const a of t.args) {
    if (a.kind === "type" || a.kind === "named") below = Math.max(below, levels(a.node));
  }
  // Nested is an Array of a Tuple.
  return Math.max(GEO_LEVELS[t.name] ?? 1, (t.name === "Nested" ? 2 : 1) + below);
}

/** @internal Whether `createColumn` refuses `type`, the type of a column, for its nesting. */
export function isTooDeep(type: string): boolean {
  // Each level but a geo type's own and the second of a Nested has a parenthesis: most types are not
  // parsed again.
  const nested = type.split("Nested(").length - 1;
  if (type.split("(").length + nested + 3 <= MAX_TYPE_DEPTH) return false;
  try {
    return levels(parseType(type)) > MAX_TYPE_DEPTH;
  } catch (e) {
    if (e instanceof DecodeError) return true;
    throw e;
  }
}
