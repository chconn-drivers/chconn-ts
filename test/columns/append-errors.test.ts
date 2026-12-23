import { describe, expect, it } from "vitest";
import { atRow } from "../../src/columns/append-error.js";
import { createColumn } from "../../src/columns/factory.js";
import { DateTime64Column, DecimalColumn } from "../../src/columns/index.js";
import { UnsupportedTypeError } from "../../src/errors.js";

function caught(f: () => void): Error {
  try {
    f();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a throw");
}

describe("an append error", () => {
  // Two rows with several elements each, so that no inner column is at row 2.
  it.each<[type: string, valid: unknown, wrong: unknown, message: string]>([
    ["UInt8", 1, 300, "300 is not a valid UInt8"],
    ["Int64", 1n, 1, "1 is not a valid Int64"],
    ["Int128", 1n, 1, "1 is not a valid Int128"],
    ["Float64", 1, "a", "a is not a valid Float64"],
    ["String", "a", 5, "5 is not a valid String"],
    ["FixedString(1)", new Uint8Array(1), new Uint8Array(2), "expected 1 bytes, got 2"],
    ["Enum8('a' = 1)", "a", "b", "unknown enum name 'b' for Enum8('a' = 1)"],
    ["Enum8('a' = 1)", 1, 2, "unknown enum value 2 for Enum8('a' = 1)"],
    ["Decimal(4, 2)", "1", "x", 'invalid decimal "x"'],
    ["Decimal(4, 2)", "1", "100", "10000 out of range for Decimal(4, 2)"],
    ["Date", new Date(0), 5, "5 is not a valid Date"],
    ["UUID", "00000000-0000-0000-0000-000000000000", "x", "invalid UUID: x"],
    ["Nullable(UInt8)", null, 300, "300 is not a valid UInt8"],
    ["SimpleAggregateFunction(max, UInt8)", 1, 300, "300 is not a valid UInt8"],
    ["LowCardinality(String)", "a", 5, "5 is not a valid String"],
    ["LowCardinality(String)", "a", {}, "[object Object] is not a valid LowCardinality(String)"],
    ["Array(UInt8)", [1, 2, 3], [1, 300], "300 is not a valid UInt8"],
    ["Array(UInt8)", [1, 2, 3], 5, "Array(UInt8) expects an array"],
    ["Array(Array(UInt8))", [[1], [2, 3], []], [[1], [300]], "300 is not a valid UInt8"],
    ["Map(String, UInt8)", new Map(), new Map([["a", 300]]), "300 is not a valid UInt8"],
    ["Tuple(UInt8, Array(UInt8))", [1, [2, 3, 4]], [1, [300]], "300 is not a valid UInt8"],
    ["Tuple(UInt8)", [1], [1, 2], "Tuple(UInt8) expects an array of 1 values"],
    [
      "Variant(Array(UInt8), String)",
      { type: "String", value: "a" },
      { type: "Array(UInt8)", value: [300] },
      "300 is not a valid UInt8",
    ],
    ["Dynamic", null, { type: "UInt8", value: 300 }, "300 is not a valid UInt8"],
    ["JSON", { a: 1 }, 5, "JSON expects a plain object"],
  ])("of %s names the row", (type, valid, wrong, message) => {
    const c = createColumn(type);
    c.append(valid);
    c.append(valid);
    const e = caught(() => c.append(wrong));
    expect(e).toBeInstanceOf(RangeError);
    expect(e.message).toBe(`${message} (row 2)`);
    expect((e.cause as Error).message).toBe(message);
    expect(c.length).toBe(2);
    c.append(valid);
    expect(c.at(2)).toEqual(c.at(0));
  });

  it.each<[type: string, wrong: unknown, message: string]>([
    ["JSON(a UInt8)", { b: 1, a: 300 }, '300 is not a valid UInt8 (path "a", row 2)'],
    ["JSON(a.b UInt8)", { a: { b: 300 } }, '300 is not a valid UInt8 (path "a.b", row 2)'],
    ["JSON", { a: { b: [1, "x"] } }, 'JSON array mixes types Int64,String (path "a.b", row 2)'],
    // In a JSON inside: the path from the outermost one.
    [
      "JSON(a Array(JSON(b UInt8)))",
      { a: [{ b: 1 }, { b: 300 }] },
      '300 is not a valid UInt8 (path "a.b", row 2)',
    ],
    // A message that has the path does not get it twice.
    ["JSON", { "a.b": 1, a: { b: 2 } }, "JSON path a.b is given twice (row 2)"],
  ])("of %s names the path of %j", (type, wrong, message) => {
    const c = createColumn(type);
    c.append({});
    c.append({});
    const e = caught(() => c.append(wrong));
    expect(e).toBeInstanceOf(RangeError);
    expect(e.message).toBe(message);
    expect((e.cause as Error).message).toBe(message.slice(0, message.lastIndexOf(" (")));
    expect(c.length).toBe(2);
    expect((atRow(e, 7, "j") as Error).message).toBe(
      message
        .replace("(path", '(column "j", path')
        .replace("(row", '(column "j", row')
        .replace("row 2", "row 7"),
    );
  });

  it.each(["JSON", "JSON(max_dynamic_paths=0)"])("of %s names the path of a deep array", (type) => {
    let deep: unknown = 1;
    for (let i = 0; i < 70; i++) deep = [deep];
    const c = createColumn(type);
    expect(caught(() => c.append({ a: { b: deep } })).message).toMatch(/ \(path "a.b", row 0\)$/);
    expect(c.length).toBe(0);
  });

  it("names the row from the methods that append raw values", () => {
    const t = new DateTime64Column(3);
    expect(() => t.appendTicks(1n << 63n)).toThrow("out of range for DateTime64(3) (row 0)");
    const d = new DecimalColumn(4, 2);
    expect(() => d.appendRaw(10000n)).toThrow("out of range for Decimal(4, 2) (row 0)");
  });

  it("keeps the class, the fields and the stack, and the last row and column given", () => {
    const cause = new UnsupportedTypeError("Array(X)", "X");
    const inner = atRow(cause, 7);
    const e = atRow(inner, 3, 'a"b') as UnsupportedTypeError;
    expect(e).toBeInstanceOf(UnsupportedTypeError);
    expect(e.name).toBe("UnsupportedTypeError");
    expect(e.type).toBe("Array(X)");
    expect(e.message).toBe('unsupported type: X (in Array(X)) (column "a\\"b", row 3)');
    expect(e.cause).toBe(cause);
    expect(e.stack?.split("\n")[0]).toContain("row 3)");
    expect(e.stack?.split("\n").slice(1)).toEqual(cause.stack?.split("\n").slice(1));
    expect(atRow("text", 1)).toBe("text");
  });
});

it("keeps the fields of the error it names the row of", () => {
  const cause = new AggregateError([new RangeError("bad element")], "bad cell");
  const e = atRow(atRow(cause, 5), 2, "c") as AggregateError;
  expect(e).toBeInstanceOf(AggregateError);
  expect(e.message).toBe('bad cell (column "c", row 2)');
  expect(e.cause).toBe(cause);
  expect(e.errors).toBe(cause.errors);
  expect(e.stack).toContain('bad cell (column "c", row 2)');
  expect(Object.keys(e)).toEqual(Object.keys(cause));
});

it("appendTicks refuses a number and adds no row", () => {
  const c = new DateTime64Column(3);
  for (const v of [1, "1", null, undefined])
    expect(() => c.appendTicks(v as unknown as bigint)).toThrow(
      new RangeError(`${v} is not a valid DateTime64(3) (row 0)`),
    );
  expect(c.length).toBe(0);
});
