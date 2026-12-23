import { FixedColumn } from "./numeric.js";

const f32 = new Float32Array(1);
const bits = new Uint32Array(f32.buffer);

/**
 * BFloat16: the upper 16 bits of a Float32. `values` holds those bits. A number is appended as the
 * server converts one: rounded to Float32, then truncated (toBFloat16(1.1) is 1.09375).
 */
export class BFloat16Column extends FixedColumn<Uint16Array> {
  constructor() {
    super(Uint16Array, "BFloat16");
  }

  protected override get(i: number): number {
    bits[0] = (this.data[i] as number) << 16;
    return f32[0] as number;
  }

  protected override store(value: number): number {
    if (typeof value !== "number") throw new RangeError(`${String(value)} is not a valid BFloat16`);
    f32[0] = value;
    if (Number.isFinite(value) && !Number.isFinite(f32[0]))
      throw new RangeError(`${value} is out of range for BFloat16`);
    return (bits[0] as number) >>> 16;
  }
}
