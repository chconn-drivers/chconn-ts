import { AggregateFunctionColumn } from "../../columns/aggregate-function.js";
import { ArrayColumn } from "../../columns/array.js";
import { BFloat16Column } from "../../columns/bfloat16.js";
import type { Column } from "../../columns/column.js";
import {
  Date32Column,
  DateColumn,
  DateTime64Column,
  DateTimeColumn,
} from "../../columns/datetime.js";
import { DecimalColumn } from "../../columns/decimal.js";
import { DynamicColumn } from "../../columns/dynamic.js";
import { EnumColumn } from "../../columns/enum.js";
import { IntervalColumn } from "../../columns/interval.js";
import { IPv6Column } from "../../columns/ip.js";
import { byBytes, JsonColumn } from "../../columns/json.js";
import { LowCardinalityColumn } from "../../columns/low-cardinality.js";
import { MapColumn } from "../../columns/map.js";
import { NothingColumn } from "../../columns/nothing.js";
import { NullableColumn } from "../../columns/nullable.js";
import {
  BoolColumn,
  Float32Column,
  Float64Column,
  Int64Column,
  UInt64Column,
} from "../../columns/numeric.js";
import { SharedVariantColumn, sharedValueColumn } from "../../columns/shared-variant.js";
import { SimpleAggregateFunctionColumn } from "../../columns/simple-aggregate.js";
import { FixedStringColumn, StringColumn } from "../../columns/string.js";
import { Time64Column, TimeColumn } from "../../columns/time.js";
import { TupleColumn } from "../../columns/tuple.js";
import { parseType } from "../../columns/type-parser.js";
import { VariantColumn } from "../../columns/variant.js";
import { Int128Column, Int256Column, UInt128Column, UInt256Column } from "../../columns/wide.js";

/**
 * The server's JSON output settings the renderer follows. Read once per TCP compat client from
 * `system.settings` (see `jsonOutputDefaults`), so the server's own defaults decide the output.
 */
export interface JsonOutputDefaults {
  /** json_type_escape_dots_in_keys: a JSON path's `%2E` prints as a dot within its key. */
  escapeDotsInKeys: boolean;
  /** output_format_json_quote_64bit_integers: (U)Int64/128/256 as strings. */
  quote64bit: boolean;
  /** output_format_json_quote_decimals */
  quoteDecimals: boolean;
  /** output_format_json_quote_64bit_floats: Float64 as strings. */
  quote64bitFloats: boolean;
  /** output_format_json_quote_denormals: nan/inf as "nan"/"inf" strings instead of null. */
  quoteDenormals: boolean;
  /** output_format_json_named_tuples_as_objects */
  namedTuplesAsObjects: boolean;
  dateTimeOutputFormat: "simple";
  /** The timezone of DateTime columns without one: session_timezone, else the server's. */
  timezone: string;
}

/** @internal Renders rows of one column as decoded (compile again after the column changes). */
export interface Renderer {
  compact(row: number): string;
  /** The JSON format's `data` section: Array/Map/Tuple values over several lines. */
  pretty(row: number, indent: number): string;
  /** Plain text (ClickHouse's serializeText), as a top-level Map key is written. */
  text(row: number): string;
  /** Quoted text (Values style), as an element of an Array/Tuple/Map Map key is written. */
  quoted(row: number): string;
  /** The value `JSON.parse` gives for `compact(row)`, built without the text. */
  value(row: number): unknown;
  /**
   * `value` of rows [from, to) into `out` from index 0, in one loop: only where every value is a
   * string, number, boolean or null, so a value read twice may be the same one.
   */
  fill?(out: unknown[], from: number, to: number): void;
}

/** `fill` by calling `value` for each row. */
const fillWith =
  (value: (row: number) => unknown) =>
  (out: unknown[], from: number, to: number): void => {
    for (let r = from; r < to; r++) out[r - from] = value(r);
  };

// ignoreBOM: a value's leading byte order mark is text, which the server prints.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

const CONTROL = Array.from({ length: 32 }, (_, c) => {
  const short: Record<number, string> = { 8: "\\b", 9: "\\t", 10: "\\n", 12: "\\f", 13: "\\r" };
  return short[c] ?? `\\u${c.toString(16).toUpperCase().padStart(4, "0")}`;
});

/**
 * `s` as ClickHouse writes a JSON string: `"`, `\` and `/` escaped, control characters as \b \f
 * \n \r \t or \u00XX (upper-case hex), U+2028/U+2029 escaped, DEL and everything else as is.
 */
export function jsonString(s: string): string {
  let out = '"';
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let esc: string | undefined;
    if (c < 0x20) esc = CONTROL[c];
    else if (c === 0x22) esc = '\\"';
    else if (c === 0x5c) esc = "\\\\";
    else if (c === 0x2f) esc = "\\/";
    else if (c === 0x2028) esc = "\\u2028";
    else if (c === 0x2029) esc = "\\u2029";
    else continue;
    out += s.slice(from, i) + esc;
    from = i + 1;
  }
  return `${out}${s.slice(from)}"`;
}

/**
 * @internal Sets `o[key]` as `JSON.parse` does: an own data property, also where an assignment
 * would reach `Object.prototype` (its `__proto__` setter, or a property defined there).
 */
export function setKey(o: Record<string, unknown>, key: string, value: unknown): void {
  if (Object.hasOwn(Object.prototype, key)) {
    Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });
  } else o[key] = value;
}

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Whether `b[j]` is a continuation byte in `[lo, hi]`. */
function cont(b: Uint8Array, j: number, lo = 0x80, hi = 0xbf): boolean {
  const x = b[j];
  return x !== undefined && x >= lo && x <= hi;
}

