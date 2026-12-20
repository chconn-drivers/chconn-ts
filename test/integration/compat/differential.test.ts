// The comparison matrix: queries × formats × params × settings, inserts × formats
// × values, and errors, each run through the official @clickhouse/client over HTTP, chconn/compat
// over HTTP and, where supported, chconn/compat over TCP, then deep-compared with the shared
// ignore list. It covers the common types and formats, settings, query parameters, inserts, server
// errors, mid-stream errors and aborts. Other suites cover the rest:
// - Nested and invalid UTF-8: the fixtures (testdata/compat/{nested,strings,header_utf8}),
//   rendered in test/compat/render.test.ts and compared with the server in tcp.test.ts.
// - Partial lines and close() mid-stream: test/compat/result-set.test.ts and query.test.ts.
// - ping() never throwing: lifecycle.test.ts (a dead port, request_timeout, an aborted signal).
// A case left out names the documented difference (in
// docs/compat-differences.md).
import { Readable } from "node:stream";
import {
  type ClickHouseClient as OfficialClient,
  TupleParam as OfficialTupleParam,
} from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ClickHouseClient,
  type ClickHouseClientConfigOptions,
  type Row,
  TupleParam,
} from "../../../src/compat/index.js";
import { PRETTY_JSON_INLINE_ARRAYS, TAGGED_HTTP_EXCEPTION } from "../version-rules.js";
import { compareJson, compat, official, squashJson } from "./harness.js";

type Name = "official" | "http" | "tcp";
type QueryParams = Parameters<ClickHouseClient["query"]>[0];
type InsertParams = Parameters<ClickHouseClient["insert"]>[0];

/** the five formats rendered over TCP. */
const TCP_FORMATS = [
  "JSON",
  "JSONCompact",
  "JSONEachRow",
  "JSONCompactEachRow",
  "JSONObjectEachRow",
] as const;
/** Formats only HTTP passes through; over TCP they are a RangeError. */
const HTTP_FORMATS = [
  "JSONStrings",
  "JSONCompactEachRowWithNamesAndTypes",
  "CSVWithNames",
  "TabSeparatedWithNamesAndTypes",
] as const;

const UUID = "61f0c404-5cb3-11e7-907b-a6006ad3dba0";
const INSTANT = new Date("2024-01-15T10:00:00.000Z");

/**
 * Through the params dimension: each value is formatted by the client
 * and printed by the server (HTTP) or chconn's renderer (TCP).
 */
