import { describe, expect, it } from "vitest";
import { ArrayColumn } from "../../src/columns/array.js";
import { BFloat16Column } from "../../src/columns/bfloat16.js";
import type { Column } from "../../src/columns/column.js";
import {
  Date32Column,
  DateColumn,
  DateTime64Column,
  DateTimeColumn,
} from "../../src/columns/datetime.js";
import { DecimalColumn } from "../../src/columns/decimal.js";
import { EnumColumn } from "../../src/columns/enum.js";
import { createColumn } from "../../src/columns/factory.js";
import { IntervalColumn } from "../../src/columns/interval.js";
import { IPv4Column, IPv6Column } from "../../src/columns/ip.js";
import { MapColumn } from "../../src/columns/map.js";
import { NullableColumn } from "../../src/columns/nullable.js";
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
import { SimpleAggregateFunctionColumn } from "../../src/columns/simple-aggregate.js";
import { FixedStringColumn, StringColumn } from "../../src/columns/string.js";
import { Time64Column, TimeColumn } from "../../src/columns/time.js";
import { TupleColumn } from "../../src/columns/tuple.js";
import { UUIDColumn } from "../../src/columns/uuid.js";
import {
  Int128Column,
  Int256Column,
  UInt128Column,
  UInt256Column,
} from "../../src/columns/wide.js";
import { DecodeError, NeedMoreData } from "../../src/errors.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

function roundTrip<C extends Column<unknown>>(
  make: () => C,
  values: Array<Parameters<C["append"]>[0]>,
): { bytes: Uint8Array; decoded: C } {
  const col = make();
  for (const v of values) col.append(v);
  const bytes = bytesOf(col);
  const decoded = make();
  decoded.decode(new ByteReader(bytes), values.length);
  return { bytes, decoded };
}

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");

const bytesOf = (col: Column<unknown>): Uint8Array => {
  const w = new ByteWriter();
  col.encode(w);
  return w.finish().slice();
};

const mkNullableString = () => new NullableColumn(new StringColumn());
const mkArrayString = () => new ArrayColumn(new StringColumn());

