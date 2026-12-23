import { describe, expect, it } from "vitest";
import {
  Date32Column,
  DateColumn,
  DateTime64Column,
  DateTimeColumn,
} from "../../src/columns/datetime.js";
import { ByteReader } from "../../src/internal/bytes.js";
import { roundTrip } from "./helpers.js";

const d = (s: string): Date => new Date(s);

describe("DateColumn", () => {
  it("round-trips its min and max", () => {
    const vals = [d("1970-01-01T00:00:00Z"), d("2149-06-06T00:00:00Z")];
    const { decoded, bytes } = roundTrip(() => new DateColumn(), vals);
    expect(Array.from(bytes.subarray(0, 2))).toEqual([0, 0]);
    expect(decoded.at(1).toISOString()).toBe("2149-06-06T00:00:00.000Z");
    expect((decoded as DateColumn).values[1]).toBe(65535);
    expect(decoded.type).toBe("Date");
  });

  it("uses the UTC calendar day", () => {
    const c = new DateColumn();
    c.append(d("2024-03-05T23:59:59.999Z"));
    expect(c.at(0).toISOString()).toBe("2024-03-05T00:00:00.000Z");
  });

  it("rejects out-of-range and invalid dates", () => {
    const c = new DateColumn();
    expect(() => c.append(d("1969-12-31T23:59:59Z"))).toThrow(RangeError);
    expect(() => c.append(d("2149-06-07T00:00:00Z"))).toThrow(RangeError);
    expect(() => c.append(new Date(Number.NaN))).toThrow(RangeError);
    expect(c.length).toBe(0);
  });

  it("bounds-checks at()", () => {
    expect(() => new DateColumn().at(0)).toThrow(RangeError);
  });
});

describe("Date32Column", () => {
  it("round-trips 1900-01-01 (negative days) and 2299-12-31", () => {
    const vals = [d("1900-01-01T00:00:00Z"), d("2299-12-31T00:00:00Z")];
    const { decoded } = roundTrip(() => new Date32Column(), vals);
    expect(decoded.at(0).toISOString()).toBe("1900-01-01T00:00:00.000Z");
    expect(decoded.at(1).toISOString()).toBe("2299-12-31T00:00:00.000Z");
    expect((decoded as Date32Column).values[0]).toBe(-25567);
    expect(decoded.type).toBe("Date32");
  });

  it("round-trips every other day a Date holds, as the server stores them", () => {
    const vals = [d("1899-12-31T00:00:00Z"), d("2300-01-01T00:00:00Z"), d("0000-01-01T00:00:00Z")];
    vals.push(new Date(-8.64e15), new Date(8.64e15));
    const { decoded } = roundTrip(() => new Date32Column(), vals);
    expect(vals.map((_, i) => decoded.at(i))).toEqual(vals);
    expect(() => new Date32Column().append(new Date(Number.NaN))).toThrow(RangeError);
  });
});

describe("DateTimeColumn", () => {
  it("floors to whole seconds and round-trips", () => {
    const { decoded, bytes } = roundTrip(
      () => new DateTimeColumn(),
      [d("2023-11-14T22:13:20.999Z")],
    );
    expect(decoded.at(0).toISOString()).toBe("2023-11-14T22:13:20.000Z");
    expect(Array.from(bytes)).toEqual([0x00, 0xf1, 0x53, 0x65]);
    expect((decoded as DateTimeColumn).values[0]).toBe(1700000000);
  });

  it("has canonical type strings", () => {
    expect(new DateTimeColumn().type).toBe("DateTime");
    expect(new DateTimeColumn("UTC").type).toBe("DateTime('UTC')");
  });

  it("enforces 0..2^32-1 seconds", () => {
    const c = new DateTimeColumn();
    expect(() => c.append(d("1969-12-31T23:59:59Z"))).toThrow(RangeError);
    expect(() => c.append(new Date(4294967296 * 1000))).toThrow(RangeError);
    expect(() => c.append(new Date(Number.NaN))).toThrow(RangeError);
    c.append(new Date(4294967295 * 1000));
    expect(c.values[0]).toBe(4294967295);
  });
});

describe("DateTime64Column", () => {
  it("keeps full precision via appendTicks and truncates at() to ms", () => {
    const c = new DateTime64Column(9);
    c.appendTicks(1700000000123456789n);
    expect(c.at(0).getTime()).toBe(1700000000123);
    expect(c.values[0]).toBe(1700000000123456789n);
  });

  it("converts ms to ticks exactly", () => {
    const c9 = new DateTime64Column(9);
    c9.append(new Date(1700000000123));
    expect(c9.values[0]).toBe(1700000000123000000n);
    const c3 = new DateTime64Column(3);
    c3.append(new Date(1700000000123));
    expect(c3.values[0]).toBe(1700000000123n);
    const c0 = new DateTime64Column(0);
    c0.append(new Date(1700000000999));
    expect(c0.values[0]).toBe(1700000000n);
    expect(c0.at(0).getTime()).toBe(1700000000000);
  });

  it("floors negative times", () => {
    const c = new DateTime64Column(6);
    c.appendTicks(-1n);
    expect(c.at(0).getTime()).toBe(-1);
    const c0 = new DateTime64Column(0);
    c0.append(new Date(-1));
    expect(c0.values[0]).toBe(-1n);
  });

  it("round-trips", () => {
    const { decoded } = roundTrip(
      () => new DateTime64Column(3, "UTC"),
      [d("2023-11-14T22:13:20.123Z")],
    );
    expect(decoded.at(0).toISOString()).toBe("2023-11-14T22:13:20.123Z");
  });

  it("has canonical type strings", () => {
    expect(new DateTime64Column(3).type).toBe("DateTime64(3)");
    expect(new DateTime64Column(3, "UTC").type).toBe("DateTime64(3, 'UTC')");
  });

  it("validates precision and ranges", () => {
    expect(() => new DateTime64Column(10)).toThrow(RangeError);
    expect(() => new DateTime64Column(-1)).toThrow(RangeError);
    expect(() => new DateTime64Column(1.5)).toThrow(RangeError);
    const c = new DateTime64Column(9);
    expect(() => c.append(new Date(8.64e15))).toThrow(RangeError);
    expect(() => c.append(new Date(Number.NaN))).toThrow(RangeError);
    expect(() => c.appendTicks(1n << 63n)).toThrow(RangeError);
    expect(c.length).toBe(0);
  });

  it("does not mutate a decoded buffer on append", () => {
    const src = new Uint8Array(8);
    const c = new DateTime64Column(3);
    c.decode(new ByteReader(src), 1);
    c.append(new Date(5));
    expect(Array.from(src)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(c.values[1]).toBe(5n);
  });
});