const QUERIES: { name: string; sql: string; params?: (tuple: typeof TupleParam) => object }[] = [
  {
    name: "scalars",
    sql: `SELECT {i8:Int8} AS i8, {u32:UInt32} AS u32, {i64:Int64} AS i64, {u64:UInt64} AS u64,
      {i128:Int128} AS i128, {u256:UInt256} AS u256, {f32:Float32} AS f32, {f64:Float64} AS f64,
      {dec:Decimal(18, 4)} AS dec, {dec256:Decimal(76, 10)} AS dec256, {b:Bool} AS b,
      {s:String} AS s, {fs:FixedString(4)} AS fs, {u:UUID} AS u, {ip4:IPv4} AS ip4,
      {ip6:IPv6} AS ip6, {d:Date} AS d, {d32:Date32} AS d32, {dt:DateTime} AS dt,
      {dtz:DateTime('Asia/Tehran')} AS dtz, {dt64:DateTime64(6, 'UTC')} AS dt64,
      {e:Enum8('a' = 1, 'b' = -2)} AS e, {n:Nullable(Int64)} AS n`,
    params: () => ({
      i8: -128,
      u32: 4294967295,
      i64: "-9223372036854775808",
      u64: 18446744073709551615n,
      i128: "-170141183460469231731687303715884105728",
      u256: "115792089237316195423570985008687907853269984665640564039457584007913129639935",
      f32: 0.1,
      f64: 1.5e300,
      dec: "-12.3400",
      dec256: "123456789.0123456789",
      b: true,
      s: "q\"'\\\t\n/ \u0001é😀",
      fs: "ab",
      u: UUID,
      ip4: "1.2.3.4",
      ip6: "::ffff:1.2.3.4",
      d: "2024-02-29",
      d32: "1900-01-01",
      dt: INSTANT,
      dtz: INSTANT,
      dt64: "2024-01-15 10:00:00.123456",
      e: "b",
      n: null,
    }),
  },
  {
    name: "containers",
    sql: `SELECT {a:Array(Nullable(String))} AS a, {m:Map(String, Array(UInt8))} AS m,
      {t:Tuple(UInt8, String, Array(Date))} AS t, {aa:Array(Array(Int64))} AS aa,
      {ad:Array(DateTime('UTC'))} AS ad, {af:Array(Float64)} AS af, {f32s:Array(Float32)} AS f32s,
      {mn:Map(Int64, Nullable(UUID))} AS mn, toLowCardinality({lc:String}) AS lc,
      CAST({lcn:Nullable(String)} AS LowCardinality(Nullable(String))) AS lcn,
      CAST((1, 'x', [2.5]) AS Tuple(a Int64, b String, c Array(Decimal(9, 2)))) AS nt,
      [(1, 'p')] AS at, map('k', (toInt64(1), [toUInt128(2)])) AS mt`,
    params: (tuple) => ({
      a: ["x", null, "", "\\'"],
      m: { k: [1, 2], "": [] },
      t: new tuple([255, "tu'ple", ["2024-02-29", "1970-01-01"]]),
      aa: [[1, -2], [], [3]],
      ad: [INSTANT, new Date(0)],
      af: [Number.NaN, -0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e21, 5e-324, 1 / 3],
      f32s: [0.1, 16777217, 3.4e38, -1e-45],
      mn: new Map<bigint, string | null>([
        [-1n, UUID],
        [2n, null],
      ]),
      lc: "low",
      lcn: null,
    }),
  },
  {
    // Totals, extremes (with the extremes setting) and rows_before_limit_at_least.
    name: "totals",
    sql: `SELECT number % 3 AS k, count() AS c, sum(number) AS s, avg(number) AS a,
      toDecimal64(sum(number) / 7, 3) AS d
      FROM numbers(10) GROUP BY k WITH TOTALS ORDER BY k LIMIT {lim:UInt8}`,
    params: () => ({ lim: 2 }),
  },
  {
    name: "nothing",
    sql: "SELECT NULL AS n, [] AS a, map() AS m, {x:Nullable(UInt8)} AS x, [NULL, {y:UInt8}] AS an",
    params: () => ({ x: null, y: 1 }),
  },
  {
    // Keys Object.prototype has: JSON.parse makes them own properties, and so must the values
    // TCP builds from the blocks without the text.
    name: "prototype keys",
    sql: `SELECT map('__proto__', 1, 'hasOwnProperty', 2, 'toString', 3) AS m,
      CAST((1, 'x') AS Tuple(__proto__ UInt8, valueOf String)) AS t, 4 AS __proto__,
      [map('__proto__', toInt64(5))] AS am, {f32:Float32} AS f32, toBFloat16(0.1) AS bf16`,
    params: () => ({ f32: 0.1 }),
  },
  {
    // A value's leading byte order mark is text: the server prints it, and so must TCP.
    name: "byte order marks",
    sql: `SELECT concat(unhex('efbbbf'), 'a') AS s, toFixedString(unhex('efbbbf62'), 4) AS fs,
      map(concat(unhex('efbbbf'), 'k'), concat(unhex('efbbbf'), 'v')) AS m,
      [concat(unhex('efbbbf'), 'x')] AS a, concat(unhex('ff'), unhex('efbbbf'), 'y') AS bad`,
  },
  {
    name: "variant, dynamic, json",
    sql: `SELECT number AS n,
      multiIf(n = 0, NULL, n = 1, toInt64(n)::Variant(Int64, String, Tuple(a Int8, b String)),
        n = 2, 'é"'::Variant(Int64, String, Tuple(a Int8, b String)),
        (1, 'x')::Variant(Int64, String, Tuple(a Int8, b String))) AS v,
      multiIf(n = 0, NULL::Dynamic, n = 1, toUInt64(18446744073709551615)::Dynamic,
        n = 2, [1.5, nan]::Array(Float64)::Dynamic, toDecimal32(2.5, 2)::Dynamic) AS d,
      multiIf(n = 0, '{}', n = 1, '{"a":{"b":[1,2]},"c":18446744073709551615}',
        n = 2, '{"x":[{"y":1},{"z":"w"}],"e":1.25}', '{"p":"q","r":[[1],[]]}')
        ::JSON(a.b Array(Int64), max_dynamic_paths=1) AS j,
      [v, NULL] AS av
      FROM numbers(4)`,
  },
  {
    name: "rows",
    sql: `SELECT number AS n, toString(number) AS s, toDateTime(number * 86400 * 40) AS dt,
      [toInt64(number)] AS ai, if(number % 2 = 0, NULL, number) AS nn FROM numbers(7)`,
  },
];