/** Length of the well-formed UTF-8 character at `b[i]`, or 0 if none starts there. */
function charLength(b: Uint8Array, i: number): number {
  const b0 = b[i] as number;
  if (b0 < 0x80) return 1;
  if (b0 >= 0xc2 && b0 <= 0xdf) return cont(b, i + 1) ? 2 : 0;
  if (b0 >= 0xe0 && b0 <= 0xef) {
    const ok =
      b0 === 0xe0
        ? cont(b, i + 1, 0xa0)
        : b0 === 0xed
          ? cont(b, i + 1, 0x80, 0x9f)
          : cont(b, i + 1);
    return ok && cont(b, i + 2) ? 3 : 0;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    const ok =
      b0 === 0xf0
        ? cont(b, i + 1, 0x90)
        : b0 === 0xf4
          ? cont(b, i + 1, 0x80, 0x8f)
          : cont(b, i + 1);
    return ok && cont(b, i + 2) && cont(b, i + 3) ? 4 : 0;
  }
  return 0;
}

/**
 * Bytes as ClickHouse's WriteBufferValidUTF8 leaves them (JSON and JSONCompact output): invalid
 * bytes are dropped one at a time, and each run of them becomes a single U+FFFD.
 */
function validUtf8(b: Uint8Array): string {
  try {
    return strict.decode(b);
  } catch {
    // has invalid bytes
  }
  let out = "";
  let start = 0;
  let replaced = false;
  for (let i = 0; i < b.length; ) {
    const n = charLength(b, i);
    if (n > 0) {
      i += n;
      continue;
    }
    if (i > start) {
      out += decoder.decode(b.subarray(start, i));
      replaced = false;
    }
    if (!replaced) out += "\uFFFD";
    replaced = true;
    start = ++i;
  }
  return out + decoder.decode(b.subarray(start));
}

/**
 * @internal Text that reached us already decoded (column names, types and Enum names from the TCP
 * header), as WriteBufferValidUTF8 leaves it: the decoder made each invalid byte sequence one or
 * more U+FFFD, where the server writes one per run. A U+FFFD that was in the text itself, next to
 * invalid bytes, merges with them too, which the server would not do.
 */
export const validUtf8Text = (s: string): string =>
  s.includes("\uFFFD\uFFFD") ? s.replace(/\uFFFD{2,}/g, "\uFFFD") : s;

/**
 * String/FixedString bytes as text. JSON and JSONCompact validate UTF-8 (`validUtf8`); the other
 * formats pass invalid bytes through, which a JS string cannot hold, so they become U+FFFD exactly
 * as a UTF-8 decoder reading the response would make them.
 */
const bytesText = (b: Uint8Array, valid: boolean): string =>
  valid ? validUtf8(b) : decoder.decode(b);

/** @internal Float64 text: shortest round-trip digits, exponent without '+', -0 kept. Finite only. */
export function float64Text(x: number): string {
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  return String(x).replace("e+", "e");
}

const f32Bits = new Uint32Array(1);
const f32Value = new Float32Array(f32Bits.buffer);

/**
 * Float32 text: the shortest decimal inside the Float32's rounding interval (its ends included
 * when the mantissa is even), the closest to `x` of those (ties to even), laid out as Float64's.
 * Finite only.
 */
const float32Text = (x: number): string => float64Text(float32Value(x));

/**
 * The double that Float32 `x`'s text reads back as (finite only): that shortest decimal, rounded
 * to a double. Its Float64 text is the decimal's own digits, the shortest that read back as it.
 */
function float32Value(x: number): number {
  if (x === 0) return x;
  const ax = Math.abs(x);
  f32Value[0] = ax;
  const bits = f32Bits[0] as number;
  f32Bits[0] = bits - 1;
  const prev = f32Value[0] as number;
  f32Bits[0] = bits + 1;
  // Past the largest Float32 the next step would be 2^128.
  const next = bits === 0x7f7fffff ? 2 ** 128 : (f32Value[0] as number);
  // The midpoints to the neighbours: exact in Float64, as Float32 has 24 bits.
  const lo = (ax + prev) / 2;
  const hi = (ax + next) / 2;
  const closed = (bits & 1) === 0;
  const v = shortestFast(ax, lo, hi, closed) ?? shortestExact(ax, lo, hi, closed);
  return x < 0 ? -v : v;
}

/**
 * Whether the decimal `d * 10^k`, read back as `v`, is inside the interval: 1 or 0, or NaN when it
 * reads back as an end and may be on either side of it. `Number()` is monotonic, so a decimal that
 * reads back strictly above or below a double is exactly so. An integer below 2^53 reads back as
 * itself.
 */
function inside(v: number, k: number, lo: number, hi: number, closed: boolean): number {
  if (v > lo && v < hi) return 1;
  if (v !== lo && v !== hi) return 0;
  return k >= 0 && v < 2 ** 53 ? (closed ? 1 : 0) : Number.NaN;
}

/** 10^0 .. 10^22: the powers of ten a double holds exactly. */
const POW10 = Array.from({ length: 23 }, (_, i) => Number(`1e${i}`));

/** `d * 10^k` as a double, rounded correctly as `Number()` of its text would be. */
function decimalValue(d: number, k: number): number {
  // With both factors exact (d < 2^53), one multiplication or division rounds correctly.
  if (k >= 0 && k <= 22) return d * (POW10[k] as number);
  if (k < 0 && k >= -22) return d / (POW10[-k] as number);
  return Number(`${d}e${k}`);
}

/** Whether `d9 * 10^exp` (0 < d9 < 10^9), which reads back as Float32 `ax`, is exactly `ax`. */
function isNineDigits(ax: number, d9: number, exp: number): boolean {
  // A product below 2^53 is an exact integer; ax is then exactly it or not at all.
  if (exp >= 0) {
    const v = d9 * (POW10[exp] ?? Number.POSITIVE_INFINITY);
    return v < 2 ** 53 && v === ax;
  }
  // ax * 10^m has at most 24 + 28 bits for m <= 12. For m > 12, d9 / 10^m is not a binary fraction
  // (5^m does not divide d9), so it cannot be ax.
  return -exp <= 12 && ax * (POW10[-exp] as number) === d9;
}

