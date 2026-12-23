import { DecodeError, NeedMoreData } from "../errors.js";
import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";
import { FixedStorage } from "./numeric.js";

const encoder = new TextEncoder();
// ignoreBOM: a leading byte order mark is part of the value.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const fatal = new TextDecoder("utf-8", { fatal: true });
const MAX_BYTES = 0xffffffff;

/** UTF-8 has no unpaired surrogates: each would be stored as U+FFFD. */
const unpaired = (s: string): RangeError =>
  new RangeError(`${JSON.stringify(s)} has an unpaired surrogate`);

/** Rows a non-ASCII column's first rows are averaged over to tell if they are mostly long. */
const SAMPLE_ROWS = 256;
/**
 * Rows of at most this many bytes are read without a TextDecoder call when they are ASCII: one
 * call per short value costs more than building the string from its char codes. Longer strings
 * built that way are V8 cons strings, which cost more than the call once flattened by their use.
 */
export const SHORT_READ = 12;
/** Values of at most this many characters are written with a loop, not one encodeInto call each. */
export const SHORT_WRITE = 16;
/** The same for values that start with a character that is not ASCII, which mostly have more. */
export const SHORT_WRITE_NON_ASCII = 48;

/**
 * String column: one contiguous byte buffer plus end offsets. UTF-8 is decoded
 * lazily on `at()`; invalid bytes decode to U+FFFD but round-trip via `bytesAt`.
 * Offsets are Uint32, so a decoded column's bytes (payloads plus their length
 * varints) are limited to 2^32 - 1; decoding more throws DecodeError. After
 * decode the storage is one copy of the column's bytes in their wire layout;
 * the first append rewrites it without the varints.
 */
export class StringColumn implements Column<string> {
  readonly type = "String";
  private data: Uint8Array = new Uint8Array(0);
  private ends = new Uint32Array(0);
  private len = 0;
  /**
   * True after decode: `data` is a copy of the source's bytes, each row uvarint(length) then the
   * payload, and `ends[i]` is where row i's payload ends; row i's varint starts at `ends[i - 1]`.
   */
  private wire = false;
  /**
   * After decode: the whole column decoded by one call (undefined until the first `at`, null
   * when rows must be decoded one by one), and where each row's characters end in it.
   */
  private text: string | null | undefined;
  /** After decode: every row's varint is one byte (rows of under 128 bytes). */
  private shortRows = true;
  private textEnds = new Uint32Array(0);

  get length(): number {
    return this.len;
  }

  /** @internal `at` of rows [from, to) into `out` from index 0, in one loop. */
  fill(out: unknown[], from: number, to: number): void {
    if (from >= to) return;
    this.checkIndex(from);
    this.checkIndex(to - 1);
    if (this.wire && this.text === undefined) this.text = this.decodeAll();
    const text = this.wire ? this.text : null;
    if (text === null || text === undefined) {
      for (let i = from; i < to; i++) out[i - from] = this.at(i);
      return;
    }
    const ends = this.textEnds;
    let prev = from === 0 ? 0 : (ends[from - 1] as number);
    for (let i = from; i < to; i++) {
      const end = ends[i] as number;
      // + 1: the row's varint, as in `at`.
      const start = prev + 1;
      prev = end;
      out[i - from] = end - start <= SHORT_READ ? text.substring(start, end) : this.at(i);
    }
  }

  at(i: number): string {
    this.checkIndex(i);
    if (this.wire) {
      if (this.text === undefined) this.text = this.decodeAll();
      if (this.text !== null) {
        const ends = this.textEnds;
        // + 1: the row's varint, one byte (see decodeAll).
        const start = (i === 0 ? 0 : (ends[i - 1] as number)) + 1;
        const end = ends[i] as number;
        // V8 copies a substring of up to 12 characters; a longer one is a sliced string, which
        // would keep the whole column's text alive for as long as the row is kept.
        if (end - start <= SHORT_READ) return this.text.substring(start, end);
      }
    }
    const start = this.start(i);
    const end = this.ends[i] as number;
    const data = this.data;
    if (end - start <= SHORT_READ) {
      // Check first, so a non-ASCII row builds no string it then throws away.
      let ascii = true;
      for (let j = start; j < end; j++) {
        if ((data[j] as number) > 0x7f) {
          ascii = false;
          break;
        }
      }
      if (ascii) {
        let s = "";
        for (let j = start; j < end; j++) s += String.fromCharCode(data[j] as number);
        return s;
      }
    }
    return decoder.decode(data.subarray(start, end));
  }

