import { DecodeError, NeedMoreData, UnsupportedTypeError } from "../errors.js";
import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";
import { isForeignBytes, StringColumn } from "./string.js";
import type { TypeNode } from "./type-parser.js";

/**
 * How many bytes the state at `b[at]` takes at least, of which `have` are there: its size, when
 * that is not more than `have`.
 */
type StateSize = (b: Uint8Array, at: number, have: number) => number;

const fixed =
  (n: number): StateSize =>
  () =>
    n;

const uvarint: StateSize = (b, at, have) => {
  for (let i = 0; i < have; i++) {
    const byte = b[at + i] as number;
    // The tenth byte has the last bit of the 64.
    if (i === 9 && byte > 1) throw new DecodeError("the varint of a count is over 64 bits");
    if (byte < 0x80) return i + 1;
  }
  return have + 1;
};

/** A byte, and what `size` is of when that is not 0. */
const afterFlag =
  (size: StateSize): StateSize =>
  (b, at, have) =>
    have === 0 || b[at] === 0 ? 1 : 1 + size(b, at + 1, have - 1);

/** An Int32 length, negative for no value, and the string. */
const string: StateSize = (b, at, have) =>
  have < 4 ? 4 : 4 + Math.max(0, new DataView(b.buffer, b.byteOffset + at, 4).getInt32(0, true));

const SIZES = new Map<string, number>([
  ["Int8", 1],
  ["Int16", 2],
  ["Int32", 4],
  ["Int64", 8],
  ["Int128", 16],
  ["Int256", 32],
  ["UInt8", 1],
  ["UInt16", 2],
  ["UInt32", 4],
  ["UInt64", 8],
  ["UInt128", 16],
  ["UInt256", 32],
  ["Float32", 4],
  ["Float64", 8],
  ["BFloat16", 2],
  ["Bool", 1],
  ["Enum8", 1],
  ["Enum16", 2],
  ["Date", 2],
  ["Date32", 4],
  ["DateTime", 4],
  ["DateTime64", 8],
  ["Time", 4],
  ["Time64", 8],
  ["UUID", 16],
  ["IPv4", 4],
  ["IPv6", 16],
  ["Decimal32", 4],
  ["Decimal64", 8],
  ["Decimal128", 16],
  ["Decimal256", 32],
]);

/** The server's limit of the N of FixedString(N). */
const MAX_FIXED_STRING = 0xffffff;

/** The size of a value of type `t`, or 0 when that is not fixed. */
function valueSize({ name, args }: TypeNode): number {
  const n = args[0]?.kind === "number" ? args[0].value : 0;
  if (name === "FixedString") return n <= MAX_FIXED_STRING ? n : 0;
  if (name === "Decimal") return n <= 9 ? 4 : n <= 18 ? 8 : n <= 38 ? 16 : 32;
  if (name.startsWith("Interval")) return 8;
  return SIZES.get(name) ?? 0;
}

/** The size of a sum of values of type `t`, or 0. */
function sumSize(t: TypeNode): number {
  const n = valueSize(t);
  if (n === 0) return 0;
  return Math.max(n, /^(?:Decimal|DateTime64|Time64)/.test(t.name) ? 16 : 8);
}

/** The size of the states of a function of one argument, or undefined when it is not known. */
function stateSize(fn: string, arg: TypeNode): StateSize | undefined {
  const inner = arg.args[0];
  if (arg.name === "LowCardinality" && inner?.kind === "type") return stateSize(fn, inner.node);
  if (arg.name === "Nullable" && inner?.kind === "type") {
    // A byte tells whether there was a value that is not NULL.
    const size = stateSize(fn, inner.node);
    return size && afterFlag(size);
  }
  switch (fn) {
    case "sum": {
      const n = sumSize(arg);
      return n > 0 ? fixed(n) : undefined;
    }
    case "avg": {
      const n = sumSize(arg);
      if (n === 0) return undefined;
      return (b, at, have) => (have < n ? n : n + uvarint(b, at + n, have - n));
    }
    case "min":
    case "max":
    case "any":
    case "anyLast": {
      if (arg.name === "String") return string;
      const n = valueSize(arg);
      return n > 0 ? afterFlag(fixed(n)) : undefined;
    }
  }
  return undefined;
}

