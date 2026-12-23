import { describe, expect, it } from "vitest";
import type { Column } from "../../src/columns/column.js";
import { createColumn } from "../../src/columns/factory.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

const bytesOf = (c: Column<unknown>): Uint8Array => {
  const w = new ByteWriter();
  c.writePrefix(w);
  c.encode(w);
  return w.finish().slice();
};

const all = (c: Column<unknown>): unknown[] => Array.from({ length: c.length }, (_, i) => c.at(i));

const read = (type: string, b: Uint8Array, rows: number): Column<unknown> => {
  const c = createColumn(type);
  const r = new ByteReader(b);
  c.readPrefix(r);
  c.decode(r, rows);
  return c;
};

const bad = Symbol("bad");
const list = "Array(LowCardinality(String))";
const LC = "LowCardinality(String)";

/** Rows a column takes, and one it refuses after it stored a part of it. */
const ROWS: [type: string, good: unknown[], refused: unknown][] = [
  [LC, ["a", "b"], bad],
  [list, [["a"], ["c", "a"]], ["b", "a", bad]],
  ["Array(LowCardinality(Nullable(String)))", [[null, "a"], ["c"]], ["b", null, bad]],
  ["Array(LowCardinality(DateTime))", [[new Date(1000)], [new Date(3000)]], [new Date(2000), bad]],
  ["Array(LowCardinality(FixedString(1)))", [[Uint8Array.of(1)], []], [Uint8Array.of(2), bad]],
  [`Array(${list})`, [[["a"], []], [["c"]]], [["b"], ["d", bad]]],
  [`Map(${LC}, UInt8)`, [new Map([["a", 1]]), new Map([["c", 1]])], new Map([["b", 256]])],
  [
    `Tuple(${LC}, UInt8)`,
    [
      ["a", 1],
      ["c", 1],
    ],
    ["b", 256],
  ],
  [`Nullable(Tuple(${LC}, UInt8))`, [["a", 1], null], ["b", 256]],
  [
    `Variant(${list}, UInt8)`,
    [
      { type: list, value: ["a"] },
      { type: "UInt8", value: 1 },
    ],
    { type: list, value: ["b", bad] },
  ],
  [
    "Dynamic",
    [
      { type: list, value: ["a"] },
      { type: "UInt8", value: 1 },
    ],
    { type: list, value: ["b", bad] },
  ],
  [
    "Array(Dynamic)",
    [[{ type: "String", value: "a" }], [{ type: "UInt8", value: 1 }]],
    [
      { type: "Int64", value: 1n },
      { type: "Int8", value: bad },
    ],
  ],
  [
    `JSON(a ${LC}, b UInt8)`,
    [
      { a: "a", b: 1 },
      { a: "c", d: "x" },
    ],
    { a: "b", b: 256 },
  ],
  ["JSON(a UInt8)", [{ a: 1, x: "s" }, { y: 1 }], { x: 1, z: 1, a: 256 }],
  ["Array(JSON)", [[{ a: 1 }], [{ b: "x" }]], [{ a: "s", c: 1 }, { d: bad }]],
  ["Array(JSON(max_dynamic_paths=1))", [[{}], [{ b: 2 }]], [{ a: 1 }, { b: bad }]],
  [
    "Tuple(JSON, UInt8)",
    [
      [{ a: 1 }, 1],
      [{}, 1],
    ],
    [{ b: 1 }, 256],
  ],
];

describe("a refused row leaves nothing", () => {
  it.each(ROWS)("%s", (type, good, refused) => {
    const c = createColumn(type);
    const want = createColumn(type);
    const refuse = () => {
      const [bytes, rows] = [bytesOf(c), all(c)];
      expect(() => c.append(refused)).toThrow(RangeError);
      expect(all(c)).toEqual(rows);
      expect(bytesOf(c)).toEqual(bytes);
    };
    refuse();
    for (const v of good) {
      c.append(v);
      want.append(v);
      refuse();
      refuse();
    }
    expect(bytesOf(c)).toEqual(bytesOf(want));
  });

  it.each(ROWS)("%s: to a block that was read, and to a reset column", (type, good, refused) => {
    const source = createColumn(type);
    for (const v of good) source.append(v);
    const b = bytesOf(source);
    const c = read(type, b, good.length);
    const want = read(type, b, good.length);
    const again = good[0];
    expect(() => c.append(refused)).toThrow(RangeError);
    expect(bytesOf(c)).toEqual(b);
    for (const x of [c, want]) x.append(again);
    expect(() => c.append(refused)).toThrow(RangeError);
    expect(bytesOf(c)).toEqual(bytesOf(want));
    for (const x of [c, want]) x.reset();
    expect(() => c.append(refused)).toThrow(RangeError);
    for (const x of [c, want]) x.append(again);
    expect(bytesOf(c)).toEqual(bytesOf(want));
  });

  it("keeps the prefix of a reset column", () => {
    const j = createColumn("JSON(a UInt8)");
    j.append({ a: 1, old: "known" });
    const d = createColumn("Dynamic");
    d.append({ type: "UInt8", value: 1 });
    for (const [c, refused] of [
      [j, { a: 256 }],
      [d, { type: "Int8", value: bad }],
    ] as const) {
      c.reset();
      const before = bytesOf(c);
      expect(() => c.append(refused)).toThrow(RangeError);
      expect(bytesOf(c)).toEqual(before);
    }
  });

  it("keeps the types and dictionary keys that a read block has no rows of", () => {
    // Dynamic: UInt8 and String listed, one UInt8 row.
    const w = new ByteWriter();
    w.u64(1n);
    for (const n of [2, 2]) w.uvarint(n);
    for (const t of ["String", "UInt8"]) w.string(t);
    w.u64(0n);
    w.bytes(Uint8Array.of(2, 7));
    const d = read("Dynamic", w.finish().slice(), 1);
    const before = bytesOf(d);
    expect(() => d.append({ type: "Int8", value: bad })).toThrow(RangeError);
    expect(bytesOf(d)).toEqual(before);
  });
});

