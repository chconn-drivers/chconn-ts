import { describe, expect, expectTypeOf, it } from "vitest";
import {
  ArrayColumn,
  BFloat16Column,
  BoolColumn,
  createColumn,
  Date32Column,
  DateColumn,
  DateTime64Column,
  DateTimeColumn,
  DecimalColumn,
  EnumColumn,
  FixedStringColumn,
  Float32Column,
  Float64Column,
  Int8Column,
  Int16Column,
  Int32Column,
  Int64Column,
  Int128Column,
  Int256Column,
  IntervalColumn,
  IPv4Column,
  IPv6Column,
  JsonColumn,
  LowCardinalityColumn,
  MapColumn,
  NothingColumn,
  NullableColumn,
  SimpleAggregateFunctionColumn,
  StringColumn,
  Time64Column,
  TimeColumn,
  TupleColumn,
  UInt8Column,
  UInt16Column,
  UInt32Column,
  UInt64Column,
  UInt128Column,
  UInt256Column,
  UUIDColumn,
} from "../../src/columns/index.js";
import { DecodeError, UnsupportedTypeError } from "../../src/errors.js";
import { parseType, type TypeArg, type TypeNode } from "../../src/index.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

type Ctor = new (...args: never[]) => unknown;
const cases: [string, Ctor][] = [
  ["Int8", Int8Column],
  ["Int16", Int16Column],
  ["Int32", Int32Column],
  ["Int64", Int64Column],
  ["Int128", Int128Column],
  ["Int256", Int256Column],
  ["UInt8", UInt8Column],
  ["UInt16", UInt16Column],
  ["UInt32", UInt32Column],
  ["UInt64", UInt64Column],
  ["UInt128", UInt128Column],
  ["UInt256", UInt256Column],
  ["Float32", Float32Column],
  ["Float64", Float64Column],
  ["Bool", BoolColumn],
  ["String", StringColumn],
  ["FixedString(16)", FixedStringColumn],
  ["UUID", UUIDColumn],
  ["IPv4", IPv4Column],
  ["IPv6", IPv6Column],
  ["Date", DateColumn],
  ["Date32", Date32Column],
  ["DateTime", DateTimeColumn],
  ["DateTime('Asia/Tehran')", DateTimeColumn],
  ["DateTime64(3)", DateTime64Column],
  ["DateTime64(6, 'UTC')", DateTime64Column],
  ["Decimal(10, 2)", DecimalColumn],
  ["Decimal(76, 10)", DecimalColumn],
  ["Enum8('b' = -2, 'a' = 1)", EnumColumn],
  ["Enum16('it\\'s' = 2, 'x' = 1000)", EnumColumn],
  ["Nullable(Int8)", NullableColumn],
  ["Array(String)", ArrayColumn],
  ["Array(Array(Nullable(UInt8)))", ArrayColumn],
  ["Map(String, Array(UInt8))", MapColumn],
  ["Tuple(UInt8, String)", TupleColumn],
  ["Tuple(a UInt8, b Array(String))", TupleColumn],
  ["LowCardinality(String)", LowCardinalityColumn],
  ["LowCardinality(Nullable(String))", LowCardinalityColumn],
  ["LowCardinality(FixedString(4))", LowCardinalityColumn],
  ["Array(LowCardinality(String))", ArrayColumn],
  ["Nested(a UInt8, b String)", ArrayColumn],
  ["Nothing", NothingColumn],
  ["Nullable(Nothing)", NullableColumn],
  ["Array(Nothing)", ArrayColumn],
  ["Map(Nothing, Nothing)", MapColumn],
  ["IntervalNanosecond", IntervalColumn],
  ["IntervalYear", IntervalColumn],
  ["BFloat16", BFloat16Column],
  ["Time", TimeColumn],
  ["Time64(9)", Time64Column],
  ["Time64(0)", Time64Column],
  ["SimpleAggregateFunction(sum, UInt64)", SimpleAggregateFunctionColumn],
  [
    "SimpleAggregateFunction(anyLast, LowCardinality(Nullable(String)))",
    SimpleAggregateFunctionColumn,
  ],
  [
    "SimpleAggregateFunction(groupUniqArrayArray(10), Array(String))",
    SimpleAggregateFunctionColumn,
  ],
  ["Nullable(SimpleAggregateFunction(sum, UInt64))", NullableColumn],
  ["Point", TupleColumn],
  ["Ring", ArrayColumn],
  ["LineString", ArrayColumn],
  ["MultiLineString", ArrayColumn],
  ["Polygon", ArrayColumn],
  ["MultiPolygon", ArrayColumn],
  ["Nullable(Point)", NullableColumn],
  ["Nullable(Tuple(UInt8, String))", NullableColumn],
  ["Tuple()", TupleColumn],
  ["Array(Tuple())", ArrayColumn],
];

