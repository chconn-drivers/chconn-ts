import type { ByteReader, ByteWriter } from "../internal/bytes.js";

export interface Column<T> {
  /** Canonical ClickHouse type. */
  readonly type: string;
  readonly length: number;
  at(i: number): T;
  append(value: T): void;
  /** @internal Appends the type's default value; `masked` when it is under a NULL. */
  appendDefault(masked?: boolean): void;
  /**
   * @internal Whether `append(value)`, `value` being `at(i)`, stores what row `i` holds. Only types
   * with rows that read as a less exact value have it; it is true for the others.
   */
  isExact?(i: number, value: T): boolean;
  /** @internal Shrinks to `length` rows, keeping capacity. RangeError if `length` > current length. */
  truncate(length: number): void;
  /** Sets length to 0 and keeps capacity. */
  reset(): void;
  /** @internal State before data (LowCardinality version); no-op by default. */
  readPrefix(r: ByteReader): void;
  /** @internal */
  writePrefix(w: ByteWriter): void;
  /** @internal Replaces contents with `rows` rows. */
  decode(r: ByteReader, rows: number): void;
  /** @internal */
  encode(w: ByteWriter): void;
}
