import { FixedColumn } from "./numeric.js";
import { quote } from "./type-parser.js";

const MS_PER_DAY = 86_400_000;
const EPOCH = new Date(0);

const day = (y: number, m: number, d: number): number => Date.UTC(y, m, d) / MS_PER_DAY;
const DATE_MAX = day(2149, 5, 6);
const DATE32_MIN = day(1900, 0, 1);
const DATE32_MAX = day(2299, 11, 31);

function msOf(value: Date, type: string): number {
  if (typeof value?.getTime !== "function") {
    throw new RangeError(`${String(value)} is not a valid ${type}`);
  }
  const ms = value.getTime();
  if (Number.isNaN(ms)) throw new RangeError("invalid Date");
  return ms;
}

function dayOf(value: Date, min: number, max: number, type: string): number {
  const days = Math.floor(msOf(value, type) / MS_PER_DAY);
  if (days < min || days > max) {
    throw new RangeError(`${value.toISOString()} out of range for ${type}`);
  }
  return days;
}

/** UInt16 days since the epoch. */
export class DateColumn extends FixedColumn<Uint16Array, Date> {
  constructor() {
    super(Uint16Array, "Date");
  }

  protected override get(i: number): Date {
    return new Date((this.data[i] as number) * MS_PER_DAY);
  }

  protected override put(i: number, value: Date): void {
    this.data[i] = dayOf(value, 0, DATE_MAX, this.type);
  }
}

/** Int32 days since the epoch. */
export class Date32Column extends FixedColumn<Int32Array, Date> {
  constructor() {
    super(Int32Array, "Date32");
  }

  protected override get(i: number): Date {
    return new Date((this.data[i] as number) * MS_PER_DAY);
  }

  protected override put(i: number, value: Date): void {
    this.data[i] = dayOf(value, DATE32_MIN, DATE32_MAX, this.type);
  }
}

/** UInt32 seconds since the epoch. The timezone is metadata only. */
export class DateTimeColumn extends FixedColumn<Uint32Array, Date> {
  constructor(timezone?: string) {
    super(Uint32Array, timezone === undefined ? "DateTime" : `DateTime(${quote(timezone)})`);
  }

  protected override get(i: number): Date {
    return new Date((this.data[i] as number) * 1000);
  }

  protected override put(i: number, value: Date): void {
    const s = Math.floor(msOf(value, this.type) / 1000);
    if (s < 0 || s > 0xffffffff) {
      throw new RangeError(`${value.toISOString()} out of range for ${this.type}`);
    }
    this.data[i] = s;
  }
}

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

/** Int64 ticks of 10^-precision seconds. The timezone is metadata only. */
export class DateTime64Column extends FixedColumn<BigInt64Array, Date> {
  private readonly scale: bigint;
  private readonly down: boolean;

  constructor(precision: number, timezone?: string) {
    if (!Number.isInteger(precision) || precision < 0 || precision > 9) {
      throw new RangeError(`DateTime64 precision must be an integer in 0..9, got ${precision}`);
    }
    super(
      BigInt64Array,
      timezone === undefined
        ? `DateTime64(${precision})`
        : `DateTime64(${precision}, ${quote(timezone)})`,
    );
    this.down = precision < 3;
    this.scale = 10n ** BigInt(Math.abs(precision - 3));
  }

  /** Appends raw ticks without converting through `Date`. */
  appendTicks(ticks: bigint): void {
    if (ticks < I64_MIN || ticks > I64_MAX) {
      throw new RangeError(`${ticks} out of range for ${this.type}`);
    }
    super.append(EPOCH);
    this.data[this.len - 1] = ticks;
  }

  protected override get(i: number): Date {
    const t = this.data[i] as bigint;
    if (!this.down) return new Date(Number(floorDiv(t, this.scale)));
    return new Date(Number(t * this.scale));
  }

  protected override put(i: number, value: Date): void {
    const ms = BigInt(msOf(value, this.type));
    const ticks = this.down ? floorDiv(ms, this.scale) : ms * this.scale;
    if (ticks < I64_MIN || ticks > I64_MAX) {
      throw new RangeError(`${value.toISOString()} out of range for ${this.type}`);
    }
    this.data[i] = ticks;
  }
}

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b < 0n ? q - 1n : q;
}
