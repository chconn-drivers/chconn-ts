import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Column } from "../../src/columns/column.js";
import {
  createJsonDocument,
  createJsonRenderer,
  createLineRows,
  JSON_FORMATS,
  JSON_OUTPUT_SETTINGS,
  type JsonFormat,
  jsonOutputDefaults,
} from "../../src/compat/render/formats.js";
import {
  compile,
  type JsonOutputDefaults,
  renderValue,
} from "../../src/compat/render/json-text.js";
import { Block } from "../../src/format/block.js";
import {
  BFloat16Column,
  createColumn,
  type DateTime64Column,
  DateTimeColumn,
  Float32Column,
  Float64Column,
  Int64Column,
  IntervalColumn,
  JsonColumn,
  LowCardinalityColumn,
  MapColumn,
  NativeReader,
  NullableColumn,
  StringColumn,
  Time64Column,
  TimeColumn,
  TupleColumn,
  UInt8Column,
  UInt64Column,
} from "../../src/index.js";
import { ByteReader } from "../../src/internal/bytes.js";
import { referenceFloat32Text } from "./float32-reference.js";

// Fixtures: tools/capture-json-output.mjs (ClickHouse 26.8, server TZ America/New_York).
const root = new URL("../../testdata/compat/", import.meta.url);

interface Case {
  name: string;
  settings: Record<string, string | number>;
  timezone: string;
  serverSettings: Record<string, string>;
  columns: { name: string; type: string }[];
  blocks: number;
  totals: boolean;
  extremes: boolean;
  profileInfo?: { appliedLimit: boolean; rowsBeforeLimit: string };
}

async function blocks(path: URL): Promise<Block[]> {
  const out: Block[] = [];
  for await (const b of new NativeReader([new Uint8Array(readFileSync(path))])) out.push(b);
  return out;
}

/** `statistics` values the server measures; the renderer takes them as inputs. */
function statistics(text: string): { elapsed: number; rowsRead: bigint; bytesRead: bigint } {
  const m = /"rows_read": (\d+),\n\t\t"bytes_read": (\d+)\n/.exec(text);
  if (!m) throw new Error("no statistics in fixture");
  return { elapsed: 0.5, rowsRead: BigInt(m[1] as string), bytesRead: BigInt(m[2] as string) };
}

const timing = (s: string): string => s.replace(/"elapsed": [^,\n]+/, '"elapsed": <t>');
const utf8 = new TextDecoder("utf-8", { fatal: true });

const cases = readdirSync(root).sort();

const isUtf8 = (b: Uint8Array): boolean => {
  try {
    utf8.decode(b);
    return true;
  } catch {
    return false;
  }
};

describe("JSON text rendering of Native blocks equals ClickHouse 26.8", () => {
  it("has the fixtures tools/capture-json-output.mjs captures", () => {
    expect(cases).toEqual([
      "bfloat16",
      "composite",
      "datetime",
      "decimals",
      "dynamic",
      "dynamic_shared",
      "empty",
      "empty_tuple",
      "float32_hard",
      "float_bits",
      "float_sweep",
      "floats",
      "geo",
      "header_utf8",
      "integers",
      "intervals",
      "json",
      "json_escaped_dots",
      "limit_only",
      "map_keys",
      "misc",
      "multi_block",
      "names",
      "neg_nan",
      "nested",
      "non_default",
      "nothing",
      "nullable",
      "quote_denormals_only",
      "simple_aggregate",
      "strings",
      "time",
      "totals_extremes",
      "variant",
      "vdj_quoted",
      "vdj_shared_exact",
    ]);
  });

  for (const name of cases) {
    const dir = new URL(`${name}/`, root);
    const c = JSON.parse(readFileSync(new URL("case.json", dir), "utf8")) as Case;
    for (const format of JSON_FORMATS) {
      it(`${name} ${format}`, async () => {
        const server = new Uint8Array(readFileSync(new URL(`${format}.txt`, dir)));
        const data = await blocks(new URL("data.native", dir));
        expect(data.length).toBe(c.blocks);
        const defaults = jsonOutputDefaults(c.serverSettings, c.timezone);
        const r = createJsonRenderer(format as JsonFormat, c.columns, defaults);
        let text = r.begin();
        for (const b of data) text += r.rows(b);
        const serverText = new TextDecoder().decode(server);
        text += r.end({
          totals: c.totals ? (await blocks(new URL("totals.native", dir)))[0] : undefined,
          extremes: c.extremes ? (await blocks(new URL("extremes.native", dir)))[0] : undefined,
          rowsBeforeLimitAtLeast: c.profileInfo?.appliedLimit
            ? BigInt(c.profileInfo.rowsBeforeLimit)
            : undefined,
          statistics: statistics(readFileSync(new URL("JSON.txt", dir), "utf8")),
        });
        expect(timing(text)).toBe(timing(serverText));
        // For valid UTF-8 the string equality above is byte equality. JSON and JSONCompact always
        // send valid UTF-8 (the server replaces invalid bytes). The EachRow formats pass invalid
        // bytes through, which a JS string cannot hold: there the texts are equal once decoded
        // (U+FFFD per WHATWG), which is how any client reads the response.
        const rawBytes = !isUtf8(new Uint8Array(readFileSync(new URL("JSONEachRow.txt", dir))));
        expect(isUtf8(server)).toBe(!rawBytes || format === "JSON" || format === "JSONCompact");
      });
    }
  }
});

