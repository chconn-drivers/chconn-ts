import { describe, expect, it } from "vitest";
import { BFloat16Column } from "../../src/columns/bfloat16.js";
import { ByteReader } from "../../src/internal/bytes.js";
import { roundTrip } from "./helpers.js";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

describe("BFloat16Column", () => {
  it("is the upper 16 bits of a Float32 on the wire", () => {
    // The server's bytes for toBFloat16(1.5) (26.8): c0 3f.
    const { bytes, decoded } = roundTrip(() => new BFloat16Column(), [1.5, -2]);
    expect(hex(bytes)).toBe("c03f00c0");
    expect(decoded.at(0)).toBe(1.5);
    expect(decoded.at(1)).toBe(-2);
    expect(decoded.type).toBe("BFloat16");
    expect(Array.from((decoded as BFloat16Column).values)).toEqual([0x3fc0, 0xc000]);
  });

  it("truncates as the server converts a Float32 (toBFloat16(1.1) is 0x3f8c)", () => {
    const c = new BFloat16Column();
    c.append(1.1);
    c.append(-1.1);
    c.append(3.4e38);
    expect(Array.from(c.values)).toEqual([0x3f8c, 0xbf8c, 0x7f7f]);
    expect(c.at(0)).toBe(1.09375);
  });

  it("keeps NaN, infinities, -0 and subnormals", () => {
    const bits = [0x7fc0, 0xffc0, 0x7f80, 0xff80, 0x8000, 0x0001, 0x807f, 0x0080];
    const c = new BFloat16Column();
    const w = new Uint8Array(new Uint16Array(bits).buffer);
    c.decode(new ByteReader(w), bits.length);
    expect(c.at(0)).toBeNaN();
    expect(c.at(1)).toBeNaN();
    expect(c.at(2)).toBe(Number.POSITIVE_INFINITY);
    expect(c.at(3)).toBe(Number.NEGATIVE_INFINITY);
    expect(Object.is(c.at(4), -0)).toBe(true);
    expect(c.at(5)).toBe(2 ** -133);
    expect(c.at(6)).toBe(-(127 * 2 ** -133));
    expect(c.at(7)).toBe(2 ** -126);
    const again = new BFloat16Column();
    for (let i = 0; i < bits.length; i++) again.append(c.at(i));
    expect(Array.from(again.values)).toEqual(bits);
  });

  it("rejects non-numbers", () => {
    expect(() => new BFloat16Column().append("1" as unknown as number)).toThrow(RangeError);
  });
});
