import { DecodeError, NeedMoreData } from "../errors.js";
import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";

/** Cumulative UInt64 end offsets shared by Array and Map. @internal */
export class Offsets {
  private data = new BigUint64Array(0);
  private len = 0;

  get length(): number {
    return this.len;
  }

  /** View of exactly `length` offsets. */
  get view(): BigUint64Array {
    return this.data.subarray(0, this.len);
  }

  start(i: number): number {
    return i === 0 ? 0 : Number(this.data[i - 1]);
  }

  end(i: number): number {
    return Number(this.data[i]);
  }

  checkIndex(i: number): void {
    if (i < 0 || i >= this.len) {
      throw new RangeError(`index ${i} out of range [0, ${this.len})`);
    }
  }

  push(end: number): void {
    if (this.len === this.data.length) {
      const next = new BigUint64Array(Math.max(this.len * 2, 16));
      next.set(this.data.subarray(0, this.len));
      this.data = next;
    }
    this.data[this.len++] = BigInt(end);
  }

  truncate(length: number): void {
    if (length < 0 || length > this.len) {
      throw new RangeError(`cannot truncate to ${length}: length is ${this.len}`);
    }
    this.len = length;
  }

  reset(): void {
    this.len = 0;
  }

  /**
   * Reads and validates `rows` offsets; returns the last one (the inner row
   * count). Atomic: nothing changes if it throws.
   */
  decode(r: ByteReader, rows: number): number {
    const begin = r.offset;
    const src = r.bytes(rows * 8);
    try {
      const next = new BigUint64Array(rows);
      new Uint8Array(next.buffer).set(src);
      let prev = 0n;
      for (let i = 0; i < rows; i++) {
        const o = next[i] as bigint;
        if (o < prev) throw new DecodeError("array offsets are not non-decreasing");
        prev = o;
      }
      if (prev > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new DecodeError("array offset exceeds Number.MAX_SAFE_INTEGER");
      }
      const last = Number(prev);
      // Every inner row takes at least one byte, so this much data cannot be present.
      if (last > r.remaining()) throw new NeedMoreData(r.offset + last);
      this.data = next;
      this.len = rows;
      return last;
    } catch (e) {
      r.offset = begin;
      throw e;
    }
  }

  encode(w: ByteWriter): void {
    w.bytes(new Uint8Array(this.data.buffer, this.data.byteOffset, this.len * 8));
  }
}

/** Array(T): cumulative UInt64 offsets, then the flattened inner column. */
export class ArrayColumn<T> implements Column<T[]> {
  readonly type: string;
  readonly inner: Column<T>;
  private readonly offs = new Offsets();

  constructor(inner: Column<T>, type?: string) {
    this.inner = inner;
    this.type = type ?? `Array(${inner.type})`;
  }

  get length(): number {
    return this.offs.length;
  }

  /** Cumulative end offsets: view of exactly `length` rows. */
  get offsets(): BigUint64Array {
    return this.offs.view;
  }

  at(i: number): T[] {
    this.offs.checkIndex(i);
    const end = this.offs.end(i);
    const out: T[] = [];
    for (let j = this.offs.start(i); j < end; j++) out.push(this.inner.at(j));
    return out;
  }

  append(value: T[]): void {
    // A string's characters would be the elements.
    if (typeof value === "string" || typeof value?.[Symbol.iterator] !== "function")
      throw atRow(new RangeError(`${this.type} expects an array`), this.length);
    const before = this.inner.length;
    try {
      for (const v of value) this.inner.append(v);
    } catch (e) {
      this.inner.truncate(before);
      throw atRow(e, this.length);
    }
    this.offs.push(this.inner.length);
  }

  /** @internal An empty array. */
  appendDefault(): void {
    this.offs.push(this.inner.length);
  }

  /** @internal */
  truncate(length: number): void {
    this.offs.truncate(length);
    this.inner.truncate(length === 0 ? 0 : this.offs.end(length - 1));
  }

  reset(): void {
    this.offs.reset();
    this.inner.reset();
  }

  /** @internal */
  readPrefix(r: ByteReader): void {
    this.inner.readPrefix(r);
  }

  /** @internal */
  writePrefix(w: ByteWriter): void {
    this.inner.writePrefix(w);
  }

  /** @internal Atomic: on error the reader is rewound and the column is empty. */
  decode(r: ByteReader, rows: number): void {
    const begin = r.offset;
    try {
      this.inner.reset();
      this.inner.decode(r, this.offs.decode(r, rows));
    } catch (e) {
      r.offset = begin;
      this.reset();
      throw e;
    }
  }

  /** @internal */
  encode(w: ByteWriter): void {
    this.offs.encode(w);
    this.inner.encode(w);
  }
}
