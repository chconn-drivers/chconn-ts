import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";

/**
 * Nothing: the type of `NULL` and of empty `[]` and `map()` literals, seen inside
 * Nullable(Nothing), Array(Nothing) and Map(Nothing, Nothing). Every value is `null`. On the
 * wire each row is one byte, which the server writes as `'0'` and never reads.
 */
export class NothingColumn implements Column<null> {
  readonly type = "Nothing";
  private len = 0;

  get length(): number {
    return this.len;
  }

  at(i: number): null {
    if (i < 0 || i >= this.len) {
      throw new RangeError(`index ${i} out of range [0, ${this.len})`);
    }
    return null;
  }

  append(value: null): void {
    if (value !== null)
      throw atRow(new RangeError(`${String(value)} is not a valid Nothing`), this.len);
    this.len++;
  }

  /** @internal */
  appendDefault(): void {
    this.len++;
  }

  /** @internal */
  truncate(length: number): void {
    if (length < 0 || length > this.len) {
      throw new RangeError(`cannot truncate to ${length}: length is ${this.len}`);
    }
    this.len = length;
  }

  reset(): void {
    this.len = 0;
  }

  /** @internal */
  readPrefix(_r: ByteReader): void {}

  /** @internal */
  writePrefix(_w: ByteWriter): void {}

  /** @internal Atomic: on a short read the column is empty. */
  decode(r: ByteReader, rows: number): void {
    this.len = 0;
    r.skip(rows);
    this.len = rows;
  }

  /** @internal */
  encode(w: ByteWriter): void {
    w.bytes(new Uint8Array(this.len).fill(0x30));
  }
}