  /**
   * Raw bytes of row `i`, no copy. The view points into the column's storage
   * and is only valid until the next mutation (append, reset, decode). Do not write
   * to it: `at` may already have decoded those bytes, and would not see the change.
   */
  bytesAt(i: number): Uint8Array {
    this.checkIndex(i);
    return this.data.subarray(this.start(i), this.ends[i]);
  }

  append(value: string): void {
    if (typeof value !== "string")
      throw atRow(new RangeError(`${String(value)} is not a valid String`), this.len);
    if (this.wire) this.own();
    const start = this.size();
    const n = value.length;
    this.reserve(start + n * 3, start);
    if (n <= SHORT_WRITE) {
      const data = this.data;
      let j = 0;
      for (; j < n; j++) {
        const c = value.charCodeAt(j);
        if (c > 0x7f) break;
        data[start + j] = c;
      }
      if (j === n) {
        this.finishRow(start + n);
        return;
      }
      this.finishRow(this.writeShort(value, j, start + j));
    } else if (n <= SHORT_WRITE_NON_ASCII && value.charCodeAt(0) > 0x7f)
      this.finishRow(this.writeShort(value, 0, start));
    else this.finishRow(this.writeLong(value, start));
  }

  private writeLong(value: string, at: number): number {
    const { written } = encoder.encodeInto(value, this.data.subarray(at));
    // As many bytes as characters: ASCII.
    if (written !== value.length && !value.isWellFormed()) throw atRow(unpaired(value), this.len);
    return at + written;
  }

  /**
   * Writes the characters of `value` from `i` on as UTF-8 at `at`, and returns where they end: for a
   * short value, faster than encodeInto and a look for unpaired surrogates.
   */
  private writeShort(value: string, i: number, at: number): number {
    const data = this.data;
    for (; i < value.length; i++) {
      let c = value.charCodeAt(i);
      if (c < 0x80) {
        data[at++] = c;
        continue;
      }
      if (c < 0x800) data[at++] = 0xc0 | (c >> 6);
      else {
        if (c >= 0xd800 && c < 0xe000) {
          const low = value.charCodeAt(++i); // NaN past the end
          if (c >= 0xdc00 || !(low >= 0xdc00 && low < 0xe000))
            throw atRow(unpaired(value), this.len);
          c = 0x10000 + ((c - 0xd800) << 10) + (low - 0xdc00);
          data[at++] = 0xf0 | (c >> 18);
          data[at++] = 0x80 | ((c >> 12) & 0x3f);
        } else data[at++] = 0xe0 | (c >> 12);
        data[at++] = 0x80 | ((c >> 6) & 0x3f);
      }
      data[at++] = 0x80 | (c & 0x3f);
    }
    return at;
  }

  /** @internal Bytes that are not valid UTF-8 read as U+FFFD. */
  isExact(i: number, value: string): boolean {
    if (!value.includes("\ufffd")) return true;
    const bytes = this.bytesAt(i);
    const own = encoder.encode(value);
    return own.length === bytes.length && own.every((b, j) => b === bytes[j]);
  }

  appendBytes(b: Uint8Array): void {
    if (this.wire) this.own();
    const start = this.size();
    this.reserve(start + b.length, start);
    this.data.set(b, start);
    this.finishRow(start + b.length);
  }

  /** @internal */
  appendDefault(): void {
    if (this.wire) this.own();
    this.finishRow(this.size());
  }

  /** @internal */
  truncate(length: number): void {
    if (length < 0 || length > this.len) {
      throw new RangeError(`cannot truncate to ${length}: length is ${this.len}`);
    }
    if (length === 0) this.reset();
    else this.len = length;
  }

  reset(): void {
    this.len = 0;
    // Drop a decoded column's bytes and text; appending starts from new storage anyway.
    if (this.wire) {
      this.data = new Uint8Array(0);
      this.ends = new Uint32Array(0);
      this.textEnds = new Uint32Array(0);
      this.text = undefined;
      this.wire = false;
    }
  }

  /** @internal */
  readPrefix(_r: ByteReader): void {}

  /** @internal */
  writePrefix(_w: ByteWriter): void {}

