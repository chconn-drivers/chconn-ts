import { FixedStorage } from "./numeric.js";

/** 128/256-bit integer column; rows are little-endian two's complement bytes. */
class WideColumn extends FixedStorage<Uint8Array, bigint> {
  private readonly bits: number;
  private readonly bytes: number;
  private view: DataView | undefined;
  private readonly signed: boolean;
  private readonly min: bigint;
  private readonly max: bigint;

  constructor(type: string, bits: number, signed: boolean) {
    super(Uint8Array, type, bits / 8);
    this.bits = bits;
    this.bytes = bits / 8;
    this.signed = signed;
    const b = BigInt(bits);
    this.min = signed ? -(1n << (b - 1n)) : 0n;
    this.max = signed ? (1n << (b - 1n)) - 1n : (1n << b) - 1n;
  }

  protected override get(i: number): bigint {
    const view = this.words();
    const o = i * this.bytes;
    let v = 0n;
    for (let w = this.bytes - 8; w >= 0; w -= 8) {
      v = (v << 64n) | view.getBigUint64(o + w, true);
    }
    return this.signed ? BigInt.asIntN(this.bits, v) : v;
  }

  protected override put(i: number, value: bigint): void {
    if (typeof value !== "bigint") {
      throw new RangeError(`${String(value)} is not a valid ${this.type}`);
    }
    if (value < this.min || value > this.max) {
      throw new RangeError(`${value} out of range for ${this.type}`);
    }
    const view = this.words();
    let v = BigInt.asUintN(this.bits, value);
    const o = i * this.bytes;
    for (let w = 0; w < this.bytes; w += 8) {
      view.setBigUint64(o + w, v & 0xffffffffffffffffn, true);
      v >>= 64n;
    }
  }

  private words(): DataView {
    const d = this.data;
    const v = this.view;
    if (
      v &&
      v.buffer === d.buffer &&
      v.byteOffset === d.byteOffset &&
      v.byteLength === d.byteLength
    ) {
      return v;
    }
    this.view = new DataView(d.buffer, d.byteOffset, d.byteLength);
    return this.view;
  }
}

export class Int128Column extends WideColumn {
  constructor() {
    super("Int128", 128, true);
  }
}

export class UInt128Column extends WideColumn {
  constructor() {
    super("UInt128", 128, false);
  }
}

export class Int256Column extends WideColumn {
  constructor() {
    super("Int256", 256, true);
  }
}

export class UInt256Column extends WideColumn {
  constructor() {
    super("UInt256", 256, false);
  }
}
