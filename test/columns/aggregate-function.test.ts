import { describe, expect, it } from "vitest";
import { AggregateFunctionColumn } from "../../src/columns/aggregate-function.js";
import { createColumn } from "../../src/columns/factory.js";
import { formatType, parseType } from "../../src/columns/type-parser.js";
import { DecodeError, NeedMoreData, UnsupportedTypeError } from "../../src/errors.js";
import { NativeReader, NativeWriter } from "../../src/index.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

/** States as the server writes them. */
const STATES: [string, string[]][] = [
  ["AggregateFunction(count)", ["00", "03", "ac02"]],
  ["AggregateFunction(count, Nullable(String))", ["03"]],
  ["AggregateFunction(sum, UInt8)", ["1200000000000000", "0000000000000000"]],
  ["AggregateFunction(sum, Float32)", ["0000000000001e40"]],
  ["AggregateFunction(sum, Decimal(9, 2))", ["58020000000000000000000000000000"]],
  ["AggregateFunction(sum, Decimal(76, 2))", ["12".repeat(32)]],
  ["AggregateFunction(sum, Int256)", ["12".repeat(32)]],
  ["AggregateFunction(sum, Nullable(UInt64))", ["00", "011200000000000000", "00"]],
  ["AggregateFunction(avg, UInt64)", ["120000000000000003", "1200000000000000ac02"]],
  ["AggregateFunction(avg, DateTime64(3))", ["3075000000000000000000000000000003"]],
  ["AggregateFunction(avg, LowCardinality(Nullable(UInt8)))", ["01050000000000000001", "00"]],
  ["AggregateFunction(min, Enum8('a, (' = 1))", ["0101", "00"]],
  ["AggregateFunction(min, DateTime('UTC'))", ["0109000000"]],
  ["AggregateFunction(max, FixedString(3))", ["01616263", "00"]],
  ["AggregateFunction(max, IntervalDay)", ["010200000000000000"]],
  [
    "AggregateFunction(any, String)",
    ["020000007800", "ffffffff", "0100000000", `c9000000${"79".repeat(200)}00`],
  ],
  ["AggregateFunction(anyLast, Nullable(String))", ["00", "01020000007800"]],
];

/** Types with states of a size that is not known. */
const UNKNOWN = [
  "AggregateFunction(uniq, UInt64)",
  "AggregateFunction(quantiles(0.5, 0.9), UInt64)",
  "AggregateFunction(topKWeighted(10, 3, 'counts, (\\''), String, UInt64)",
  "AggregateFunction(histogram([-1, 1e-7]), Float64)",
  "AggregateFunction(1, sumMap, Array(UInt8), Array(UInt8))",
  "AggregateFunction(argMax, String, UInt64)",
  "AggregateFunction(sumIf, UInt8, UInt8)",
  "AggregateFunction(sumMerge, AggregateFunction(sum, UInt8))",
  "AggregateFunction(min, Array(UInt8))",
  "AggregateFunction(min, Tuple(UInt8))",
  "AggregateFunction(sum, Nullable(Nothing))",
];

const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));

function read(type: string, data: Uint8Array, rows: number) {
  const c = createColumn(type) as AggregateFunctionColumn;
  const r = new ByteReader(data);
  c.decode(r, rows);
  return { c, r };
}

const hexOf = (c: AggregateFunctionColumn): string[] =>
  Array.from({ length: c.length }, (_, i) => Buffer.from(c.at(i)).toString("hex"));