describe("values built from Native blocks equal JSON.parse of the rendered text", () => {
  for (const name of cases) {
    const dir = new URL(`${name}/`, root);
    const c = JSON.parse(readFileSync(new URL("case.json", dir), "utf8")) as Case;
    for (const format of JSON_FORMATS) {
      it(`${name} ${format}`, async () => {
        const data = await blocks(new URL("data.native", dir));
        const defaults = jsonOutputDefaults(c.serverSettings, c.timezone);
        const end = {
          totals: c.totals ? (await blocks(new URL("totals.native", dir)))[0] : undefined,
          extremes: c.extremes ? (await blocks(new URL("extremes.native", dir)))[0] : undefined,
          rowsBeforeLimitAtLeast: c.profileInfo?.appliedLimit
            ? BigInt(c.profileInfo.rowsBeforeLimit)
            : undefined,
          statistics: { elapsed: 0.123, rowsRead: 2n ** 60n + 1n, bytesRead: 7n },
        };
        const r = createJsonRenderer(format as JsonFormat, c.columns, defaults);
        let text = r.begin();
        for (const b of data) text += r.rows(b);
        text += r.end(end);
        // toStrictEqual tells -0 from 0 and NaN apart; the JSON comparison checks key order.
        const same = (got: unknown, want: unknown) => {
          expect(got).toStrictEqual(want);
          expect(JSON.stringify(got)).toBe(JSON.stringify(want));
        };
        if (format === "JSONEachRow" || format === "JSONCompactEachRow") {
          const lines = createLineRows(format, c.columns, defaults);
          const want = text.split("\n").slice(0, -1);
          const got: { text: string; value: unknown }[] = [];
          for (const b of data) {
            const l = lines(b);
            for (let i = 0; i < b.rows; i++) got.push({ text: l.text(i), value: l.value(i) });
          }
          expect(got.map((g) => g.text)).toEqual(want);
          same(
            got.map((g) => g.value),
            want.map((line) => JSON.parse(line)),
          );
        } else {
          const doc = createJsonDocument(format as "JSON", c.columns, defaults);
          for (const b of data) doc.rows(b);
          same(doc.end(end), JSON.parse(text));
        }
      });
    }
  }

  it("keys that Object.prototype has are own data properties, as JSON.parse makes them", () => {
    const m = new MapColumn(new StringColumn(), new UInt8Column());
    m.append(
      new Map([
        ["__proto__", 1],
        ["hasOwnProperty", 2],
      ]),
    );
    const t = new TupleColumn([new UInt8Column(), new UInt8Column()], ["__proto__", "toString"]);
    t.append(JSON.parse('{"__proto__": 3, "toString": 4}'));
    const columns = [
      { name: "__proto__", type: m.type },
      { name: "constructor", type: t.type },
    ];
    const block = Block.create(
      1,
      columns.map((c) => c.name),
      [m, t],
    );
    const row = createLineRows("JSONEachRow", columns, DEFAULTS)(block);
    const got = row.value(0) as Record<string, Record<string, unknown>>;
    // Not toStrictEqual: it reads `constructor` to compare the objects' types.
    expect(JSON.stringify(got)).toBe(JSON.stringify(JSON.parse(row.text(0))));
    expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
    expect(Object.keys(got)).toEqual(["__proto__", "constructor"]);
    const map = Object.getOwnPropertyDescriptor(got, "__proto__")?.value as object;
    expect(Object.keys(map)).toEqual(["__proto__", "hasOwnProperty"]);
    expect(Object.keys(got.constructor as object)).toEqual(["__proto__", "toString"]);
  });
});