describe("createColumn", () => {
  it("the package exports the parsed type shapes", () => {
    const node = parseType("Array(UInt8)");
    expectTypeOf(node).toEqualTypeOf<TypeNode>();
    expectTypeOf(node.args).toEqualTypeOf<TypeArg[]>();
    expect(node.args[0]?.kind).toBe("type");
  });

  it("throws DecodeError for an invalid type string", () => {
    expect(() => createColumn("Array(")).toThrow(DecodeError);
  });

  it.each(cases)("%s round-trips its type string", (t, ctor) => {
    const col = createColumn(t);
    expect(col).toBeInstanceOf(ctor);
    expect(col.type).toBe(t);
  });

  it("maps DecimalN to canonical Decimal(P, S)", () => {
    for (const [t, canon] of [
      ["Decimal32(4)", "Decimal(9, 4)"],
      ["Decimal64(4)", "Decimal(18, 4)"],
      ["Decimal128(4)", "Decimal(38, 4)"],
      ["Decimal256(4)", "Decimal(76, 4)"],
    ] as const) {
      const col = createColumn(t);
      expect(col).toBeInstanceOf(DecimalColumn);
      expect(col.type).toBe(canon);
    }
  });

  it("keeps the Nested type string and wraps a named tuple", () => {
    const col = createColumn("Nested(a UInt8, b String)") as ArrayColumn<unknown>;
    expect(col.inner).toBeInstanceOf(TupleColumn);
    expect(col.inner.type).toBe("Tuple(a UInt8, b String)");
  });

  it("encodes and decodes through factory-made columns", () => {
    const check = (t: string, values: unknown[]) => {
      const col = createColumn(t);
      for (const v of values) col.append(v);
      const w = new ByteWriter();
      col.writePrefix(w);
      col.encode(w);
      const bytes = w.finish().slice();
      const out = createColumn(t);
      const r = new ByteReader(bytes);
      out.readPrefix(r);
      out.decode(r, values.length);
      expect(out.length).toBe(values.length);
      for (let i = 0; i < values.length; i++) expect(out.at(i)).toEqual(values[i]);
    };
    check("Array(Nullable(String))", [["a", null], [], ["b"]]);
    check("Map(String, UInt32)", [new Map([["k", 1]]), new Map()]);
    check("LowCardinality(Nullable(String))", ["x", null, "x", "y"]);
    check("Tuple(a UInt8, b String)", [{ a: 1, b: "z" }]);
    check("Nullable(Nothing)", [null, null]);
    check("Array(Nothing)", [[], []]);
    check("Map(Nothing, Nothing)", [new Map()]);
    check("Nested(a UInt8, b String)", [
      [
        { a: 1, b: "q" },
        { a: 2, b: "r" },
      ],
    ]);
  });

  describe("errors", () => {
    it("throws UnsupportedTypeError naming the innermost part", () => {
      for (const [t, part] of [
        ["Variant(String, Object('json'))", "Object"],
        ["Array(Object('json'))", "Object"],
        ["Map(String, Array(Object('json')))", "Object"],
        ["SimpleAggregateFunction(sum, Variant(String, Object('json')))", "Object"],
        ["IntervalFortnight", "IntervalFortnight"],
      ] as const) {
        let err: unknown;
        try {
          createColumn(t);
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(UnsupportedTypeError);
        expect((err as UnsupportedTypeError).type).toBe(t);
        expect((err as UnsupportedTypeError).message).toContain(part);
      }
    });

    it.each([
      "FixedString('x')",
      "FixedString()",
      "FixedString(0)",
      "Array()",
      "Array(Int8, Int8)",
      "Int8(3)",
      "Nullable(Nullable(Int8))",
      "Nullable(Array(Int8))",
      "Nullable(LowCardinality(String))",
      "LowCardinality(Array(String))",
      "LowCardinality(SimpleAggregateFunction(any, Array(String)))",
      "LowCardinality(SimpleAggregateFunction(any, Variant(String, UInt8)))",
      "LowCardinality(SimpleAggregateFunction(any, Nullable(String)))",
      "LowCardinality(Nullable(Array(String)))",
      "Map(String)",
      "Decimal(10)",
      "Decimal(80, 2)",
      "Decimal32()",
      "DateTime64()",
      "DateTime64(10)",
      "DateTime(3)",
      "Enum8(1)",
      "Enum8('a' = 1000)",
      "Tuple(a UInt8, String)",
      "Time(3)",
      "Time64()",
      "Time64(10)",
      "BFloat16(1)",
      "IntervalDay(1)",
      "SimpleAggregateFunction(sum)",
      "SimpleAggregateFunction('sum', UInt64)",
      "AggregateFunction",
      "AggregateFunction()",
      "AggregateFunction(1)",
      "AggregateFunction('sum', UInt64)",
      "AggregateFunction(sum, 3)",
      "AggregateFunction(quantile(0.5, UInt64)",
      "Nullable(AggregateFunction(sum, UInt64))",
      "LowCardinality(AggregateFunction(sum, UInt64))",
      "DateTime64(0.5)",
      "Nullable(Ring)",
      "Nullable(Array(Point))",
      "LowCardinality(Point)",
      "Nested(UInt8)",
      "Nested(a UInt8, b JSON)".replace("JSON", "Nullable(Array(Int8))"),
      "Int8 junk",
    ])("rejects %s with DecodeError", (t) => {
      expect(() => createColumn(t)).toThrow(DecodeError);
    });

    it("names the type in the DecodeError", () => {
      expect(() => createColumn("FixedString('x')")).toThrow(/FixedString/);
    });

    it("caps nesting depth with DecodeError, not a stack overflow", () => {
      const nest = (n: number) => `${"Array(".repeat(n)}Int8${")".repeat(n)}`;
      expect(createColumn(nest(60)).type).toBe(nest(60));
      expect(() => createColumn(nest(100))).toThrow(DecodeError);
      expect(() => createColumn(nest(100000))).toThrow(DecodeError);
    });
  });
});

describe("names in a type string", () => {
  const types = (name: string): string[] => [
    `JSON(\`${name}\` UInt8)`,
    `JSON(a.\`${name}\` UInt8)`,
    `JSON(SKIP \`${name}\`)`,
    `JSON(SKIP REGEXP '${name}')`,
    `Tuple(\`${name}\` UInt8)`,
    `Nested(\`${name}\` UInt8)`,
    `Enum8('${name}' = 1)`,
    `DateTime('${name}')`,
  ];

  it("refuses an unpaired surrogate, which UTF-8 cannot hold", () => {
    for (const name of ["\uD800", "a\uDC00", "\uDE00\uD83D"]) {
      for (const type of types(name)) {
        expect(() => createColumn(type), type).toThrow(RangeError);
        expect(() => createColumn(type), type).toThrow(/surrogate/);
      }
      // Columns made in code.
      const u8 = () => new UInt8Column();
      expect(() => new JsonColumn([[name, u8()]])).toThrow(RangeError);
      expect(() => new JsonColumn([], { skip: [name] })).toThrow(RangeError);
      expect(() => new JsonColumn([], { skipRegexp: [name] })).toThrow(RangeError);
      expect(() => new TupleColumn([u8()], [name])).toThrow(RangeError);
      expect(() => new EnumColumn(8, [[name, 1]])).toThrow(RangeError);
    }
    for (const type of types("\u{1f600}")) expect(createColumn(type).type).toContain("\u{1f600}");
  });

  it("keeps a leading byte order mark of a name, and refuses one of a type name", () => {
    for (const type of types("\uFEFFa")) {
      const c = createColumn(type);
      expect(c.type).toContain("\uFEFFa");
      expect(createColumn(c.type).type).toBe(c.type);
      const w = new ByteWriter();
      w.string(c.type);
      expect(new ByteReader(w.finish()).string()).toBe(c.type);
    }
    // Not the same as the name without it.
    const e = createColumn("Enum8('\uFEFFa' = 1, 'a' = 2)");
    e.append("\uFEFFa");
    expect(e.at(0)).toBe("\uFEFFa");
    for (const type of [
      "\uFEFFString",
      "Array(\uFEFFString)",
      "Tuple(\uFEFFa UInt8)",
      "JSON(\uFEFFa UInt8)",
      "JSON(SKIP \uFEFFa)",
      "DateTime(\uFEFF'UTC')",
    ]) {
      expect(() => createColumn(type), type).toThrow(DecodeError);
    }
  });
});
