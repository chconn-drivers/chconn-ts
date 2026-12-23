import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";

if (new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1) {
  throw new Error("chconn requires a little-endian platform");
}

export type TypedArray =
  | Int8Array
  | Int16Array
  | Int32Array
  | Uint8Array
  | Uint16Array
  | Uint32Array
  | Float32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array;

export interface TypedArrayCtor<A extends TypedArray> {
  readonly BYTES_PER_ELEMENT: number;
  new (length: number): A;
  new (buffer: ArrayBufferLike, byteOffset: number, length: number): A;
}

type Elem = number | bigint;

/**
 * Fixed-width column backed by a typed array, `stride` elements per row. After
 * a zero-copy decode the storage is a view into the source buffer; the first
 * append copies it.
 */
export class FixedStorage<A extends TypedArray, T = number> implements Column<T> {
  readonly type: string;
  private readonly ctor: TypedArrayCtor<A>;
  protected data: A;
  protected len = 0;
  private owned = true;
  private readonly stride: number;

  constructor(ctor: TypedArrayCtor<A>, type: string, stride = 1) {
    this.stride = stride;
    this.ctor = ctor;
    this.type = type;
    this.data = new ctor(0);
  }

  get length(): number {
    return this.len;
  }

  at(i: number): T {
    if (i < 0 || i >= this.len) {
      throw new RangeError(`index ${i} out of range [0, ${this.len})`);
    }
    return this.get(i);
  }

  append(value: T): void {
    if (!this.owned || (this.len + 1) * this.stride > this.data.length) {
      this.grow(this.len + 1);
    }
    try {
      this.put(this.len, value);
    } catch (e) {
      throw atRow(e, this.len);
    }
    this.len++;
  }

  /** @internal Zero bytes. */
  appendDefault(): void {
    if (!this.owned || (this.len + 1) * this.stride > this.data.length) {
      this.grow(this.len + 1);
    }
    const size = this.ctor.BYTES_PER_ELEMENT * this.stride;
    new Uint8Array(this.data.buffer, this.data.byteOffset + this.len * size, size).fill(0);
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

  /** @internal */
  decode(r: ByteReader, rows: number): void {
    const size = this.ctor.BYTES_PER_ELEMENT;
    const n = rows * this.stride;
    const bytes = r.bytes(n * size);
    if (bytes.byteOffset % size === 0) {
      this.data = new this.ctor(bytes.buffer, bytes.byteOffset, n);
      this.owned = false;
    } else {
      if (!this.owned || this.data.length < n) {
        this.data = new this.ctor(n);
        this.owned = true;
      }
      new Uint8Array(this.data.buffer, this.data.byteOffset, n * size).set(bytes);
    }
    this.len = rows;
  }

  /** @internal */
  encode(w: ByteWriter): void {
    const d = this.data;
    w.bytes(
      new Uint8Array(d.buffer, d.byteOffset, this.len * this.stride * this.ctor.BYTES_PER_ELEMENT),
    );
  }

  protected get(i: number): T {
    return (this.data as unknown as T[])[i] as T;
  }

  protected store(value: T): Elem {
    return value as unknown as Elem;
  }

  /** Writes row `i`; wide columns override this. */
  protected put(i: number, value: T): void {
    (this.data as unknown as Elem[])[i] = this.store(value);
  }

  private grow(min: number): void {
    const cap = this.owned ? this.data.length : 0;
    const next = new this.ctor(Math.max(min * this.stride, cap * 2, 4 * this.stride));
    (next as unknown as Uint8Array).set(
      this.data.subarray(0, this.len * this.stride) as unknown as Uint8Array,
    );
    this.data = next;
    this.owned = true;
  }
}

/** Fixed-width column that also exposes its storage as `values`. */
export class FixedColumn<A extends TypedArray, T = number> extends FixedStorage<A, T> {
  /** View of exactly `length` rows. */
  get values(): A {
    return this.data.subarray(0, this.len) as A;
  }
}

/** Integer column that rejects values the type cannot hold instead of wrapping them. */
export class IntColumn<A extends TypedArray> extends FixedColumn<A> {
  constructor(
    ctor: TypedArrayCtor<A>,
    type: string,
    private readonly min: number,
    private readonly max: number,
  ) {
    super(ctor, type);
  }

