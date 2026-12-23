import { describe, expect, it } from "vitest";
import { createColumn } from "../../src/columns/factory.js";
import type { LowCardinalityColumn } from "../../src/columns/low-cardinality.js";
import { FixedStringColumn } from "../../src/columns/string.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

/** Values the TypeScript types refuse, but that a JSON path or a `VariantValue` lets through. */
const WRONG: [type: string, valid: unknown, wrong: unknown[]][] = [
  ["Float64", 1.5, [true, null, undefined, "7", {}, 5n]],
  ["Float32", 1.5, [true, null, undefined, "7", {}, 5n]],
  ["Int128", 5n, [true, 5, null, "7"]],
  ["UInt256", 5n, [true, 5, null, "7"]],
  ["Decimal(9, 2)", "1.25", [true, null, {}]],
  ["Decimal(38, 0)", "1", [true, null, {}]],
  ["DateTime", new Date(1000), [true, 5, null, undefined, "2020-01-01"]],
  ["DateTime64(3)", new Date(1234), [true, 5, null, "2020-01-01"]],
  ["Date", new Date(0), [true, 5, null, "2020-01-01"]],
  ["Date32", new Date(0), [true, 5, null, "2020-01-01"]],
  ["String", "a", [true, 5, null, undefined, { length: 1 }]],
  ["FixedString(2)", new Uint8Array(2), ["ab", [1, 2], [300, 1]]],
  ["Array(String)", ["a"], ["ab", 5, null, { a: 1 }]],
  ["Map(String, String)", new Map([["a", "b"]]), [{ a: "b" }, 5, null, "ab", ["ab"], [["a"]]]],
  ["IPv4", "1.2.3.4", [true, 5, null, {}]],
  ["IPv6", "::1", [true, 5, null, {}]],
  ["LowCardinality(String)", "a", [true, 5, undefined, {}]],
  ["Array(Nullable(Int64))", [1n, null], [[true, null]]],
  ["Array(Nullable(Int128))", [1n, null], [[true, null]]],
  ["Array(Nullable(Float64))", [1, null], [[true, null]]],
];

/** A Date's method, with a result no Date gives. */
const NOT_A_TIME = [Infinity, -Infinity, Number.NaN, 1e300, undefined, null, "5", 5n].map((ms) => ({
  getTime: () => ms,
}));

describe("a value of another JavaScript type", () => {
  it.each(["Date", "Date32", "DateTime", "DateTime64(0)", "DateTime64(9)"])(
    "%s refuses a time that no Date has",
    (type) => {
      const c = createColumn(type);
      c.append(new Date(0));
      for (const v of NOT_A_TIME)
        expect(() => c.append(v), String(v.getTime())).toThrow(RangeError);
      expect(c.length).toBe(1);
    },
  );

  it.each([
    ["String", 5, "5 is not a valid String"],
    ["Map(String, UInt8)", { a: 1 }, "Map(String, UInt8) expects a Map"],
    ["Map(String, UInt8)", ["ab"], "Map(String, UInt8) expects a Map"],
    ["Map(String, UInt8)", new Set(["ab"]), "Map(String, UInt8) expects a Map"],
    ["Map(String, UInt8)", new Set([["a", 1, 2]]), "Map(String, UInt8) expects a Map"],
    ["Array(UInt8)", 5, "Array(UInt8) expects an array"],
    ["IPv4", 5, "invalid IPv4 address: 5"],
    ["LowCardinality(String)", {}, "[object Object] is not a valid LowCardinality(String)"],
  ])("%s names the type for %j", (type, value, message) => {
    expect(() => createColumn(type).append(value)).toThrow(message);
  });

  it.each<[type: string, valid: unknown, wrong: unknown]>([
    ["DateTime", new Date(5000), 5000],
    ["Nullable(DateTime)", new Date(5000), 5000],
    ["Date", new Date(0), 0],
    ["UInt8", 5, new Date(5)],
    ["String", "\u00e9", Uint8Array.of(0xe9)],
    ["FixedString(1)", Uint8Array.of(0xe9), "\u00e9"],
  ])(
    "LowCardinality(%s) refuses one that has the key of a value it holds",
    (type, valid, wrong) => {
      const c = createColumn(`LowCardinality(${type})`);
      c.append(valid);
      expect(() => c.append(wrong)).toThrow(RangeError);
      // The dictionary of a column that was read, too.
      const w = new ByteWriter();
      c.writePrefix(w);
      c.encode(w);
      const r = new ByteReader(w.finish().slice());
      const read = createColumn(c.type);
      read.readPrefix(r);
      read.decode(r, 1);
      expect(() => read.append(wrong)).toThrow(RangeError);
      read.append(valid);
      expect([read.at(0), read.at(1)]).toEqual([valid, valid]);
    },
  );

  it("LowCardinality refuses one that has the key of the default", () => {
    const c = createColumn("LowCardinality(DateTime)");
    c.appendDefault();
    expect(() => c.append(0)).toThrow(RangeError);
  });

  it("takes an array of [key, value] pairs for a Map", () => {
    const c = createColumn("Map(String, UInt8)");
    c.append([["a", 1]]);
    expect(c.at(0)).toEqual(new Map([["a", 1]]));
  });

  it.each(WRONG)("%s refuses it and keeps its rows", (type, valid, wrong) => {
    for (const v of wrong) {
      const c = createColumn(type);
      c.append(valid);
      expect(() => c.append(v), String(v)).toThrow(RangeError);
      expect(c.length).toBe(1);
      expect(c.at(0)).toEqual(valid);

      const variant = createColumn(`Variant(${type}, UUID)`);
      expect(() => variant.append({ type, value: v }), String(v)).toThrow(RangeError);
      expect(variant.length).toBe(0);

      if (v === null || v === undefined) continue; // the path is absent
      const json = createColumn(`JSON(p ${type})`);
      json.append({ p: valid });
      expect(() => json.append({ p: v }), String(v)).toThrow(RangeError);
      expect(json.length).toBe(1);
    }
  });
});