  /** @internal Copies the column's bytes at once; on any error the reader and the column are unchanged. */
  decode(r: ByteReader, rows: number): void {
    const begin = r.offset;
    // Every row takes at least one byte; don't allocate from a count the data cannot hold.
    if (rows > r.remaining()) throw new NeedMoreData(begin + rows);
    const src = r.buffer;
    const stop = src.length;
    // Past this, an end would not fit a Uint32.
    const limit = begin + MAX_BYTES;
    const ends = new Uint32Array(rows);
    let pos = begin;
    let shortRows = true;
    try {
      for (let i = 0; i < rows; i++) {
        // One check per row: `pos` is past the previous payload, so this also catches one
        // that overran the data.
        if (pos >= stop || pos > limit) {
          if (pos > limit) throw new DecodeError("String column exceeds 4 GiB of data");
          throw new NeedMoreData(pos + 1);
        }
        let n = src[pos++] as number;
        if (n >= 0x80) {
          shortRows = false;
          r.offset = pos - 1;
          n = r.uvarint();
          pos = r.offset;
        }
        pos += n;
        ends[i] = pos - begin;
      }
      if (pos > stop) throw new NeedMoreData(pos);
      if (pos > limit) throw new DecodeError("String column exceeds 4 GiB of data");
    } catch (e) {
      r.offset = begin;
      throw e;
    }
    r.offset = pos;
    // One copy of the column's bytes, so a kept column does not keep the whole source alive.
    this.data = src.slice(begin, pos);
    this.ends = ends;
    this.wire = true;
    this.shortRows = shortRows;
    this.text = undefined;
    this.len = rows;
  }

  /** @internal */
  encode(w: ByteWriter): void {
    if (this.wire) {
      if (this.len > 0) w.bytes(this.data.subarray(0, this.ends[this.len - 1]));
      return;
    }
    let start = 0;
    for (let i = 0; i < this.len; i++) {
      const end = this.ends[i] as number;
      w.uvarint(end - start);
      w.range(this.data, start, end);
      start = end;
    }
  }

  /** Where row `i`'s payload starts. */
  private start(i: number): number {
    let start = i === 0 ? 0 : (this.ends[i - 1] as number);
    // Past the varint: its last byte is the first below 0x80.
    if (this.wire) while ((this.data[start++] as number) >= 0x80);
    return start;
  }

  /** Copies a decoded (wire layout) column's payloads into new storage, without the varints. */
  private own(): void {
    const src = this.data;
    const ends = this.ends;
    const dst = new Uint8Array(Math.max(this.len === 0 ? 0 : (ends[this.len - 1] as number), 64));
    let from = 0;
    let pos = 0;
    for (let i = 0; i < this.len; i++) {
      while ((src[from++] as number) >= 0x80);
      const end = ends[i] as number;
      dst.set(src.subarray(from, end), pos);
      pos += end - from;
      ends[i] = pos;
      from = end;
    }
    this.data = dst;
    this.wire = false;
    this.text = undefined;
  }

  /**
   * The decoded column's rows as one string, setting `textEnds`, or null when they must be
   * decoded one by one. All ASCII: one decode, offsets as bytes. Otherwise valid UTF-8 decoded
   * at once gives each row's characters as decoding it alone does, provided every varint is one
   * byte (ASCII, so no character spans two rows); offsets are counted in UTF-16 units.
   */
  private decodeAll(): string | null {
    const data = this.data;
    const ends = this.ends;
    const n = this.len;
    // A longer varint is not ASCII, and one byte of it may continue a character before it.
    if (!this.shortRows) return null;
    const bytes = data.subarray(0, ends[n - 1]);
    // `at` decodes rows longer than SHORT_READ UTF-16 units alone, so a column of mostly long
    // rows gains nothing: payload bytes per row tell for ASCII and bound it otherwise (at most
    // 3 bytes per unit); the first SAMPLE_ROWS rows tell below.
    const average = (bytes.length - n) / n;
    if (average > 3 * SHORT_READ) return null;
    if (isAscii(bytes)) {
      if (average > SHORT_READ) return null;
      this.textEnds = ends;
      return decoder.decode(bytes);
    }
    const units = new Uint32Array(n);
    let pos = 0;
    let u = 0;
    for (let i = 0; i < n; i++) {
      pos++; // the row's varint
      if (i === SAMPLE_ROWS && u > SAMPLE_ROWS * (SHORT_READ + 1)) return null;
      u++;
      const end = ends[i] as number;
      for (; pos < end; pos++) {
        const b = data[pos] as number;
        // A lead byte starts a character; four-byte ones are two UTF-16 units.
        if ((b & 0xc0) !== 0x80) u += b >= 0xf0 ? 2 : 1;
      }
      units[i] = u;
    }
    let text: string;
    try {
      text = fatal.decode(bytes);
    } catch {
      return null;
    }
    this.textEnds = units;
    return text;
  }