/**
 * The p-digit decimal nearest to `ax`, if it is inside the interval: its value, -1 if no p-digit
 * decimal is inside, NaN if only exact arithmetic can tell. `d9 * 10^exp` (as a double: `v9`) is
 * `ax` correctly rounded to nine digits, so rounding it half up gives the nearest p-digit decimal,
 * unless its dropped digits are exactly 5 then zeros: then `ax` against `v9` decides.
 */
function probe(
  d9: number,
  exp: number,
  v9: number,
  p: number,
  ax: number,
  lo: number,
  hi: number,
  closed: boolean,
): number {
  // Integers below 10^9: the division is exact enough for floor, the rest exact.
  const unit = POW10[9 - p] as number;
  let d = Math.floor(d9 / unit);
  const rest = d9 - d * unit;
  const half = unit / 2;
  if (rest === half) {
    // Half way at nine digits: ax is above or below that, or a tie at p digits (to even).
    if (ax === v9) {
      if (!isNineDigits(ax, d9, exp)) return Number.NaN;
      if (d % 2 === 1) d++;
    } else if (ax > v9) d++;
  } else if (rest > half) d++;
  const k = exp + 9 - p;
  const v = decimalValue(d, k);
  const near = inside(v, k, lo, hi, closed);
  if (near !== 0) return near === 1 ? v : Number.NaN;
  // A symmetric interval that misses the nearest decimal misses the next one too. Only a lopsided
  // one (at a power of two it reaches twice as far above x) can hold the decimal above.
  if (v > ax || hi - ax === ax - lo) return -1;
  const up = decimalValue(d + 1, k);
  const next = inside(up, k, lo, hi, closed);
  return next === 1 ? up : next === 0 ? -1 : Number.NaN;
}

/**
 * The shortest decimal (as the double it reads back as) from correctly rounded candidates, or
 * undefined when exact arithmetic must decide: a candidate reads back as an interval end, or `ax`
 * may be a tie at the shortest length (ClickHouse rounds a tie to even).
 */
function shortestFast(ax: number, lo: number, hi: number, closed: boolean): number | undefined {
  const s = ax.toExponential(8);
  const d9 = Number(s.charAt(0) + s.slice(2, 10));
  const exp = Number(s.slice(11)) - 8;
  const v9 = decimalValue(d9, exp);
  // Some p-digit decimal is inside for every p from the shortest on: search for the shortest. The
  // nearest nine-digit decimal always is inside. Most Float32 values need 7 or 8 digits: try those
  // first, then bisect.
  let low = 1;
  let high = 9;
  let v = v9;
  let p = 8;
  while (low < high) {
    const r = probe(d9, exp, v9, p, ax, lo, hi, closed);
    if (Number.isNaN(r)) return undefined;
    if (r < 0) low = p + 1;
    else {
      high = p;
      v = r;
    }
    p = high === 8 ? 7 : (low + high) >> 1;
  }
  if (high === 9) {
    // probe() rules out ties below nine digits; a tie at nine means ax has ten digits, the last a 5.
    if (inside(v9, exp, lo, hi, closed) !== 1) return undefined;
    const t = ax.toExponential(9);
    if (t.charCodeAt(10) === 0x35 && Number(t) === ax) return undefined;
  }
  return v;
}

/** Whether the decimal `c` is inside the interval from `low` to `high`. */
function insideExact(
  c: [bigint, number],
  low: [bigint, number],
  high: [bigint, number],
  closed: boolean,
): boolean {
  const a = compareDecimal(c, low);
  const b = compareDecimal(c, high);
  return closed ? a >= 0 && b <= 0 : a > 0 && b < 0;
}

/** The shortest decimal by exact (BigInt) arithmetic: slow, for the cases `shortestFast` leaves. */
function shortestExact(ax: number, lo: number, hi: number, closed: boolean): number {
  const exact = exactDecimal(ax);
  const low = exactDecimal(lo);
  const high = exactDecimal(hi);
  for (let p = 1; p <= 9; p++) {
    const [d, e] = roundHalfEven(exact, p);
    // The nearest p-digit decimal; at a power of two the interval is lopsided, so a neighbour may
    // be inside when the nearest is not.
    for (const c of [[d, e], ...neighbours(d, e, p)] as [bigint, number][]) {
      if (insideExact(c, low, high, closed)) return Number(`${c[0]}e${c[1]}`);
    }
  }
  throw new Error("unreachable: a nine-digit decimal is always inside a Float32's interval");
}

/** The sign of a - b, for decimals as [digits, exponent]. */
function compareDecimal([a, ea]: [bigint, number], [b, eb]: [bigint, number]): number {
  const m = Math.min(ea, eb);
  const x = a * 10n ** BigInt(ea - m);
  const y = b * 10n ** BigInt(eb - m);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** |x| exactly, as digits and a power-of-ten exponent (|x| = digits * 10^exp). */
function exactDecimal(x: number): [bigint, number] {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, Math.abs(x));
  const bits = view.getBigUint64(0);
  const biased = Number(bits >> 52n);
  let mant = bits & ((1n << 52n) - 1n);
  if (biased !== 0) mant |= 1n << 52n;
  const e2 = (biased === 0 ? 1 : biased) - 1075;
  if (e2 >= 0) return [mant << BigInt(e2), 0];
  return [mant * 5n ** BigInt(-e2), e2];
}

/** `digits * 10^exp` rounded half to even to `p` significant digits. */
function roundHalfEven([digits, exp]: [bigint, number], p: number): [bigint, number] {
  const drop = digits.toString().length - p;
  if (drop <= 0) return [digits, exp];
  const unit = 10n ** BigInt(drop);
  let q = digits / unit;
  const rem = digits % unit;
  const half = unit / 2n;
  if (rem > half || (rem === half && q % 2n === 1n)) q++;
  return [q, exp + drop];
}