describe("appendDefault", () => {
  const cases: Array<[string, () => Column<unknown>, unknown]> = [
    ["Int8", () => new Int8Column(), 0],
    ["Int16", () => new Int16Column(), 0],
    ["Int32", () => new Int32Column(), 0],
    ["UInt8", () => new UInt8Column(), 0],
    ["UInt16", () => new UInt16Column(), 0],
    ["UInt32", () => new UInt32Column(), 0],
    ["Float32", () => new Float32Column(), 0],
    ["Float64", () => new Float64Column(), 0],
    ["Int64", () => new Int64Column(), 0n],
    ["UInt64", () => new UInt64Column(), 0n],
    ["Bool", () => new BoolColumn(), false],
    ["Int128", () => new Int128Column(), 0n],
    ["UInt128", () => new UInt128Column(), 0n],
    ["Int256", () => new Int256Column(), 0n],
    ["UInt256", () => new UInt256Column(), 0n],
    ["String", () => new StringColumn(), ""],
    ["FixedString", () => new FixedStringColumn(3), new Uint8Array(3)],
    ["Decimal32", () => new DecimalColumn(9, 2), "0.00"],
    ["Decimal64", () => new DecimalColumn(18, 3), "0.000"],
    ["Decimal128", () => new DecimalColumn(38, 1), "0.0"],
    ["Decimal256", () => new DecimalColumn(76, 0), "0"],
    ["Date", () => new DateColumn(), new Date(0)],
    ["Date32", () => new Date32Column(), new Date(0)],
    ["DateTime", () => new DateTimeColumn(), new Date(0)],
    ["DateTime64", () => new DateTime64Column(3), new Date(0)],
    ["UUID", () => new UUIDColumn(), "00000000-0000-0000-0000-000000000000"],
    ["IPv4", () => new IPv4Column(), "0.0.0.0"],
    ["IPv6", () => new IPv6Column(), "::"],
    ["Nullable", () => new NullableColumn(new Int32Column()), null],
    ["Array", () => new ArrayColumn(new Int32Column()), []],
    ["Map", () => new MapColumn(new StringColumn(), new Int32Column()), new Map()],
    ["Tuple", () => new TupleColumn([new Int8Column(), new StringColumn()]), [0, ""]],
    [
      "named Tuple",
      () => new TupleColumn([new Int8Column(), new StringColumn()], ["a", "b"]),
      { a: 0, b: "" },
    ],
    ["empty Tuple", () => new TupleColumn([]), []],
    ["Point", () => createColumn("Point"), [0, 0]],
    ["Interval", () => new IntervalColumn("Day"), 0n],
    ["BFloat16", () => new BFloat16Column(), 0],
    ["Time", () => new TimeColumn(), 0],
    ["Time64", () => new Time64Column(9), 0n],
    [
      "SimpleAggregateFunction",
      () => new SimpleAggregateFunctionColumn("sum", new Int32Column()),
      0,
    ],
  ];

  for (const [name, make, expected] of cases) {
    it(`${name} appends its default`, () => {
      const c = make();
      c.appendDefault();
      c.appendDefault();
      expect(c.length).toBe(2);
      expect(c.at(1)).toEqual(expected);
      const decoded = make();
      decoded.decode(new ByteReader(bytesOf(c)), 2);
      expect(decoded.at(0)).toEqual(expected);
    });
  }

  for (const [name, make] of cases) {
    it(`${name} truncates`, () => {
      const c = make();
      c.appendDefault();
      c.appendDefault();
      c.appendDefault();
      c.truncate(1);
      expect(c.length).toBe(1);
      expect(() => c.truncate(2)).toThrow(RangeError);
      expect(() => c.at(1)).toThrow(RangeError);
      c.appendDefault();
      expect(c.length).toBe(2);
      c.truncate(0);
      expect(c.length).toBe(0);
      expect(bytesOf(c).length).toBe(0);
    });
  }

  it("Enum8 default is its lowest entry, as on the server", () => {
    const mk = () => new EnumColumn(8, [["a", 1]]);
    const c = mk();
    c.appendDefault();
    expect(hex(bytesOf(c))).toBe("01");
    expect(c.at(0)).toBe("a");
  });

  it.each([
    "Nullable(Tuple(Enum8('ok' = 1)))",
    "Nullable(Tuple(Tuple(a Enum8('ok' = 1))))",
    "Nullable(SimpleAggregateFunction(any, Enum8('ok' = 1)))",
  ])("the Enum under a NULL of a %s is zero bytes", (type) => {
    const c = createColumn(type);
    c.append(null);
    expect(hex(bytesOf(c))).toBe("01 00");
  });

  it("Nullable(Enum8) with a null round-trips", () => {
    const mk = () => new NullableColumn(new EnumColumn(8, [["a", 1]]));
    const { bytes, decoded } = roundTrip(mk, ["a", null]);
    expect(hex(bytes)).toBe("00 01 01 00");
    expect([decoded.at(0), decoded.at(1)]).toEqual(["a", null]);
  });

  it("appendDefault after a zero-copy decode does not touch the source", () => {
    const src = new Uint8Array([7, 0, 0, 0]);
    const c = new Int32Column();
    c.decode(new ByteReader(src), 1);
    c.appendDefault();
    expect(c.at(1)).toBe(0);
    expect(Array.from(src)).toEqual([7, 0, 0, 0]);
  });

  it("appendDefault reuses reset capacity and zeroes it", () => {
    const c = new Int32Column();
    c.append(5);
    c.reset();
    c.appendDefault();
    expect(c.at(0)).toBe(0);
  });
});

describe("NullableColumn", () => {
  it("encodes the null map then the inner column", () => {
    const { bytes, decoded } = roundTrip(() => new NullableColumn(new Int32Column()), [1, null, 3]);
    expect(hex(bytes)).toBe("00 01 00 01 00 00 00 00 00 00 00 03 00 00 00");
    expect([decoded.at(0), decoded.at(1), decoded.at(2)]).toEqual([1, null, 3]);
    expect(Array.from(decoded.nulls)).toEqual([0, 1, 0]);
    expect(decoded.type).toBe("Nullable(Int32)");
  });

  it("round-trips strings with nulls and empty strings", () => {
    const { decoded } = roundTrip(mkNullableString, ["a", null, "", null]);
    expect([0, 1, 2, 3].map((i) => decoded.at(i))).toEqual(["a", null, "", null]);
  });

  it("at throws RangeError out of range", () => {
    const c = new NullableColumn(new Int32Column());
    c.append(null);
    expect(() => c.at(1)).toThrow(RangeError);
    expect(() => c.at(-1)).toThrow(RangeError);
  });

  it("a failed inner append leaves the column unchanged", () => {
    const c = new NullableColumn(new EnumColumn(8, [["a", 1]]));
    c.append("a");
    expect(() => c.append("zzz")).toThrow(RangeError);
    expect(c.length).toBe(1);
    expect(c.nulls.length).toBe(1);
  });

  it("decode keeps null map independent of the source buffer", () => {
    const src = new Uint8Array([1, 0, 0, 0, 0]);
    const c = new NullableColumn(new UInt8Column());
    c.decode(new ByteReader(src), 1);
    c.append(2);
    expect(Array.from(src)).toEqual([1, 0, 0, 0, 0]);
  });

  it("atomic decode: truncated data restores the reader and empties the column", () => {
    const full = bytesOf(
      (() => {
        const c = new NullableColumn(new Int32Column());
        c.append(1);
        c.append(null);
        return c;
      })(),
    );
    const c = new NullableColumn(new Int32Column());
    c.append(9);
    const r = new ByteReader(full.subarray(0, full.length - 1));
    expect(() => c.decode(r, 2)).toThrow(NeedMoreData);
    expect(r.offset).toBe(0);
    expect(c.length).toBe(0);
  });

  it("forwards prefixes to the inner column in order", () => {
    const log: string[] = [];
    const inner = new StringColumn();
    inner.readPrefix = () => log.push("r");
    inner.writePrefix = () => log.push("w");
    const c = new NullableColumn(inner);
    c.readPrefix(new ByteReader(new Uint8Array(0)));
    c.writePrefix(new ByteWriter());
    expect(log).toEqual(["r", "w"]);
  });
});

