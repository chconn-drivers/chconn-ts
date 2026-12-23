import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import type { Column } from "./column.js";

/** Nullable(T): a null map (1 = null) followed by the inner column; nulls store the inner default. */
export class NullableColumn<T> implements Column<T | null> {
  readonly type: string;
  readonly inner: Column<T>;
  private map = new Uint8Array(0);
  private len = 0;

  constructor(inner: Column<T>) {
    this.inner = inner;
    this.type = `Nullable(${inner.type})`;
  }

  get length(): number {
    return this.len;
  }

  /** Null map: view of exactly `length` rows, 1 where the row is null. */
  get nulls(): Uint8Array {
    return this.map.subarray(0, this.len);
  }

  at(i: number): T | null {
    if (i < 0 || i >= this.len) {
      throw new RangeError(`index ${i} out of range [0, ${this.len})`);
    }
    return this.map[i] === 0 ? this.inner.at(i) : null;
  }

  append(value: T | null): void {
    if (value === null) {
      this.appendDefault();
      return;
    }
    this.inner.append(value);
    this.push(0);
  }

  /** @internal The default of Nullable is NULL. */
  appendDefault(): void {
    this.inner.appendDefault(true);
    this.push(1);
  }

  /** @internal */
  truncate(length: number): void {
    if (length < 0 || length > this.len) {
      throw new RangeError(`cannot truncate to ${length}: length is ${this.len}`);
    }
    this.len = length;
    this.inner.truncate(length);
  }

  reset(): void {
    this.len = 0;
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
      const src = r.bytes(rows);
      if (this.map.length < rows) this.map = new Uint8Array(rows);
      this.map.set(src);
      this.len = rows;
      this.inner.decode(r, rows);
    } catch (e) {
      r.offset = begin;
      this.reset();
      throw e;
    }
  }

  /** @internal */
  encode(w: ByteWriter): void {
    w.bytes(this.nulls);
    this.inner.encode(w);
  }

  private push(flag: number): void {
    if (this.len === this.map.length) {
      const next = new Uint8Array(Math.max(this.len * 2, 16));
      next.set(this.map.subarray(0, this.len));
      this.map = next;
    }
    this.map[this.len++] = flag;
  }
}