/** The settings dimension: output settings the TCP renderer reproduces, and others. */
const SETTINGS: { name: string; settings: Record<string, string | number> }[] = [
  { name: "server defaults", settings: {} },
  {
    name: "quoting flipped",
    settings: {
      output_format_json_quote_64bit_integers: 0,
      output_format_json_quote_decimals: 1,
      output_format_json_quote_64bit_floats: 1,
      output_format_json_quote_denormals: 1,
    },
  },
  {
    name: "tuples as arrays, session_timezone",
    settings: { output_format_json_named_tuples_as_objects: 0, session_timezone: "Asia/Kolkata" },
  },
  { name: "max_block_size 2, extremes", settings: { max_block_size: 2, extremes: 1 } },
];

let clients: Record<Name, ClickHouseClient>;

beforeAll(() => {
  clients = {
    official: official() as unknown as ClickHouseClient,
    http: compat("http"),
    tcp: compat("tcp"),
  };
});
afterAll(async () => {
  for (const c of Object.values(clients)) await c.close();
});

const fields = (e: Error & { code?: unknown; type?: unknown }) => ({
  ctor: e.constructor.name,
  message: e.message,
  code: e.code,
  type: e.type,
});

/** What `run` gives: its value, or the error's user-visible fields. */
async function outcome(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return { value: await run() };
  } catch (e) {
    return { error: fields(e as Error) };
  }
}

/** Resolves once `query()` does, closing its ResultSet so it holds no connection. */
async function resolved(p: Promise<{ close(): void }>): Promise<string> {
  (await p).close();
  return "resolved";
}

/**
 * The server measures `elapsed`: never compared. `rows_read` and `bytes_read` are compared on
 * purpose: both transports report the server's own read counters (in the JSON over HTTP, summed
 * from Progress over TCP), deterministic for these queries (stable over repeated runs). A query
 * whose reads vary (a system table, a sampled read) would need them masked too.
 */
const timing = (s: string): string => s.replace(/"elapsed": [^,\n]+/, '"elapsed": <t>');

/** An outcome whose value is JSON text, without the whitespace outside its strings. */
function squashed(o: unknown): unknown {
  const v = (o as { value?: unknown }).value;
  return typeof v === "string" ? { value: squashJson(v) } : o;
}

/** Every row a ResultSet streams, as its text and parsed value. */
async function streamed(rs: { stream(): unknown }): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const batch of rs.stream() as AsyncIterable<Row[]>) {
    for (const r of batch) out.push({ text: r.text, json: r.json() });
  }
  return out;
}

/** The query params for the official client and for compat (each with its own TupleParam). */
function paramsOf(q: (typeof QUERIES)[number]): [object | undefined, object | undefined] {
  return [q.params?.(OfficialTupleParam as unknown as typeof TupleParam), q.params?.(TupleParam)];
}