const DEFAULTS: JsonOutputDefaults = {
  escapeDotsInKeys: false,
  quote64bit: false,
  quoteDecimals: false,
  quote64bitFloats: false,
  quoteDenormals: false,
  namedTuplesAsObjects: true,
  dateTimeOutputFormat: "simple",
  timezone: "UTC",
};

describe("renderValue", () => {
  it("prints Float32 ties to even, as ClickHouse's shortest round-trip", () => {
    const f = new Float32Column();
    for (const x of [-1376821.25, 2103989.25, -31188.5625, 0.1, 16777217, 3.4028234663852886e38]) {
      f.append(x);
    }
    const got = [0, 1, 2, 3, 4, 5].map((i) => renderValue(f, i, DEFAULTS));
    expect(got).toEqual([
      "-1376821.2",
      "2103989.2",
      "-31188.562",
      "0.1",
      "16777216",
      "3.4028235e38",
    ]);
  });

  it("follows a DST change within a day (no per-day offset reuse across it)", () => {
    const dt = new DateTimeColumn("America/New_York");
    for (const s of [1710028800, 1710053999, 1710054000, 1710115199]) dt.append(new Date(s * 1000));
    expect([0, 1, 2, 3].map((i) => renderValue(dt, i, DEFAULTS))).toEqual([
      '"2024-03-09 19:00:00"',
      '"2024-03-10 01:59:59"',
      '"2024-03-10 03:00:00"',
      '"2024-03-10 19:59:59"',
    ]);
  });

  it("prints Float64 like ClickHouse: no '+' in exponents, -0 kept, non-finite null or quoted", () => {
    const f = new Float64Column();
    for (const x of [1e21, -0, Number.NaN, Number.NEGATIVE_INFINITY, 5e-324]) f.append(x);
    expect([0, 1, 2, 3, 4].map((i) => renderValue(f, i, DEFAULTS))).toEqual([
      "1e21",
      "-0",
      "null",
      "null",
      "5e-324",
    ]);
    const q = { ...DEFAULTS, quoteDenormals: true, quote64bitFloats: true };
    expect([0, 1, 2, 3].map((i) => renderValue(f, i, q))).toEqual([
      '"1e21"',
      '"-0"',
      '"nan"',
      '"-inf"',
    ]);
  });

  it("quotes Interval as a 64-bit integer, never Time, Time64 or BFloat16 (26.8)", () => {
    // 26.8, all quote settings 1: ["-5", "-00:00:01", "-00:00:01.500", 1.09375].
    const q = { ...DEFAULTS, quote64bit: true, quoteDecimals: true, quote64bitFloats: true };
    const iv = new IntervalColumn("Day");
    iv.append(-5n);
    const t = new TimeColumn();
    t.append(-1);
    const t64 = new Time64Column(3);
    t64.append(-1500n);
    const bf = new BFloat16Column();
    bf.append(1.1);
    expect([iv, t, t64, bf].map((c) => renderValue(c, 0, q))).toEqual([
      '"-5"',
      '"-00:00:01"',
      '"-00:00:01.500"',
      "1.09375",
    ]);
    expect(renderValue(iv, 0, DEFAULTS)).toBe("-5");
  });

  it("reads 64-bit integers as the nearest double, as JSON.parse reads their text", () => {
    const signed = [0n, -1n, 2n ** 53n + 1n, -(2n ** 53n) - 3n, -(2n ** 63n), 2n ** 63n - 1n];
    const unsigned = [
      0n,
      2n ** 32n - 1n,
      2n ** 32n,
      2n ** 53n + 1n,
      2n ** 63n + 1025n,
      2n ** 64n - 1n,
    ];
    for (const [c, values] of [
      [new Int64Column(), signed],
      [new UInt64Column(), unsigned],
    ] as const) {
      for (const v of values) c.append(v);
      const r = compile(c, DEFAULTS, false);
      expect(values.map((_, i) => r.value(i))).toStrictEqual(
        values.map((v) => JSON.parse(String(v))),
      );
    }
  });

  it("reads LowCardinality rows from the block's dictionary, nulls included", () => {
    const c = new LowCardinalityColumn(new StringColumn(), true);
    const values = ["a", null, "é", "a", "", null, "é"];
    for (const v of values) c.append(v);
    expect(c.dictionary.length).toBeLessThanOrEqual(values.length);
    const r = compile(c, DEFAULTS, false);
    expect(values.map((_, i) => r.value(i))).toStrictEqual(values);
  });

  it("escapes strings as ClickHouse does", () => {
    const s = new NullableColumn(new StringColumn());
    s.append('a"\\/\u0001\u007f ');
    s.append(null);
    expect(renderValue(s, 0, DEFAULTS)).toBe('"a\\"\\\\\\/\\u0001\u007f\\u2028"');
    expect(renderValue(s, 1, DEFAULTS)).toBe("null");
  });
});