describe("a value that would be stored as another", () => {
  it.each([
    "\ud800",
    "a\udc00",
    "\udc00\ud800",
    "a longer text of more than 16 characters \ud800",
    `\u{1f600}\ud83d`,
    `${"\u6771".repeat(30)}\udc00`,
    `${"\u6771".repeat(60)}\ud800`,
  ])("String refuses the unpaired surrogate of %j", (s) => {
    const c = createColumn("String");
    c.append("\u{1f600} é \ufffd");
    expect(() => c.append(s)).toThrow(
      new RangeError(`${JSON.stringify(s)} has an unpaired surrogate (row 1)`),
    );
    c.append("b");
    expect([c.at(0), c.at(1)]).toEqual(["\u{1f600} é \ufffd", "b"]);
    for (const type of ["LowCardinality(String)", "Array(String)", "Map(String, String)"]) {
      const outer = createColumn(type);
      const v = type.startsWith("Map") ? new Map([["k", s]]) : type.startsWith("Array") ? [s] : s;
      expect(() => outer.append(v), type).toThrow(RangeError);
    }
    expect(() => createColumn("JSON").append({ a: s })).toThrow(RangeError);
    expect(() => new FixedStringColumn(80).appendString(s)).toThrow(RangeError);
  });

  it.each([
    ["Float32", 3.4028234663852886e38, [3.402823669209385e38, -1e39, Number.MAX_VALUE]],
    ["BFloat16", 3.3895313892515355e38, [1e39, -Number.MAX_VALUE]],
  ] as const)("%s refuses a number that would be infinite", (type, max, wrong) => {
    const c = createColumn(type);
    for (const v of wrong) {
      expect(() => c.append(v)).toThrow(new RangeError(`${v} is out of range for ${type} (row 0)`));
    }
    const good = [max, -max, Infinity, -Infinity, Number.NaN, 0, -0, 1e-60];
    for (const v of good) c.append(v);
    expect(good.map((_, i) => c.at(i))).toEqual([...good.slice(0, -1), 0]);
  });

  it.each([
    "Float32",
    "Float64",
    "BFloat16",
    "Nullable(Float64)",
    "SimpleAggregateFunction(any, Float64)",
  ])("LowCardinality(%s) keeps -0 and 0", (type) => {
    const c = createColumn(`LowCardinality(${type})`) as LowCardinalityColumn<number, boolean>;
    const values = [0, -0, 1, -0, 0];
    for (const v of values) c.append(v);
    const w = new ByteWriter();
    c.writePrefix(w);
    c.encode(w);
    const r = new ByteReader(w.finish().slice());
    const read = createColumn(c.type) as typeof c;
    read.readPrefix(r);
    read.decode(r, values.length);
    const keys = read.dictionary.length;
    for (const v of values) read.append(v);
    expect(read.dictionary.length).toBe(keys);
    for (const [i, v] of [...values, ...values].entries()) expect(read.at(i)).toBe(v);
  });

  it("LowCardinality(Int32) has one key for 0 and -0", () => {
    const c = createColumn("LowCardinality(Int32)") as LowCardinalityColumn<number>;
    c.append(0);
    c.append(-0);
    expect(c.dictionary.length).toBe(1);
  });

  it("takes pairs for a Map from an iterable that reuses its array", () => {
    const c = createColumn("Map(String, UInt8)");
    const pairs = function* (last: number) {
      const pair: [string, number] = ["a", 1];
      yield pair;
      pair[0] = "b";
      pair[1] = last;
      yield pair;
    };
    c.append(pairs(2));
    expect(() => c.append(pairs(300))).toThrow("300");
    c.append(pairs(3));
    expect([c.at(0), c.at(1), c.length]).toEqual([
      new Map([
        ["a", 1],
        ["b", 2],
      ]),
      new Map([
        ["a", 1],
        ["b", 3],
      ]),
      2,
    ]);
  });

  it("Map refuses pairs with a key given twice", () => {
    const c = createColumn("Map(String, UInt8)");
    const message = 'Map(String, UInt8) has the key "same" twice (row 0)';
    const pairs = [
      ["same", 1],
      ["other", 1],
      ["same", 2],
    ];
    expect(() => c.append(pairs)).toThrow(new RangeError(message));
    expect(() => c.append(pairs.values())).toThrow(new RangeError(message));
    // Two spellings of one key.
    const u = "61f0c404-5cb3-11e7-907b-a6006ad3dba0";
    const uuids = createColumn("Map(UUID, UInt8)");
    expect(() =>
      uuids.append([
        [u, 1],
        [u.toUpperCase(), 2],
      ]),
    ).toThrow(RangeError);
    expect([c.length, uuids.length]).toEqual([0, 0]);
  });
});

it("the default of an Enum is its lowest entry, as on the server", () => {
  for (const [type, want] of [
    ["Enum8('ok' = 1)", "ok"],
    ["Enum8('z' = 5, 'm' = 0, 'a' = -1)", "a"],
    ["Enum16('b' = 300, 'c' = 400)", "b"],
    ["LowCardinality(Enum8('ok' = 1))", "ok"],
  ] as const) {
    const c = createColumn(`JSON(s ${type})`);
    c.append({ s: want });
    c.append({});
    expect([c.at(0), c.at(1)], type).toEqual([{ s: want }, { s: want }]);
  }
});