describe("query(): queries × settings × formats, three ways", () => {
  for (const q of QUERIES) {
    for (const s of SETTINGS) {
      for (const format of TCP_FORMATS) {
        it(`${q.name}, ${s.name}, ${format}: text(), json() and stream()`, async () => {
          const [op, cp] = paramsOf(q);
          const params = (name: Name): QueryParams => ({
            query: q.sql,
            format,
            clickhouse_settings: s.settings,
            ...((name === "official" ? op : cp) === undefined
              ? {}
              : { query_params: (name === "official" ? op : cp) as Record<string, unknown> }),
          });
          const read = async (name: Name, how: "text" | "json" | "stream") => {
            const rs = await clients[name].query(params(name));
            if (how === "text") return timing(await rs.text());
            if (how === "json") return rs.json();
            // Single-document formats are not streamable: the error is compared.
            try {
              return await streamed(rs);
            } finally {
              rs.close();
            }
          };
          for (const how of ["text", "json", "stream"] as const) {
            const want = await outcome(() => read("official", how));
            const streamable = format === "JSONEachRow" || format === "JSONCompactEachRow";
            expect(want).toHaveProperty(how !== "stream" || streamable ? "value" : "error");
            for (const name of ["http", "tcp"] as const) {
              const got = await outcome(() => read(name, how));
              // Version rule PRETTY_JSON_INLINE_ARRAYS: 25.8 spreads every array over lines in
              // pretty JSON and compat prints the 26.8 layout, so the text is compared without
              // the whitespace between tokens.
              if (
                name === "tcp" &&
                how === "text" &&
                format === "JSON" &&
                !PRETTY_JSON_INLINE_ARRAYS
              ) {
                compareJson(squashed(got), squashed(want));
              } else compareJson(got, want);
            }
          }
        });
      }
    }
  }

  for (const format of HTTP_FORMATS) {
    it(`${format}: HTTP equals the official text; TCP throws RangeError naming it`, async () => {
      const q = QUERIES[0] as (typeof QUERIES)[number];
      const [op, cp] = paramsOf(q);
      const text = async (name: Name, p: object | undefined) =>
        (
          await clients[name].query({
            query: q.sql,
            format,
            query_params: p as Record<string, unknown>,
          })
        ).text();
      expect(timing(await text("http", cp))).toBe(timing(await text("official", op)));
      const e = await outcome(() => text("tcp", cp));
      expect(e).toMatchObject({ error: { ctor: "RangeError" } });
      expect(JSON.stringify(e)).toContain(format);
    });
  }
});

const TABLE = `id UInt32, i64 Int64, u128 UInt128, dec Decimal(18, 4), f Float64, s String,
  dt DateTime('UTC'), dt64 DateTime64(3, 'UTC'), d Date, n Nullable(Int32), a Array(String),
  m Map(String, UInt8), t Tuple(a UInt8, b String), lc LowCardinality(String),
  e Enum8('x' = 1, 'y' = 2), u UUID, ip IPv6, b Bool`;

const ROWS = [
  {
    id: 1,
    i64: "-9223372036854775808",
    u128: "340282366920938463463374607431768211455",
    dec: 12.3456,
    f: 0.1,
    s: "q\"'\\\t\n/é😀",
    dt: "2024-01-15 10:00:00",
    dt64: "2024-01-15 10:00:00.123",
    d: "2024-02-29",
    n: null,
    a: ["x", ""],
    m: { k: 1 },
    t: { a: 1, b: "z" },
    lc: "lc",
    e: "y",
    u: UUID,
    ip: "::ffff:1.2.3.4",
    b: true,
  },
  {
    id: 2,
    i64: 5,
    u128: "0",
    dec: "-0.5",
    f: -1e300,
    s: "",
    dt: 1705312800,
    dt64: "2024-01-15 10:00:00.5",
    d: "1970-01-01",
    n: -7,
    a: [],
    m: {},
    t: { a: 0, b: "" },
    lc: "",
    e: "x",
    u: "00000000-0000-0000-0000-000000000000",
    ip: "::",
    b: false,
  },
];
const COMPACT = ROWS.map((r) => Object.values(r));
const CSV =
  '3,7,1,0.5,2.5,"c,s",2024-01-15 10:00:00,2024-01-15 10:00:00.001,2024-01-01,\\N,"[\'q\']","{\'k\':2}","(3,\'w\')",l,x,61f0c404-5cb3-11e7-907b-a6006ad3dba0,::1,true\n';

/**
 * Each insert runs through the three clients into twin tables; the results'
 * stable parts and the tables' contents (read back by the official client) must be equal.
 * `httpOnly`: a `Readable`, which TCP refuses with RangeError.
 */
