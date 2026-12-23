import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ArrayColumn } from "../../src/columns/array.js";
import type { Column } from "../../src/columns/column.js";
import { DynamicColumn } from "../../src/columns/dynamic.js";
import { createColumn, createSentColumn } from "../../src/columns/factory.js";
import { inferJsonValue, JsonColumn } from "../../src/columns/json.js";
import { Int64Column, UInt8Column } from "../../src/columns/numeric.js";
import {
  decodeSharedValue,
  encodeSharedValue,
  isTooDeepAt,
  objectFromPaths,
  sharedScratchSize,
  sharedValueColumn,
} from "../../src/columns/shared-variant.js";
import { sharedValueWriter } from "../../src/columns/shared-write.js";
import { StringColumn } from "../../src/columns/string.js";
import { formatType, parseType } from "../../src/columns/type-parser.js";
import { VariantColumn, type VariantValue } from "../../src/columns/variant.js";
import { DecodeError, NeedMoreData, UnsupportedTypeError } from "../../src/errors.js";
import { decodeBlock, encodeBlock } from "../../src/format/block.js";
import { NativeReader, NativeWriter } from "../../src/format/index.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

/** Writes prefix and data, reads them into a fresh column of the same type. */
function roundTrip<T>(col: Column<T>): { bytes: Uint8Array; out: Column<T> } {
  const w = new ByteWriter();
  col.writePrefix(w);
  col.encode(w);
  const bytes = w.finish().slice();
  const out = createColumn(col.type) as Column<T>;
  const r = new ByteReader(bytes);
  out.readPrefix(r);
  out.decode(r, col.length);
  expect(r.remaining()).toBe(0);
  return { bytes, out };
}

const all = <T>(c: Column<T>): T[] => Array.from({ length: c.length }, (_, i) => c.at(i));

const u64 = (n: number): number[] => [n, 0, 0, 0, 0, 0, 0, 0];
const str = (s: string): number[] => [s.length, ...Buffer.from(s)];

describe("type parser: Variant, Dynamic and JSON arguments", () => {
  it.each([
    "Dynamic(max_types=5)",
    "Variant(Array(UInt8), Int64, String)",
    "JSON(max_dynamic_types=3, max_dynamic_paths=10, `a.c` String, b UInt8, SKIP `x.y`, SKIP REGEXP 'z.*')",
    "JSON(`a b.c` UInt8)",
    "Array(JSON(a Tuple(b Int8)))",
  ])("round-trips the server's %s", (t) => {
    expect(formatType(parseType(t))).toBe(t);
  });

  it("reads dotted and quoted JSON paths and SKIPs", () => {
    expect(parseType("JSON(a.`b c`.d UInt8, SKIP a.b, SKIP REGEXP 'x')").args).toEqual([
      { kind: "named", name: "a.b c.d", node: { name: "UInt8", args: [] } },
      { kind: "skip", regexp: false, value: "a.b" },
      { kind: "skip", regexp: true, value: "x" },
    ]);
  });

  it.each([
    "JSON(`SKIP` UInt8)",
    "JSON(`skip` UInt8)",
    "JSON(`Skip` UInt8, SKIP SKIP)",
    "JSON(REGEXP UInt8)",
    "JSON(max_dynamic_paths UInt8)",
    "JSON(`SKIP.x` UInt8)",
    "JSON(`a b` UInt8)",
    "JSON(`1a` UInt8)",
  ])("keeps the server's %s, whose path names look like keywords", (t) => {
    expect(formatType(parseType(t))).toBe(t);
    expect(createColumn(t).type).toBe(t);
    expect(parseType(t).args[0]?.kind).toBe("named");
  });

  it.each(["all", "Distinct", "from", "NULL", "select", "table", "Values"])(
    "quotes the name %s, as the server does",
    (n) => {
      const types = [`Tuple(${n} UInt8)`, `Nested(${n} UInt8)`, `JSON(${n} UInt8, SKIP ${n})`];
      for (const t of types) {
        const quoted = t.replaceAll(n, `\`${n}\``);
        expect(createColumn(t).type).toBe(quoted);
        expect(formatType(parseType(t))).toBe(quoted);
      }
      expect(createColumn(`Tuple(x${n} UInt8)`).type).toBe(`Tuple(x${n} UInt8)`);
    },
  );

  it("reads SKIP and REGEXP in any case, as the server does", () => {
    expect(formatType(parseType("JSON(skip a.b, Skip regexp 'x')"))).toBe(
      "JSON(SKIP `a.b`, SKIP REGEXP 'x')",
    );
  });

  it.each([
    ["JSON(skip UInt8)", "JSON(`skip` UInt8)"],
    [
      "JSON(a Int8, skip Array(UInt8), SKIP skip, SKIP REGEXP 'x')",
      "JSON(a Int8, `skip` Array(UInt8), SKIP skip, SKIP REGEXP 'x')",
    ],
    ["JSON(SKIP Array(UInt8))", "JSON(`SKIP` Array(UInt8))"],
    ["JSON(skip Enum8('a' = 1))", "JSON(`skip` Enum8('a' = 1))"],
    ["JSON(SKIP `a.b`, SKIP c)", "JSON(SKIP `a.b`, SKIP c)"],
  ])("reads a typed path skip that a server wrote without quotes: %s", (sent, type) => {
    // One row: each typed path's default, then no dynamic path.
    const c = createColumn(type);
    c.append({});
    const w = new ByteWriter();
    encodeBlock(w, { c });
    const bytes = w.finish().slice();
    const head = [1, 1, ...str("c")];
    const data = bytes.subarray(head.length + str(type).length);
    const old = (): ByteReader => new ByteReader(new Uint8Array([...head, ...str(sent), ...data]));
    const read = decodeBlock(old()).columns[0] as Column<unknown>;
    expect(read.type).toBe(type);
    expect(decodeBlock(old(), [createColumn(type)]).columns[0]?.type).toBe(type);
    const again = new ByteWriter();
    encodeBlock(again, { c: read });
    expect(again.finish()).toEqual(bytes);
    // In a Dynamic's list too.
    const d = new DynamicColumn();
    d.readPrefix(
      new ByteReader(new Uint8Array([...u64(1), 1, 1, ...str(sent), ...u64(0), ...data])),
    );
    expect(d.variant.variants[0]?.type).toBe(type);
    // By hand it is the keyword.
    expect(createColumn("JSON(skip UInt8)").type).toBe("JSON(SKIP UInt8)");
    expect(d.variant.indexOf("JSON(skip UInt8)")).toBe(-1);
  });

  it("keeps SKIP a plain name outside JSON", () => {
    expect(parseType("Tuple(SKIP String)").args).toEqual([
      { kind: "named", name: "SKIP", node: { name: "String", args: [] } },
    ]);
  });
});

describe("createColumn for Variant, Dynamic and JSON", () => {
  it("sorts Variant variants by type name", () => {
    const c = createColumn("Variant(UInt8, String, Array(UInt8))") as VariantColumn;
    expect(c).toBeInstanceOf(VariantColumn);
    expect(c.type).toBe("Variant(Array(UInt8), String, UInt8)");
    expect(c.variants.map((v) => v.type)).toEqual(["Array(UInt8)", "String", "UInt8"]);
  });

  it("writes JSON types in the server's canonical order", () => {
    expect(createColumn("JSON").type).toBe("JSON");
    expect(createColumn("JSON(b UInt8, a.c String, SKIP x.y, max_dynamic_paths=10)").type).toBe(
      "JSON(max_dynamic_paths=10, `a.c` String, b UInt8, SKIP `x.y`)",
    );
    expect(createColumn("Dynamic(max_types=3)")).toBeInstanceOf(DynamicColumn);
  });

  it.each([
    "Nullable(Variant(String))",
    "Nullable(Dynamic)",
    "Nullable(JSON)",
    "LowCardinality(Dynamic)",
    "Variant()",
    "Dynamic(5)",
    "Dynamic(max_paths=5)",
    "JSON(max_types=1)",
    "JSON(UInt8)",
    "Variant(Nullable(String))",
    "Variant(LowCardinality(Nullable(String)))",
    "Variant(String, Variant(UInt8))",
    "Variant(Dynamic)",
    "Variant(Nothing)",
    "Variant(String, String)",
    "Variant(String, Array(UInt8), Array(UInt8))",
    "Dynamic(max_types=255)",
    "Dynamic(max_types=-1)",
    "JSON(max_dynamic_types=255)",
    "JSON(max_dynamic_paths=10001)",
    "JSON(max_dynamic_paths=-1)",
    "JSON(a UInt8, a String)",
    "JSON(a UInt8, `a` String)",
  ])("rejects %s with DecodeError", (t) => {
    expect(() => createColumn(t)).toThrow(DecodeError);
  });
});

describe("VariantColumn", () => {
  it("appends by type name, in any spelling the parser reads", () => {
    const c = createColumn("Variant(String, Int64, Array(UInt8))") as VariantColumn;
    c.append({ type: "Int64", value: -2n });
    c.append(null);
    c.append({ type: "Array( UInt8 )", value: [1, 2] });
    c.append({ type: "String", value: "s" });
    expect(all(c)).toEqual([
      { type: "Int64", value: -2n },
      null,
      { type: "Array(UInt8)", value: [1, 2] },
      { type: "String", value: "s" },
    ]);
    expect(c.valueAt(0)).toBe(-2n);
    expect(c.valueAt(1)).toBeNull();
    expect([...c.discriminators]).toEqual([1, 255, 0, 2]);
    expect(() => c.append({ type: "UInt8", value: 1 })).toThrow(RangeError);
    expect(() => c.append({ type: "Int64", value: "x" })).toThrow();
    expect(c.length).toBe(4);
    expect(c.variants.map((v) => v.length)).toEqual([1, 1, 1]);
  });

  it("round-trips through prefix and data", () => {
    const c = createColumn("Variant(String, Array(LowCardinality(String)))") as VariantColumn;
    c.append({ type: "Array(LowCardinality(String))", value: ["a", "a", "b"] });
    c.append({ type: "String", value: "x" });
    c.appendDefault();
    const { bytes, out } = roundTrip(c);
    expect(all(out)).toEqual(all(c));
    // Basic discriminators mode, then the LowCardinality keys version.
    expect([...bytes.subarray(0, 16)]).toEqual([...u64(0), ...u64(1)]);
  });

  it("truncates its variants with its rows", () => {
    const c = new VariantColumn([new UInt8Column(), new StringColumn()]);
    c.append({ type: "UInt8", value: 1 });
    c.append({ type: "String", value: "a" });
    c.append(null);
    c.append({ type: "String", value: "b" });
    c.truncate(2);
    expect(all(c)).toEqual([
      { type: "UInt8", value: 1 },
      { type: "String", value: "a" },
    ]);
    expect(c.variants.map((v) => v.length)).toEqual([1, 1]);
    c.reset();
    expect(c.length).toBe(0);
  });

  it("rejects a discriminator past its variants and the compact mode", () => {
    const c = new VariantColumn([new UInt8Column()]);
    const r = new ByteReader(new Uint8Array([1, 7]));
    expect(() => c.decode(r, 2)).toThrow(DecodeError);
    expect(r.offset).toBe(0);
    expect(() => c.readPrefix(new ByteReader(new Uint8Array(u64(1))))).toThrow(/mode 1/);
  });
});