/**
 * AggregateFunction(f, T...): the states of an aggregate function, each the bytes that
 * `CAST(state AS String)` gives. The server writes them one after another without their lengths,
 * so a state is only read when its function tells where it ends: those of `count`, and of `sum`,
 * `avg`, `min`, `max`, `any` and `anyLast` of a type of a fixed size (or, but for the first two, of
 * a String). Reading rows of any other is an UnsupportedTypeError; they can be appended.
 */
export class AggregateFunctionColumn implements Column<Uint8Array> {
  readonly type: string;
  private readonly fn: string;
  private readonly size: StateSize | undefined;
  private readonly states = new StringColumn();

  /** @internal Use `createColumn`. */
  constructor(type: string, fn: string, args: TypeNode[]) {
    this.type = type;
    this.fn = fn;
    const [arg] = args;
    if (fn === "count") this.size = uvarint;
    else if (arg !== undefined && args.length === 1) this.size = stateSize(fn, arg);
  }

  get length(): number {
    return this.states.length;
  }

  /** Row `i`'s state, no copy. Only valid until the next mutation (append, reset, decode). */
  at(i: number): Uint8Array {
    return this.states.bytesAt(i);
  }

  /** As `at`. */
  bytesAt(i: number): Uint8Array {
    return this.states.bytesAt(i);
  }

  /** Appends a state. The server cannot tell one of another function or type from its own. */
  append(value: Uint8Array): void {
    const why = this.refusal(value);
    if (why !== undefined) throw atRow(new RangeError(why), this.length);
    this.states.appendBytes(value);
  }

  /** Why `value` is not one state: the server would take what follows it as a part of it. */
  private refusal(value: Uint8Array): string | undefined {
    if (!(value instanceof Uint8Array) && !isForeignBytes(value)) {
      return `${this.type} expects a Uint8Array, got ${typeof value}`;
    }
    const n = value.length;
    if (n === 0) return `an empty value is not a state of ${this.fn}`;
    let size: number;
    try {
      size = this.size?.(value, 0, n) ?? n;
    } catch (e) {
      if (e instanceof DecodeError) return e.message;
      throw e;
    }
    if (size === n) return undefined;
    return `a state of ${this.fn} has ${size > n ? "at least " : ""}${size} bytes, got ${n}`;
  }

  /** @internal */
  appendDefault(): void {
    throw atRow(new RangeError(`${this.type} has no default value`), this.length);
  }

  /** @internal */
  truncate(length: number): void {
    this.states.truncate(length);
  }

  reset(): void {
    this.states.reset();
  }

  /** @internal */
  readPrefix(_r: ByteReader): void {}

  /** @internal */
  writePrefix(_w: ByteWriter): void {}

  /** @internal On any error the reader and the column are unchanged. */
  decode(r: ByteReader, rows: number): void {
    const size = this.size;
    if (rows > 0 && size === undefined) {
      throw new UnsupportedTypeError(
        this.type,
        undefined,
        "select CAST(column AS String) for the state, or finalizeAggregation(column) for its result",
      );
    }
    const src = r.buffer;
    const begin = r.offset;
    // Every state takes at least one byte; don't allocate from a count the data cannot hold.
    if (rows > r.remaining()) throw new NeedMoreData(begin + rows);
    const ends = new Float64Array(rows);
    let pos = begin;
    for (let i = 0; i < rows; i++) {
      const have = src.length - pos;
      const n = (size as StateSize)(src, pos, have);
      pos += n;
      if (n > have) throw new NeedMoreData(pos);
      ends[i] = pos;
    }
    this.states.reset();
    let start = begin;
    for (const end of ends) {
      this.states.appendBytes(src.subarray(start, end));
      start = end;
    }
    r.offset = pos;
  }

  /** @internal */
  encode(w: ByteWriter): void {
    for (let i = 0; i < this.length; i++) w.bytes(this.states.bytesAt(i));
  }
}