  protected override store(value: number): number {
    if (!Number.isInteger(value) || value < this.min || value > this.max) {
      throw new RangeError(`${String(value)} is not a valid ${this.type}`);
    }
    return value;
  }
}

export class Int8Column extends IntColumn<Int8Array> {
  constructor() {
    super(Int8Array, "Int8", -0x80, 0x7f);
  }
}

export class Int16Column extends IntColumn<Int16Array> {
  constructor() {
    super(Int16Array, "Int16", -0x8000, 0x7fff);
  }
}

export class Int32Column extends IntColumn<Int32Array> {
  constructor() {
    super(Int32Array, "Int32", -0x80000000, 0x7fffffff);
  }
}

export class UInt8Column extends IntColumn<Uint8Array> {
  constructor() {
    super(Uint8Array, "UInt8", 0, 0xff);
  }
}

export class UInt16Column extends IntColumn<Uint16Array> {
  constructor() {
    super(Uint16Array, "UInt16", 0, 0xffff);
  }
}

export class UInt32Column extends IntColumn<Uint32Array> {
  constructor() {
    super(Uint32Array, "UInt32", 0, 0xffffffff);
  }
}

/** Float column that rejects a value that is not a number, which a typed array would convert. */
class FloatColumn<A extends Float32Array | Float64Array> extends FixedColumn<A> {
  protected override store(value: number): number {
    if (typeof value !== "number")
      throw new RangeError(`${String(value)} is not a valid ${this.type}`);
    return value;
  }
}

/** From this number on, rounding to a Float32 gives Infinity. */
const FLOAT32_OVERFLOW = 2 ** 128 - 2 ** 103;

export class Float32Column extends FloatColumn<Float32Array> {
  constructor() {
    super(Float32Array, "Float32");
  }

  protected override store(value: number): number {
    // The usual number first.
    if (typeof value === "number" && value < FLOAT32_OVERFLOW && value > -FLOAT32_OVERFLOW)
      return value;
    if (Number.isFinite(value)) throw new RangeError(`${value} is out of range for Float32`);
    return super.store(value);
  }
}

export class Float64Column extends FloatColumn<Float64Array> {
  constructor() {
    super(Float64Array, "Float64");
  }
}

/** 64-bit integer column that rejects values the type cannot hold instead of wrapping them. */
export class BigIntColumn<A extends BigInt64Array | BigUint64Array> extends FixedColumn<A, bigint> {
  constructor(
    ctor: TypedArrayCtor<A>,
    type: string,
    private readonly min: bigint,
    private readonly max: bigint,
  ) {
    super(ctor, type);
  }

  protected override store(value: bigint): bigint {
    if (typeof value !== "bigint" || value < this.min || value > this.max) {
      throw new RangeError(`${String(value)} is not a valid ${this.type}`);
    }
    return value;
  }
}

export class Int64Column extends BigIntColumn<BigInt64Array> {
  constructor() {
    super(BigInt64Array, "Int64", -(1n << 63n), (1n << 63n) - 1n);
  }
}

export class UInt64Column extends BigIntColumn<BigUint64Array> {
  constructor() {
    super(BigUint64Array, "UInt64", 0n, (1n << 64n) - 1n);
  }
}

export class BoolColumn extends FixedColumn<Uint8Array, boolean> {
  constructor() {
    super(Uint8Array, "Bool");
  }

  /** @internal Any byte but 0 reads as true. */
  isExact(i: number): boolean {
    return (this.data[i] as number) <= 1;
  }

  protected override get(i: number): boolean {
    return this.data[i] !== 0;
  }

  protected override store(value: boolean): number {
    if (typeof value !== "boolean") throw new RangeError(`${String(value)} is not a valid Bool`);
    return value ? 1 : 0;
  }
}