/** The p-digit decimals either side of `d * 10^e`. */
function neighbours(d: bigint, e: number, p: number): [bigint, number][] {
  const down: [bigint, number] =
    d - 1n < 10n ** BigInt(p - 1) ? [10n ** BigInt(p) - 1n, e - 1] : [d - 1n, e];
  return [down, [d + 1n, e]];
}

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

const clamp = (x: number, min: number, max: number): number => Math.min(Math.max(x, min), max);

/** Days of 0000-01-01 and 9999-12-31, the first and last date the server prints. */
const DAY_MIN = -719_528;
const DAY_MAX = 2_932_896;
/** Unix time of 0000-01-01 00:00:00 and 9999-12-31 23:59:59. */
const SEC_MIN = DAY_MIN * 86_400;
const SEC_MAX = DAY_MAX * 86_400 + 86_399;
/**
 * 1800-01-01: every timezone has its local mean time before it. Intl gives years before 1 without
 * their era, and Date.UTC reads the years 0 to 99 as 1900 to 1999.
 */
const LMT_SEC = -5_364_662_400;

/** `YYYY-MM-DD` of a day since the epoch, clamped to the dates the server prints. */
function ymd(day: number): string {
  const t = new Date(clamp(day, DAY_MIN, DAY_MAX) * 86_400_000);
  const y = String(t.getUTCFullYear()).padStart(4, "0");
  return `${y}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
}

/** Wall-clock time in a timezone, from Intl (ICU tzdata), with a per-day offset cache. */
class Zone {
  /** The offset in seconds of a zone that has one, which Intl does not know by the server's name. */
  private readonly fixed: number | undefined;
  private readonly fmt: Intl.DateTimeFormat | undefined;
  /** Day number → that day's offset, or undefined when it changes during the day. */
  private readonly days = new Map<number, number | undefined>();

  constructor(name: string) {
    this.fixed = name === "UTC" ? 0 : fixedOffset(name);
    this.fmt =
      this.fixed !== undefined
        ? undefined
        : new Intl.DateTimeFormat("en-US", {
            timeZone: name,
            hourCycle: "h23",
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "numeric",
            second: "numeric",
          });
  }

  /** Offset from UTC in seconds at Unix time `sec`. */
  private offsetAt(sec: number): number {
    if (this.fmt === undefined) return this.fixed ?? 0;
    const p: Record<string, string> = {};
    for (const part of this.fmt.formatToParts(sec * 1000)) p[part.type] = part.value;
    const local = Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      Number(p.hour),
      Number(p.minute),
      Number(p.second),
    );
    return local / 1000 - sec;
  }

  private offset(sec: number): number {
    if (sec < LMT_SEC) return this.offset(LMT_SEC);
    const day = Math.floor(sec / 86400);
    if (!this.days.has(day)) {
      const start = this.offsetAt(day * 86400);
      if (this.days.size >= 4096) this.days.clear();
      this.days.set(day, start === this.offsetAt(day * 86400 + 86399) ? start : undefined);
    }
    return this.days.get(day) ?? this.offsetAt(sec);
  }

  /** The last day `format` printed, and its `YYYY-MM-DD `. */
  private day = Number.NaN;
  private dayText = "";

  /** `YYYY-MM-DD hh:mm:ss` of Unix time `sec` (an integer). */
  format(sec: number): string {
    // A day past the bounds: enough for any offset, and a time Intl takes.
    const near = clamp(sec, SEC_MIN - 86_400, SEC_MAX + 86_400);
    const local = clamp(near + this.offset(near), SEC_MIN, SEC_MAX);
    const day = Math.floor(local / 86400);
    if (day !== this.day) {
      this.day = day;
      this.dayText = `${ymd(day)} `;
    }
    const s = local - day * 86400;
    return `${this.dayText}${pad2(Math.floor(s / 3600))}:${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}`;
  }
}

/** The offset in seconds of `Fixed/UTC+hh:mm:ss`, the server's zones of one offset. */
function fixedOffset(name: string): number | undefined {
  const m = /^Fixed\/UTC([+-])(\d\d):(\d\d):(\d\d)$/.exec(name);
  if (m === null) return undefined;
  const offset = Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]);
  return m[1] === "-" ? -offset : offset;
}

const zones = new Map<string, Zone>();

function zone(name: string): Zone {
  let z = zones.get(name);
  if (z === undefined) {
    z = new Zone(name);
    zones.set(name, z);
  }
  return z;
}

/** The timezone argument of a DateTime/DateTime64 type, if it has one. */
function typeTimezone(type: string): string | undefined {
  for (const a of parseType(type).args) if (a.kind === "string") return a.value;
  return undefined;
}

const QUOTED_ESCAPE: Record<string, string> = {
  "'": "\\'",
  "\\": "\\\\",
  "\0": "\\0",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/** `s` single-quoted as in ClickHouse's Values text. */
const quote = (s: string): string =>
  `'${s.replace(/['\\\0\b\f\n\r\t]/g, (c) => QUOTED_ESCAPE[c] as string)}'`;

/**
 * A value with a text form: a JSON string, or bare JSON (Bool, Int8..UInt32, Nothing) when `bare`
 * gives the value that JSON parses to.
 */
function plain(
  of: (row: number) => string,
  bare?: (row: number) => unknown,
  fill: Renderer["fill"] = fillWith(bare ?? of),
): Renderer {
  const compact = bare ? of : (row: number) => jsonString(of(row));
  const quoted = bare ? of : (row: number) => quote(of(row));
  return { compact, pretty: compact, text: of, quoted, value: bare ?? of, fill };
}

/** A number that a setting may quote in JSON; never quoted in text. */
function number(
  of: (row: number) => string,
  quoted: boolean,
  nearest: (row: number) => number = (row) => Number(of(row)),
): Renderer {
  const compact = quoted ? (row: number) => `"${of(row)}"` : of;
  // Number() reads a JSON number's text as JSON.parse does: the nearest double.
  const value = quoted ? of : nearest;
  return { compact, pretty: compact, text: of, quoted: of, value, fill: fillWith(value) };
}

