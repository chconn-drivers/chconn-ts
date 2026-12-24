import {
  SettingsMap as OfficialSettingsMap,
  TupleParam as OfficialTupleParam,
} from "@clickhouse/client";
import { formatQueryParams as officialFormat } from "@clickhouse/client/dist/common/data_formatter/format_query_params";
import { formatQuerySettings as officialSetting } from "@clickhouse/client/dist/common/data_formatter/format_query_settings";
import { describe, expect, it } from "vitest";
import { SettingsMap, TupleParam } from "../../src/compat/index.js";
import { formatQueryParam, formatQuerySetting } from "../../src/compat/query-params.js";

/** Ours, and the official formatting of the same value (its own TupleParam in place of ours). */
function both(value: unknown, officialValue: unknown = value): [string, string] {
  return [formatQueryParam(value), officialFormat({ value: officialValue })];
}

describe("formatQueryParam", () => {
  const cases: [string, unknown, string][] = [
    ["null is \\N at the top level", null, "\\N"],
    ["undefined is \\N at the top level", undefined, "\\N"],
    ["NaN is nan", Number.NaN, "nan"],
    ["+Infinity is +inf", Number.POSITIVE_INFINITY, "+inf"],
    ["-Infinity is -inf", Number.NEGATIVE_INFINITY, "-inf"],
    ["a number is String(n)", -1.5e-7, "-1.5e-7"],
    ["a bigint is String(n)", 123456789012345678901234567890n, "123456789012345678901234567890"],
    ["true is 1 at the top level", true, "1"],
    ["false is 0 at the top level", false, "0"],
    [
      "a string is escaped and unquoted at the top level",
      "a\tb\nc\rd'e\\f g",
      "a\\tb\\nc\\rd\\'e\\\\f g",
    ],
    [
      "an array quotes strings and prints NULL",
      ["a'b", null, 1, undefined],
      "['a\\'b',NULL,1,NULL]",
    ],
    ["booleans in an array are TRUE/FALSE", [true, false], "[TRUE,FALSE]"],
    ["nested arrays", [[1, 2], [], [Number.NaN]], "[[1,2],[],[nan]]"],
    ["a Date is unix seconds padded to 10 digits", new Date(5_000), "0000000005"],
    [
      "a Date with milliseconds appends .mmm",
      new Date(Date.UTC(2024, 0, 15, 10, 0, 0, 7)),
      "1705312800.007",
    ],
    [
      "a Date in an array is 'YYYY-MM-DD' in UTC",
      [new Date(Date.UTC(2024, 0, 15, 23, 59))],
      "['2024-01-15']",
    ],
    [
      "a Map is {'k':v}",
      new Map<unknown, unknown>([
        ["k", "v"],
        [42, [1]],
      ]),
      "{'k':'v',42:[1]}",
    ],
    [
      "a plain object is {'k':v}",
      { a: 1, "b'": null, c: { d: true } },
      "{'a':1,'b\\'':NULL,'c':{'d':TRUE}}",
    ],
  ];
  for (const [name, value, want] of cases) {
    it(name, () => {
      const [ours, theirs] = both(value);
      expect(ours).toBe(want);
      expect(ours).toBe(theirs);
    });
  }

  it("a TupleParam is (a,b) with values formatted as in containers", () => {
    const values = [1, "x'y", null, true, new Date(0), [2], new Map([["k", 1]])];
    const [ours, theirs] = both(new TupleParam(values), new OfficialTupleParam(values));
    expect(ours).toBe("(1,'x\\'y',NULL,TRUE,'1970-01-01',[2],{'k':1})");
    expect(ours).toBe(theirs);
  });

  it("a TupleParam inside an array", () => {
    const [ours, theirs] = both([new TupleParam([1, "a"])], [new OfficialTupleParam([1, "a"])]);
    expect(ours).toBe("[(1,'a')]");
    expect(ours).toBe(theirs);
  });

  // The official text for these, such as "00000000-2.500", is refused by the server or read as
  // another time.
  it("a Date before 1970 is its signed seconds", () => {
    const cases: [number, string][] = [
      [-1_000, "-0000000001"],
      [-1_500, "-0000000001.500"],
      [-86_401_500, "-0000086401.500"],
      [-2_208_988_800_000, "-2208988800"],
    ];
    for (const [ms, text] of cases) expect(formatQueryParam(new Date(ms))).toBe(text);
  });

  it("a Date that the server would read wrong is refused", () => {
    expect(() => formatQueryParam(new Date(-500))).toThrow(RangeError);
    expect(() => formatQueryParam(new Date(Number.NaN))).toThrow(RangeError);
  });

  it("other values throw the official error", () => {
    for (const v of [Symbol("s"), () => 1]) {
      let official: unknown;
      try {
        officialFormat({ value: v });
      } catch (e) {
        official = e;
      }
      expect(() => formatQueryParam(v)).toThrow((official as Error).message);
    }
    expect(() => formatQueryParam(() => 1)).toThrow(
      "Unsupported value in query parameters: [() => 1].",
    );
  });
});

describe("formatQuerySetting", () => {
  it("formats booleans, numbers, strings and SettingsMap as the official client", () => {
    const cases: [unknown, unknown][] = [
      [true, true],
      [false, false],
      [0.5, 0.5],
      ["x y", "x y"],
      [
        SettingsMap.from({ "system.numbers": "number != 3" }),
        OfficialSettingsMap.from({ "system.numbers": "number != 3" }),
      ],
    ];
    for (const [ours, theirs] of cases) {
      expect(formatQuerySetting(ours)).toBe(officialSetting(theirs as never));
    }
    expect(formatQuerySetting(SettingsMap.from({ a: "1", b: "x" }))).toBe("{'a':'1','b':'x'}");
  });

  it("other values throw the official error", () => {
    for (const v of [null, { a: 1 }, [1], 1n]) {
      let official: unknown;
      try {
        officialSetting(v as never);
      } catch (e) {
        official = e;
      }
      expect(() => formatQuerySetting(v)).toThrow((official as Error).message);
    }
    expect(() => formatQuerySetting(null)).toThrow("Unsupported value in query settings: [null].");
  });
});