/** A Float32Column holding the Float32 values with these bit patterns. */
function float32s(bits: Iterable<number>): Float32Column {
  const u = new Uint32Array(1);
  const f = new Float32Array(u.buffer);
  const c = new Float32Column();
  for (const b of bits) {
    u[0] = b;
    c.append(f[0] as number);
  }
  return c;
}

/** Deterministic pseudo-random 32-bit values (xorshift32). */
function* randomBits(n: number, seed: number): Generator<number> {
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    yield s;
  }
}

describe("Float32 text", () => {
  it("checks candidates exactly against the rounding interval (no double rounding)", () => {
    // 7.038531e-26 reads back as 0x15ae43fe only through Float64; ClickHouse prints 7.0385313e-26.
    const c = float32s([0x15ae43fe, 0x15ae43fd, 0x95ae43fe]);
    expect([0, 1, 2].map((i) => renderValue(c, i, DEFAULTS))).toEqual([
      "7.0385313e-26",
      "7.038531e-26",
      "-7.0385313e-26",
    ]);
  });

  it("equals the exact reference on random, power-of-two and edge bit patterns", () => {
    const bits = [...randomBits(50_000, 0x9e3779b9)].filter((b) => (b & 0x7f800000) !== 0x7f800000);
    for (let e = 0; e < 255; e++) bits.push(e << 23, (e << 23) + 1, ((e + 1) << 23) - 1);
    for (let i = 0; i < 23; i++) bits.push(1 << i);
    bits.push(0x7f7fffff, 0x15ae43fe, 0x15ae43fd);
    const c = float32s(bits);
    const r = compile(c, DEFAULTS, false);
    const wrong: string[] = [];
    for (let i = 0; i < c.length; i++) {
      const want = referenceFloat32Text(c.values[i] as number);
      const got = r.compact(i);
      if (got !== want) wrong.push(`${(bits[i] as number).toString(16)}: ${got} != ${want}`);
      // The value, built without the text, is what JSON.parse reads from it.
      if (!Object.is(r.value(i), JSON.parse(want))) {
        wrong.push(`${(bits[i] as number).toString(16)}: value ${r.value(i)} != ${want}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("named Tuple keys", () => {
  it("collapse a UTF-8 run of U+FFFD in JSON text, as column names do", () => {
    const u = new UInt8Column();
    u.append(1);
    const t = new TupleColumn([u], ["k\uFFFD\uFFFDz"]);
    expect(compile(t, DEFAULTS, true).compact(0)).toBe('{"k\uFFFDz":1}');
    expect(compile(t, DEFAULTS, false).compact(0)).toBe('{"k\uFFFD\uFFFDz":1}');
  });
});

describe("Variant, Dynamic and JSON", () => {
  it("print a JSON path that is both a value and an object as two keys, as the server does", () => {
    const j = new JsonColumn();
    j.append({ a: 1, "a.b": 2, "a-c": 3 });
    const r = compile(j, DEFAULTS, false);
    expect(r.compact(0)).toBe('{"a":1,"a-c":3,"a":{"b":2}}');
    expect(r.pretty(0, 3)).toBe(
      '{\n\t\t\t\t"a": 1,\n\t\t\t\t"a-c": 3,\n\t\t\t\t"a": {\n\t\t\t\t\t"b": 2\n\t\t\t\t}\n\t\t\t}',
    );
    expect(r.value(0)).toStrictEqual(JSON.parse(r.compact(0)));
  });

  it("print an empty JSON object over two lines in pretty JSON, as the server does", () => {
    const j = new JsonColumn();
    j.append({});
    expect(compile(j, DEFAULTS, false).compact(0)).toBe("{}");
    expect(compile(j, DEFAULTS, false).pretty(0, 3)).toBe("{\n\n\t\t\t}");
  });

  it("have no text form, which only a Map key would need", () => {
    const v = createColumn("Variant(String, UInt8)");
    v.append({ type: "UInt8", value: 1 });
    expect(() => compile(v, DEFAULTS, false).text(0)).toThrow(RangeError);
    expect(() => compile(v, DEFAULTS, false).quoted(0)).toThrow(RangeError);
  });

  /** A Dynamic with no types of its own whose one row is the shared value `value`. */
  function sharedDynamic(value: number[]): Column<unknown> {
    const prefix = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const d = createColumn("Dynamic");
    const r = new ByteReader(new Uint8Array([...prefix, 0, value.length, ...value]));
    d.readPrefix(r);
    d.decode(r, 1);
    return d;
  }

  it("print shared values exactly as the same values in their own column", () => {
    const tick = [0x15, 0xcd, 0x5b, 0x07, 0, 0, 0, 0]; // 123456789
    const cases: [number[], string][] = [
      // DateTime64(9), and in an Array.
      [[0x13, 9, ...tick], '"1970-01-01 00:00:00.123456789"'],
      [[0x1e, 0x13, 6, 1, ...tick], '["1970-01-01 00:02:03.456789"]'],
      // Strings: valid UTF-8 with U+FFFD, and invalid bytes, also in a Nullable and a Map.
      [[0x15, 5, 0x61, 0xef, 0xbf, 0xbd, 0x62], '"a\uFFFDb"'],
      [[0x15, 2, 0xff, 0x41], '"\uFFFDA"'],
      [[0x23, 0x15, 0, 2, 0xff, 0x41], '"\uFFFDA"'],
      [[0x27, 0x15, 0x15, 1, 1, 0x6b, 2, 0xff, 0x41], '{"k":"\uFFFDA"}'],
      // LowCardinality(Nullable(String)) and a Variant inside a Tuple.
      [[0x1e, 0x26, 0x23, 0x15, 2, 1, 0, 1, 0x78], '[null,"x"]'],
      [[0x1f, 1, 0x2a, 2, 0x09, 0x15, 1, 1, 0x7a], '["z"]'],
    ];
    for (const [value, want] of cases) {
      expect(
        compile(sharedDynamic(value), { ...DEFAULTS, timezone: "UTC" }, false).compact(0),
      ).toBe(want);
    }
  });

  it("print JSON keys from their bytes: U+FFFD, invalid UTF-8 and a byte order mark", () => {
    // V1 prefix with paths "\uFFFD", "\uFFFD\uFFFD", "\uFEFFa", "a" and b 0xFF 0xFE, each Dynamic(Int8).
    const paths = [
      [0xef, 0xbf, 0xbd],
      [0xef, 0xbf, 0xbd, 0xef, 0xbf, 0xbd],
      [0xef, 0xbb, 0xbf, 0x61],
      [0x61],
      [0x62, 0xff, 0xfe],
    ];
    const dyn = [1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 4, ...Buffer.from("Int8"), 0, 0, 0, 0, 0, 0, 0, 0];
    const bytes = [0, 0, 0, 0, 0, 0, 0, 0, 5, 5];
    for (const p of paths) bytes.push(p.length, ...p);
    for (const _ of paths) bytes.push(...dyn);
    paths.forEach((_, i) => {
      bytes.push(0, i); // discriminator Int8, value i
    });
    bytes.push(0, 0, 0, 0, 0, 0, 0, 0); // no shared data
    const j = new JsonColumn();
    const r = new ByteReader(new Uint8Array(bytes));
    j.readPrefix(r);
    j.decode(r, 1);
    expect(r.remaining()).toBe(0);
    const valid = compile(j, DEFAULTS, true);
    // Sorted by bytes; JSON and JSONCompact replace the invalid bytes with one U+FFFD.
    expect(valid.compact(0)).toBe('{"a":3,"b\uFFFD":4,"\uFEFFa":2,"\uFFFD":0,"\uFFFD\uFFFD":1}');
    expect(compile(j, DEFAULTS, false).compact(0)).toBe(
      '{"a":3,"b\uFFFD\uFFFD":4,"\uFEFFa":2,"\uFFFD":0,"\uFFFD\uFFFD":1}',
    );
  });

  it("print JSON keys that are not UTF-8 and read as the same text apart", () => {
    // As ClickHouse 26.8 prints them, but for the bytes, which are U+FFFD in a string.
    const inShared = (paths: number[][]): number[] => [
      ...[0x30, 0, 0, 0x20, 0, 0, 0, paths.length], // JSON(max_dynamic_paths=0)
      ...paths.flatMap((p, i) => [p.length, ...p, 0x01, i]), // UInt8
    ];
    const cases: [paths: number[][], want: string][] = [
      [[[0xfe], [0xff]], '{"\uFFFD":0,"\uFFFD":1}'],
      [
        [
          [0xfe, 0x2e, 0x61],
          [0xfe, 0x2e, 0x63],
          [0xff, 0x2e, 0x62],
        ],
        '{"\uFFFD":{"a":0,"c":1},"\uFFFD":{"b":2}}',
      ],
      [[[0x61, 0x2e, 0x62], [0x61, 0x2e, 0x63], [0xff]], '{"a":{"b":0,"c":1},"\uFFFD":2}'],
    ];
    for (const [paths, want] of cases) {
      const value = inShared(paths);
      const list = [0x1e, ...value.slice(0, 7), 2, ...value.slice(7), ...value.slice(7)];
      for (const v of [true, false]) {
        expect(compile(sharedDynamic(value), DEFAULTS, v).compact(0)).toBe(want);
        expect(compile(sharedDynamic(list), DEFAULTS, v).compact(0)).toBe(`[${want},${want}]`);
      }
      // The same paths in a JSON column's own shared data.
      const j = createColumn("JSON(max_dynamic_paths=0)");
      const u64 = [paths.length, 0, 0, 0, 0, 0, 0, 0];
      const keys = paths.flatMap((p) => [p.length, ...p]);
      const values = paths.flatMap((_, i) => [2, 0x01, i]);
      const r = new ByteReader(
        new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...u64, ...keys, ...values]),
      );
      j.readPrefix(r);
      j.decode(r, 1);
      expect(compile(j, DEFAULTS, false).compact(0)).toBe(want);
    }
  });

  it("print a JSON path's %2E as a dot with json_type_escape_dots_in_keys", () => {
    const j = new JsonColumn();
    j.append({ "a%2Eb": 1, x: { "y%2Ez": 2 }, "c%2e": 3 });
    expect(compile(j, DEFAULTS, false).compact(0)).toBe('{"a%2Eb":1,"c%2e":3,"x":{"y%2Ez":2}}');
    const r = compile(j, { ...DEFAULTS, escapeDotsInKeys: true }, false);
    expect(r.compact(0)).toBe('{"a.b":1,"c%2e":3,"x":{"y.z":2}}');
    expect(r.value(0)).toStrictEqual(JSON.parse(r.compact(0)));
  });
});

describe("dates far from now", () => {
  // As 26.8 prints them: the text stays between the years 0000 and 9999.
  it.each([
    [-719528, "0000-01-01"],
    [-719529, "0000-01-01"],
    [-719162, "0001-01-01"],
    [-40000, "1860-06-26"],
    [120530, "2300-01-01"],
    [2932896, "9999-12-31"],
    [2932897, "9999-12-31"],
    [-2147483648, "0000-01-01"],
    [2147483647, "9999-12-31"],
  ])("Date32 of %i days is %s", (days, text) => {
    const c = createColumn("Date32");
    c.decode(new ByteReader(new Uint8Array(Int32Array.of(days).buffer)), 1);
    expect(renderValue(c, 0, DEFAULTS)).toBe(`"${text}"`);
  });

  it.each([
    ["UTC", -62167219200n, "0000-01-01 00:00:00"],
    ["UTC", -62167219201n, "0000-01-01 00:00:00"],
    ["UTC", -(1n << 63n) / 1000n, "0000-01-01 00:00:00"],
    ["UTC", 253402300799n, "9999-12-31 23:59:59"],
    ["UTC", 253402300800n, "9999-12-31 23:59:59"],
    ["UTC", ((1n << 63n) - 1n) / 1000n, "9999-12-31 23:59:59"],
    // Local mean time: +9:18:59 and -4:56:02.
    ["Asia/Tokyo", -62167219200n, "0000-01-01 09:18:59"],
    ["Asia/Tokyo", -60589296000n, "0050-01-01 09:18:59"],
    ["America/New_York", -62167219200n, "0000-01-01 00:00:00"],
    ["America/New_York", -62167132800n, "0000-01-01 19:03:58"],
    ["Asia/Tokyo", 253402300799n, "9999-12-31 23:59:59"],
    ["Asia/Tokyo", 10413792000n, "2300-01-01 09:00:00"],
    ["Fixed/UTC+05:30:00", 0n, "1970-01-01 05:30:00"],
    ["Fixed/UTC-05:30:15", 0n, "1969-12-31 18:29:45"],
    ["Fixed/UTC+24:00:00", 0n, "1970-01-02 00:00:00"],
    ["Fixed/UTC+05:30:00", -59011459200n, "0100-01-01 05:30:00"],
    // An offset with seconds: +5:21:10, until 1906.
    ["Asia/Kolkata", -2208988800n, "1900-01-01 05:21:10"],
  ])("DateTime64 in %s of %i s is %s", (tz, sec, text) => {
    const c = createColumn(`DateTime64(3, '${tz}')`) as DateTime64Column;
    c.appendTicks(sec * 1000n + 250n);
    expect(renderValue(c, 0, DEFAULTS)).toBe(`"${text}.250"`);
  });
});

describe("jsonOutputDefaults", () => {
  const base = JSON.parse(readFileSync(new URL("integers/case.json", root), "utf8")) as Case;

  it("reads the server's defaults", () => {
    expect(jsonOutputDefaults(base.serverSettings, "Asia/Tokyo")).toEqual({
      ...DEFAULTS,
      timezone: "Asia/Tokyo",
    });
  });

  it("uses session_timezone over the server timezone", () => {
    const s = { ...base.serverSettings, session_timezone: "Europe/Berlin" };
    expect(jsonOutputDefaults(s, "UTC").timezone).toBe("Europe/Berlin");
  });

  it.each([
    ["date_time_output_format", "iso"],
    ["output_format_json_escape_forward_slashes", "0"],
    ["output_format_json_pretty_print", "0"],
    ["output_format_json_validate_utf8", "1"],
    ["output_format_decimal_trailing_zeros", "1"],
    ["output_format_json_some_future_setting", "1"],
    ["rows_before_aggregation", "1"],
    ["output_format_values_escape_quote_with_quote", "1"],
    ["bool_true_representation", "yes"],
    ["bool_false_representation", "no"],
    ["low_cardinality_allow_in_native_format", "0"],
  ])("refuses %s=%s, which it cannot render", (name, value) => {
    expect(() => jsonOutputDefaults({ ...base.serverSettings, [name]: value }, "UTC")).toThrow(
      new RangeError(`${name}=${value} is not supported by the TCP JSON renderer`),
    );
  });

  it("asks the server for every setting it checks", () => {
    for (const name of [
      "rows_before_aggregation",
      "output_format_values_escape_quote_with_quote",
      "bool_true_representation",
      "bool_false_representation",
      "low_cardinality_allow_in_native_format",
    ]) {
      expect(JSON_OUTPUT_SETTINGS).toContain(name);
    }
  });

  it("the fixture capture tool records the settings compat reads", () => {
    const tool = readFileSync("tools/capture-json-output.mjs", "utf8");
    const sql = /const SETTINGS_SQL = `([^`]*)`/.exec(tool)?.[1] ?? "";
    expect(sql).toContain("name LIKE 'output_format_json%'");
    const list = /name IN \(([^)]*)\)/.exec(sql)?.[1] ?? "";
    const named = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    // compat reads the same names, with output_format_json% also matched by the LIKE.
    expect(named).toEqual(
      JSON_OUTPUT_SETTINGS.filter((n) => !n.startsWith("output_format_json")).sort(),
    );
  });
});