describe("AggregateFunctionColumn", () => {
  it.each(STATES)("%s: writes and reads states", (type, states) => {
    const c = createColumn(type) as AggregateFunctionColumn;
    expect(c).toBeInstanceOf(AggregateFunctionColumn);
    expect(c.type).toBe(type);
    for (const s of states) c.append(bytes(s));
    const w = new ByteWriter();
    c.encode(w);
    const data = w.finish();
    expect(Buffer.from(data).toString("hex")).toBe(states.join(""));

    // At an offset, with the next column after it.
    const src = new Uint8Array([9, 9, 9, ...data, 7]);
    const r = new ByteReader(src, 3);
    c.decode(r, states.length);
    expect(r.offset).toBe(3 + data.length);
    expect(hexOf(c)).toEqual(states);
    const again = new ByteWriter();
    c.encode(again);
    expect(again.finish()).toEqual(data);

    c.truncate(states.length - 1);
    c.append(bytes(states[0] as string));
    expect(hexOf(c)).toEqual([...states.slice(0, -1), states[0]]);
  });

  it.each(STATES)("%s: data that is cut needs more, and changes nothing", (type, states) => {
    const data = bytes(states.join(""));
    for (let n = 0; n < data.length; n++) {
      const c = createColumn(type) as AggregateFunctionColumn;
      c.append(bytes(states[0] as string));
      const r = new ByteReader(data.subarray(0, n));
      let err: unknown;
      try {
        c.decode(r, states.length);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(NeedMoreData);
      const needed = (err as NeedMoreData).needed as number;
      expect(needed).toBeGreaterThan(n);
      expect(needed).toBeLessThanOrEqual(data.length);
      expect(r.offset).toBe(0);
      expect(hexOf(c)).toEqual([states[0]]);
    }
  });

  it.each(STATES)("%s: refuses what is not one state", (type, states) => {
    for (const s of states) {
      const good = bytes(s);
      const c = createColumn(type) as AggregateFunctionColumn;
      c.append(good);
      for (const bad of [new Uint8Array(0), good.slice(0, -1), new Uint8Array([...good, 1])]) {
        expect(() => c.append(bad)).toThrow(/state of \w+.* \(row 1\)$/);
      }
      expect(() => c.append("x" as never)).toThrow(/expects a Uint8Array, got string \(row 1\)$/);
      expect(() => c.appendDefault()).toThrow(RangeError);
      expect(hexOf(c)).toEqual([s]);
    }
  });

  it.each(UNKNOWN)("%s: is written, and its rows are not read", async (type) => {
    expect(formatType(parseType(type))).toBe(type);
    const c = createColumn(type) as AggregateFunctionColumn;
    expect(c.type).toBe(type);
    c.append(bytes("abcd"));
    expect(hexOf(c)).toEqual(["abcd"]);
    expect(() => c.append(new Uint8Array(0))).toThrow(/an empty value is not a state/);

    expect(read(type, new Uint8Array(0), 0).c.length).toBe(0);
    expect(() => read(type, bytes("abcd"), 1)).toThrow(UnsupportedTypeError);
    expect(() => read(type, bytes("abcd"), 1)).toThrow(
      `unsupported type: ${type}: select CAST(column AS String) for the state, or finalizeAggregation(column)`,
    );

    const chunks: Uint8Array[] = [];
    await new NativeWriter({ write: (b) => void chunks.push(b) }).writeBlock({ c });
    await expect(async () => {
      for await (const _ of new NativeReader(chunks)) expect.unreachable();
    }).rejects.toThrow(UnsupportedTypeError);
  });

  it("names the type with the spaces of the server", () => {
    expect(createColumn("AggregateFunction( quantiles( 0.5,0.9 ),UInt64 )").type).toBe(
      "AggregateFunction(quantiles(0.5, 0.9), UInt64)",
    );
  });

  it("names its argument types as their own columns do", () => {
    for (const [given, type] of [
      ["AggregateFunction(sum, Decimal64(3))", "AggregateFunction(sum, Decimal(18, 3))"],
      [
        "AggregateFunction(1, argMax, Array(Nullable(Decimal32(2))), Enum8('b' = 2, 'a' = 1))",
        "AggregateFunction(1, argMax, Array(Nullable(Decimal(9, 2))), Enum8('a' = 1, 'b' = 2))",
      ],
      [
        "AggregateFunction(quantiles(0.50, 1.0, .5, 1e-1, 1E-7, 0.0000012, 0., -2.50, 10), UInt64)",
        "AggregateFunction(quantiles(0.5, 1., 0.5, 0.1, 1e-7, 0.0000012, 0., -2.5, 10), UInt64)",
      ],
      [
        "AggregateFunction(f([1.50], '1.50,''x'), UInt8)",
        "AggregateFunction(f([1.5], '1.50,\\'x'), UInt8)",
      ],
      ["AggregateFunction(sum( ), UInt8)", "AggregateFunction(sum, UInt8)"],
      ["AggregateFunction(SUM, UInt8)", "AggregateFunction(sum, UInt8)"],
      ["AggregateFunction(Count)", "AggregateFunction(count)"],
      ["AggregateFunction(any_value, UInt8)", "AggregateFunction(any, UInt8)"],
      ["AggregateFunction(LAST_VALUE, UInt8)", "AggregateFunction(anyLast, UInt8)"],
      ["AggregateFunction(topK(010), UInt8)", "AggregateFunction(topK(10), UInt8)"],
      [
        "AggregateFunction(f(-0.0, -0, -1, [], [ [1],(2,'a') ], true, NULL, -inf, nan), UInt8)",
        "AggregateFunction(f(-0., 0, -1, [], [[1], (2, 'a')], true, NULL, -inf, nan), UInt8)",
      ],
      [
        "AggregateFunction(f(tuple( 0 ), [tuple('a')]), UInt8)",
        "AggregateFunction(f(tuple(0), [tuple('a')]), UInt8)",
      ],
      [
        String.raw`AggregateFunction(f('\x41\a\e\v\0\b\q\N\/'), UInt8)`,
        `AggregateFunction(f('A\x07\x1b\x0b\\0\\b\\\\q/'), UInt8)`,
      ],
      // One that no column is for is kept as it is.
      ["AggregateFunction(uniq, Object('json'))", "AggregateFunction(uniq, Object('json'))"],
    ] as const) {
      expect(createColumn(given).type).toBe(type);
    }
    expect(() => createColumn("AggregateFunction(sum, Decimal(80, 2))")).toThrow(DecodeError);
  });

  it.each(["80".repeat(10), `${"80".repeat(9)}02`])("refuses a count of %s", (count) => {
    for (const [type, state] of [
      ["AggregateFunction(count)", count],
      ["AggregateFunction(avg, UInt8)", `1200000000000000${count}`],
    ] as const) {
      expect(() => createColumn(type).append(bytes(state))).toThrow(
        new RangeError("the varint of a count is over 64 bits (row 0)"),
      );
      expect(() => read(type, bytes(`${state}00`), 1)).toThrow(DecodeError);
    }
  });

  it("reads the states of a function written with empty parentheses", () => {
    expect(hexOf(read("AggregateFunction(sum(), UInt8)", bytes("1200000000000000"), 1).c)).toEqual([
      "1200000000000000",
    ]);
  });

  it("takes the largest count", () => {
    const largest = `${"ff".repeat(9)}01`;
    expect(hexOf(read("AggregateFunction(count)", bytes(largest), 1).c)).toEqual([largest]);
  });

  it("reads a block whose Arrays hold no states of an unknown size", async () => {
    const a = createColumn("Array(AggregateFunction(uniq, UInt64))");
    a.append([]);
    a.append([]);
    const chunks: Uint8Array[] = [];
    await new NativeWriter({ write: (b) => void chunks.push(b) }).writeBlock({ a });
    const got: unknown[] = [];
    for await (const b of new NativeReader(chunks)) got.push(b.column("a").at(0), b.rows);
    expect(got).toEqual([[], 2]);
  });

  it("does not know the size of a FixedString past the server's limit", () => {
    const state = new Uint8Array([1, 2]);
    const type = (n: number) => `AggregateFunction(min, FixedString(${n}))`;
    expect(() => createColumn(type(0xffffff)).append(state)).toThrow(/at least 16777216 bytes/);
    createColumn(type(0x1000000)).append(state);
    expect(() => read(type(0x1000000), state, 1)).toThrow(UnsupportedTypeError);
  });

  it("does not take a length past the data as one to allocate", () => {
    expect(() => read("AggregateFunction(any, String)", bytes("ffffff7f616263"), 1)).toThrow(
      NeedMoreData,
    );
    expect(() =>
      createColumn("AggregateFunction(any, String)").append(bytes("ffffff7f616263")),
    ).toThrow("a state of any has at least 2147483651 bytes, got 7 (row 0)");
  });

  it("is read and written in an Array, a Map and a Tuple, byte by byte", async () => {
    const sum = "AggregateFunction(sum, UInt8)";
    const any = "AggregateFunction(any, String)";
    const columns = {
      a: createColumn(`Array(${any})`),
      m: createColumn(`Map(String, ${sum})`),
      t: createColumn(`Tuple(s ${sum}, n UInt8)`),
    };
    const [s, x] = [bytes("1200000000000000"), bytes("020000007800")];
    const row = { a: [x, bytes("ffffffff")], m: new Map([["k", s]]), t: { s, n: 1 } };
    for (const [name, c] of Object.entries(columns)) c.append(row[name as keyof typeof row]);
    columns.a.append([]);
    columns.m.append(new Map());
    columns.t.append({ s, n: 2 });

    const chunks: Uint8Array[] = [];
    await new NativeWriter({
      write: (b) => {
        for (const byte of b) chunks.push(Uint8Array.of(byte));
      },
    }).writeBlock(columns);
    let blocks = 0;
    for await (const block of new NativeReader(chunks)) {
      blocks++;
      expect(block.column("a").at(0)).toEqual(row.a);
      expect(block.column("a").at(1)).toEqual([]);
      expect(block.column("m").at(0)).toEqual(row.m);
      expect(block.column("t").at(0)).toEqual(row.t);
    }
    expect(blocks).toBe(1);
  });

  it("leaves a Nullable(Tuple) as it was when a NULL is refused", () => {
    const c = createColumn("Nullable(Tuple(UInt8, AggregateFunction(sum, UInt8)))");
    const s = bytes("1200000000000000");
    expect(() => c.append(null)).toThrow(/has no default value/);
    expect(c.length).toBe(0);
    c.append([7, s]);
    expect(c.at(0)).toEqual([7, s]);
  });

  it("keeps the type parser strict", () => {
    for (const type of [
      "AggregateFunction(0.5, sum, UInt8)",
      "AggregateFunction(quantile(0.5)",
      "AggregateFunction(quantile('0.5), UInt8)",
      "AggregateFunction(quantile(0.5], UInt8)",
      "AggregateFunction(quantile([0.5)], UInt8)",
      "AggregateFunction(quantile(0.5 0.9), UInt8)",
      "AggregateFunction(quantile(,), UInt8)",
      "AggregateFunction(quantile(0.5,), UInt8)",
      "AggregateFunction(quantile('a' 'b'), UInt8)",
      "AggregateFunction(quantile(abc), UInt8)",
      "AggregateFunction(topK(1_0), UInt8)",
      "AggregateFunction(topK(0x10), UInt8)",
      "AggregateFunction(quantile(- 1), UInt8)",
      "AggregateFunction(f(tuple), UInt8)",
      String.raw`AggregateFunction(f('\xc3'), UInt8)`,
      String.raw`AggregateFunction(f('\x4'), UInt8)`,
      `AggregateFunction(f(${"[".repeat(100_000)}), UInt8)`,
      "SimpleAggregateFunction(quantile(0.5), UInt8)",
      "Array(quantile(0.5))",
    ]) {
      expect(() => parseType(type), type).toThrow(DecodeError);
    }
  });
});
