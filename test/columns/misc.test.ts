import { describe, expect, it } from "vitest";
import { EnumColumn } from "../../src/columns/enum.js";
import { IPv4Column, IPv6Column } from "../../src/columns/ip.js";
import { NothingColumn } from "../../src/columns/nothing.js";
import { UUIDColumn } from "../../src/columns/uuid.js";
import { DecodeError, NeedMoreData } from "../../src/errors.js";
import { ByteReader } from "../../src/internal/bytes.js";
import { roundTrip } from "./helpers.js";

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");

describe("UUIDColumn", () => {
  const u = "61f0c404-5cb3-11e7-907b-a6006ad3dba0";

  it("encodes as two little-endian halves and round-trips", () => {
    const { bytes, decoded } = roundTrip(() => new UUIDColumn(), [u]);
    expect(hex(bytes)).toBe("e7 11 b3 5c 04 c4 f0 61 a0 db d3 6a 00 a6 7b 90");
    expect(decoded.at(0)).toBe(u);
    expect(decoded.type).toBe("UUID");
  });

  it("accepts uppercase and outputs lowercase", () => {
    const c = new UUIDColumn();
    c.append(u.toUpperCase());
    expect(c.at(0)).toBe(u);
  });

  it("rejects malformed values", () => {
    const c = new UUIDColumn();
    for (const bad of [
      "",
      "61f0c4045cb311e7907ba6006ad3dba0",
      "61f0c404-5cb3-11e7-907b-a6006ad3dba",
      "61f0c404-5cb3-11e7-907b-a6006ad3dbag",
      "{61f0c404-5cb3-11e7-907b-a6006ad3dba0}",
    ]) {
      expect(() => c.append(bad)).toThrow(RangeError);
    }
    expect(c.length).toBe(0);
  });
});

describe("IPv4Column", () => {
  it("encodes 1.2.3.4 as 04 03 02 01 and round-trips", () => {
    const { bytes, decoded } = roundTrip(() => new IPv4Column(), ["1.2.3.4", "255.0.0.128"]);
    expect(hex(bytes.subarray(0, 4))).toBe("04 03 02 01");
    expect(decoded.at(0)).toBe("1.2.3.4");
    expect(decoded.at(1)).toBe("255.0.0.128");
    expect(decoded.type).toBe("IPv4");
  });

  it("rejects invalid addresses", () => {
    const c = new IPv4Column();
    for (const bad of [
      "",
      "1.2.3",
      "1.2.3.4.5",
      "256.1.1.1",
      "1.2.3.-4",
      "a.b.c.d",
      "01.2.3.4",
      "1.2.3.4 ",
      "::1",
    ]) {
      expect(() => c.append(bad)).toThrow(RangeError);
    }
  });
});

describe("IPv6Column", () => {
  const canon = (s: string): string => {
    const c = new IPv6Column();
    c.append(s);
    return c.at(0);
  };

  it("round-trips 2001:db8::1 in network order", () => {
    const { bytes, decoded } = roundTrip(() => new IPv6Column(), ["2001:db8::1"]);
    expect(hex(bytes)).toBe("20 01 0d b8 00 00 00 00 00 00 00 00 00 00 00 01");
    expect(decoded.at(0)).toBe("2001:db8::1");
    expect(decoded.type).toBe("IPv6");
  });

  it("canonicalizes per RFC 5952", () => {
    expect(canon("::ffff:1.2.3.4")).toBe("::ffff:1.2.3.4");
    expect(canon("0:0:0:0:0:ffff:102:304")).toBe("::ffff:1.2.3.4");
    expect(canon("2001:DB8:0:0:1:0:0:1")).toBe("2001:db8::1:0:0:1");
    expect(canon("2001:db8:0:1:1:1:1:1")).toBe("2001:db8:0:1:1:1:1:1");
    expect(canon("1:0:0:2:0:0:3:4")).toBe("1::2:0:0:3:4");
    expect(canon("::")).toBe("::");
    expect(canon("::1")).toBe("::1");
    expect(canon("1::")).toBe("1::");
    expect(canon("0001:0002:0003:0004:0005:0006:0007:0008")).toBe("1:2:3:4:5:6:7:8");
    expect(canon("::1.2.3.4")).toBe("::102:304");
    expect(canon("64:ff9b::192.0.2.1")).toBe("64:ff9b::c000:201");
  });

  it("rejects invalid addresses", () => {
    const c = new IPv6Column();
    for (const bad of [
      "",
      ":",
      ":::",
      "1::2::3",
      "1:2:3:4:5:6:7",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7::8",
      "12345::",
      "g::1",
      "::1.2.3",
      "1.2.3.4::",
      "::1.2.3.4:5",
      ":1::",
      "1.2.3.4",
    ]) {
      expect(() => c.append(bad), bad).toThrow(RangeError);
    }
    expect(c.length).toBe(0);
  });
});