const INSERTS: { name: string; args: () => Omit<InsertParams, "table">; httpOnly?: true }[] = [
  { name: "JSONEachRow objects", args: () => ({ values: ROWS, format: "JSONEachRow" }) },
  { name: "JSONCompactEachRow (the default) arrays", args: () => ({ values: COMPACT }) },
  { name: "JSON {meta, data}", args: () => ({ values: { meta: [], data: ROWS }, format: "JSON" }) },
  {
    name: "JSONObjectEachRow",
    args: () => ({ values: { a: ROWS[0], b: ROWS[1] }, format: "JSONObjectEachRow" }),
  },
  {
    name: "JSONCompactEachRowWithNames",
    args: () => ({
      values: [Object.keys(ROWS[0] as object), ...COMPACT],
      format: "JSONCompactEachRowWithNames",
    }),
  },
  {
    name: "columns",
    args: () => ({
      values: ROWS.map((r) => ({ id: r.id, s: r.s })),
      format: "JSONEachRow",
      columns: ["id", "s"],
    }),
  },
  {
    name: "except",
    args: () => ({
      values: COMPACT.map((r) => r.slice(0, -1)),
      columns: { except: ["b"] },
    }),
  },
  {
    name: "Date objects (JSON.stringify gives ISO strings)",
    args: () => ({
      values: [{ id: 9, dt: INSTANT, dt64: INSTANT, d: INSTANT }],
      format: "JSONEachRow",
      columns: ["id", "dt", "dt64", "d"],
    }),
  },
  {
    name: "a key the table lacks: the server default for unknown fields",
    args: () => ({ values: [{ id: 4, nope: 1 }], format: "JSONEachRow" }),
  },
  {
    name: "settings and query_params",
    args: () => ({
      values: [[5, "{p}"]],
      columns: ["id", "s"],
      clickhouse_settings: { insert_deduplicate: 0, async_insert: 0 },
      query_params: { p: 1 },
    }),
  },
  {
    name: "objects in the default compact format: the same server error",
    args: () => ({ values: ROWS }),
  },
  { name: "an empty array: not executed", args: () => ({ values: [] }) },
  {
    name: "a CSV byte stream",
    args: () => ({
      values: Readable.from([Buffer.from(CSV)], { objectMode: false }),
      format: "CSV",
    }),
    httpOnly: true,
  },
  {
    name: "an objectMode stream",
    args: () => ({ values: Readable.from(ROWS), format: "JSONEachRow" }),
    httpOnly: true,
  },
];

describe("insert(): formats × values, three ways (table contents compared)", () => {
  let admin: OfficialClient;
  let n = 0;
  beforeAll(() => {
    admin = official();
  });
  afterAll(async () => {
    await admin.close();
  });

  async function table(): Promise<string> {
    const name = `compat_diff_${process.pid}_${n++}`;
    await admin.command({
      query: `CREATE TABLE ${name} (${TABLE}) ENGINE MergeTree ORDER BY id`,
    });
    return name;
  }

  async function contents(name: string): Promise<unknown> {
    const rs = await admin.query({ query: `SELECT * FROM ${name} ORDER BY ALL`, format: "JSON" });
    return ((await rs.json()) as { data: unknown }).data;
  }

  for (const c of INSERTS) {
    it(c.name, async () => {
      const done: Record<string, unknown> = {};
      for (const name of ["official", "http", "tcp"] as const) {
        const t = await table();
        const r = await outcome(async () => {
          const res = await clients[name].insert({ table: t, ...c.args() } as InsertParams);
          return { executed: res.executed, query_id: typeof res.query_id };
        });
        done[name] = { result: r, contents: await contents(t) };
      }
      const want = done.official;
      compareJson(done.http, want);
      if (c.httpOnly) {
        expect(done.tcp).toMatchObject({
          result: {
            error: { ctor: "RangeError", message: "streamed inserts need the HTTP transport" },
          },
          contents: [],
        });
      } else {
        compareJson(done.tcp, want);
      }
    });
  }
});

/**
 * Errors and the ResultSet contract. `tcp: false` names the documented
 * difference that leaves TCP out.
 */