describe("ArrayColumn", () => {
  it("has cumulative offsets and encodes offsets then values", () => {
    const { bytes, decoded } = roundTrip(mkArrayString, [["a"], [], ["b", "c"]]);
    expect(Array.from(decoded.offsets)).toEqual([1n, 1n, 3n]);
    expect(decoded.offsets).toBeInstanceOf(BigUint64Array);
    expect(hex(bytes)).toBe(
      "01 00 00 00 00 00 00 00 01 00 00 00 00 00 00 00 03 00 00 00 00 00 00 00 01 61 01 62 01 63",
    );
    expect([0, 1, 2].map((i) => decoded.at(i))).toEqual([["a"], [], ["b", "c"]]);
    expect(decoded.type).toBe("Array(String)");
  });

  it("round-trips a block of only empty arrays", () => {
    const { decoded } = roundTrip(mkArrayString, [[], [], []]);
    expect(decoded.length).toBe(3);
    expect([0, 1, 2].map((i) => decoded.at(i))).toEqual([[], [], []]);
    expect(decoded.inner.length).toBe(0);
  });

  it("round-trips nested empties", () => {
    const mk = () => new ArrayColumn(new ArrayColumn(new UInt8Column()));
    const vals = [[[1, 2], []], [], [[]], [[3]]];
    const { decoded } = roundTrip(mk, vals);
    expect([0, 1, 2, 3].map((i) => decoded.at(i))).toEqual(vals);
    expect(decoded.type).toBe("Array(Array(UInt8))");
  });

  it("round-trips Array(Nullable(String)) with nulls", () => {
    const mk = () => new ArrayColumn(mkNullableString());
    const vals = [["a", null], [], [null]];
    const { decoded } = roundTrip(mk, vals);
    expect([0, 1, 2].map((i) => decoded.at(i))).toEqual(vals);
  });

  it("at throws RangeError out of range", () => {
    const c = mkArrayString();
    c.append(["a"]);
    expect(() => c.at(1)).toThrow(RangeError);
  });

  it("rejects decreasing offsets", () => {
    const w = new ByteWriter();
    w.u64(2n);
    w.u64(1n);
    const bytes = w.finish().slice();
    const c = new ArrayColumn(new UInt8Column());
    const r = new ByteReader(bytes);
    expect(() => c.decode(r, 2)).toThrow(DecodeError);
    expect(r.offset).toBe(0);
    expect(c.length).toBe(0);
  });

  it("rejects an offset above MAX_SAFE_INTEGER", () => {
    const w = new ByteWriter();
    w.u64(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
    const c = new ArrayColumn(new UInt8Column());
    expect(() => c.decode(new ByteReader(w.finish().slice()), 1)).toThrow(DecodeError);
  });

  it("atomic decode: truncated Array(String) restores the reader and empties the column", () => {
    const src = mkArrayString();
    src.append(["a", "b"]);
    src.append(["cc"]);
    const full = bytesOf(src);
    const c = mkArrayString();
    c.append(["x"]);
    const r = new ByteReader(full.subarray(0, full.length - 1));
    expect(() => c.decode(r, 2)).toThrow(NeedMoreData);
    expect(r.offset).toBe(0);
    expect(c.length).toBe(0);
    expect(c.inner.length).toBe(0);
    expect(c.offsets.length).toBe(0);
  });

  it("forwards prefixes to the inner column", () => {
    const log: string[] = [];
    const inner = new StringColumn();
    inner.readPrefix = () => log.push("r");
    inner.writePrefix = () => log.push("w");
    const c = new ArrayColumn(inner);
    c.readPrefix(new ByteReader(new Uint8Array(0)));
    c.writePrefix(new ByteWriter());
    expect(log).toEqual(["r", "w"]);
  });

  it("reset empties and is reusable", () => {
    const c = mkArrayString();
    c.append(["a"]);
    c.reset();
    expect(c.length).toBe(0);
    expect(c.inner.length).toBe(0);
    c.append(["b"]);
    expect(c.at(0)).toEqual(["b"]);
    expect(Array.from(c.offsets)).toEqual([1n]);
  });
});

describe("MapColumn", () => {
  const mk = () => new MapColumn(new StringColumn(), new UInt64Column());

  it("round-trips maps and empties, preserving key order", () => {
    const vals = [
      new Map([["x", 1n]]),
      new Map<string, bigint>(),
      new Map([
        ["b", 2n],
        ["a", 3n],
      ]),
    ];
    const { bytes, decoded } = roundTrip(mk, vals);
    expect(decoded.type).toBe("Map(String, UInt64)");
    expect([...decoded.at(2).keys()]).toEqual(["b", "a"]);
    expect([0, 1, 2].map((i) => decoded.at(i))).toEqual(vals);
    expect(hex(bytes.subarray(0, 24))).toBe(
      "01 00 00 00 00 00 00 00 01 00 00 00 00 00 00 00 03 00 00 00 00 00 00 00",
    );
    // keys column then values column
    expect(hex(bytes.subarray(24, 24 + 6))).toBe("01 78 01 62 01 61");
  });

  it("at throws RangeError out of range", () => {
    expect(() => mk().at(0)).toThrow(RangeError);
  });

  it("atomic decode on truncated data", () => {
    const c = mk();
    c.append(new Map([["x", 1n]]));
    const full = bytesOf(c);
    const d = mk();
    const r = new ByteReader(full.subarray(0, full.length - 1));
    expect(() => d.decode(r, 1)).toThrow(NeedMoreData);
    expect(r.offset).toBe(0);
    expect(d.length).toBe(0);
  });

  it("forwards prefixes keys then values", () => {
    const log: string[] = [];
    const k = new StringColumn();
    const v = new UInt64Column();
    k.readPrefix = () => log.push("rk");
    v.readPrefix = () => log.push("rv");
    k.writePrefix = () => log.push("wk");
    v.writePrefix = () => log.push("wv");
    const c = new MapColumn(k, v);
    c.readPrefix(new ByteReader(new Uint8Array(0)));
    c.writePrefix(new ByteWriter());
    expect(log).toEqual(["rk", "rv", "wk", "wv"]);
  });
});

describe("TupleColumn", () => {
  it("unnamed tuples round-trip as arrays", () => {
    const mk = () => new TupleColumn([new UInt8Column(), new StringColumn()]);
    const { bytes, decoded } = roundTrip(mk, [
      [1, "a"],
      [2, "bc"],
    ]);
    expect(decoded.type).toBe("Tuple(UInt8, String)");
    expect(hex(bytes)).toBe("01 02 01 61 02 62 63");
    expect(decoded.at(1)).toEqual([2, "bc"]);
    expect(Array.isArray(decoded.at(0))).toBe(true);
  });

  it("named tuples round-trip as objects", () => {
    const mk = () =>
      new TupleColumn([new UInt8Column(), new ArrayColumn(new StringColumn())], ["a", "b"]);
    const { decoded } = roundTrip(mk, [
      { a: 1, b: ["x", "y"] },
      { a: 2, b: [] },
    ]);
    expect(decoded.type).toBe("Tuple(a UInt8, b Array(String))");
    expect(decoded.at(0)).toEqual({ a: 1, b: ["x", "y"] });
    expect(decoded.at(1)).toEqual({ a: 2, b: [] });
  });

  it("wrong arity or missing keys throw RangeError and append nothing", () => {
    const u = new TupleColumn([new UInt8Column(), new StringColumn()]);
    expect(() => u.append([1])).toThrow(RangeError);
    expect(() => u.append([1, "a", "b"])).toThrow(RangeError);
    expect(u.length).toBe(0);
    const n = new TupleColumn([new UInt8Column(), new StringColumn()], ["a", "b"]);
    expect(() => n.append({ a: 1 })).toThrow(RangeError);
    expect(() => n.append([1, "a"])).toThrow(RangeError);
    expect(n.length).toBe(0);
  });

  it("names must match elements", () => {
    expect(() => new TupleColumn([new UInt8Column()], ["a", "b"])).toThrow(RangeError);
    expect(() => new TupleColumn([], ["a"])).toThrow(RangeError);
  });

  it("at throws RangeError out of range", () => {
    const c = new TupleColumn([new UInt8Column()]);
    expect(() => c.at(0)).toThrow(RangeError);
  });

  it("atomic decode on truncated data", () => {
    const mk = () => new TupleColumn([new UInt8Column(), new StringColumn()]);
    const c = mk();
    c.append([1, "abc"]);
    const full = bytesOf(c);
    const d = mk();
    const r = new ByteReader(full.subarray(0, full.length - 1));
    expect(() => d.decode(r, 1)).toThrow(NeedMoreData);
    expect(r.offset).toBe(0);
    expect(d.length).toBe(0);
    expect(d.elements[0]?.length).toBe(0);
  });

  it("forwards prefixes in element order", () => {
    const log: string[] = [];
    const a = new UInt8Column();
    const b = new StringColumn();
    a.readPrefix = () => log.push("ra");
    b.readPrefix = () => log.push("rb");
    a.writePrefix = () => log.push("wa");
    b.writePrefix = () => log.push("wb");
    const c = new TupleColumn([a, b]);
    c.readPrefix(new ByteReader(new Uint8Array(0)));
    c.writePrefix(new ByteWriter());
    expect(log).toEqual(["ra", "rb", "wa", "wb"]);
  });
});

describe("atomic append", () => {
  const mkEnum = () =>
    new EnumColumn(8, [
      ["a", 1],
      ["b", 2],
    ]);

  function check<C extends Column<unknown>>(
    make: () => C,
    good1: Parameters<C["append"]>[0],
    bad: Parameters<C["append"]>[0],
    good2: Parameters<C["append"]>[0],
  ): void {
    const c = make();
    c.append(good1);
    expect(() => c.append(bad)).toThrow();
    c.append(good2);
    const ref = make();
    ref.append(good1);
    ref.append(good2);
    expect(c.length).toBe(2);
    expect(c.at(0)).toEqual(ref.at(0));
    expect(c.at(1)).toEqual(ref.at(1));
    expect(hex(bytesOf(c))).toBe(hex(bytesOf(ref)));
  }

  it("Array", () => check(() => new ArrayColumn(mkEnum()), ["a"], ["a", "zzz"], ["b", "a"]));
  it("Map", () =>
    check(
      () => new MapColumn(new StringColumn(), mkEnum()),
      new Map([["k", "a"]]),
      new Map([
        ["x", "a"],
        ["y", "zzz"],
      ]),
      new Map([["z", "b"]]),
    ));
  it("Tuple", () =>
    check(
      () => new TupleColumn([new StringColumn(), mkEnum()]),
      ["k", "a"],
      ["x", "zzz"],
      ["z", "b"],
    ));
  it("Array(Array(Enum8))", () =>
    check(
      () => new ArrayColumn(new ArrayColumn(mkEnum())),
      [["a"]],
      [["b"], ["a", "zzz"]],
      [["b", "b"], []],
    ));
  it("Array(Tuple) where the second element fails", () =>
    check(
      () => new ArrayColumn(new TupleColumn([new StringColumn(), mkEnum()])),
      [["k", "a"]],
      [
        ["x", "b"],
        ["y", "zzz"],
      ],
      [["z", "b"]],
    ));

  it("truncate of Array/Map/Tuple drops inner rows", () => {
    const a = new ArrayColumn(new StringColumn());
    a.append(["a"]);
    a.append(["b", "c"]);
    a.truncate(1);
    expect(a.inner.length).toBe(1);
    expect(a.at(0)).toEqual(["a"]);
    const m = new MapColumn(new StringColumn(), new UInt8Column());
    m.append(new Map([["a", 1]]));
    m.append(new Map([["b", 2]]));
    m.truncate(1);
    expect(m.keyColumn.length).toBe(1);
    expect(m.valueColumn.length).toBe(1);
  });

  it("named tuple with a __proto__ key keeps it as an own property", () => {
    const c = new TupleColumn([new UInt8Column()], ["__proto__"]);
    c.append(JSON.parse('{"__proto__": 5}'));
    const v = c.at(0) as Record<string, unknown>;
    expect(Object.hasOwn(v, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(v, "__proto__")?.value).toBe(5);
  });
});