/**
 * The nearest double to each row of a 64-bit integer column, as `Number(String(c.at(row)))` gives
 * it, without a BigInt or a string: `high * 2^32` is exact and the one addition rounds once.
 */
function int64(c: Int64Column | UInt64Column, d: JsonOutputDefaults): Renderer {
  const v = c.values;
  const low = new Uint32Array(v.buffer, v.byteOffset, v.length * 2);
  const high =
    c instanceof Int64Column ? new Int32Array(v.buffer, v.byteOffset, v.length * 2) : low;
  const r = number(
    (row) => String(c.at(row)),
    d.quote64bit,
    (row) => (high[2 * row + 1] as number) * 4_294_967_296 + (low[2 * row] as number),
  );
  if (d.quote64bit) return r;
  const fill = (out: unknown[], from: number, to: number): void => {
    for (let row = from; row < to; row++) {
      out[row - from] = (high[2 * row + 1] as number) * 4_294_967_296 + (low[2 * row] as number);
    }
  };
  return { ...r, fill };
}

/**
 * BFloat16 prints as the Float32 it widens to. A NaN with the sign bit set is `-nan` as a quoted
 * JSON value (output_format_json_quote_denormals), but `nan` as text.
 */
function float(c: Float32Column | Float64Column | BFloat16Column, d: JsonOutputDefaults): Renderer {
  const is64 = c instanceof Float64Column;
  const fmt = is64 ? float64Text : float32Text;
  const values = c.values;
  const at =
    c instanceof BFloat16Column
      ? (row: number) => c.at(row)
      : (row: number) => values[row] as number;
  // The byte holding the sign bit: the last of each little-endian value.
  const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
  const size = values.BYTES_PER_ELEMENT;
  const negative = (row: number): boolean =>
    ((bytes[row * size + size - 1] as number) & 0x80) !== 0;
  const text = (row: number): string => {
    const x = at(row);
    if (Number.isFinite(x)) return fmt(x);
    return Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf";
  };
  const quoted = is64 && d.quote64bitFloats;
  const compact = (row: number): string => {
    const x = at(row);
    if (!Number.isFinite(x)) {
      if (!d.quoteDenormals) return "null";
      return Number.isNaN(x) && negative(row) ? '"-nan"' : `"${text(row)}"`;
    }
    return quoted ? `"${fmt(x)}"` : fmt(x);
  };
  const value = (row: number): unknown => {
    const x = at(row);
    if (!Number.isFinite(x)) {
      if (!d.quoteDenormals) return null;
      return Number.isNaN(x) && negative(row) ? "-nan" : text(row);
    }
    if (quoted) return fmt(x);
    // Float64 text is the shortest that reads back as x (-0 included); Float32 text is not.
    return is64 ? x : float32Value(x);
  };
  if (!is64 || quoted)
    return { compact, pretty: compact, text, quoted: text, value, fill: fillWith(value) };
  const f64 = values as Float64Array;
  const fill = (out: unknown[], from: number, to: number): void => {
    for (let row = from; row < to; row++) {
      const x = f64[row] as number;
      out[row - from] = Number.isFinite(x) ? x : value(row);
    }
  };
  return { compact, pretty: compact, text, quoted: text, value, fill };
}