const ERRORS: {
  name: string;
  run: (c: ClickHouseClient) => Promise<unknown>;
  /** Run on new clients with this config instead of the shared ones. */
  config?: ClickHouseClientConfigOptions;
  tcp?: false;
  /** The server fails while the HTTP body streams (version rule TAGGED_HTTP_EXCEPTION). */
  midBody?: true;
}[] = [
  {
    name: "unknown table",
    run: async (c) => (await c.query({ query: "SELECT * FROM no_such_table_x" })).json(),
  },
  {
    name: "syntax error",
    run: async (c) => (await c.query({ query: "SELEC 1", format: "JSONEachRow" })).json(),
  },
  {
    name: "unknown setting",
    run: async (c) =>
      (await c.query({ query: "SELECT 1", clickhouse_settings: { no_such_setting_x: 1 } })).json(),
  },
  {
    name: "a setting value the server cannot parse",
    run: async (c) =>
      (await c.query({ query: "SELECT 1", clickhouse_settings: { max_threads: "abc" } })).json(),
  },
  {
    // The server's message ends in a space, which the TCP error keeps too.
    name: "a query parameter of the wrong type",
    run: async (c) =>
      (await c.query({ query: "SELECT {x:UInt8}", query_params: { x: "abc" } })).json(),
  },
  {
    name: "a missing query parameter",
    run: async (c) => (await c.query({ query: "SELECT {x:UInt8}" })).json(),
  },
  {
    name: "mid-stream throwIf, JSONEachRow json()",
    run: async (c) =>
      (
        await c.query({
          query: "SELECT throwIf(number = 3, 'boom') AS x FROM numbers(10)",
          format: "JSONEachRow",
          clickhouse_settings: { max_block_size: 1 },
        })
      ).json(),
    midBody: true,
  },
  {
    // Rows before the error differ by chunking: "A mid-stream server exception" (stream() emits
    // every complete row before it), so only the error is compared.
    name: "mid-stream throwIf, stream()",
    run: async (c) => {
      const rs = await c.query({
        query: "SELECT throwIf(number = 3, 'boom') AS x FROM numbers(10)",
        format: "JSONCompactEachRow",
        clickhouse_settings: { max_block_size: 1 },
      });
      await streamed(rs);
    },
    midBody: true,
  },
  {
    name: "command() of a failing statement",
    run: (c) => c.command({ query: "DROP TABLE no_such_table_x" }),
  },
  {
    name: "insert() into a missing table",
    run: (c) => c.insert({ table: "no_such_table_x", values: [[1]] }),
  },
  {
    name: "exec() of a failing statement",
    run: (c) => c.exec({ query: "DROP TABLE no_such_table_x" }),
  },
  {
    name: "text() then json(): consumed once",
    run: async (c) => {
      const rs = await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" });
      await rs.text();
      return rs.json();
    },
  },
  {
    name: "stream() of a single-document format",
    run: async (c) => {
      const rs = await c.query({ query: "SELECT 1 AS x", format: "JSON" });
      try {
        return rs.stream();
      } finally {
        rs.close();
      }
    },
  },
  {
    name: "query() aborted while the server works on the first rows",
    run: (c) =>
      resolved(c.query({ query: "SELECT sleep(3)", abort_signal: AbortSignal.timeout(200) })),
  },
  {
    name: "query() of a statement that fails in its first block",
    run: (c) => resolved(c.query({ query: "SELECT throwIf(number = 0, 'first') FROM numbers(3)" })),
  },
  {
    // TCP: Progress packets keep the connection active, so it does not time out
    // ("request_timeout", over TCP).
    name: "request_timeout while the server runs the statement",
    config: { request_timeout: 500 },
    run: (c) => resolved(c.query({ query: "SELECT sleep(2)" })),
    tcp: false,
  },
];

describe("errors and the ResultSet contract, three ways", () => {
  for (const c of ERRORS) {
    it(c.name, async () => {
      const own = c.config && {
        official: official(c.config as never) as unknown as ClickHouseClient,
        http: compat("http", c.config),
        tcp: compat("tcp", c.config),
      };
      const use = own ?? clients;
      try {
        if (c.midBody && !TAGGED_HTTP_EXCEPTION) {
          // Version rule TAGGED_HTTP_EXCEPTION: on 25.8 an HTTP run ends either way, a 500 (the
          // ClickHouseError TCP gets) when the server still held the reply, or the exception
          // written into the 200 body, which both clients return as data (json(): a last
          // `{"exception": …}` row). Which one varies from run to run, so each run is checked.
          const tcpOutcome = await outcome(() => c.run(use.tcp));
          expect(tcpOutcome).toMatchObject({ error: { ctor: "ClickHouseError", code: "395" } });
          for (const name of ["official", "http"] as const) {
            const got = (await outcome(() => c.run(use[name]))) as { value?: unknown };
            if (!("value" in got)) compareJson(got, tcpOutcome);
            else if (Array.isArray(got.value)) {
              expect((got.value.at(-1) as { exception?: string }).exception).toMatch(
                /^Code: 395\./,
              );
            } else expect(got.value).toBeUndefined();
          }
          return;
        }
        const want = await outcome(() => c.run(use.official));
        expect(want).toHaveProperty("error");
        compareJson(await outcome(() => c.run(use.http)), want);
        if (c.tcp !== false) {
          compareJson(await outcome(() => c.run(use.tcp)), want);
        }
      } finally {
        if (own) for (const x of Object.values(own)) await x.close();
      }
    });
  }
});