describe("EnumColumn", () => {
  const make = (): EnumColumn =>
    new EnumColumn(8, [
      ["a", 1],
      ["b", -2],
    ]);

  it("encodes names and round-trips", () => {
    const { bytes, decoded } = roundTrip(make, ["b", "a"]);
    expect(Array.from(bytes)).toEqual([0xfe, 0x01]);
    expect(decoded.at(0)).toBe("b");
    expect((decoded as EnumColumn).values).toBeInstanceOf(Int8Array);
    expect(decoded.type).toBe("Enum8('b' = -2, 'a' = 1)");
  });

  it("accepts a numeric value present in the entries", () => {
    const c = make();
    c.append(-2);
    expect(c.at(0)).toBe("b");
    expect(() => c.append(7)).toThrow(RangeError);
  });

  it("throws RangeError for unknown names", () => {
    const c = make();
    expect(() => c.append("zzz")).toThrow(RangeError);
    expect(c.length).toBe(0);
  });

  it("supports Enum16 and quotes names in the type", () => {
    const c = new EnumColumn(16, [
      ["it's", 1000],
      ["x", -1000],
    ]);
    c.append("x");
    expect(c.values).toBeInstanceOf(Int16Array);
    expect(c.values[0]).toBe(-1000);
    expect(c.type).toBe("Enum16('x' = -1000, 'it\\'s' = 1000)");
  });

  it("validates entries", () => {
    expect(
      () =>
        new EnumColumn(8, [
          ["a", 1],
          ["a", 2],
        ]),
    ).toThrow(RangeError);
    expect(
      () =>
        new EnumColumn(8, [
          ["a", 1],
          ["b", 1],
        ]),
    ).toThrow(RangeError);
    expect(() => new EnumColumn(8, [["a", 128]])).toThrow(RangeError);
    expect(() => new EnumColumn(8, [["a", -129]])).toThrow(RangeError);
    expect(() => new EnumColumn(16, [["a", 32768]])).toThrow(RangeError);
    expect(() => new EnumColumn(8, [["a", 1.5]])).toThrow(RangeError);
  });

  it("throws DecodeError naming a value missing from the entries", () => {
    const c = make();
    c.decode(new ByteReader(new Uint8Array([5])), 1);
    expect(() => c.at(0)).toThrow(DecodeError);
    expect(() => c.at(0)).toThrow(/5/);
  });
});

describe("NothingColumn", () => {
  it("holds nulls, one '0' byte per row as the server writes them", () => {
    const { bytes, decoded } = roundTrip(() => new NothingColumn(), [null, null, null]);
    expect(hex(bytes)).toBe("30 30 30");
    expect(decoded.length).toBe(3);
    expect(decoded.at(2)).toBeNull();
    expect(decoded.type).toBe("Nothing");
  });

  it("skips one byte per row whatever it holds", () => {
    const c = new NothingColumn();
    const r = new ByteReader(new Uint8Array([0, 1, 0x30, 9]));
    c.decode(r, 3);
    expect(c.length).toBe(3);
    expect(r.offset).toBe(3);
  });

  it("throws NeedMoreData on a short read and stays empty", () => {
    const c = new NothingColumn();
    c.append(null);
    expect(() => c.decode(new ByteReader(new Uint8Array([0x30])), 2)).toThrow(NeedMoreData);
    expect(c.length).toBe(0);
  });

  it("accepts only null and supports truncate, reset and appendDefault", () => {
    const c = new NothingColumn();
    expect(() => c.append(0 as unknown as null)).toThrow(RangeError);
    c.appendDefault();
    c.append(null);
    expect(c.length).toBe(2);
    expect(() => c.at(2)).toThrow(RangeError);
    c.truncate(1);
    expect(c.length).toBe(1);
    expect(() => c.truncate(2)).toThrow(RangeError);
    c.reset();
    expect(c.length).toBe(0);
  });
});
