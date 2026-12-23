import { describe, expect, it } from "vitest";
import { createColumn } from "../../src/columns/factory.js";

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
  ["Array(String)", ["a"], ["ab"]],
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