  private checkIndex(i: number): void {
    if (i < 0 || i >= this.len) {
      throw new RangeError(`index ${i} out of range [0, ${this.len})`);
    }
  }

  private size(): number {
    return this.len === 0 ? 0 : (this.ends[this.len - 1] as number);
  }

  /** Grows storage to hold `bytes`, preserving the first `used` bytes. */
  private reserve(bytes: number, used: number): void {
    if (bytes <= this.data.length) return;
    const next = new Uint8Array(Math.max(bytes, this.data.length * 2, 64));
    next.set(this.data.subarray(0, used));
    this.data = next;
  }

  private finishRow(end: number): void {
    if (this.len === this.ends.length) {
      const next = new Uint32Array(Math.max(this.len * 2, 16));
      next.set(this.ends.subarray(0, this.len));
      this.ends = next;
    }
    this.ends[this.len++] = end;
  }
}

/** True when no byte is 0x80 or above; four bytes at a time where aligned. */
function isAscii(b: Uint8Array): boolean {
  const n = b.length;
  // Bytes before the first 4-byte boundary, then words, then the rest.
  let i = (4 - (b.byteOffset & 3)) & 3;
  if (n - i < 4) i = 0;
  else {
    for (let j = 0; j < i; j++) if ((b[j] as number) >= 0x80) return false;
    const words = new Uint32Array(b.buffer, b.byteOffset + i, (n - i) >>> 2);
    for (let k = 0; k < words.length; k++) if ((words[k] as number) & 0x80808080) return false;
    i += words.length * 4;
  }
  for (; i < n; i++) if ((b[i] as number) >= 0x80) return false;
  return true;
}

/** @internal A Uint8Array of another realm (`node:vm`, an iframe), whose class is not this one's. */
export const isForeignBytes = (v: unknown): v is Uint8Array =>
  ArrayBuffer.isView(v) && (v as Uint8Array)[Symbol.toStringTag] === "Uint8Array";

/** FixedString(N): N bytes per row, stored contiguously. */
export class FixedStringColumn extends FixedStorage<Uint8Array, Uint8Array> {
  private readonly n: number;

  constructor(n: number) {
    if (!Number.isInteger(n) || n <= 0) {
      throw new RangeError(`FixedString size must be a positive integer, got ${n}`);
    }
    super(Uint8Array, `FixedString(${n})`, n);
    this.n = n;
  }

  /**
   * Row `i` as N bytes, no copy. Only valid until the next mutation (append,
   * reset, decode).
   */
  bytesAt(i: number): Uint8Array {
    return this.at(i);
  }

  /** Appends the UTF-8 bytes of `s`, zero-padded to N. Throws if longer than N. */
  appendString(s: string): void {
    if (!s.isWellFormed()) throw atRow(unpaired(s), this.len);
    const b = encoder.encode(s);
    if (b.length > this.n) {
      const e = new RangeError(`string of ${b.length} bytes does not fit FixedString(${this.n})`);
      throw atRow(e, this.len);
    }
    const row = new Uint8Array(this.n);
    row.set(b);
    this.append(row);
  }

  override append(value: Uint8Array): void {
    if (!(value instanceof Uint8Array) && !isForeignBytes(value)) {
      const e = new RangeError(`${this.type} expects a Uint8Array, got ${typeof value}`);
      throw atRow(e, this.len);
    }
    if (value.length !== this.n) {
      throw atRow(new RangeError(`expected ${this.n} bytes, got ${value.length}`), this.len);
    }
    super.append(value);
  }

  protected override get(i: number): Uint8Array {
    return this.data.subarray(i * this.n, (i + 1) * this.n);
  }

  protected override put(i: number, value: Uint8Array): void {
    this.data.set(value, i * this.n);
  }
}
