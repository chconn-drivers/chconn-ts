import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";
import { Int32Column, Int64Column } from "./numeric.js";
import { Int128Column, Int256Column } from "./wide.js";

const DECIMAL = /^([+-]?)(\d+)(?:\.(\d+))?$/;

function storage(precision: number): Column<number> | Column<bigint> {
  if (precision <= 9) return new Int32Column();
  if (precision <= 18) return new Int64Column();
  if (precision <= 38) return new Int128Column();
  return new Int256Column();
}

export class DecimalColumn implements Column<string> {
  readonly type: string;
  private readonly inner: Column<number | bigint>;
  private readonly scale: number;
  private readonly limit: bigint;

  constructor(precision: number, scale: number) {
    if (!Number.isInteger(precision) || precision < 1 || precision > 76) {
      throw new RangeError(`Decimal precision ${precision} out of range [1, 76]`);
    }
    if (!Number.isInteger(scale) || scale < 0 || scale > precision) {
      throw new RangeError(`Decimal scale ${scale} out of range [0, ${precision}]`);
    }
    this.type = `Decimal(${precision}, ${scale})`;
    this.scale = scale;
    this.limit = 10n ** BigInt(precision) - 1n;
    this.inner = storage(precision) as Column<number | bigint>;
  }

  get length(): number {
    return this.inner.length;
  }

  /** Unscaled value of row `i`. */
  raw(i: number): bigint {
    return BigInt(this.inner.at(i));
  }

  at(i: number): string {
    const v = this.raw(i);
    const neg = v < 0n;
    let digits = (neg ? -v : v).toString();
    if (this.scale === 0) return neg ? `-${digits}` : digits;
    digits = digits.padStart(this.scale + 1, "0");
    const cut = digits.length - this.scale;
    return `${neg ? "-" : ""}${digits.slice(0, cut)}.${digits.slice(cut)}`;
  }

  append(value: string): void {
    const m = DECIMAL.exec(value);
    if (!m) throw atRow(new RangeError(`invalid decimal ${JSON.stringify(value)}`), this.length);
    const frac = m[3] ?? "";
    if (frac.length > this.scale) {
      throw atRow(
        new RangeError(`${value} has more than ${this.scale} fraction digits`),
        this.length,
      );
    }
    const mag = BigInt((m[2] as string) + frac.padEnd(this.scale, "0"));
    this.appendRaw(m[1] === "-" ? -mag : mag);
  }

  appendRaw(v: bigint): void {
    if (v > this.limit || v < -this.limit) {
      throw atRow(new RangeError(`${v} out of range for ${this.type}`), this.length);
    }
    this.inner.append(this.inner instanceof Int32Column ? Number(v) : v);
  }

  /** @internal */
  appendDefault(): void {
    this.inner.appendDefault();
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