/** Decimal text without trailing fraction zeros (output_format_decimal_trailing_zeros = 0). */
function decimalText(c: DecimalColumn, row: number): string {
  const s = c.at(row);
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/** ClickHouse's IPv6 text: chconn's, except `::a.b.c.d` for an IPv4-compatible address. */
function ipv6Text(c: IPv6Column, row: number): string {
  const s = c.at(row);
  const m = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (m === null) return s;
  const hi = Number.parseInt(m[1] as string, 16);
  const lo = Number.parseInt(m[2] as string, 16);
  return `::${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

function dateTime64(c: DateTime64Column, d: JsonOutputDefaults): (row: number) => string {
  const p = parseType(c.type).args[0];
  const precision = p?.kind === "number" ? p.value : 3;
  const z = zone(typeTimezone(c.type) ?? d.timezone);
  const scale = 10n ** BigInt(precision);
  const ticks = c.values;
  return (row) => {
    const t = ticks[row] as bigint;
    let sec = t / scale;
    let frac = t % scale;
    if (frac < 0n) {
      sec -= 1n;
      frac += scale;
    }
    const s = z.format(Number(sec));
    return precision === 0 ? s : `${s}.${frac.toString().padStart(precision, "0")}`;
  };
}

/** The largest whole seconds Time and Time64 print: 999:59:59. */
const TIME_MAX = 3_599_999n;

/** ClickHouse's Time text, `[-]hh:mm:ss[.frac]`: ticks of 10^-precision s, seconds clamped. */
function timeText(ticks: bigint, precision: number): string {
  const neg = ticks < 0n;
  const abs = neg ? -ticks : ticks;
  const scale = 10n ** BigInt(precision);
  const whole = abs / scale;
  const s = Number(whole > TIME_MAX ? TIME_MAX : whole);
  const hms = `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}`;
  const frac = precision === 0 ? "" : `.${(abs % scale).toString().padStart(precision, "0")}`;
  return `${neg ? "-" : ""}${hms}${frac}`;
}

const tabs = (n: number): string => "\t".repeat(n);

/** Offsets [start, end) of row `row`. */
function span(offsets: BigUint64Array, row: number): [number, number] {
  return [row === 0 ? 0 : Number(offsets[row - 1]), Number(offsets[row])];
}

/** `item(j)` for each j in [start, end), joined by `sep`. */
function join(start: number, end: number, sep: string, item: (j: number) => string): string {
  let out = "";
  for (let j = start; j < end; j++) out += j === start ? item(j) : sep + item(j);
  return out;
}

function array(c: ArrayColumn<unknown>, d: JsonOutputDefaults, v: boolean): Renderer {
  const inner = compile(c.inner, d, v);
  const offsets = c.offsets;
  // Pretty printing spreads only arrays of arrays, maps and tuples over lines, Nullable and
  // SimpleAggregateFunction included. LowCardinality never holds one of them.
  let el = c.inner;
  while (el instanceof NullableColumn || el instanceof SimpleAggregateFunctionColumn) el = el.inner;
  const spread =
    el instanceof ArrayColumn ||
    el instanceof MapColumn ||
    el instanceof TupleColumn ||
    el instanceof JsonColumn;
  const compact = (row: number): string => `[${join(...span(offsets, row), ",", inner.compact)}]`;
  const pretty = (row: number, indent: number): string => {
    const [start, end] = span(offsets, row);
    // Elements that are not spread over lines are still printed pretty: a Variant holding a Tuple.
    if (!spread) return `[${join(start, end, ",", (j) => inner.pretty(j, indent + 1))}]`;
    if (start === end) return compact(row);
    const items = join(start, end, ",\n", (j) => tabs(indent + 1) + inner.pretty(j, indent + 1));
    return `[\n${items}\n${tabs(indent)}]`;
  };
  const quoted = (row: number): string => `[${join(...span(offsets, row), ",", inner.quoted)}]`;
  const value = (row: number): unknown[] => {
    const [start, end] = span(offsets, row);
    const out: unknown[] = [];
    for (let j = start; j < end; j++) out.push(inner.value(j));
    return out;
  };
  return { compact, pretty, text: quoted, quoted, value };
}

function map(c: MapColumn<unknown, unknown>, d: JsonOutputDefaults, v: boolean): Renderer {
  const key = compile(c.keyColumn, d, v);
  const value = compile(c.valueColumn, d, v);
  const offsets = c.offsets;
  // JSON object keys are the key's plain text as a string, whatever its type.
  const name = (j: number): string => jsonString(key.text(j));
  const compact = (row: number): string =>
    `{${join(...span(offsets, row), ",", (j) => `${name(j)}:${value.compact(j)}`)}}`;
  const pretty = (row: number, indent: number): string => {
    const [start, end] = span(offsets, row);
    if (start === end) return "{}";
    const items = join(
      start,
      end,
      ",\n",
      (j) => `${tabs(indent + 1)}${name(j)}: ${value.pretty(j, indent + 1)}`,
    );
    return `{\n${items}\n${tabs(indent)}}`;
  };
  const quoted = (row: number): string =>
    `{${join(...span(offsets, row), ",", (j) => `${key.quoted(j)}:${value.quoted(j)}`)}}`;
  const object = (row: number): Record<string, unknown> => {
    const [start, end] = span(offsets, row);
    const out: Record<string, unknown> = {};
    for (let j = start; j < end; j++) setKey(out, key.text(j), value.value(j));
    return out;
  };
  return { compact, pretty, text: quoted, quoted, value: object };
}

function tuple(c: TupleColumn, d: JsonOutputDefaults, v: boolean): Renderer {
  const elements = c.elements.map((e) => compile(e, d, v));
  // Element names are in the type string (TupleColumn keeps them private). An alias (Point) has
  // none, and the empty Tuple() prints as [].
  const args = parseType(c.type).args;
  const keys = c.elements.map((_, i) => {
    const a = args[i];
    return a?.kind === "named" ? (v ? validUtf8Text(a.name) : a.name) : undefined;
  });
  const names = keys.map((k) => (k === undefined ? "" : jsonString(k)));
  const asObject = d.namedTuplesAsObjects && names.length > 0 && names.every((n) => n !== "");
  const label = (i: number, sep: string): string => (asObject ? `${names[i]}${sep}` : "");
  const [open, close] = asObject ? ["{", "}"] : ["[", "]"];
  const compact = (row: number): string =>
    open + elements.map((e, i) => label(i, ":") + e.compact(row)).join(",") + close;
  const pretty = (row: number, indent: number): string => {
    const items = elements.map(
      (e, i) => tabs(indent + 1) + label(i, ": ") + e.pretty(row, indent + 1),
    );
    return `${open}\n${items.join(",\n")}\n${tabs(indent)}${close}`;
  };
  const quoted = (row: number): string => `(${elements.map((e) => e.quoted(row)).join(",")})`;
  const value = (row: number): unknown => {
    if (!asObject) return elements.map((e) => e.value(row));
    const out: Record<string, unknown> = {};
    elements.forEach((e, i) => {
      setKey(out, keys[i] as string, e.value(row));
    });
    return out;
  };
  return { compact, pretty, text: quoted, quoted, value };
}

/** Map keys cannot hold these types, so they have no text form. */
const noText = (type: string) => (): never => {
  throw new RangeError(`the TCP JSON renderer has no text form for ${type}`);
};

/** Variant and Dynamic print their value as its own type prints it, NULL as null. */
function variant(c: VariantColumn, d: JsonOutputDefaults, v: boolean): Renderer {
  const rs = c.variants.map((e) => compile(e, d, v));
  const disc = c.discriminators;
  const pos = c.positions;
  const of = (row: number): Renderer | undefined => rs[disc[row] as number];
  return {
    compact: (row) => of(row)?.compact(pos[row] as number) ?? "null",
    pretty: (row, indent) => of(row)?.pretty(pos[row] as number, indent) ?? "null",
    text: noText(c.type),
    quoted: noText(c.type),
    value: (row) => {
      const r = of(row);
      return r === undefined ? null : r.value(pos[row] as number);
    },
  };
}

/** A renderer of the value in shared-variant bytes `b` (null for NULL), as its type prints it. */
function sharedRenderer(b: Uint8Array, d: JsonOutputDefaults, v: boolean): Renderer | undefined {
  const col = sharedValueColumn(b);
  return col === null ? undefined : compile(col, d, v);
}

function shared(c: SharedVariantColumn, d: JsonOutputDefaults, v: boolean): Renderer {
  const of = (row: number) => sharedRenderer(c.inner.bytesAt(row), d, v);
  return {
    compact: (row) => of(row)?.compact(0) ?? "null",
    pretty: (row, indent) => of(row)?.pretty(0, indent) ?? "null",
    text: noText(c.type),
    quoted: noText(c.type),
    value: (row) => of(row)?.value(0) ?? null,
  };
}

const encoder = new TextEncoder();

/**
 * One JSON row as a tree: each key, with its bytes, a leaf (renderer, row) or an object, in print
 * order.
 */
type JsonTree = [key: string, node: JsonTree | [Renderer, number], bytes: Uint8Array][];

/**
 * JSON prints every path of a row (typed paths always, NULL as null; dynamic paths and shared data
 * unless NULL), sorted by path bytes, dotted paths as nested objects. A path that is both a value
 * and an object (`a`, `a.b`) is two keys, as the server prints it. Keys are made from the path's
 * bytes, as strings are: JSON and JSONCompact repair invalid UTF-8, the other formats pass it on.
 */
function json(c: JsonColumn, d: JsonOutputDefaults, v: boolean): Renderer {
  const typed = c.typedColumns.map(([p, col]) => [encoder.encode(p), compile(col, d, v)] as const);
  const dynamic = [...c.dynamicColumns].map(
    ([p, col]) => [c.dynamicPathBytes(p), compile(col, d, v), col] as const,
  );
  const sharedData = c.sharedData;
  const keys = sharedData.keyColumn as StringColumn;
  const values = sharedData.valueColumn as StringColumn;
  const offsets = sharedData.offsets;
  /** A key from a path segment's bytes. */
  const keyText = (b: Uint8Array): string => {
    const k = v ? validUtf8(b) : decoder.decode(b);
    return d.escapeDotsInKeys ? k.replaceAll("%2E", ".") : k;
  };
  /** A path's keys: its bytes split at each dot (a byte no multi-byte character holds). */
  const segments = (b: Uint8Array): Uint8Array[] => {
    const out: Uint8Array[] = [];
    let from = 0;
    for (let i = 0; i <= b.length; i++) {
      if (i === b.length || b[i] === 0x2e) {
        out.push(b.subarray(from, i));
        from = i + 1;
      }
    }
    return out;
  };
  const tree = (row: number): JsonTree => {
    const leaves: [Uint8Array, Renderer, number][] = [];
    for (const [p, r] of typed) leaves.push([p, r, row]);
    for (const [p, r, col] of dynamic) {
      if (col.variant.discriminators[row] !== 255) leaves.push([p, r, row]);
    }
    const [start, end] = span(offsets, row);
    for (let j = start; j < end; j++) {
      const r = sharedRenderer(values.bytesAt(j), d, v);
      if (r !== undefined) leaves.push([keys.bytesAt(j), r, 0]);
    }
    leaves.sort((a, b) => byBytes(a[0], b[0]));
    const root: JsonTree = [];
    for (const [path, r, at] of leaves) {
      const parts = segments(path);
      let cur = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const last = cur[cur.length - 1];
        const part = parts[i] as Uint8Array;
        // Keys that are not UTF-8 can have the same text.
        if (last !== undefined && byBytes(last[2], part) === 0 && !isLeaf(last[1])) {
          cur = last[1] as JsonTree;
        } else {
          const next: JsonTree = [];
          cur.push([keyText(part), next, part]);
          cur = next;
        }
      }
      const key = parts[parts.length - 1] as Uint8Array;
      cur.push([keyText(key), [r, at], key]);
    }
    return root;
  };
  const isLeaf = (n: JsonTree | [Renderer, number]): n is [Renderer, number] =>
    typeof n[1] === "number";
  const compactOf = (t: JsonTree): string =>
    `{${t.map(([k, n]) => `${jsonString(k)}:${isLeaf(n) ? n[0].compact(n[1]) : compactOf(n)}`).join(",")}}`;
  const prettyOf = (t: JsonTree, indent: number): string => {
    const items = t.map(
      ([k, n]) =>
        `${tabs(indent + 1)}${jsonString(k)}: ${isLeaf(n) ? n[0].pretty(n[1], indent + 1) : prettyOf(n, indent + 1)}`,
    );
    return `{\n${items.join(",\n")}\n${tabs(indent)}}`;
  };
  const objectOf = (t: JsonTree): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, n] of t) setKey(out, k, isLeaf(n) ? n[0].value(n[1]) : objectOf(n));
    return out;
  };
  return {
    compact: (row) => compactOf(tree(row)),
    pretty: (row, indent) => prettyOf(tree(row), indent),
    text: noText(c.type),
    quoted: noText(c.type),
    value: (row) => objectOf(tree(row)),
  };
}

/** A column with a null map: `isNull(row)`, else the inner renderer at `at(row)`. */
function maybeNull(
  inner: Renderer,
  isNull: (row: number) => boolean,
  at: (row: number) => number,
): Renderer {
  return {
    compact: (row) => (isNull(row) ? "null" : inner.compact(at(row))),
    pretty: (row, indent) => (isNull(row) ? "null" : inner.pretty(at(row), indent)),
    // Map keys cannot be Nullable, so a null text form only occurs inside a key.
    text: (row) => (isNull(row) ? "NULL" : inner.text(at(row))),
    quoted: (row) => (isNull(row) ? "NULL" : inner.quoted(at(row))),
    value: (row) => (isNull(row) ? null : inner.value(at(row))),
  };
}

const SMALL_INT = /^U?Int(8|16|32)$/;

/**
 * @internal Compiles a renderer for `c` as it is now. It reads the column's current storage, so
 * compile again after the column is decoded into. `v`: validate UTF-8 as JSON/JSONCompact do.
 */
export function compile(c: Column<unknown>, d: JsonOutputDefaults, v: boolean): Renderer {
  if (c instanceof NullableColumn) {
    const nulls = c.nulls;
    const inner = compile(c.inner, d, v);
    const r = maybeNull(
      inner,
      (row) => nulls[row] !== 0,
      (row) => row,
    );
    const fillInner = inner.fill;
    if (fillInner === undefined) return r;
    const fill = (out: unknown[], from: number, to: number): void => {
      fillInner(out, from, to);
      for (let row = from; row < to; row++) if (nulls[row] !== 0) out[row - from] = null;
    };
    return { ...r, fill };
  }
  if (c instanceof LowCardinalityColumn) {
    const idx = c.indices;
    // LowCardinality(Nullable(T)): dictionary key 0 is null.
    const nullable = c.type.startsWith("LowCardinality(Nullable(");
    const dict = compile(c.dictionary, d, v);
    const r = maybeNull(
      dict,
      (row) => nullable && idx[row] === 0,
      (row) => idx[row] as number,
    );
    const keys = c.dictionary.length;
    if (keys > idx.length) return r;
    // Each key's value once per block, on the first row read: LowCardinality types render as
    // strings and numbers, so rows sharing one value is what JSON.parse gives.
    let values: unknown[] | undefined;
    const value = (row: number): unknown => {
      const k = idx[row] as number;
      if (nullable && k === 0) return null;
      values ??= Array.from({ length: keys }, (_, i) => dict.value(i));
      return values[k];
    };
    if (dict.fill === undefined) return { ...r, value };
    const fill = (out: unknown[], from: number, to: number): void => {
      values ??= Array.from({ length: keys }, (_, i) => dict.value(i));
      const all = values;
      for (let row = from; row < to; row++) {
        const k = idx[row] as number;
        out[row - from] = nullable && k === 0 ? null : all[k];
      }
    };
    return { ...r, value, fill };
  }
  if (c instanceof SimpleAggregateFunctionColumn) return compile(c.inner, d, v);
  if (c instanceof VariantColumn) return variant(c, d, v);
  if (c instanceof DynamicColumn) return variant(c.variant, d, v);
  if (c instanceof SharedVariantColumn) return shared(c, d, v);
  if (c instanceof JsonColumn) return json(c, d, v);
  if (c instanceof ArrayColumn) return array(c, d, v);
  if (c instanceof MapColumn) return map(c, d, v);
  if (c instanceof TupleColumn) return tuple(c, d, v);
  if (c instanceof Float32Column || c instanceof Float64Column || c instanceof BFloat16Column) {
    return float(c, d);
  }
  // Without a U+FFFD the bytes were valid UTF-8, which validUtf8 decodes the same.
  if (c instanceof StringColumn) {
    const at = (row: number) => c.at(row);
    if (!v) return plain(at, undefined, (out, from, to) => c.fill(out, from, to));
    return plain((row) => {
      const s = at(row);
      return s.includes("\uFFFD") ? validUtf8(c.bytesAt(row)) : s;
    });
  }
  if (c instanceof FixedStringColumn || c instanceof AggregateFunctionColumn) {
    const s = c;
    return plain((row) => bytesText(s.bytesAt(row), v));
  }
  if (c instanceof BoolColumn) {
    return plain(
      (row) => String(c.at(row)),
      (row) => c.at(row),
    );
  }
  if (c instanceof Int64Column || c instanceof UInt64Column) return int64(c, d);
  if (
    c instanceof Int128Column ||
    c instanceof UInt128Column ||
    c instanceof Int256Column ||
    c instanceof UInt256Column ||
    c instanceof IntervalColumn
  ) {
    return number((row) => String(c.at(row)), d.quote64bit);
  }
  if (c instanceof DecimalColumn) return number((row) => decimalText(c, row), d.quoteDecimals);
  if (c instanceof DateColumn || c instanceof Date32Column) {
    const days = c.values;
    return plain((row) => ymd(days[row] as number));
  }
  if (c instanceof DateTimeColumn) {
    const z = zone(typeTimezone(c.type) ?? d.timezone);
    const secs = c.values;
    return plain((row) => z.format(secs[row] as number));
  }
  if (c instanceof DateTime64Column) return plain(dateTime64(c, d));
  if (c instanceof TimeColumn) {
    const secs = c.values;
    return plain((row) => timeText(BigInt(secs[row] as number), 0));
  }
  if (c instanceof Time64Column) {
    const p = parseType(c.type).args[0];
    const precision = p?.kind === "number" ? p.value : 0;
    const ticks = c.values;
    return plain((row) => timeText(ticks[row] as bigint, precision));
  }
  // Only under a null mask (always set) or in an empty Array/Map: printed only if NullableColumn
  // skipped its mask, and then as the null the server prints.
  if (c instanceof NothingColumn) {
    return plain(
      () => "null",
      () => null,
    );
  }
  if (c instanceof IPv6Column) return plain((row) => ipv6Text(c, row));
  if (c instanceof EnumColumn) {
    return plain(v ? (row) => validUtf8Text(c.at(row)) : (row) => c.at(row));
  }
  // Int8..UInt32 bare; UUID and IPv4 as strings.
  const type = c.type;
  const bare = SMALL_INT.test(type);
  const of = (row: number): string => String(c.at(row));
  if (bare) return plain(of, (row) => c.at(row));
  if (type === "UUID" || type === "IPv4") return plain(of);
  throw new RangeError(`the TCP JSON renderer does not support ${type}`);
}

/** Row `row` of `column` as JSON text, exactly as ClickHouse prints it in JSONEachRow. */
export function renderValue(
  column: Column<unknown>,
  row: number,
  serverDefaults: JsonOutputDefaults,
): string {
  if (row < 0 || row >= column.length) {
    throw new RangeError(`index ${row} out of range [0, ${column.length})`);
  }
  return compile(column, serverDefaults, false).compact(row);
}