describe("Enum members written by hand", () => {
  // The server sorts an Enum's values by number, then a Variant's members by name.
  const a = "Enum8('a' = 1, 'b' = -2)";
  const b = "Enum8('b' = 1, 'a' = -2)";
  const [sortedA, sortedB] = ["Enum8('b' = -2, 'a' = 1)", "Enum8('a' = -2, 'b' = 1)"];

  it("are named and ordered as the server does", () => {
    expect(createColumn("Enum16('z' = 300, 'x' = -5, 'y' = 2)").type).toBe(
      "Enum16('x' = -5, 'y' = 2, 'z' = 300)",
    );
    const v = createColumn(`Variant(${a}, ${b})`);
    expect(v.type).toBe(`Variant(${sortedB}, ${sortedA})`);
    v.append({ type: a, value: "a" });
    v.append({ type: sortedB, value: "a" });
    expect(all(v)).toEqual([
      { type: sortedA, value: "a" },
      { type: sortedB, value: "a" },
    ]);
    expect(() => createColumn(`Variant(${a}, ${sortedA})`)).toThrow(DecodeError);
  });

  it("are one member of a Dynamic in any order", () => {
    const d = new DynamicColumn();
    d.append({ type: a, value: "a" });
    d.append({ type: sortedA, value: "b" });
    d.append({ type: b, value: "a" });
    expect(all(d)).toEqual([
      { type: sortedA, value: "a" },
      { type: sortedA, value: "b" },
      { type: sortedB, value: "a" },
    ]);
  });
});