it("a LowCardinality(FixedString) refuses other lengths, also of a value it holds", () => {
  const b = (s: string) => new TextEncoder().encode(s);
  const wrong = ["wxyz", "wx", "", "wxy\0", "wxywxy"].map(b);
  const types: [type: string, row: (v: Uint8Array) => unknown][] = [
    ["LowCardinality(FixedString(3))", (v) => v],
    ["LowCardinality(Nullable(FixedString(3)))", (v) => v],
    ["Array(LowCardinality(FixedString(3)))", (v) => [b("wxy"), v]],
    ["Array(LowCardinality(Nullable(FixedString(3))))", (v) => [null, b("wxy"), v]],
    ["Map(LowCardinality(FixedString(3)), UInt8)", (v) => new Map([[v, 1]])],
  ];
  for (const [type, row] of types) {
    const made = createColumn(type);
    made.append(row(b("wxy")));
    // With the dictionary it built, and with one it read.
    for (const c of [made, read(type, bytesOf(made), 1)]) {
      const before = bytesOf(c);
      for (const v of wrong) {
        expect(() => c.append(row(v)), type).toThrow(`expected 3 bytes, got ${v.length}`);
      }
      expect(bytesOf(c), type).toEqual(before);
      c.append(row(b("wxy")));
      expect(all(c), type).toEqual([row(b("wxy")), row(b("wxy"))]);
    }
  }
});

it.each<[type: string, first: unknown, refused: unknown, next: unknown, stored: unknown]>([
  ["Float32", 5, 1.1, 9, Math.fround(1.1)],
  ["Nullable(Float32)", 5, 1.1, 9, Math.fround(1.1)],
  ["BFloat16", 5, 1.1, 9, 1.09375],
  ["SimpleAggregateFunction(any, Float32)", 5, 1.1, 9, Math.fround(1.1)],
  ["DateTime", new Date(5000), new Date(1500), new Date(9000), new Date(1000)],
  ["Date", new Date(864e5), new Date(1728e5 + 1), new Date(0), new Date(1728e5)],
  ["IPv6", "::5", "0:0::1", "::9", "::1"],
  [
    "UUID",
    "00000000-0000-0000-0000-000000000005",
    "ABCDEF00-0000-0000-0000-000000000000",
    "00000000-0000-0000-0000-000000000009",
    "abcdef00-0000-0000-0000-000000000000",
  ],
  ["Enum8('a' = 1, 'b' = 2, 'c' = 3)", "a", 2, "c", "b"],
])(
  "a LowCardinality(%s) forgets the key of a refused row",
  (inner, first, refused, next, stored) => {
    const type = `Tuple(LowCardinality(${inner}), UInt8)`;
    const made = createColumn(type);
    made.append([first, 1]);
    for (const c of [made, read(type, bytesOf(made), 1)]) {
      const before = bytesOf(c);
      expect(() => c.append([refused, 256])).toThrow(RangeError);
      expect(bytesOf(c)).toEqual(before);
      c.append([next, 1]);
      c.append([refused, 1]);
      expect(all(c)).toEqual([
        [first, 1],
        [next, 1],
        [stored, 1],
      ]);
    }
  },
);

it("an Array of a LowCardinality(Float32) forgets the keys of a refused row", () => {
  const c = createColumn("Array(LowCardinality(Float32))");
  expect(() => c.append([1.1, "bad"])).toThrow(RangeError);
  c.append([2.2, 1.1]);
  expect(all(c)).toEqual([[Math.fround(2.2), Math.fround(1.1)]]);
});

it.each<[type: string, value: Map<unknown, unknown>, key: string]>([
  [
    "Map(Float32, UInt8)",
    new Map([
      [1, 7],
      [1 + 2 ** -24, 8],
    ]),
    "1",
  ],
  [
    "Map(BFloat16, UInt8)",
    new Map([
      [1.09375, 7],
      [1.1, 8],
    ]),
    "1.09375",
  ],
  [
    "Map(IPv6, UInt8)",
    new Map([
      ["::1", 7],
      ["0::1", 8],
    ]),
    '"::1"',
  ],
  [
    "Map(Enum8('a' = 1), UInt8)",
    new Map<unknown, number>([
      ["a", 7],
      [1, 8],
    ]),
    '"a"',
  ],
  [
    "Map(LowCardinality(Float32), UInt8)",
    new Map([
      [1, 7],
      [1 + 2 ** -24, 8],
    ]),
    "1",
  ],
])("a %s refuses two keys that it stores as one", (type, value, key) => {
  const c = createColumn(type);
  c.append(new Map([...value].slice(0, 1)));
  const before = bytesOf(c);
  expect(() => c.append(value)).toThrow(`${type} has the key ${key} twice (row 1)`);
  expect(bytesOf(c)).toEqual(before);
});
