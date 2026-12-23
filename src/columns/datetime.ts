import { atRow } from "./append-error.js";
import { FixedColumn } from "./numeric.js";
import { quote } from "./type-parser.js";

const MS_PER_DAY = 86_400_000;
const EPOCH = new Date(0);
/** The last time a Date holds. */
const MAX_MS = 8.64e15;

const DATE_MAX = Date.UTC(2149, 5, 6) / MS_PER_DAY;

function msOf(value: Date, type: string): number {
  if (typeof value?.getTime !== "function") {
    throw new RangeError(`${String(value)} is not a valid ${type}`);
  }
  const ms: unknown = value.getTime();
  if (typeof ms !== "number" || !(Math.abs(ms) <= MAX_MS)) throw new RangeError("invalid Date");
  return ms;
}

const dayOf = (value: Date, type: string): number => Math.floor(msOf(value, type) / MS_PER_DAY);

/** UInt16 days since the epoch. */
export class DateColumn extends FixedColumn<Uint16Array, Date> {
  constructor() {
    super(Uint16Array, "Date");
  }

  protected override get(i: number): Date {
    return new Date((this.data[i] as number) * MS_PER_DAY);
  }

  protected override put(i: number, value: Date): void {
    const days = dayOf(value, this.type);
    if (days < 0 || days > DATE_MAX) {
      throw new RangeError(`${value.toISOString()} out of range for ${this.type}`);
    }
    this.data[i] = days;
  }
}

/**
 * Int32 days since the epoch. The server stores every day a `Date` holds, but outside 1900-01-01
 * to 2299-12-31 some of its date functions and, before 26.7, its text give another date.
 */
export class Date32Column extends FixedColumn<Int32Array, Date> {
  constructor() {
    super(Int32Array, "Date32");
  }

  protected override get(i: number): Date {
    return new Date((this.data[i] as number) * MS_PER_DAY);
  }

  /** @internal A Date does not reach all days of an Int32. */
  isExact(i: number): boolean {
    return Math.abs(this.data[i] as number) <= MAX_MS / MS_PER_DAY;
  }

  protected override put(i: number, value: Date): void {
    this.data[i] = dayOf(value, this.type);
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
    if (typeof ticks !== "bigint")
      throw atRow(new RangeError(`${String(ticks)} is not a valid ${this.type}`), this.len);
    if (ticks < I64_MIN || ticks > I64_MAX) {
      throw atRow(new RangeError(`${ticks} out of range for ${this.type}`), this.len);
    }
    super.append(EPOCH);
    this.data[this.len - 1] = ticks;
  }

  /** @internal A Date has milliseconds, and does not reach all ticks. */
  isExact(i: number): boolean {
    const t = this.data[i] as bigint;
    if (!this.down && t % this.scale !== 0n) return false;
    return Math.abs(Number(this.down ? t * this.scale : t / this.scale)) <= MAX_MS;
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