describe("DynamicColumn", () => {
  it("makes a column for each new type and keeps the server's order", () => {
    const c = createColumn("Dynamic") as DynamicColumn;
    c.append({ type: "String", value: "a" });
    c.append({ type: "Int64", value: 1n });
    c.append(null);
    c.append({ type: "Array(Nullable(Int8))", value: [null, 1] });
    c.append({ type: "String", value: "b" });
    expect(c.variant.variants.map((v) => v.type)).toEqual([
      "Array(Nullable(Int8))",
      "Int64",
      "SharedVariant",
      "String",
    ]);
    expect(all(c)).toEqual([
      { type: "String", value: "a" },
      { type: "Int64", value: 1n },
      null,
      { type: "Array(Nullable(Int8))", value: [null, 1] },
      { type: "String", value: "b" },
    ]);
    expect(c.valueAt(1)).toBe(1n);
    expect(() => c.append({ type: "NoSuchType", value: 1 })).toThrow(RangeError);
    expect(() => c.append({ type: "SharedVariant", value: 1 })).toThrow(RangeError);
    // Types the server does not allow inside a Variant.
    for (const type of [
      "Nullable(Int32)",
      "LowCardinality(Nullable(String))",
      "Variant(String)",
      "Dynamic",
      "Nothing",
    ]) {
      expect(() => c.append({ type, value: null })).toThrow(RangeError);
    }
    expect(c.variant.variants).toHaveLength(4);
    const { bytes, out } = roundTrip(c);
    expect(all(out)).toEqual(all(c));
    // V1, max types, the types, then Variant's mode.
    expect([...bytes.subarray(0, 11)]).toEqual([...u64(1), 3, 3, 21]);
  });

  it("reads V2 prefixes and rejects the flattened one", () => {
    // Variant(Int8, SharedVariant): rows Int8 -2, then NULL.
    const v2 = [...u64(2), 1, ...str("Int8"), ...u64(0), 0, 255, 0xfe];
    const c = new DynamicColumn();
    const r = new ByteReader(new Uint8Array(v2));
    c.readPrefix(r);
    c.decode(r, 2);
    expect(all(c)).toEqual([{ type: "Int8", value: -2 }, null]);
    expect(() => c.readPrefix(new ByteReader(new Uint8Array(u64(3))))).toThrow(/flattened/);
  });

  it("reads values from the shared variant", () => {
    // No types of its own: every row is in the shared variant.
    const values: number[][] = [
      [0x0a, ...[0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]],
      [0x15, ...str("hi")],
      [0x1e, 0x23, 0x09, 2, 0, 5, 0, 0, 0, 1],
      [0x2c, ...str("Point"), ...[0, 0, 0, 0, 0, 0, 0xf8, 0x3f], ...[0, 0, 0, 0, 0, 0, 0, 0]],
      [0x17, 1, ...str("a"), 0xff, 0xff],
      [0x12, ...str("UTC"), 1, 0, 0, 0],
      [0x22, 0x06, 3, 0, 0, 0, 0, 0, 0, 0],
      [0x2a, 2, 0x09, 0x15, 0, 7, 0, 0, 0],
      [0x20, 2, ...str("x"), 0x01, ...str("y"), 0x2d, 9, 1],
      [0x27, 0x15, 0x02, 1, ...str("k"), 4, 0],
      [0x16, 2, 0x61, 0x62],
      [0x19, 9, 2, 0x83, 0xff, 0xff, 0xff],
      [0x00],
    ];
    const w = new ByteWriter();
    w.bytes(new Uint8Array([...u64(1), 0, 0, ...u64(0)]));
    w.bytes(new Uint8Array(values.length)); // every row is variant 0, the SharedVariant
    for (const v of values) w.bytes(new Uint8Array([v.length, ...v]));
    const c = new DynamicColumn();
    const r = new ByteReader(w.finish().slice());
    c.readPrefix(r);
    c.decode(r, values.length);
    expect(r.remaining()).toBe(0);
    expect(all(c)).toEqual([
      { type: "Int64", value: -2n },
      { type: "String", value: "hi" },
      { type: "Array(Nullable(Int32))", value: [5, null] },
      { type: "Point", value: [1.5, 0] },
      { type: "Enum8('a' = -1)", value: "a" },
      { type: "DateTime('UTC')", value: new Date(1000) },
      { type: "IntervalDay", value: 3n },
      { type: "Variant(Int32, String)", value: { type: "Int32", value: 7 } },
      { type: "Tuple(x UInt8, y Bool)", value: { x: 9, y: true } },
      { type: "Map(String, UInt16)", value: new Map([["k", 4]]) },
      { type: "FixedString(2)", value: new Uint8Array([0x61, 0x62]) },
      { type: "Decimal(9, 2)", value: "-1.25" },
      null,
    ]);
    // Read back unchanged.
    expect(all(roundTrip(c).out)).toEqual(all(c));
  });

  it("throws UnsupportedTypeError for a shared value of a type it cannot read", () => {
    expect(() => decodeSharedValue(new Uint8Array([0x25, 0]))).toThrow(UnsupportedTypeError);
    expect(() => decodeSharedValue(new Uint8Array([0x25, 0]))).toThrow(/AggregateFunction/);
    expect(() => decodeSharedValue(new Uint8Array([0x0a, 1]))).toThrow(DecodeError);
  });

  it("reads JSON and Dynamic values in the shared variant and in JSON shared data", async () => {
    // From 26.8: JSON(max_dynamic_paths=0) with Array(JSON) and Int64 paths in shared data, a
    // Map(String, Dynamic) and a JSON(t UInt8) in Dynamic(max_types=0) shared variants.
    const server = new Uint8Array(readFileSync("testdata/native/shared_json_dynamic.native"));
    const chunks: Uint8Array[] = [];
    const writer = new NativeWriter({ write: (c) => void chunks.push(c.slice()) });
    const got: unknown[][] = [];
    for await (const b of new NativeReader([server])) {
      for (let i = 0; i < b.rows; i++) got.push(b.columns.map((c) => c.at(i)));
      await writer.writeBlock(
        Object.fromEntries(b.names.map((n, i) => [n, b.columns[i]])) as never,
      );
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(server));
    expect(got).toEqual([
      [
        { a: [{ b: 1n }, { c: ["x"] }], d: { e: 1n } },
        {
          type: "Map(String, Dynamic)",
          value: new Map<string, unknown>([
            ["k", { type: "String", value: "v" }],
            ["n", null],
          ]),
        },
        { type: "JSON(max_dynamic_paths=0, t UInt8)", value: { t: 5, u: "w" } },
      ],
    ]);
  });

  it("names a binary Dynamic or JSON type as the server does", () => {
    // Dynamic(max_types=32) is the default; so are JSON's 1024 paths and 32 types.
    const v = (bytes: number[]) => decodeSharedValue(new Uint8Array(bytes))?.type;
    expect(v([0x1e, 0x2b, 0x20, 0])).toBe("Array(Dynamic)");
    expect(v([0x1e, 0x2b, 0x05, 0])).toBe("Array(Dynamic(max_types=5))");
    expect(v([0x1e, 0x30, 0, 0x80, 0x08, 0x20, 0, 0, 0, 0])).toBe("Array(JSON)");
    expect(v([0x1e, 0x30, 0, 0x80, 0x02, 0x10, 0, 1, ...str("a.b"), 1, ...str("x"), 0])).toBe(
      "Array(JSON(max_dynamic_types=16, max_dynamic_paths=256, SKIP `a.b`, SKIP REGEXP 'x'))",
    );
  });

  it("keeps a typed JSON path's object with type and value keys as it is", () => {
    // JSON(t Tuple(type String, value UInt8)) holding {"t":{"type":"x","value":2}}.
    const json = [0x30, 0, 0x80, 0x08, 0x20, 1, ...str("t"), 0x20, 2, ...str("type"), 0x15];
    const bytes = [...json, ...str("value"), 0x01, 0, 0, 1, ...str("t"), ...str("x"), 2];
    expect(decodeSharedValue(new Uint8Array(bytes))?.value).toEqual({ t: { type: "x", value: 2 } });
  });

  it("rejects an array count no value could have, and bytes after the value", () => {
    const huge = [0x80, 0x80, 0x80, 0x80, 0x80, 0x20]; // 2^40
    for (const bytes of [
      [0x1e, 0x1f, 0, ...huge], // Array(Tuple()): elements of no bytes
      [0x1e, 0x00, ...huge], // Array(Nothing)
      [0x27, 0x1f, 0, 0x1f, 0, ...huge], // Map(Tuple(), Tuple())
      [0x1e, 0x07, 5, 1], // Array(Int8): 5 elements, 1 byte
    ]) {
      expect(() => decodeSharedValue(new Uint8Array(bytes))).toThrow(DecodeError);
      expect(() => sharedValueColumn(new Uint8Array(bytes))).toThrow(DecodeError);
    }
    expect(decodeSharedValue(new Uint8Array([0x1e, 0x1f, 0, 3]))?.value).toEqual([[], [], []]);
    expect(sharedValueColumn(new Uint8Array([0x07, 1]))?.at(0)).toBe(1);
    expect(() => sharedValueColumn(new Uint8Array([0x07, 1, 2]))).toThrow(DecodeError);
  });

  it("bounds the elements of a whole value, not of each array", () => {
    // Array(Array(Nothing)): 40 inner arrays of 2^20 empty elements, 3 bytes each.
    const bytes = [0x1e, 0x1e, 0x00, 40];
    for (let i = 0; i < 40; i++) bytes.push(0x80, 0x80, 0x40);
    expect(() => decodeSharedValue(new Uint8Array(bytes))).toThrow(DecodeError);
    expect(() => sharedValueColumn(new Uint8Array(bytes))).toThrow(DecodeError);
    // Array(Tuple(Nothing x 20)): 2^20 elements of 20 empty fields each.
    const tuples = [0x1e, 0x1f, 20, ...new Array(20).fill(0x00), 0x80, 0x80, 0x40];
    expect(() => decodeSharedValue(new Uint8Array(tuples))).toThrow(DecodeError);
    expect(() => sharedValueColumn(new Uint8Array(tuples))).toThrow(DecodeError);
    // One array of 2^20 empty elements is still read.
    expect(decodeSharedValue(new Uint8Array([0x1e, 0x00, 0x80, 0x80, 0x40]))?.value).toHaveLength(
      1 << 20,
    );
  });

  it("charges a default by its width", () => {
    // Array(Nullable(FixedString(2^20))): 50 NULLs, a byte each, each a 1 MiB default in Native.
    const nulls = [0x1e, 0x23, 0x16, 0x80, 0x80, 0x40, 50, ...new Array(50).fill(1)];
    expect(() => sharedValueColumn(new Uint8Array(nulls))).toThrow(DecodeError);
    // Array(JSON(a FixedString(2^20))): 50 rows without the typed path, a byte each.
    const json = [0x1e, 0x30, 0, 0x80, 0x08, 0x20, 1, 1, 0x61, 0x16, 0x80, 0x80, 0x40, 0, 0];
    json.push(50, ...new Array(50).fill(0));
    expect(() => sharedValueColumn(new Uint8Array(json))).toThrow(DecodeError);
    // Many NULLs of a narrow type are read: Array(Nullable(Int64)) of 500000 NULLs.
    const many = [0x1e, 0x23, 0x0a, 0xa0, 0xc2, 0x1e, ...new Array(500_000).fill(1)];
    expect(sharedValueColumn(new Uint8Array(many))?.at(0)).toHaveLength(500_000);
    // A few NULLs of a narrow type are read.
    expect(sharedValueColumn(new Uint8Array([0x1e, 0x23, 0x16, 4, 3, 1, 1, 1]))?.at(0)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("does not walk an element type for every array it reads", () => {
    // Array(Array(Tuple(Nothing x 32768))) of 65536 empty arrays: about 100 KB.
    const bytes = [0x1e, 0x1e, 0x1f, 0x80, 0x80, 0x02, ...new Array(1 << 15).fill(0x00)];
    bytes.push(0x80, 0x80, 0x04, ...new Array(1 << 16).fill(0));
    const data = new Uint8Array(bytes);
    for (const read of [decodeSharedValue, sharedValueColumn]) {
      const start = performance.now();
      read(data);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });

  it("bounds the depth of Dynamic values inside Dynamic values", () => {
    const bytes: number[] = [];
    for (let i = 0; i < 100_000; i++) bytes.push(0x2b, 0x20); // Dynamic holding a Dynamic ...
    bytes.push(0x00); // ... holding NULL
    expect(() => decodeSharedValue(new Uint8Array(bytes))).toThrow(DecodeError);
    expect(() => sharedValueColumn(new Uint8Array(bytes))).toThrow(DecodeError);
  });

  it("keeps a bounded cache of the columns it reads shared values with", () => {
    for (let n = 1; n <= 100; n++) {
      // FixedString(n): a new type each time.
      expect(decodeSharedValue(new Uint8Array([0x16, n, ...new Array(n).fill(0x61)]))?.type).toBe(
        `FixedString(${n})`,
      );
    }
    expect(sharedScratchSize()).toBeLessThanOrEqual(64);
  });
});

describe("JsonColumn", () => {
  it("infers dynamic path types", () => {
    expect(
      [
        "s",
        true,
        -3,
        1.5,
        5n,
        1n << 63n,
        new Date(0),
        [1, 2],
        [1, 2.5],
        [["a"], []],
        [],
        2 ** 63,
        1e20,
        -1e20,
        [1, 2 ** 63],
        [1n, 1n << 63n],
        [[1], [2.5]],
        [[], [1]],
        [[], []],
      ].map(inferJsonValue),
    ).toEqual([
      { type: "String", value: "s" },
      { type: "Bool", value: true },
      { type: "Int64", value: -3n },
      { type: "Float64", value: 1.5 },
      { type: "Int64", value: 5n },
      { type: "UInt64", value: 1n << 63n },
      { type: "DateTime64(3)", value: new Date(0) },
      { type: "Array(Int64)", value: [1n, 2n] },
      { type: "Array(Float64)", value: [1, 2.5] },
      { type: "Array(Array(String))", value: [["a"], []] },
      { type: "Array(String)", value: [] },
      { type: "UInt64", value: 1n << 63n },
      { type: "Float64", value: 1e20 },
      { type: "Float64", value: -1e20 },
      { type: "Array(UInt64)", value: [1n, 1n << 63n] },
      { type: "Array(UInt64)", value: [1n, 1n << 63n] },
      { type: "Array(Array(Float64))", value: [[1], [2.5]] },
      { type: "Array(Array(Int64))", value: [[], [1n]] },
      { type: "Array(Array(String))", value: [[], []] },
    ]);
    for (const bad of [
      [1, "a"],
      [null],
      [{}],
      [-1, 2 ** 63],
      [true, 1],
      1n << 64n,
      -(1n << 63n) - 1n,
      Symbol(),
      new Map(),
    ]) {
      expect(() => inferJsonValue(bad)).toThrow(RangeError);
    }
  });

  it("keeps the sign of a number -0, as a Float64", () => {
    expect(inferJsonValue(-0)).toEqual({ type: "Float64", value: -0 });
    expect(inferJsonValue([1, -0])).toEqual({ type: "Array(Float64)", value: [1, -0] });
    expect(inferJsonValue([0, 0n])).toEqual({ type: "Array(Int64)", value: [0n, 0n] });
    expect(() => inferJsonValue([-0, 2n ** 53n + 1n])).toThrow(RangeError);
    for (const type of ["JSON", "JSON(max_dynamic_paths=0)", "JSON(a Float64, l Array(Float64))"]) {
      const c = createColumn(type);
      c.append({ a: -0, l: [-0, 1] });
      expect(all(roundTrip(c).out), type).toEqual([{ a: -0, l: [-0, 1] }]);
    }
  });

  it("reads a SKIP REGEXP it cannot match as the server does, and refuses appends to it", () => {
    const t = "JSON(SKIP REGEXP '\\\\pL')";
    const c = createColumn(t) as JsonColumn;
    expect(c.type).toBe(t);
    const w = new ByteWriter();
    // V1 prefix with no paths, then one row of empty shared data.
    w.bytes(new Uint8Array([...u64(0), 0, 0, ...u64(0)]));
    const r = new ByteReader(w.finish().slice());
    c.readPrefix(r);
    c.decode(r, 1);
    expect(c.at(0)).toEqual({});
    expect(() => c.append({ a: 1 })).toThrow(/SKIP REGEXP '\\\\pL' cannot be matched/);
    expect(c.length).toBe(1);
  });

  it("refuses a path given twice, or a path that is also inside a typed path", () => {
    expect(() => new JsonColumn().append({ a: { b: 1 }, "a.b": 3 })).toThrow(RangeError);
    const typed = createColumn("JSON(a.b UInt32)") as JsonColumn;
    expect(() => typed.append({ a: 5 })).toThrow(RangeError);
    expect(() => typed.append({ a: { b: 1 }, "a.b": 2 })).toThrow(RangeError);
    expect(typed.length).toBe(0);
  });

  it("encodes shared data values in the server's binary encoding", () => {
    // The integration tests compare such values with the server's own bytes.
    for (const [value, hex] of [
      [-5, "0afbffffffffffffff"],
      [1n << 63n, "040000000000000080"],
      [-2.25, "0e00000000000002c0"],
      [true, "2d01"],
      ["hello", "150568656c6c6f"],
      [new Date(1), "13030100000000000000"],
      [[], "1e1500"],
      [[["a"], []], "1e1e150201016100"],
    ] as const) {
      const v = inferJsonValue(value);
      const b = encodeSharedValue(v);
      expect(Buffer.from(b).toString("hex")).toBe(hex);
      expect(decodeSharedValue(b)).toEqual(v);
    }
    expect(() => encodeSharedValue({ type: "Decimal(9, 2)", value: "1" })).toThrow(
      UnsupportedTypeError,
    );
  });

  it("puts the paths past max_dynamic_paths in shared data, sorted by their bytes", () => {
    const c = createColumn("JSON(max_dynamic_paths=2, t UInt8)") as JsonColumn;
    const rows = [
      { t: 1, z: 1n, y: "a", "\u{1f600}": 1n, "\uffee": 2n, b: { c: [1n] } },
      { t: 2, b: { c: "x" }, a: true },
      { t: 3, y: "b" },
      { t: 0 },
    ];
    for (const r of rows) c.append(r);
    expect([...c.dynamicColumns.keys()]).toEqual(["z", "y"]);
    expect([...c.sharedData.at(0).keys()]).toEqual(["b.c", "\uffee", "\u{1f600}"]);
    expect([...c.sharedData.at(1).keys()]).toEqual(["a", "b.c"]);
    expect(all(c)).toEqual(rows);
    expect(all(roundTrip(c).out)).toEqual(rows);
    // The next block's paths start over.
    c.reset();
    c.append({ a: 1n, z: 2n, y: 3n });
    expect([...c.dynamicColumns.keys()]).toEqual(["a", "z"]);
    expect(all(roundTrip(c).out)).toEqual([{ t: 0, a: 1n, z: 2n, y: 3n }]);
  });

  it("has 1024 dynamic paths when the type does not say", () => {
    const c = new JsonColumn();
    const row = Object.fromEntries(Array.from({ length: 1030 }, (_, i) => [`p${i}`, BigInt(i)]));
    c.append(row);
    expect(c.dynamicColumns.size).toBe(1024);
    expect(c.sharedData.at(0).size).toBe(6);
    expect(c.at(0)).toEqual(row);
  });

  it("keeps shared data as it was when an append fails or an outer column rolls back", () => {
    const c = createColumn("Array(JSON(max_dynamic_paths=1))");
    c.append([{ a: 1n, b: 2n }]);
    const before = roundTrip(c).bytes;
    expect(() => c.append([{ a: 3n, b: 4n, c: 5n }, { b: Symbol("x") }])).toThrow(RangeError);
    expect(roundTrip(c).bytes).toEqual(before);
    c.append([{ c: 6n }]);
    expect(all(roundTrip(c).out)).toEqual([[{ a: 1n, b: 2n }], [{ c: 6n }]]);
  });

  it("appends to a read block, leaving the paths of its shared data there", () => {
    const type = "JSON(max_dynamic_paths=1)";
    const source = createColumn(type);
    source.append({ a: 1n, b: "x" });
    source.append({});
    const first = roundTrip(source).out as JsonColumn;
    // A server block may have fewer dynamic paths than the type allows, next to shared data.
    const w = new ByteWriter();
    w.bytes(new Uint8Array([...u64(0), 0, 0, ...u64(1), 1, 0x62, 3, 0x15, 1, 0x78]));
    const c = createColumn(type) as JsonColumn;
    const r = new ByteReader(w.finish().slice());
    c.readPrefix(r);
    c.decode(r, 1);
    const keys = vi.spyOn(StringColumn.prototype, "bytesAt");
    for (const col of [first, c]) {
      col.append({ b: "y", d: 2n });
      // No scan of the shared paths: a new path goes there while there are any.
      expect(keys).not.toHaveBeenCalled();
      expect([...col.dynamicColumns.keys()]).toEqual(col === c ? [] : ["a"]);
    }
    keys.mockRestore();
    for (const col of [first, c]) {
      expect(all(roundTrip(col).out)).toEqual(all(col));
    }
    expect(all(first)).toEqual([{ a: 1n, b: "x" }, {}, { b: "y", d: 2n }]);
    expect(all(c)).toEqual([{ b: "x" }, { b: "y", d: 2n }]);
  });

  it("writes a block read with more dynamic paths than its limit within the limit", () => {
    // JSON(max_dynamic_paths=N) blocks as another client may have written them: read under a type
    // of a lower limit, whose shared data they then do not fill.
    const typed = "t Array(UInt8)";
    const rows = [
      { t: [1], a: 1n, b: "x", c: [1n, 2n], d: { e: 1.5 } },
      { t: [], b: true, z: new Date(5) },
      { t: [2] },
      { t: [3], a: "s", c: 7n, d: { e: "y" } },
    ];
    const over = (limit: number): JsonColumn => {
      const source = createColumn(`JSON(${typed})`);
      for (const r of rows) source.append(r);
      const w = new ByteWriter();
      source.writePrefix(w);
      source.encode(w);
      const c = createColumn(`JSON(max_dynamic_paths=${limit}, ${typed})`) as JsonColumn;
      const r = new ByteReader(w.finish().slice());
      c.readPrefix(r);
      c.decode(r, rows.length);
      return c;
    };
    for (const limit of [0, 1, 3, 5, 6]) {
      const c = over(limit);
      expect(c.dynamicColumns.size).toBe(5);
      const { bytes, out } = roundTrip(c);
      // V1, max dynamic paths, dynamic paths.
      const n = Math.min(limit, 5);
      expect([...bytes.subarray(0, 10)]).toEqual([...u64(0), n, n]);
      const read = out as JsonColumn;
      expect([...read.dynamicColumns.keys()]).toEqual(["a", "b", "c", "d.e", "z"].slice(0, n));
      for (let i = 0; i < rows.length; i++) {
        const keys = [...read.sharedData.at(i).keys()];
        expect(keys).toEqual(keys.toSorted());
      }
      expect(all(out)).toEqual(rows);
      expect(all(c)).toEqual(rows);
      // As the same rows appended to a column with that limit, but for which paths came first.
      if (limit === 0) {
        const want = createColumn(c.type);
        for (const r of rows) want.append(r);
        expect(roundTrip(want).bytes).toEqual(bytes);
      }
      c.append({ t: [], a: 5n, new: "n" });
      expect(roundTrip(c).out.at(rows.length)).toEqual({ t: [], a: 5n, new: "n" });
    }
    // A JSON inside another column, with no rows of its own.
    const empty = over(1);
    empty.truncate(0);
    const w = new ByteWriter();
    empty.writePrefix(w);
    expect([...w.finish().subarray(0, 10)]).toEqual([...u64(0), 1, 1]);
  });

  it("moves values of any type to shared data as their binary values", () => {
    const values: [type: string, value: unknown][] = [
      ["Array(Nullable(Int32))", [1, null]],
      ["Array(LowCardinality(Nullable(String)))", ["a", null, "a"]],
      ["Array(LowCardinality(String))", ["b", "b"]],
      ["Map(String, Array(UInt8))", new Map([["k", [1, 2]]])],
      ["Tuple(a Int8, `b c` String)", { a: 1, "b c": "x" }],
      ["Tuple(UInt64, Tuple())", [1n, []]],
      ["Nested(a Int8, b String)", [{ a: 1, b: "x" }]],
      ["Point", [1, 2]],
      ["MultiPolygon", [[[[1, 2]]]]],
      ["Array(Variant(Int8, String))", [{ type: "String", value: "v" }, null]],
      ["Array(Dynamic(max_types=3))", [{ type: "Int8", value: 1 }, null]],
      ["Enum8('a' = -1, 'b' = 2)", "a"],
      ["Enum16('a' = 300)", "a"],
      ["Decimal(9, 2)", "-1.25"],
      ["Decimal(60, 3)", "1.250"],
      ["DateTime", new Date(1000)],
      ["DateTime('UTC')", new Date(1000)],
      ["DateTime64(9, 'UTC')", new Date(1001)],
      ["FixedString(3)", new Uint8Array([1, 2, 255])],
      ["IntervalDay", 3n],
      ["Time64(6)", -5n],
      ["UUID", "00000000-0000-0000-0000-000000000001"],
      ["SimpleAggregateFunction(sum, UInt64)", 3n],
      ["Array(SimpleAggregateFunction(groupUniqArrayArray(300), Array(UInt8)))", [[1, 2]]],
      ["SimpleAggregateFunction(max, Tuple(Nothing, Nullable(Int8)))", [null, 5]],
      ["JSON(x SimpleAggregateFunction(sum, UInt8))", { x: 3 }],
      ["JSON(max_dynamic_paths=2, a UInt8, SKIP s, SKIP REGEXP '^r')", { a: 1, b: { c: "x" } }],
    ];
    const type = "JSON(max_dynamic_paths=0)";
    const w = new ByteWriter();
    w.bytes(new Uint8Array([...u64(0), values.length, values.length]));
    const names = values.map((_, i) => `p${String(i).padStart(2, "0")}`);
    for (const n of names) w.string(n);
    const cols = values.map(([t, value]) => {
      const d = new DynamicColumn();
      d.append({ type: t, value });
      d.append(null);
      return d;
    });
    for (const d of cols) d.writePrefix(w);
    for (const d of cols) d.encode(w);
    w.bytes(new Uint8Array(16)); // no shared data in two rows
    const c = createColumn(type) as JsonColumn;
    const r = new ByteReader(w.finish().slice());
    c.readPrefix(r);
    c.decode(r, 2);
    expect(r.remaining()).toBe(0);
    const want = all(c);
    const out = roundTrip(c).out as JsonColumn;
    expect(out.dynamicColumns.size).toBe(0);
    expect(all(out)).toEqual(want);
    values.forEach(([t], i) => {
      const b = (out.sharedData.valueColumn as StringColumn).bytesAt(i);
      expect(decodeSharedValue(b)?.type).toBe(t);
      expect(sharedValueColumn(b)?.type).toBe(t);
    });
  });

  it("refuses to move a value to shared data that is then nested deeper than it reads", () => {
    const wrap = (n: number, type: string, value: unknown): VariantValue => {
      let v = value;
      for (let i = 0; i < n; i++) v = [v];
      return { type: `${"Array(".repeat(n)}${type}${")".repeat(n)}`, value: v };
    };
    /** A block with `value` at path b, read by a type that has room for path a only. */
    const over = (value: VariantValue): JsonColumn => {
      const d = new DynamicColumn();
      d.append(value);
      const w = new ByteWriter();
      w.bytes(new Uint8Array([...u64(0), 2, 2, ...str("a"), ...str("b")]));
      const a = new DynamicColumn();
      a.append({ type: "Bool", value: true });
      for (const c of [a, d]) c.writePrefix(w);
      for (const c of [a, d]) c.encode(w);
      w.bytes(new Uint8Array(8));
      const c = createColumn("JSON(max_dynamic_paths=1)") as JsonColumn;
      const r = new ByteReader(w.finish().slice());
      c.readPrefix(r);
      c.decode(r, 1);
      return c;
    };
    const uint8 = { type: "UInt8", value: 1 };
    // Values already in binary form, one level (and two bytes) for each array.
    const shared = (n: number) => wrap(n, "UInt8", 1);
    for (const [name, make, most] of [
      ["Dynamic", (n: number) => wrap(n, "Dynamic", uint8), 62],
      ["JSON", (n: number) => wrap(n, "JSON", { x: 1n }), 62],
      ["NULL in a Dynamic", (n: number) => wrap(n, "Dynamic", null), 62],
      ["NULL at a typed path", (n: number) => wrap(n, "JSON(a Dynamic)", {}), 61],
      ["shared variant", (n: number) => wrap(n, "Dynamic(max_types=0)", shared(20)), 42],
      ["shared data", (n: number) => wrap(n, "JSON(max_dynamic_paths=0)", { x: [[1n]] }), 60],
    ] as const) {
      const c = over(make(most));
      const { out } = roundTrip(c);
      expect(all(out), name).toEqual(all(c));
      const b = ((out as JsonColumn).sharedData.valueColumn as StringColumn).bytesAt(0);
      expect(sharedValueColumn(b)?.at(0), name).toEqual(make(most).value);

      const deeper = over(make(most + 1));
      const before = all(deeper);
      const error = new RangeError(
        'path "b" does not fit max_dynamic_paths, and in shared data its value would be nested deeper than 64 levels',
      );
      expect(() => deeper.writePrefix(new ByteWriter()), name).toThrow(error);
      expect(all(deeper), name).toEqual(before);
    }
  });

  it("keeps nothing of a row refused half-way in the rows after it", () => {
    const bad = Symbol("bad");
    for (const [type, good, half] of [
      ["Array(Int64)", [7n], [1n, 2n, bad]],
      ["Array(Array(Int64))", [[7n], []], [[1n], [2n], [3n, bad]]],
      ["Array(Nullable(Int64))", [null, 5n], [1n, null, bad]],
      ["Array(LowCardinality(String))", ["g"], ["a", "b", bad]],
      [
        "Array(Tuple(Int64, String))",
        [[7n, "g"]],
        [
          [1n, "a"],
          [2n, "b"],
          [3n, bad],
        ],
      ],
      [
        "Map(String, Array(Int64))",
        new Map([["g", [7n]]]),
        new Map<string, unknown>([
          ["a", [1n]],
          ["b", [2n]],
          ["c", [3n, bad]],
        ]),
      ],
      ["Tuple(Array(Int64), Int64)", [[7n], 8n], [[1n, 2n], bad]],
      [
        "Variant(Tuple(Int64, Int64), UInt8)",
        { type: "Tuple(Int64, Int64)", value: [7n, 8n] },
        { type: "Tuple(Int64, Int64)", value: [1n, bad] },
      ],
      [
        "Dynamic",
        { type: "Array(Int64)", value: [7n] },
        { type: "Array(Int64)", value: [1n, 2n, bad] },
      ],
    ] as [string, unknown, unknown][]) {
      const full = `JSON(max_dynamic_paths=1, a Int64, m ${type}, z Int64)`;
      const row = (m: unknown) => ({ a: 1n, m, z: 2n, d: "s", e: [4n] });
      const c = createColumn(full);
      const want = createColumn(full);
      for (let i = 0; i < 2; i++) {
        expect(() => c.append(row(half)), type).toThrow();
        c.append(row(good));
        want.append(row(good));
      }
      expect(all(roundTrip(c).out), type).toEqual(all(want));
    }
    // A path bound for shared data.
    const c = createColumn("JSON(max_dynamic_paths=0)");
    c.append({ a: [1n] });
    expect(() => c.append({ b: [6n], a: [1n, 2n, bad] })).toThrow(RangeError);
    c.append({ a: [3n], b: [4n] });
    expect(all(roundTrip(c).out)).toEqual([{ a: [1n] }, { a: [3n], b: [4n] }]);
  });

  it("refuses a path with an unpaired surrogate, which UTF-8 cannot hold", () => {
    for (const type of ["JSON", "JSON(max_dynamic_paths=0)"]) {
      const c = createColumn(type) as JsonColumn;
      c.append({ "\u{1f600}": 1n });
      for (const path of ["\uD800", "a\uDC00", "\uDE00\uD83D"]) {
        expect(() => c.append({ b: 1n, [path]: 2n }), type).toThrow(/surrogate/);
        expect(() => c.append({ o: { [path]: 2n } }), type).toThrow(/surrogate/);
      }
      c.append({ "\uFFFD": 3n, "\uE000": 2n });
      expect(all(roundTrip(c).out)).toEqual([{ "\u{1f600}": 1n }, { "\uE000": 2n, "\uFFFD": 3n }]);
    }
  });

  it("keeps the bytes of a path that is not valid UTF-8", () => {
    // Paths ff, "a", ee 80 80 (U+E000), each an Int8 1, and a shared path fe.
    const block = (limit: number): JsonColumn => {
      const w = new ByteWriter();
      const paths = [[0x61], [0xee, 0x80, 0x80], [0xff]];
      w.bytes(new Uint8Array([...u64(0), 3, 3, ...paths.flatMap((p) => [p.length, ...p])]));
      for (const _ of paths) w.bytes(new Uint8Array([...u64(1), 1, 1, ...str("Int8"), ...u64(0)]));
      for (const _ of paths) w.bytes(new Uint8Array([0, 1]));
      w.bytes(new Uint8Array([...u64(1), 1, 0xfe, 2, 0x07, 9]));
      const bytes = w.finish().slice();
      const c = createColumn(`JSON(max_dynamic_paths=${limit})`) as JsonColumn;
      const r = new ByteReader(bytes);
      c.readPrefix(r);
      c.decode(r, 1);
      expect(r.remaining()).toBe(0);
      if (limit === 3) expect(roundTrip(c).bytes).toEqual(bytes);
      return c;
    };
    const c = block(3);
    // Moved to shared data, in the order of their bytes.
    const { bytes } = roundTrip(block(1));
    const shared = [3, 0xee, 0x80, 0x80, 1, 0xfe, 1, 0xff, 2, 7, 1, 2, 7, 9, 2, 7, 1];
    expect([...bytes.subarray(-shared.length)]).toEqual(shared);
    // The path U+FFFD is another one, which this block cannot hold next to it.
    expect(() => c.append({ a: 1, "\uFFFD": 2 })).toThrow(/UTF-8/);
    expect(c.length).toBe(1);
    c.append({ a: 1 });
    expect(c.length).toBe(2);
    // Both read as U+FFFD: a row must not lose one of them.
    expect(() => c.at(0)).toThrow(DecodeError);
    // A new block has only its own paths.
    c.reset();
    c.append({ "\uFFFD": 2n });
    expect(roundTrip(c).bytes.subarray(10, 14)).toEqual(new Uint8Array([3, 0xef, 0xbf, 0xbd]));
  });

  it("refuses an array nested deeper than it reads, wherever the path goes", () => {
    const nested = (depth: number): unknown => {
      let v: unknown = 1n;
      for (let i = 0; i < depth; i++) v = [v];
      return v;
    };
    for (const type of ["JSON", "JSON(max_dynamic_paths=0)"]) {
      const c = createColumn(type);
      c.append({ a: nested(63) });
      expect(() => c.append({ a: nested(64) }), type).toThrow(RangeError);
      expect(all(roundTrip(c).out), type).toEqual([{ a: nested(63) }]);
    }
  });

  it("refuses a typed path nested deeper than its type string reads", () => {
    const nested = (depth: number, inner: Column<unknown>): Column<unknown> => {
      let c = inner;
      for (let i = 0; i < depth; i++) c = new ArrayColumn(c);
      return c;
    };
    // The levels each type takes below the arrays.
    for (const [type, levels] of [
      ["String", 1],
      ["Tuple(`((` Int8)", 2],
      ["LowCardinality(Nullable(String))", 3],
      ["MultiPolygon", 4],
      ["Nested(a Int8)", 3],
      ["Nested(a Nested(b Nested(c Ring)))", 8],
      ["JSON(b Array(Int8))", 3],
    ] as const) {
      const most = 63 - levels;
      const c = new JsonColumn([["a", nested(most, createColumn(type))]]);
      expect(createColumn(c.type).type).toBe(c.type);
      const deeper = nested(most + 1, createColumn(type));
      expect(() => new JsonColumn([["a", deeper]]), type).toThrow(RangeError);
      expect(() => createColumn(`JSON(a ${deeper.type})`), type).toThrow(DecodeError);
    }
  });

  it("refuses a Tuple with names on some elements only", () => {
    expect(() => createColumn("Tuple(a UInt8, String)")).toThrow();
    expect(() => createColumn("JSON(t Tuple(UInt8, a String))")).toThrow();
  });

  it("returns typed Variant and Dynamic paths as bare values, as dynamic paths are", () => {
    const c = createColumn("JSON(v Variant(String, UInt8), d Dynamic)");
    c.append({ v: { type: "UInt8", value: 3 }, d: { type: "String", value: "s" } });
    c.append({});
    expect(all(c)).toEqual([{ v: 3, d: "s" }, {}]);
  });

  it("flattens objects into typed and dynamic paths and nests them back", () => {
    const c = createColumn("JSON(a.b UInt32, n Nullable(String), SKIP s, SKIP REGEXP '^r')");
    c.append({ a: { b: 7, c: "x" }, n: "y", d: [1, 2], s: { t: 1 }, rx: 1, u: undefined });
    c.append({});
    c.append({ "a.b": 3, e: { f: { g: false } }, n: null, d: null });
    expect(all(c)).toEqual([
      { a: { b: 7, c: "x" }, n: "y", d: [1n, 2n] },
      { a: { b: 0 } },
      { a: { b: 3 }, e: { f: { g: false } } },
    ]);
    const { out } = roundTrip(c);
    expect(all(out)).toEqual(all(c));
    expect(() => c.append([] as unknown as Record<string, unknown>)).toThrow(RangeError);
  });

  it("adds no variant to an existing path when an append fails", () => {
    const c = new JsonColumn();
    c.append({ a: 1 });
    expect(() => c.append({ a: "s", b: new Date(Number.NaN) })).toThrow();
    expect(c.length).toBe(1);
    const w = new ByteWriter();
    c.writePrefix(w);
    c.encode(w);
    // Path a's Dynamic lists only Int64.
    const bytes = w.finish().slice();
    const r = new ByteReader(bytes);
    const out = new JsonColumn();
    out.readPrefix(r);
    out.decode(r, 1);
    expect(out.at(0)).toEqual({ a: 1n });
    expect(Buffer.from(bytes).includes(Buffer.from("String"))).toBe(false);
  });

  it("leaves nothing behind when an append fails", () => {
    const c = new JsonColumn([["t", new Int64Column()]]);
    c.append({ x: "a" });
    expect(() => c.append({ y: 1, t: "not a bigint" })).toThrow();
    expect(() => c.append({ z: [1, "a"] })).toThrow(RangeError);
    expect(c.length).toBe(1);
    c.append({ x: "b" });
    expect(all(roundTrip(c).out)).toEqual([
      { t: 0n, x: "a" },
      { t: 0n, x: "b" },
    ]);
  });

  it("keeps a __proto__ key as data", () => {
    const c = new JsonColumn();
    c.append(JSON.parse('{"__proto__": {"x": 1}}'));
    const row = c.at(0);
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.keys(row)).toEqual(["__proto__"]);
  });

  it("rejects the string, flattened and unknown serializations", () => {
    for (const [v, re] of [
      [1, /string serialization/],
      [3, /flattened/],
      [4, /version 4/],
    ] as const) {
      expect(() => new JsonColumn().readPrefix(new ByteReader(new Uint8Array(u64(v))))).toThrow(re);
    }
  });
});

describe("SimpleAggregateFunction as a shared value", () => {
  // hex(formatRow('RowBinary', <value>::Dynamic(max_types=0))) of ClickHouse 26.8, without the
  // String length formatRow has none of.
  it.each<[hex: string, type: string, value: unknown]>([
    ["2E0373756D0001040300000000000000", "SimpleAggregateFunction(sum, UInt64)", 3n],
    [
      "2E1367726F7570556E69714172726179417272617901010A011E01020102",
      "SimpleAggregateFunction(groupUniqArrayArray(10), Array(UInt8))",
      [1, 2],
    ],
    ["1E2E0373756D000104010300000000000000", "Array(SimpleAggregateFunction(sum, UInt64))", [3n]],
  ])("%s", (hex, type, value) => {
    const b = Uint8Array.from(Buffer.from(hex, "hex"));
    expect(decodeSharedValue(b)).toEqual({ type, value });
    expect(sharedValueColumn(b)?.type).toBe(type);
    expect(sharedValueColumn(b)?.at(0)).toEqual(value);
    const d = new DynamicColumn();
    d.append({ type, value });
    const w = new ByteWriter();
    sharedValueWriter(d)(w, 0);
    expect(w.finish()).toEqual(b);
  });

  it("refuses a parameter that is not a UInt64, and more than one argument type", () => {
    for (const hex of ["2E0373756D0102020104", "2E0373756D00020404"]) {
      expect(() => decodeSharedValue(Uint8Array.from(Buffer.from(hex, "hex")))).toThrow(
        UnsupportedTypeError,
      );
    }
  });
});

describe("Native from ClickHouse 26.8 with Variant, Dynamic and JSON", () => {
  // SELECT * FROM a MergeTree table over HTTP, FORMAT Native: Variant, Dynamic(max_types=2) with
  // values in the shared variant, JSON with typed and dynamic paths and shared data, and nested.
  const server = new Uint8Array(readFileSync("testdata/native/variant_dynamic_json.native"));

  it("decodes, then encodes the same bytes", async () => {
    const chunks: Uint8Array[] = [];
    const writer = new NativeWriter({ write: (c) => void chunks.push(c.slice()) });
    const got: unknown[][] = [];
    for await (const b of new NativeReader([server])) {
      for (let i = 0; i < b.rows; i++) got.push(b.columns.map((c) => c.at(i)));
      await writer.writeBlock(
        Object.fromEntries(b.names.map((n, i) => [n, b.columns[i]])) as never,
      );
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(server));
    const s = (value: unknown) => ({ type: "String", value });
    expect(got).toEqual([
      [0, null, null, { a: { b: 0 } }, [], { x: 1, y: null }, new Map()],
      [
        1,
        s("hello"),
        { type: "Int64", value: 42n },
        { a: { b: 7 }, c: "x", e: [1n, 2n] },
        [s("a"), null],
        { x: -1, y: s("s") },
        new Map([["k", { p: 1n }]]),
      ],
      [
        2,
        { type: "UInt64", value: 18446744073709551615n },
        s("text"),
        { a: { b: 0 }, c: "y", f: 1.5, g: true, h: { i: "deep" } },
        [{ type: "Int8", value: 5 }],
        { x: 2, y: { type: "Float64", value: 3.25 } },
        new Map([
          ["a", {}],
          ["b", { q: "z" }],
        ]),
      ],
      [
        3,
        { type: "Array(UInt8)", value: [1, 2, 3] },
        { type: "Array(Int64)", value: [1n, 2n] },
        { a: { b: 0 } },
        [],
        { x: 0, y: { type: "Array(String)", value: ["u"] } },
        new Map(),
      ],
      [
        4,
        { type: "UInt64", value: 0n },
        { type: "Bool", value: true },
        { a: { b: 0 }, z: -5n },
        [],
        { x: 0, y: null },
        new Map(),
      ],
      [
        5,
        { type: "UInt64", value: 0n },
        { type: "Date", value: new Date("2020-01-01T00:00:00Z") },
        { a: { b: 0 } },
        [],
        { x: 0, y: null },
        new Map(),
      ],
    ]);
  });
});

describe("Variant, Dynamic and JSON edge cases", () => {
  const encoded = (c: Column<unknown>): Buffer => {
    const w = new ByteWriter();
    c.writePrefix(w);
    c.encode(w);
    return Buffer.from(w.finish());
  };

  it("keeps a JSON value and the paths below it, whatever order they were added in", () => {
    const entries: [string, number][] = [
      ["a", 1],
      ["a.b", 2],
      ["a.b.c", 3],
      ["a.d.e", 4],
      ["f.g", 5],
      ["a b", 6],
    ];
    const want = { a: 1n, "a.b": 2n, "a.b.c": 3n, "a.d.e": 4n, f: { g: 5n }, "a b": 6n };
    for (let shift = 0; shift < entries.length; shift++) {
      const rotated = [...entries.slice(shift), ...entries.slice(0, shift)];
      for (const order of [rotated, rotated.toReversed()]) {
        const c = new JsonColumn();
        c.append(Object.fromEntries(order));
        expect(c.at(0)).toEqual(want);
        const read = roundTrip(c).out.at(0);
        expect(read).toEqual(want);
        const again = new JsonColumn();
        again.append(read as Record<string, unknown>);
        expect(again.at(0)).toEqual(want);
      }
    }
  });

  it("tells an object that is a value from one made of paths", () => {
    const made = objectFromPaths([
      ["a.b", 1],
      ["a", { b: 2 }],
      ["c", {}],
      ["c.d.e", 3],
    ]);
    expect(made).toEqual({ a: { b: 2 }, "a.b": 1, c: {}, "c.d.e": 3 });
    expect(objectFromPaths([["__proto__.x", 1]])).toEqual(JSON.parse('{"__proto__":{"x":1}}'));
  });

  it("refuses a bigint that the Float64 of a JSON array cannot hold", () => {
    const c = new JsonColumn();
    expect(() => c.append({ x: [2n ** 62n + 1n, 0.5] })).toThrow(RangeError);
    expect(() => c.append({ x: [[2n ** 53n + 1n], [0.5]] })).toThrow(/9007199254740993/);
    expect(c.length).toBe(0);
    c.append({ x: [2n ** 62n, 0.5] });
    expect(c.at(0)).toEqual({ x: [2 ** 62, 0.5] });
  });

  it("keeps an empty key as an empty path segment, as the server does", () => {
    const c = new JsonColumn();
    c.append({ "": { x: 1 }, y: { "": 2 } });
    expect(encoded(c).includes(Buffer.from("\x02.x"))).toBe(true);
    expect(roundTrip(c).out.at(0)).toEqual({ "": { x: 1n }, y: { "": 2n } });
  });

  it("keeps a JSON path's leading byte order mark", () => {
    const c = new JsonColumn();
    c.append({ "﻿a": 1, a: 2 });
    expect(roundTrip(c).out.at(0)).toEqual({ "﻿a": 1n, a: 2n });
  });

  it("keeps a leading byte order mark in values and Enum names", () => {
    const text = "\uFEFFa";
    for (const type of ["JSON", "JSON(max_dynamic_paths=0)", "JSON(s String)"]) {
      const c = createColumn(type);
      c.append({ s: text, l: [text, "\uFEFF"] });
      expect(all(roundTrip(c).out), type).toEqual([{ s: text, l: [text, "\uFEFF"] }]);
    }
    const lc = createColumn("LowCardinality(String)");
    for (const v of [text, "a"]) lc.append(v);
    expect(all(roundTrip(lc).out)).toEqual([text, "a"]);
    const name = [...Buffer.from(text)];
    const e = new Uint8Array([0x17, 2, name.length, ...name, 1, 1, 0x61, 2, 1]);
    expect(decodeSharedValue(e)).toEqual({ type: `Enum8('${text}' = 1, 'a' = 2)`, value: text });
  });

  it("orders variants and JSON paths by UTF-8 bytes, as the server does", () => {
    const v = createColumn("Variant(Enum8('\u{10000}' = 1), Enum8('' = 1))") as VariantColumn;
    expect(v.variants.map((c) => c.type)).toEqual(["Enum8('' = 1)", "Enum8('\u{10000}' = 1)"]);
    const j = new JsonColumn();
    j.append({ "\u{10000}": 1, "": 2 });
    const b = encoded(j);
    expect(b.indexOf(Buffer.from(""))).toBeLessThan(b.indexOf(Buffer.from("\u{10000}")));
  });

  it("does not call a shared value too deep that is refused at any depth", () => {
    const w = new ByteWriter();
    w.bytes(Uint8Array.of(0x1e, 0x1f, 0)); // Array(Tuple())
    w.uvarint(2_000_000); // more elements than are read
    expect(isTooDeepAt(w.finish(), 64)).toBe(false);
    const array = Uint8Array.of(0x1e, 0x01, 1, 7); // Array(UInt8), [7]
    expect([63, 64].map((d) => isTooDeepAt(array, d))).toEqual([false, true]);
    const dynamic = Uint8Array.of(0x1e, 0x2b, 32, 1, 0x01, 7); // Array(Dynamic), [7]
    expect([62, 63].map((d) => isTooDeepAt(dynamic, d))).toEqual([false, true]);
  });

  it("refuses an aggregate function's parameter that a number does not hold", () => {
    const value = [1];
    const type = (n: string) => `SimpleAggregateFunction(groupUniqArrayArray(${n}), Array(UInt8))`;
    const max = { type: type("9007199254740991"), value };
    const c = new DynamicColumn();
    c.append(max);
    const over = { type: type("9007199254740993"), value };
    expect(() => c.append(over)).toThrow(/2\^53/);
    const w = new ByteWriter();
    sharedValueWriter(c)(w, 0);
    expect(decodeSharedValue(w.finish())).toEqual(max);
    // In a block it is read, but not written to shared data.
    const d = createColumn("Dynamic") as DynamicColumn;
    const types = [...u64(1), 1, 1, ...str(over.type), ...u64(0)];
    const r = new ByteReader(new Uint8Array([...types, 1, ...u64(1), 1]));
    d.readPrefix(r);
    d.decode(r, 1);
    expect(d.valueAt(0)).toEqual(value);
    expect(() => sharedValueWriter(d)).toThrow(UnsupportedTypeError);
  });

  describe("keeps the order of the types of data it reads", () => {
    const block = (type: string, data: number[], rows: number): ByteReader =>
      new ByteReader(new Uint8Array([1, rows, ...str("c"), ...str(type), ...data]));
    const read = (r: ByteReader): Column<unknown> => {
      const c = decodeBlock(r).columns[0] as Column<unknown>;
      expect(r.remaining()).toBe(0);
      return c;
    };
    const again = (c: Column<unknown>): Column<unknown> => {
      const w = new ByteWriter();
      encodeBlock(w, { c });
      return read(new ByteReader(w.finish().slice()));
    };
    // chconn 0.1.0 named an Enum's values in the order it was given; a server sorts them, and the
    // variants by the new names.
    const [ea, eb] = ["Enum8('a' = 1, 'b' = -2)", "Enum8('b' = 1, 'a' = -2)"];
    const [sa, sb] = ["Enum8('b' = -2, 'a' = 1)", "Enum8('a' = -2, 'b' = 1)"];
    const rows = [{ type: sa, value: "a" }, null, { type: sb, value: "a" }];
    // Row 0 is 1 of the first type, row 2 is -2 of the second.
    const data = [0, 255, 1, 1, 0xfe];

    it("Enums of a Variant in a block", () => {
      const c = read(block(`Variant(${ea}, ${eb})`, [...u64(0), ...data], 3));
      expect(all(c)).toEqual(rows);
      expect(c.type).toBe(`Variant(${sb}, ${sa})`);
      expect(all(again(c))).toEqual(rows);
      expect(all(roundTrip(c).out)).toEqual(rows);
      // The order was that of the one block.
      const w = new ByteWriter();
      encodeBlock(w, { c });
      expect(all(decodeBlock(new ByteReader(w.finish()), [c]).columns[0] as typeof c)).toEqual(
        rows,
      );
    });

    // Only the columns made for a block take its order, and only for that block.
    it.each<[type: string, prefix: number[], start: number[], end: number[], row: unknown]>([
      ["V", u64(0), [], [], rows[0]],
      ["Tuple(V, UInt16)", u64(0), [], [42, 0], [rows[0], 42]],
      ["Array(Tuple(V, UInt16))", u64(0), u64(1), [42, 0], [[rows[0], 42]]],
      ["Map(UInt8, V)", u64(0), [...u64(1), 7], [], new Map([[7, rows[0]]])],
      ["SimpleAggregateFunction(any, Tuple(V, UInt8))", u64(0), [], [42], [rows[0], 42]],
      [
        "JSON(a Tuple(V, UInt8))",
        [...u64(0), 0, 0, ...u64(0)],
        [],
        [42, ...u64(0)],
        { a: [rows[0], 42] },
      ],
    ])("of the block that a column was made for: %s", (t, prefix, start, end, row) => {
      const type = t.replace("V", `Variant(${sb}, ${sa})`);
      const old = t.replace("V", `Variant(${ea}, ${eb})`);
      const bytes = (name: string, data: number[], rows = 1): number[] => [
        ...[1, rows, ...str("c")],
        ...[...(name.length > 127 ? [(name.length & 127) | 128, name.length >> 7] : [name.length])],
        ...Buffer.from(name),
        ...data,
      ];
      const sent = bytes(old, [...prefix, ...start, 0, 1, ...end]);
      const sorted = t.replace("V", `Variant(${sa}, ${sb})`);
      const own = bytes(type, [...prefix, ...start, 1, 1, ...end]);
      const decode = (b: number[], into?: Column<unknown>[]): Column<unknown>[] => [
        ...decodeBlock(new ByteReader(new Uint8Array(b)), into).columns,
      ];
      // Tried again until all of it is there.
      for (let n = sent.length - 12; n < sent.length; n++) {
        expect(() => decode(sent.slice(0, n))).toThrow(NeedMoreData);
      }
      expect(decode(sent)[0]?.at(0)).toEqual(row);
      for (const into of [[createColumn(type)], decode(sent), decode(bytes(old, [], 0))]) {
        expect(decode(own, into)[0]?.at(0)).toEqual(row);
        expect(() => decode(sent, into)).toThrow(`has type ${sorted}, expected ${type}`);
        expect(decode(own, into)[0]?.at(0)).toEqual(row);
      }
      // Without a block's header, a column reads what it writes.
      for (const c of [...decode(sent), ...decode(bytes(old, [], 0)), createSentColumn(old)]) {
        c.reset();
        c.append(row);
        const w = new ByteWriter();
        c.writePrefix(w);
        c.encode(w);
        c.reset();
        const r = new ByteReader(w.finish());
        c.readPrefix(r);
        c.decode(r, 1);
        expect(c.at(0)).toEqual(row);
      }
    });

    it("an empty Array of the block, and rows appended", () => {
      const type = `Array(Variant(${ea}, ${eb}))`;
      const c = read(block(type, [...u64(0), ...u64(0), ...u64(1), 0, 1], 2));
      expect(all(c)).toEqual([[], [rows[0]]]);
      // What is written has the order of its name.
      c.reset();
      c.append(rows);
      expect(all(roundTrip(c).out)).toEqual([rows]);
    });

    it("Enums of a Dynamic", () => {
      const prefix = [...u64(1), 2, 2, ...str(ea), ...str(eb), ...u64(0)];
      const c = read(block("Dynamic", [...prefix, ...data], 3));
      expect(all(c)).toEqual(rows);
      expect((c as DynamicColumn).variant.variants.map((v) => v.type)).toEqual([
        sb,
        sa,
        "SharedVariant",
      ]);
      expect(all(again(c))).toEqual(rows);
    });

    it("Enums of a Variant in a shared value", () => {
      const e = (x: string, y: string): number[] => [0x17, 2, ...str(x), 1, ...str(y), 0xfe];
      const type = [0x1e, 0x2a, 2, ...e("a", "b"), ...e("b", "a")];
      const c = sharedValueColumn(new Uint8Array([...type, 3, 0, 1, 255, 1, 0xfe]));
      expect(c?.at(0)).toEqual(rows);
    });

    // A server writes `table` in back quotes and sorts by that.
    it("names a server sorts by its quotes", () => {
      const [t, a] = ["Tuple(`table` UInt8)", "Tuple(a UInt8)"];
      const rows = [
        { type: t, value: { table: 7 } },
        { type: a, value: { a: 8 } },
      ];
      const c = read(block(`Array(Variant(${t}, ${a}))`, [...u64(0), ...u64(2), 0, 1, 7, 8], 1));
      expect(c.at(0)).toEqual(rows);
      expect(c.type).toBe(`Array(Variant(${t}, ${a}))`);
      expect(again(c).at(0)).toEqual(rows);
      const prefix = [...u64(1), 2, 2, ...str(t), ...str(a), ...u64(0)];
      const d = read(block("Dynamic", [...prefix, 1, 2, 7, 8], 2));
      expect(all(d)).toEqual(rows);
      expect(all(again(d))).toEqual(rows);
    });

    // Servers before 26.8 write `from` without quotes.
    it("names that servers quote differently", () => {
      const types = ["Tuple(a UInt8)", "Tuple(from UInt8)"];
      const rows = [
        { type: "Tuple(a UInt8)", value: { a: 7 } },
        { type: "Tuple(`from` UInt8)", value: { from: 8 } },
      ];
      const b = decodeBlock(block(`Variant(${types.join(", ")})`, [...u64(0), 0, 1, 7, 8], 2));
      const c = b.columns[0] as Column<unknown>;
      expect(b.types).toEqual(["Variant(Tuple(a UInt8), Tuple(from UInt8))"]);
      expect(all(c)).toEqual(rows);
      expect(all(again(c))).toEqual(rows);
      const prefix = [...u64(1), 2, 2, ...types.flatMap(str), ...u64(0)];
      const d = read(block("Dynamic", [...prefix, 1, 2, 7, 8], 2));
      expect(all(d)).toEqual(rows);
      expect(all(again(d))).toEqual(rows);
      // A Dynamic that has the type takes its values, and does not add it again.
      const type = str(`Array(Variant(${types.join(", ")}))`);
      const list = [...u64(1), 1, 1, ...type, ...u64(0), ...u64(0)];
      const e = read(block("Dynamic", [...list, 0, ...u64(2), 0, 1, 7, 8], 1)) as DynamicColumn;
      e.append(e.at(0));
      expect(e.variant.variants.map((v) => v.type)).toEqual([`Array(${c.type})`, "SharedVariant"]);
      expect(all(e)).toEqual([e.at(0), e.at(0)]);
      expect(e.valueAt(1)).toEqual(rows);
      expect(all(again(e))).toEqual(all(e));
      // Written to a server that has the other order, they would be swapped.
      const write = (c: Column<unknown>, major: number, minor: number) => () =>
        encodeBlock(new ByteWriter(), { c }, { server: { major, minor } });
      for (const v of [c, d]) {
        for (const [major, minor] of [
          [24, 3],
          [24, 8],
          [25, 8],
          [26, 3],
        ] as const)
          write(v, major, minor)();
        // One between two known versions can have either.
        for (const [major, minor] of [
          [26, 5],
          [26, 8],
          [27, 1],
        ] as const) {
          expect(write(v, major, minor)).toThrow(
            `column "c": server ${major}.${minor} orders these types differently: `,
          );
        }
      }
      // Also by the name its server gave it, and by the one that createColumn does.
      const sent = `Array(Variant(${types.join(", ")}))`;
      for (const name of [sent, createColumn(sent).type]) e.append({ type: name, value: rows });
      expect(e.variant.variants.length).toBe(2);
      expect(all(e)).toEqual(Array.from({ length: 4 }, () => e.at(0)));
      // Of a type given by hand, the order is that of 26.8.
      expect(createColumn(b.types[0] as string).type).toBe(
        "Variant(Tuple(`from` UInt8), Tuple(a UInt8))",
      );
    });
  });

  it("puts Dynamic values of types that server versions order differently in the shared variant", () => {
    const d = new DynamicColumn();
    const [from, a] = ["Tuple(from UInt8)", "Tuple(a UInt8)"];
    const values = [1, 2, 3, 4].map((n) =>
      n % 2 ? { type: from, value: { from: n } } : { type: a, value: { a: n } },
    );
    for (const v of values) d.append(v);
    expect(d.variant.variants.map((c) => [c.type, c.length])).toEqual([
      ["SharedVariant", 2],
      [a, 2],
    ]);
    const quoted = values.map((v) => ({ ...v, type: v.type.replace("from", "`from`") }));
    expect(all(d)).toEqual(quoted);
    expect(all(roundTrip(d).out)).toEqual(quoted);
    // A refused value leaves nothing behind.
    expect(() => d.append({ type: from, value: { from: 256 } })).toThrow(/row 4/);
    d.append({ type: from, value: { from: 5 } });
    d.truncate(3);
    d.append({ type: from, value: { from: 6 } });
    expect(d.valueAt(3)).toEqual({ from: 6 });
    d.reset();
    d.append({ type: "JSON(`skip` UInt8)", value: { skip: 1 } });
    d.append({ type: "Enum8('from' = 1)", value: "from" });
    expect(d.variant.variants.map((c) => c.length)).toEqual([1, 1]);
    // The server would number the types of this Variant in its own order.
    const type = `Array(Variant(${a}, ${from}))`;
    expect(() => d.append({ type, value: [{ type: a, value: { a: 1 } }] })).toThrow(
      /server versions order the types of Variant.*row 2/,
    );
    expect(d.length).toBe(2);
    d.append({ type: `Array(Variant(String, ${from}))`, value: [{ type: "String", value: "x" }] });
    expect(all(roundTrip(d).out)).toEqual(all(d));
  });

  it("matches a variant by any alias of its type", () => {
    const v = createColumn("Variant(Decimal32(2), String)") as VariantColumn;
    v.append({ type: "Decimal32(2)", value: "1.5" });
    expect(v.at(0)).toEqual({ type: "Decimal(9, 2)", value: "1.50" });
    const d = createColumn("Dynamic") as DynamicColumn;
    d.append({ type: "Decimal32(2)", value: "1.5" });
    d.append({ type: "Decimal(9, 2)", value: "2.5" });
    expect(d.variant.variants.map((c) => c.type)).toEqual(["Decimal(9, 2)", "SharedVariant"]);
    expect(all(roundTrip(d).out)).toEqual(all(d));
  });

  it("drops the types of earlier blocks when a reset column is appended to", () => {
    const d = createColumn("Dynamic") as DynamicColumn;
    d.append({ type: "String", value: "a" });
    d.reset();
    d.append({ type: "Int64", value: 1n });
    expect(d.variant.variants.map((c) => c.type)).toEqual(["Int64", "SharedVariant"]);
    const j = new JsonColumn();
    j.append({ a: 1 });
    j.reset();
    j.append({ b: 2 });
    expect(encoded(j).includes(Buffer.from("\x01a"))).toBe(false);
    expect(roundTrip(j).out.at(0)).toEqual({ b: 2n });
  });

  it("names types without the server's default settings, and SKIPs sorted", () => {
    expect(createColumn("Dynamic(max_types=32)").type).toBe("Dynamic");
    expect(createColumn("JSON(max_dynamic_paths=1024, max_dynamic_types=32, a UInt8)").type).toBe(
      "JSON(a UInt8)",
    );
    expect(createColumn("JSON(SKIP b, SKIP a, SKIP a)").type).toBe("JSON(SKIP a, SKIP b)");
    expect(createColumn("JSON(SKIP REGEXP 'b', SKIP REGEXP 'a', SKIP z)").type).toBe(
      "JSON(SKIP z, SKIP REGEXP 'a', SKIP REGEXP 'b')",
    );
    // A binary JSON type with typed paths b, a and SKIPs y, x.
    const t = [0x30, 0, 0x80, 0x08, 0x20, 2, ...str("b"), 0x07, ...str("a"), 0x07];
    const bytes = [...t, 2, ...str("y"), ...str("x"), 0, 0];
    expect(decodeSharedValue(new Uint8Array(bytes))?.type).toBe(
      "JSON(a Int8, b Int8, SKIP x, SKIP y)",
    );
  });

  it("infers a numeric array's type from all its elements", () => {
    expect(inferJsonValue([-1, 2 ** 63, 0.5])).toEqual({
      type: "Array(Float64)",
      value: [-1, 2 ** 63, 0.5],
    });
    expect(inferJsonValue([-1, 0.5, 2 ** 63]).type).toBe("Array(Float64)");
    expect(inferJsonValue([[-1], [2 ** 63], [0.5]]).type).toBe("Array(Array(Float64))");
    expect(() => inferJsonValue([-1, 1, 2 ** 63])).toThrow(RangeError);
    expect(() => inferJsonValue([1, -1, 2 ** 63])).toThrow(RangeError);
  });

  it("lays shared Nothing and Point values out as their Native columns", () => {
    // Array(Nothing) of 2, Tuple(Nothing, Int8), Array(Point) [(1, 2), (3, 4)].
    const f = (x: number) => [...new Uint8Array(new Float64Array([x]).buffer)];
    expect(sharedValueColumn(new Uint8Array([0x1e, 0x00, 2]))?.at(0)).toEqual([null, null]);
    expect(sharedValueColumn(new Uint8Array([0x1f, 2, 0x00, 0x07, 5]))?.at(0)).toEqual([null, 5]);
    const points = [0x1e, 0x2c, ...str("Point"), 2, ...f(1), ...f(2), ...f(3), ...f(4)];
    expect(sharedValueColumn(new Uint8Array(points))?.at(0)).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it("lays out a shared Array(Dynamic) of more types than a Variant holds", () => {
    const value: number[] = [0x1e, 0x2b, 0x20, 0xff, 0x01]; // Array(Dynamic), 255 elements
    for (let n = 1; n <= 255; n++) {
      value.push(
        0x16,
        ...(n < 128 ? [n] : [(n & 0x7f) | 0x80, n >> 7]),
        ...new Array(n).fill(0x61),
      );
    }
    const got = sharedValueColumn(new Uint8Array(value))?.at(0) as { type: string }[];
    expect(got).toHaveLength(255);
    expect(got.map((x) => x.type)).toEqual(
      Array.from({ length: 255 }, (_, i) => `FixedString(${i + 1})`),
    );
  });
});

it("a Dynamic refuses the types that it cannot have, whatever the names in them", () => {
  for (const name of ["a", "from"]) {
    const t = `Tuple(${name} UInt8)`;
    const v = { [name]: 1 };
    for (const [type, value, why] of [
      [`Nullable(${t})`, v, "Nullable types are not allowed"],
      [`Nullable(${t})`, null, "Nullable types are not allowed"],
      [`Variant(${t})`, { type: t, value: v }, "nested Variant types are not allowed"],
    ] as const) {
      const c = new DynamicColumn();
      for (let i = 0; i < 2; i++) expect(() => c.append({ type, value }), type).toThrow(why);
      expect(c.length).toBe(0);
    }
  }
});
