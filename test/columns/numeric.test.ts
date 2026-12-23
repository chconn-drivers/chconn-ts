import { describe, expect, it } from "vitest";
import {
  BoolColumn,
  Float32Column,
  Float64Column,
  Int8Column,
  Int16Column,
  Int32Column,
  Int64Column,
  UInt8Column,
  UInt16Column,
  UInt32Column,
  UInt64Column,
} from "../../src/columns/numeric.js";
import { NeedMoreData } from "../../src/errors.js";
import { ByteReader } from "../../src/internal/bytes.js";
import { roundTrip } from "./helpers.js";

function le(size: number, set: (dv: DataView, o: number) => void): Uint8Array {
  const b = new Uint8Array(size);
  set(new DataView(b.buffer), 0);
  return b;
}

const cases = [
  ["Int8", Int8Column, [-128, 127, 0, 5], (dv: DataView, v: number) => dv.setInt8(0, v), 1],
  [
    "Int16",
    Int16Column,
    [-32768, 32767, 0, 300],
    (dv: DataView, v: number) => dv.setInt16(0, v, true),
    2,
  ],
  [
    "Int32",
    Int32Column,
    [-2147483648, 2147483647, 0, 70000],
    (dv: DataView, v: number) => dv.setInt32(0, v, true),
    4,
  ],
  ["UInt8", UInt8Column, [0, 255, 0, 100], (dv: DataView, v: number) => dv.setUint8(0, v), 1],
  [
    "UInt16",
    UInt16Column,
    [0, 65535, 0, 300],
    (dv: DataView, v: number) => dv.setUint16(0, v, true),
    2,
  ],
  [
    "UInt32",
    UInt32Column,
    [0, 4294967295, 0, 70000],
    (dv: DataView, v: number) => dv.setUint32(0, v, true),
    4,
  ],
  [
    "Float32",
    Float32Column,
    [-3.4028234663852886e38, 3.4028234663852886e38, 0, 1.5],
    (dv: DataView, v: number) => dv.setFloat32(0, v, true),
    4,
  ],
  [
    "Float64",
    Float64Column,
    [-Number.MAX_VALUE, Number.MAX_VALUE, 0, 1.25],
    (dv: DataView, v: number) => dv.setFloat64(0, v, true),
    8,
  ],
] as const;

