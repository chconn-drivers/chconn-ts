import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import type { Column } from "./column.js";

/**
 * SimpleAggregateFunction(f, T): stored, read and written exactly as T (`inner`); only `type`
 * differs.
 */
export class SimpleAggregateFunctionColumn<T> implements Column<T> {
  readonly type: string;
  readonly inner: Column<T>;

  constructor(fn: string, inner: Column<T>) {
    this.inner = inner;
    this.type = `SimpleAggregateFunction(${fn}, ${inner.type})`;
  }

  get length(): number {
    return this.inner.length;
  }

  at(i: number): T {
    return this.inner.at(i);
  }

  append(value: T): void {
    this.inner.append(value);
  }

  /** @internal */
  appendDefault(masked?: boolean): void {
    this.inner.appendDefault(masked);
  }

  /** @internal */
  isExact(i: number, value: T): boolean {
    return this.inner.isExact?.(i, value) ?? true;
  }

  /** @internal */
  truncate(length: number): void {
    this.inner.truncate(length);
  }

  reset(): void {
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

  /** @internal */
  decode(r: ByteReader, rows: number): void {
    this.inner.decode(r, rows);
  }

  /** @internal */
  encode(w: ByteWriter): void {
    this.inner.encode(w);
  }
}