describe("numeric columns", () => {
  for (const [name, Cls, values, set, size] of cases) {
    it(`${name} encodes little-endian and round-trips`, () => {
      const { bytes, decoded } = roundTrip(() => new Cls(), [...values]);
      const expected = new Uint8Array(values.length * size);
      values.forEach((v, i) => {
        expected.set(
          le(size, (dv) => set(dv, v)),
          i * size,
        );
      });
      expect(bytes).toEqual(expected);
      expect(decoded.type).toBe(name);
      expect(decoded.length).toBe(values.length);
      values.forEach((v, i) => {
        expect(decoded.at(i)).toBe(v);
      });
    });
  }

  it("UInt64 round-trips max, little-endian", () => {
    const { bytes, decoded } = roundTrip(() => new UInt64Column(), [0n, 2n ** 64n - 1n, 1n]);
    expect(bytes.subarray(8, 16)).toEqual(new Uint8Array(8).fill(255));
    expect(bytes[16]).toBe(1);
    expect(decoded.at(1)).toBe(2n ** 64n - 1n);
    expect(decoded.at(2)).toBe(1n);
  });

  it("Int64 round-trips min", () => {
    const { bytes, decoded } = roundTrip(
      () => new Int64Column(),
      [-(2n ** 63n), 2n ** 63n - 1n, 0n],
    );
    expect(bytes[7]).toBe(0x80);
    expect(decoded.at(0)).toBe(-(2n ** 63n));
    expect(decoded.at(1)).toBe(2n ** 63n - 1n);
    expect(decoded.at(2)).toBe(0n);
  });

  it("Bool maps to booleans and 0/1 bytes", () => {
    const { bytes, decoded } = roundTrip(() => new BoolColumn(), [true, false, true]);
    expect([...bytes]).toEqual([1, 0, 1]);
    expect([decoded.at(0), decoded.at(1), decoded.at(2)]).toEqual([true, false, true]);
    expect([...(decoded as BoolColumn).values]).toEqual([1, 0, 1]);
  });

  it("decodes data at an unaligned offset", () => {
    const src = new Uint8Array(3 + 16);
    const dv = new DataView(src.buffer);
    dv.setBigUint64(3, 0x0102030405060708n, true);
    dv.setBigUint64(11, 2n ** 64n - 1n, true);
    const u = new UInt64Column();
    u.decode(new ByteReader(src, 3), 2);
    expect(u.at(0)).toBe(0x0102030405060708n);
    expect(u.at(1)).toBe(2n ** 64n - 1n);

    const f = new Float64Column();
    new DataView(src.buffer).setFloat64(3, 1.5, true);
    new DataView(src.buffer).setFloat64(11, -2.25, true);
    f.decode(new ByteReader(src, 3), 2);
    expect(f.at(0)).toBe(1.5);
    expect(f.at(1)).toBe(-2.25);
  });

  it("decodes zero-copy when aligned", () => {
    const src = new Uint8Array(16);
    new DataView(src.buffer).setBigUint64(8, 42n, true);
    const col = new UInt64Column();
    col.decode(new ByteReader(src, 8), 1);
    expect(col.values.buffer).toBe(src.buffer);
    expect(col.at(0)).toBe(42n);
  });

  it("append after zero-copy decode does not write into the source", () => {
    const src = new Uint8Array([1, 0, 0, 0, 2, 0, 0, 0]);
    const before = src.slice();
    const col = new Int32Column();
    col.decode(new ByteReader(src), 2);
    col.append(9);
    expect(src).toEqual(before);
    expect(col.length).toBe(3);
    expect([...col.values]).toEqual([1, 2, 9]);
    expect(col.values.buffer).not.toBe(src.buffer);
  });

  it("decode over a short buffer throws NeedMoreData", () => {
    const col = new UInt32Column();
    expect(() => col.decode(new ByteReader(new Uint8Array(7)), 2)).toThrow(NeedMoreData);
  });

  it("values is a view of exactly length elements", () => {
    const col = new Int16Column();
    col.append(1);
    col.append(2);
    col.append(3);
    expect(col.values.length).toBe(3);
  });

  it("reset then append reuses capacity", () => {
    const col = new Int32Column();
    for (let i = 0; i < 10; i++) col.append(i);
    const buf = col.values.buffer;
    col.reset();
    expect(col.length).toBe(0);
    col.append(7);
    expect(col.values.buffer).toBe(buf);
    expect([...col.values]).toEqual([7]);
  });

  it("preserves values when growing past initial capacity", () => {
    const col = new Int32Column();
    for (let i = 0; i < 100; i++) col.append(i * 3);
    expect(col.length).toBe(100);
    for (let i = 0; i < 100; i++) expect(col.at(i)).toBe(i * 3);
  });

  it("reset after zero-copy decode then append leaves the source intact", () => {
    const src = new Uint8Array([1, 0, 0, 0, 2, 0, 0, 0]);
    const before = src.slice();
    const col = new Int32Column();
    col.decode(new ByteReader(src), 2);
    col.reset();
    col.append(5);
    expect(src).toEqual(before);
    expect([...col.values]).toEqual([5]);
  });

  it("re-decode replaces a populated column", () => {
    const col = new Int32Column();
    col.append(1);
    col.append(2);
    col.append(3);
    const src = new Uint8Array(3 + 8);
    new DataView(src.buffer).setInt32(3, 7, true);
    new DataView(src.buffer).setInt32(7, 8, true);
    col.decode(new ByteReader(src, 3), 2);
    expect([...col.values]).toEqual([7, 8]);
    col.decode(new ByteReader(new Uint8Array([9, 0, 0, 0])), 1);
    expect([...col.values]).toEqual([9]);
  });

  it("at throws RangeError out of bounds, including after reset", () => {
    const col = new Int32Column();
    col.append(1);
    expect(() => col.at(1)).toThrow(RangeError);
    expect(() => col.at(-1)).toThrow(RangeError);
    col.reset();
    expect(() => col.at(0)).toThrow(RangeError);
    const b = new BoolColumn();
    expect(() => b.at(0)).toThrow(RangeError);
  });
});

describe("integer range checks", () => {
  const ints = [
    ["Int8", () => new Int8Column(), -128, 127],
    ["Int16", () => new Int16Column(), -32768, 32767],
    ["Int32", () => new Int32Column(), -2147483648, 2147483647],
    ["UInt8", () => new UInt8Column(), 0, 255],
    ["UInt16", () => new UInt16Column(), 0, 65535],
    ["UInt32", () => new UInt32Column(), 0, 4294967295],
  ] as const;

  it.each(ints)(
    "%s rejects min-1, max+1 and fractions; accepts min and max",
    (_, make, min, max) => {
      const col = make();
      col.append(min);
      col.append(max);
      for (const bad of [min - 1, max + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => col.append(bad)).toThrow(RangeError);
        expect(col.length).toBe(2);
      }
      expect([...col.values]).toEqual([min, max]);
    },
  );

  const bigs = [
    ["Int64", () => new Int64Column(), -(2n ** 63n), 2n ** 63n - 1n],
    ["UInt64", () => new UInt64Column(), 0n, 2n ** 64n - 1n],
  ] as const;

  it.each(bigs)(
    "%s rejects min-1, max+1 and non-bigints; accepts min and max",
    (_, make, min, max) => {
      const col = make();
      col.append(min);
      col.append(max);
      for (const bad of [min - 1n, max + 1n]) {
        expect(() => col.append(bad)).toThrow(RangeError);
        expect(col.length).toBe(2);
      }
      expect(() => col.append(1.5 as unknown as bigint)).toThrow(RangeError);
      expect(col.length).toBe(2);
      expect([...col.values]).toEqual([min, max]);
    },
  );

  it("Bool accepts only booleans", () => {
    const col = new BoolColumn();
    col.append(true);
    for (const bad of [1, 0, "true", null]) {
      expect(() => col.append(bad as unknown as boolean)).toThrow(RangeError);
      expect(col.length).toBe(1);
    }
  });

  it("Float32 and Float64 accept any number that fits", () => {
    for (const col of [new Float32Column(), new Float64Column()]) {
      for (const v of [1.5, -1e30, Number.NaN, Number.POSITIVE_INFINITY]) col.append(v);
      expect(col.length).toBe(4);
    }
  });
});
