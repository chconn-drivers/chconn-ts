import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import { Readable } from "node:stream";
import type { ClickHouseClient as OfficialClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type ClickHouseClient, ClickHouseError, type Row } from "../../../src/compat/index.js";
import { JSON_FORMATS } from "../../../src/compat/render/formats.js";
import {
  DATES_OUTSIDE_1900_2299_PRINTED,
  DATETIME64_BEFORE_1900_PRINTED,
  PRETTY_JSON_INLINE_ARRAYS,
  SUBNORMAL_FLOAT_LITERAL,
  TAGGED_HTTP_EXCEPTION,
} from "../version-rules.js";
import { compareJson, compat, official, squashJson } from "./harness.js";

// the fixtures' queries (testdata/compat/*/case.json), run against the test server.
const root = new URL("../../../testdata/compat/", import.meta.url);
const cases = readdirSync(root)
  .sort()
  .map(
    (dir) =>
      JSON.parse(readFileSync(new URL(`${dir}/case.json`, root), "utf8")) as {
        name: string;
        sql: string;
        /** Statements that create what `sql` reads (a table). */
        setup?: string[];
        /** Statements that drop what `setup` created. */
        teardown?: string[];
        settings: Record<string, string | number>;
        blocks: number;
      },
  );

let admin: OfficialClient;
let n = 0;
/** The test server's settings named in caseSettings, with their default values. */
let serverSettings = new Map<string, string>();

beforeAll(async () => {
  admin = official({ keep_alive: { enabled: false } });
  for (const tc of cases) for (const query of tc.setup ?? []) await admin.command({ query });
  const rs = await admin.query({
    query: `SELECT name, value FROM system.settings WHERE name IN
      ('enable_nullable_tuple_type', 'allow_experimental_nullable_tuple_type', 'enable_time_time64_type')`,
    format: "JSONEachRow",
  });
  serverSettings = new Map(
    ((await rs.json()) as { name: string; value: string }[]).map((r) => [r.name, r.value]),
  );
});

/**
 * A fixture case's settings on the test server (the fixtures were captured on 26.8), or
 * `undefined` when the server refuses the case's query. Version rules, by the setting the server has:
 * - Nullable tuples need `enable_nullable_tuple_type` (26.8) or
 *   `allow_experimental_nullable_tuple_type` (26.3); 25.8 has neither and refuses the type.
 * - `Time`/`Time64` are off by default on 25.8 (`enable_time_time64_type` = 0).
 * - SUBNORMAL_FLOAT_LITERAL: 25.8 cannot parse the `floats` query's `5e-324`.
 */
function caseSettings(tc: (typeof cases)[number]): Record<string, string | number> | undefined {
  const settings = { ...tc.settings };
  if (
    "enable_nullable_tuple_type" in settings &&
    !serverSettings.has("enable_nullable_tuple_type")
  ) {
    const value = settings.enable_nullable_tuple_type as string | number;
    delete settings.enable_nullable_tuple_type;
    if (!serverSettings.has("allow_experimental_nullable_tuple_type")) return undefined;
    settings.allow_experimental_nullable_tuple_type = value;
  }
  if (tc.name === "time" && serverSettings.get("enable_time_time64_type") === "0") {
    settings.enable_time_time64_type = 1;
  }
  if (tc.name === "floats" && !SUBNORMAL_FLOAT_LITERAL) return undefined;
  return settings;
}

/**
 * The official client's result as chconn renders it. Version rule DATETIME64_BEFORE_1900_PRINTED:
 * the `datetime` case's -2208988800.75 s (1899-12-31 23:59:59.25 UTC) prints as
 * 1900-01-01 00:00:00.25 on 25.8 and 26.3; chconn prints its value, as 26.8 does.
 */
function asRendered<T>(tc: (typeof cases)[number], value: T): T {
  if (tc.name !== "datetime" || DATETIME64_BEFORE_1900_PRINTED) return value;
  const fix = (s: string) => s.replaceAll("1900-01-01 00:00:00.25", "1899-12-31 23:59:59.25");
  return typeof value === "string" ? (fix(value) as T) : JSON.parse(fix(JSON.stringify(value)));
}

afterAll(async () => {
  for (const tc of cases) for (const query of tc.teardown ?? []) await admin.command({ query });
  await admin.close();
});

async function caught(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
}

const fields = (e: Error & { code?: unknown; type?: unknown }) => ({
  ctor: e.constructor.name,
  message: e.message,
  code: e.code,
  type: e.type,
});

/** The server measures `elapsed`: never compared. */
const timing = (s: string): string => s.replace(/"elapsed": [^,\n]+/, '"elapsed": <t>');

async function rows(rs: { stream(): unknown }): Promise<{ batches: number; rows: unknown[] }> {
  let batches = 0;
  const out: unknown[] = [];
  for await (const batch of rs.stream() as AsyncIterable<Row[]>) {
    batches++;
    for (const r of batch) out.push(r.json());
  }
  return { batches, rows: out };
}

describe("compat query() over TCP equals the official client over HTTP", () => {
  let o: OfficialClient;
  let c: ClickHouseClient;
  beforeAll(async () => {
    o = official();
    c = compat("tcp");
  });
  afterAll(async () => {
    await o.close();
    await c.close();
  });

  it("prints dates outside 1900 to 2299, clamped to the years 0000 to 9999", async () => {
    // Raw values, as the server's date functions saturate. Tokyo has a local mean time before 1887.
    const secs =
      "[-62167219201, -62167219200, -60589296000, -3000000000, 10413792000, 253402300799, 253402300800]";
    const query = `SELECT number AS n, ${secs}[n + 1] AS s,
        reinterpret(toInt64(s * 1000 + 250), 'DateTime64(3, \\'UTC\\')') AS utc,
        reinterpret(toInt64(s * 1000 + 250), 'DateTime64(3, \\'Asia/Tokyo\\')') AS tokyo,
        reinterpret(toInt64(s * 1000 + 250), 'DateTime64(3, \\'Fixed/UTC-05:30:15\\')') AS fixed,
        toDate32('1970-01-01') + toInt32([-800000, -719528, -40000, 120530, 2932896, 2932897, 10000000][n + 1]) AS d
      FROM numbers(7)`;
    const params = { query, format: "JSONEachRow" } as const;
    const got = await (await c.query(params)).text();
    const server = await (await o.query(params)).text();
    if (DATES_OUTSIDE_1900_2299_PRINTED) expect(got).toBe(server);
    else {
      expect(got).toContain('"tokyo":"0050-01-01 09:18:59.250"');
      expect(server).not.toContain('"0050-');
    }
  });

  for (const tc of cases) {
    for (const format of JSON_FORMATS) {
      it(`${tc.name} ${format}: text(), json() and stream()`, async () => {
        const settings = caseSettings(tc);
        if (settings === undefined) {
          // A version rule in caseSettings: the server refuses the query, to both clients alike
          // (sent without the Nullable tuple setting, which the server does not know).
          const { enable_nullable_tuple_type: _, ...clickhouse_settings } = tc.settings;
          const params = { query: tc.sql, format, clickhouse_settings };
          const got = await caught(c.query(params));
          expect(got).toBeInstanceOf(ClickHouseError);
          expect(fields(got)).toEqual(fields(await caught(o.query(params))));
          return;
        }
        const params = { query: tc.sql, format, clickhouse_settings: settings };
        const want = asRendered(tc, await (await o.query(params)).text());
        const got = await (await c.query(params)).text();
        // Version rule PRETTY_JSON_INLINE_ARRAYS: 25.8 lays out pretty JSON arrays differently.
        const layout = format === "JSON" && !PRETTY_JSON_INLINE_ARRAYS ? squashJson : String;
        expect(layout(timing(got))).toBe(layout(timing(want)));
        compareJson(
          await (await c.query(params)).json(),
          asRendered(tc, await (await o.query(params)).json()),
        );
        if (format === "JSONEachRow" || format === "JSONCompactEachRow") {
          const g = await rows(await c.query(params));
          const w = await rows(await o.query(params));
          compareJson(g.rows, asRendered(tc, w.rows));
          // One Row[] batch per Native block.
          expect(g.batches).toBe(tc.blocks);
        }
      });
    }
  }

  it("stream() rows read as the official rows; text is not an own property (README)", async () => {
    const use = async (client: { query: ClickHouseClient["query"] }) => {
      const rs = await client.query({ query: "SELECT [1] AS a", format: "JSONEachRow" });
      const out: unknown[] = [];
      for await (const batch of rs.stream() as AsyncIterable<Row[]>) {
        for (const row of batch) {
          const first = row.json() as { a: number[] };
          first.a.push(2);
          const { json } = row;
          const before = row.text;
          row.text = "changed";
          out.push({ before, after: row.text, again: json(), first, name: json.name });
        }
      }
      return out;
    };
    compareJson(await use(c), await use(o as unknown as ClickHouseClient));
    const rs = await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" });
    for await (const batch of rs.stream() as AsyncIterable<Row[]>) {
      const row = batch[0] as Row;
      expect(Object.keys(row)).toEqual(["json"]);
      expect(JSON.stringify(row)).toBe("{}");
      expect(row.text).toBe('{"x":1}');
    }
  });

  it("parses with the client's json.parse", async () => {
    const seen: string[] = [];
    await using cc = compat("tcp", {
      json: {
        parse: <T>(text: string) => {
          seen.push(text);
          return JSON.parse(text) as T;
        },
        stringify: JSON.stringify,
      },
    });
    const rs = await cc.query({ query: "SELECT 1 AS x", format: "JSONCompact" });
    expect((await rs.json<unknown>()) as unknown).toMatchObject({ data: [[1]] });
    expect(seen).toHaveLength(1);
    expect(rs.response_headers).toEqual({});
  });

  it("a format other than the five JSON formats throws RangeError naming it", async () => {
    const e = await caught(c.query({ query: "SELECT 1", format: "CSV" }));
    expect(e).toBeInstanceOf(RangeError);
    expect(e.message).toContain("CSV");
  });

  it("an output setting the renderer cannot reproduce throws RangeError naming it", async () => {
    for (const [name, value] of [
      ["date_time_output_format", "iso"],
      ["output_format_json_escape_forward_slashes", 0],
    ] as const) {
      const e = await caught(
        c.query({ query: "SELECT 1", format: "JSON", clickhouse_settings: { [name]: value } }),
      );
      expect(e).toBeInstanceOf(RangeError);
      expect(e.message).toContain(name);
    }
    await using cc = compat("tcp", { clickhouse_settings: { date_time_output_format: "iso" } });
    expect(await caught(cc.query({ query: "SELECT 1", format: "JSONEachRow" }))).toBeInstanceOf(
      RangeError,
    );
  });

  it("a per-query output setting the renderer reproduces renders as the server does", async () => {
    for (const value of [1, 0] as const) {
      const params = {
        query: "SELECT toUInt64(18446744073709551615) AS u, toInt128(-5) AS i",
        format: "JSONEachRow" as const,
        clickhouse_settings: { output_format_json_quote_64bit_integers: value },
      };
      expect(await (await c.query(params)).text()).toBe(await (await o.query(params)).text());
    }
  });

  it("a session SET of an output setting is followed, or refused", async () => {
    const session_id = randomUUID();
    await using cc = compat("tcp", { session_id });
    await cc.command({ query: "SET output_format_json_quote_64bit_integers = 1" });
    const rs = await cc.query({ query: "SELECT toUInt64(7) AS u", format: "JSONEachRow" });
    expect(await rs.text()).toBe('{"u":"7"}\n');
    await cc.command({ query: "SET date_time_output_format = 'iso'" });
    const e = await caught(cc.query({ query: "SELECT now() AS t", format: "JSONEachRow" }));
    expect(e).toBeInstanceOf(RangeError);
    expect(e.message).toContain("date_time_output_format");
  });

  it("session_timezone in clickhouse_settings renders as the server does", async () => {
    const params = {
      query: "SELECT toDateTime(1700000000) AS t, now() > 0 AS ok",
      format: "JSONEachRow" as const,
      clickhouse_settings: { session_timezone: "Asia/Tokyo" },
    };
    expect(await (await c.query(params)).text()).toBe(await (await o.query(params)).text());
  });

  it("query_params are formatted as the official client formats them", async () => {
    const params = {
      query:
        "SELECT {s:String} AS s, {a:Array(String)} AS a, {d:DateTime64(3, 'UTC')} AS d, {m:Map(String, Int32)} AS m",
      format: "JSON" as const,
      query_params: {
        s: "tab\there 'q' \\ back\nnl",
        a: ["x'y", "z\\w"],
        d: new Date(Date.UTC(2024, 0, 2, 3, 4, 5, 678)),
        m: { k: 1 },
      },
    };
    compareJson(await (await c.query(params)).json(), await (await o.query(params)).json());
  });

  it("a mid-stream throwIf gives the same ClickHouseError", async () => {
    const params = {
      query:
        "SELECT number, throwIf(number = 30000, 'mid stream') AS t FROM system.numbers LIMIT 40000",
      format: "JSONEachRow" as const,
      clickhouse_settings: { max_block_size: "1000" },
    };
    const run = async (cl: ClickHouseClient | OfficialClient) => {
      const rs = await (cl as ClickHouseClient).query(params);
      let count = 0;
      try {
        for await (const batch of rs.stream() as AsyncIterable<Row[]>) count += batch.length;
      } catch (e) {
        return { count, err: e as Error };
      }
      throw new Error("expected the stream to fail");
    };
    const got = await run(c);
    expect(got.err).toBeInstanceOf(ClickHouseError);
    const pick = (e: Error) => ({
      code: (e as ClickHouseError).code,
      type: (e as ClickHouseError).type,
    });
    // Version rule TAGGED_HTTP_EXCEPTION: on 25.8 the official client's stream ends with a
    // `{"exception": …}` row instead of an error, so the server's code is compared.
    expect(pick(got.err)).toEqual(
      TAGGED_HTTP_EXCEPTION
        ? pick((await run(o)).err)
        : { code: "395", type: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO" },
    );
    expect(got.count).toBeGreaterThan(0);
    // The connection is usable again.
    expect(await (await c.query({ query: "SELECT 2 AS x", format: "JSONEachRow" })).json()).toEqual(
      [{ x: 2 }],
    );
  });
});

async function table(): Promise<string> {
  const name = `compat_tcp_${process.pid}_${n++}`;
  await admin.command({
    query: `CREATE TABLE ${name} (id UInt32, s String, d Nullable(Float64)) ENGINE MergeTree ORDER BY id`,
  });
  return name;
}

async function contents(name: string): Promise<unknown> {
  const rs = await admin.query({
    query: `SELECT * FROM ${name} ORDER BY ALL`,
    format: "JSONEachRow",
  });
  return rs.json();
}

describe("compat insert() over TCP", () => {
  const SUMMARY_KEYS = [
    "read_rows",
    "read_bytes",
    "written_rows",
    "written_bytes",
    "total_rows_to_read",
    "result_rows",
    "result_bytes",
    "elapsed_ns",
  ];

  for (const [format, values] of [
    // An unknown key: the server default (skip it), as with the official client.
    [
      "JSONEachRow",
      [
        { id: 1, s: "a", d: null, extra: "x" },
        { id: 2, s: "ü\n'", d: 1.5 },
      ],
    ],
    [
      undefined,
      [
        [1, "a", null],
        [2, "ü\n'", 1.5],
      ],
    ],
  ] as ["JSONEachRow" | undefined, unknown[]][]) {
    it(`${format ?? "JSONCompactEachRow (the default)"} from an array`, async () => {
      await using o = official();
      await using c = compat("tcp");
      const [to, tc] = [await table(), await table()];
      const want = await o.insert({ table: to, values, ...(format ? { format } : {}) } as never);
      const got = await c.insert({ table: tc, values, ...(format ? { format } : {}) });
      compareJson(await contents(tc), await contents(to));
      expect(await contents(tc)).toHaveLength(2);
      expect(Object.keys(got)).toEqual(Object.keys(want).filter((k) => k !== "http_status_code"));
      expect(got.response_headers).toEqual({});
      expect(got.executed).toBe(true);
      expect(got.query_id).toBeTypeOf("string");
      expect(Object.keys(got.summary ?? {})).toEqual(SUMMARY_KEYS);
      expect(got.summary?.written_rows).toBe("2");
    });
  }

  it("rows over many chunks, with non-ASCII text; the connection stays usable", async () => {
    await using o = official();
    await using c = compat("tcp", { max_open_connections: 1 });
    const [to, tc] = [await table(), await table()];
    const odd = ["é漢😀", "plain", "", "ü\n'"];
    const values: unknown[] = Array.from({ length: 20_000 }, (_, i) => [i, odd[i % 4], i / 4]);
    values.push([20_000, "😀".repeat(100_000), null]); // longer than a chunk
    await o.insert({ table: to, values });
    const got = await c.insert({ table: tc, values });
    expect(got.summary?.written_rows).toBe("20001");
    const hash = async (t: string) => {
      const query = `SELECT count() n, sum(cityHash64(*)) h, max(length(s)) l FROM ${t}`;
      return (await c.query({ query, format: "JSONEachRow" })).json();
    };
    expect(await hash(tc)).toEqual(await hash(to));
  });

  it("a stringify error rejects before anything is sent", async () => {
    await using c = compat("tcp");
    const tc = await table();
    await expect(c.insert({ table: tc, values: [[1, "a", null], [2n]] })).rejects.toThrow(
      TypeError,
    );
    expect(await contents(tc)).toEqual([]);
  });

  it("a stream throws RangeError", async () => {
    await using c = compat("tcp");
    const tc = await table();
    const e = await caught(
      c.insert({ table: tc, values: Readable.from([{ id: 1 }]), format: "JSONEachRow" }),
    );
    expect(e).toBeInstanceOf(RangeError);
    expect(e.message).toBe("streamed inserts need the HTTP transport");
  });

  it("a server error is the compat ClickHouseError", async () => {
    await using c = compat("tcp");
    await using o = official();
    const params = { table: `missing_${process.pid}`, values: [[1]] };
    const got = await caught(c.insert(params));
    expect(got).toBeInstanceOf(ClickHouseError);
    expect(fields(got)).toEqual(fields(await caught(o.insert(params))));
  });
});

describe("compat command(), exec() and ping() over TCP", () => {
  it("command() runs DDL and returns the official keys", async () => {
    await using c = compat("tcp");
    await using o = official();
    const name = `compat_tcp_cmd_${process.pid}_${n++}`;
    const got = await c.command({ query: `CREATE TABLE ${name} (x UInt8) ENGINE Memory` });
    const want = await o.command({ query: "SELECT number FROM numbers(10)" });
    expect(Object.keys(got)).toEqual(Object.keys(want));
    expect(got.response_headers).toEqual({});
    expect(await contents(name).catch(() => "missing")).toEqual([]);
  });

  it("command() errors as the official client", async () => {
    await using c = compat("tcp");
    await using o = official();
    const params = { query: `SELECT * FROM missing_${process.pid}` };
    const got = await caught(c.command(params));
    expect(got).toBeInstanceOf(ClickHouseError);
    expect(fields(got)).toEqual(fields(await caught(o.command(params))));
  });

  it("command() with ignore_error_response resolves on a server error", async () => {
    await using c = compat("tcp");
    const r = await c.command({
      query: `SELECT * FROM missing_${process.pid}`,
      ignore_error_response: true,
    });
    expect(r.query_id).toBeTypeOf("string");
  });

  it("exec() of a statement with no result: an empty stream", async () => {
    await using c = compat("tcp");
    await using o = official();
    const name = `compat_tcp_exec_${process.pid}_${n++}`;
    const got = await c.exec({ query: `CREATE TABLE ${name} (x UInt8) ENGINE Memory` });
    const want = await o.exec({ query: "SELECT 1" });
    want.stream.destroy();
    expect(Object.keys(got)).toEqual(Object.keys(want).filter((k) => k !== "http_status_code"));
    const chunks: unknown[] = [];
    for await (const chunk of got.stream) chunks.push(chunk);
    expect(chunks).toEqual([]);
    const ins = await c.exec({ query: `INSERT INTO ${name} VALUES (7)` });
    ins.stream.resume();
    expect(await contents(name)).toEqual([{ x: 7 }]);
  });

  it("exec() of a statement with result data throws RangeError; the connection stays usable", async () => {
    await using c = compat("tcp", { max_open_connections: 1 });
    const e = await caught(c.exec({ query: "SELECT number FROM system.numbers" }));
    expect(e).toBeInstanceOf(RangeError);
    expect(e.message).toBe("exec() result data needs the HTTP transport");
    expect((await c.command({ query: "SELECT 1" })).query_id).toBeTypeOf("string");
  });

  it("exec() with values throws RangeError", async () => {
    await using c = compat("tcp");
    const e = await caught(
      c.exec({ query: "INSERT INTO t FORMAT CSV", values: Readable.from(["1\n"]) }),
    );
    expect(e).toBeInstanceOf(RangeError);
  });

  it("a session with fixed clickhouse_settings keeps its temporary table after a syntax error", async () => {
    const session_id = randomUUID();
    await using c = compat("tcp", { session_id, clickhouse_settings: { max_threads: 2 } });
    await c.command({ query: "CREATE TEMPORARY TABLE tmp_typo (x UInt8)" });
    const e = await caught(c.command({ query: "SELEC 1" }));
    expect(e).toBeInstanceOf(ClickHouseError);
    expect((e as ClickHouseError).code).toBe("62");
    await c.command({ query: "INSERT INTO tmp_typo VALUES (1)" });
    const rs = await c.query({ query: "SELECT x FROM tmp_typo", format: "JSONEachRow" });
    expect(await rs.json()).toEqual([{ x: 1 }]);
  });

  it("a session's statement after a READONLY error runs", async () => {
    // 25.8 and 26.2 close the connection after the readonly check fails (probed).
    const session_id = randomUUID();
    await using c = compat("tcp", { session_id, clickhouse_settings: { max_threads: 7 } });
    await c.command({ query: "SELECT 1" });
    await c.command({ query: "SET readonly = 1" });
    const e = await caught(c.command({ query: "SELECT 1" }));
    expect((e as ClickHouseError).code).toBe("164");
    const rs = await c.query({ query: "SELECT 7 AS x", format: "JSONEachRow" });
    expect(await rs.json()).toEqual([{ x: 7 }]);
  });

  it("session_id keeps a temporary table", async () => {
    const session_id = randomUUID();
    await using c = compat("tcp", { session_id });
    await c.command({ query: "CREATE TEMPORARY TABLE tmp_tcp (x UInt8)" });
    await c.insert({ table: "tmp_tcp", values: [[1], [2]] });
    const rs = await c.query({ query: "SELECT x FROM tmp_tcp ORDER BY x", format: "JSONEachRow" });
    expect(await rs.json()).toEqual([{ x: 1 }, { x: 2 }]);
    // Without the session the table does not exist.
    const e = await caught(
      c.query({ query: "SELECT x FROM tmp_tcp", format: "JSONEachRow", session_id: "" }),
    );
    expect((e as ClickHouseError).type).toBe("UNKNOWN_TABLE");
    // Another session, another connection.
    const other = await caught(
      c.command({ query: "SELECT x FROM tmp_tcp", session_id: randomUUID() }),
    );
    expect((other as ClickHouseError).type).toBe("UNKNOWN_TABLE");
  });

  it("role and http_headers throw RangeError (they need HTTP)", async () => {
    expect(() => compat("tcp", { role: "r" })).toThrow(RangeError);
    expect(() => compat("tcp", { http_headers: { "X-A": "1" } })).toThrow(RangeError);
    // No-op values are accepted.
    await using c = compat("tcp", { role: [], http_headers: { Authorization: "x" } });
    expect(await caught(c.query({ query: "SELECT 1", role: "r" }))).toBeInstanceOf(RangeError);
    expect(
      await caught(c.command({ query: "SELECT 1", http_headers: { "X-A": "1" } })),
    ).toBeInstanceOf(RangeError);
  });
});

describe("request_timeout over TCP", () => {
  it("a server that never answers the handshake: Timeout error. at about request_timeout", async () => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((s) => sockets.push(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as net.AddressInfo).port;
      await using c = compat("tcp", {
        url: `clickhouse://127.0.0.1:${port}`,
        request_timeout: 300,
      });
      const started = Date.now();
      const r = await c.ping();
      expect(r.success === false && r.error.message).toBe("Timeout error.");
      expect(Date.now() - started).toBeLessThan(3000);
      const e = await caught(c.command({ query: "SELECT 1" }));
      expect(e.message).toBe("Timeout error.");
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    }
  });

  it("a statement whose server stops answering: Timeout error. at about request_timeout", async () => {
    // A proxy that stops forwarding the server's bytes once `stall` is set.
    const upstream = new URL(inject("chUrl"));
    let stall = false;
    const sockets: net.Socket[] = [];
    const proxy = net.createServer((client) => {
      const server = net.connect(Number(upstream.port), upstream.hostname);
      sockets.push(client, server);
      client.on("data", (d) => server.write(d));
      server.on("data", (d) => {
        if (!stall) client.write(d);
      });
      client.on("error", () => server.destroy());
      server.on("error", () => client.destroy());
      client.on("close", () => server.destroy());
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    try {
      const url = new URL(upstream);
      url.host = `127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
      await using c = compat("tcp", { url: url.toString(), request_timeout: 500 });
      expect((await c.command({ query: "SELECT 1" })).query_id).toBeTypeOf("string");
      stall = true;
      const started = Date.now();
      const e = await caught(c.command({ query: "SELECT 1" }));
      expect(e.message).toBe("Timeout error.");
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => proxy.close(r));
    }
  });

  it("a long statement does not time out: Progress packets keep the connection active", async () => {
    await using c = compat("tcp", { request_timeout: 500 });
    expect((await c.command({ query: "SELECT sleep(1.5)" })).query_id).toBeTypeOf("string");
  });
});

/** Records every TCP socket this process connects until `stop()`. */
function trackSockets(): { opened: net.Socket[]; stop(): void } {
  const opened: net.Socket[] = [];
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    opened.push(this);
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof connect;
  return {
    opened,
    stop: () => {
      net.Socket.prototype.connect = connect;
    },
  };
}

/** Statements on the server whose client name holds `application`. */
async function running(application: string): Promise<number> {
  const rs = await admin.query({
    query: "SELECT count() AS n FROM system.processes WHERE position(client_name, {a:String}) > 0",
    query_params: { a: application },
    format: "JSONEachRow",
  });
  const [row] = (await rs.json()) as { n: string | number }[];
  return Number(row?.n);
}

describe("close() over TCP", () => {
  it("closes every socket and ends the client's statements on the server", async () => {
    const application = `tcp-lifecycle-${randomUUID()}`;
    const tracked = trackSockets();
    const c = compat("tcp", { application });
    try {
      // A result that is never read, a session's connection, and idle pooled connections.
      const rs = await c.query({
        query: "SELECT number FROM system.numbers",
        format: "JSONEachRow",
      });
      void rs;
      await c.command({ query: "SELECT 1", session_id: randomUUID() });
      await Promise.all([1, 2, 3].map(() => c.command({ query: "SELECT 1" })));
    } finally {
      tracked.stop();
    }
    const open = () => tracked.opened.filter((s) => !s.destroyed).length;
    expect(open()).toBeGreaterThanOrEqual(3);
    await expect.poll(() => running(application)).toBe(1);
    await c.close();
    await expect.poll(open).toBe(0);
    await expect.poll(() => running(application), { timeout: 10_000 }).toBe(0);
  });

  it("a statement still running fails once the client is closed", async () => {
    const c = compat("tcp");
    const p = caught(c.command({ query: "SELECT sleep(3)" }));
    await new Promise((r) => setTimeout(r, 300));
    await c.close();
    expect(await p).toBeInstanceOf(Error);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `p`, or a rejection with `hung` once `ms` pass: a statement that hangs fails the test fast. */
async function within<T>(p: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("hung")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("sessions over TCP", () => {
  it("more sessions than max_open_connections: the least recently used idle session is ended", async () => {
    await using c = compat("tcp", { max_open_connections: 2 });
    const [s1, s2, s3] = [randomUUID(), randomUUID(), randomUUID()];
    for (const session_id of [s1, s2, s3]) {
      await within(c.command({ query: "CREATE TEMPORARY TABLE tmp_evict (x UInt8)", session_id }));
    }
    // s1 made room for s3, s2 for this statement.
    await within(c.command({ query: "SELECT 1" }));
    await within(c.command({ query: "SELECT * FROM tmp_evict", session_id: s3 }));
    for (const session_id of [s1, s2]) {
      const e = await caught(
        within(c.command({ query: "SELECT * FROM tmp_evict", session_id: session_id })),
      );
      expect((e as ClickHouseError).type).toBe("UNKNOWN_TABLE");
    }
  });

  it("a session whose connection is in use is not ended to make room", async () => {
    await using c = compat("tcp", { max_open_connections: 1 });
    const session_id = randomUUID();
    await c.command({ query: "CREATE TEMPORARY TABLE tmp_busy (x UInt8)", session_id });
    const rs = await c.query({
      query: "SELECT toUInt8(number) AS n FROM numbers(3)",
      format: "JSONEachRow",
      session_id,
    });
    const e = await caught(
      c.command({ query: "SELECT 1", abort_signal: AbortSignal.timeout(300) }),
    );
    expect(e.message).toBe("The user aborted a request.");
    expect(await rs.json()).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
    await within(c.command({ query: "SELECT * FROM tmp_busy", session_id }));
    // Idle now: it makes room.
    await within(c.command({ query: "SELECT 1" }));
  });

  it("an idle session ends after session_timeout (the client's or the call's)", async () => {
    await using c = compat("tcp", {
      session_id: randomUUID(),
      clickhouse_settings: { session_timeout: 1 },
    });
    await c.command({ query: "CREATE TEMPORARY TABLE tmp_idle (x UInt8)" });
    await sleep(500);
    // Used again: the timer starts over.
    await c.command({ query: "SELECT * FROM tmp_idle" });
    await sleep(700);
    await c.command({ query: "SELECT * FROM tmp_idle" });
    await sleep(1500);
    const e = await caught(c.command({ query: "SELECT * FROM tmp_idle" }));
    expect((e as ClickHouseError).type).toBe("UNKNOWN_TABLE");

    // The call's session_timeout.
    await using c2 = compat("tcp");
    const session_id = randomUUID();
    await c2.command({
      query: "CREATE TEMPORARY TABLE tmp_idle2 (x UInt8)",
      session_id,
      clickhouse_settings: { session_timeout: 1 },
    });
    await sleep(1500);
    const e2 = await caught(c2.command({ query: "SELECT * FROM tmp_idle2", session_id }));
    expect((e2 as ClickHouseError).type).toBe("UNKNOWN_TABLE");
  });

  it("waiting for a busy session honours abort_signal; later statements keep their order", async () => {
    await using c = compat("tcp", { session_id: randomUUID() });
    const rs = await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" });
    const started = Date.now();
    const e = await caught(
      within(
        c.query({
          query: "SELECT 2 AS x",
          format: "JSONEachRow",
          abort_signal: AbortSignal.timeout(300),
        }),
      ),
    );
    expect(e.message).toBe("The user aborted a request.");
    expect(Date.now() - started).toBeLessThan(2000);
    const third = c.query({ query: "SELECT 3 AS x", format: "JSONEachRow" });
    expect(await rs.json()).toEqual([{ x: 1 }]);
    expect(await (await within(third)).json()).toEqual([{ x: 3 }]);
  });

  it("waiting for a busy session honours request_timeout", async () => {
    await using c = compat("tcp", { session_id: randomUUID(), request_timeout: 500 });
    const busy = c.command({ query: "SELECT sleep(2)" });
    const started = Date.now();
    const e = await caught(within(c.command({ query: "SELECT 2" })));
    expect(e.message).toBe("Timeout error.");
    expect(Date.now() - started).toBeLessThan(1500);
    expect((await busy).query_id).toBeTypeOf("string");
    expect((await within(c.command({ query: "SELECT 3" }))).query_id).toBeTypeOf("string");
  });
});

describe("settings and FORMAT in the SQL text over TCP", () => {
  let o: OfficialClient;
  let c: ClickHouseClient;
  beforeAll(async () => {
    o = official();
    c = compat("tcp");
  });
  afterAll(async () => {
    await o.close();
    await c.close();
  });

  it("an output setting named in the SQL text throws RangeError naming it", async () => {
    for (const [query, name] of [
      [
        "SELECT toUInt64(1) AS u SETTINGS output_format_json_quote_64bit_integers=1",
        "output_format_json_quote_64bit_integers",
      ],
      [
        "SELECT 1/3 AS f SETTINGS Output_Format_JSON_Quote_64bit_Floats=1",
        "output_format_json_quote_64bit_floats",
      ],
      [
        "SELECT toDateTime(0, 'UTC') AS t SETTINGS date_time_output_format='iso'",
        "date_time_output_format",
      ],
      ["SELECT toDateTime(0) AS t SETTINGS session_timezone='Asia/Tokyo'", "session_timezone"],
    ] as const) {
      const e = await caught(c.query({ query, format: "JSONEachRow" }));
      expect(e).toBeInstanceOf(RangeError);
      expect(e.message).toContain(name);
      expect(e.message).toContain("clickhouse_settings");
      expect(e.message).toContain("HTTP");
    }
  });

  it("session_timezone from the client's clickhouse_settings renders as the server does", async () => {
    const clickhouse_settings = { session_timezone: "Asia/Tokyo" };
    await using oc = official({ clickhouse_settings });
    await using cc = compat("tcp", { clickhouse_settings });
    const params = {
      query: "SELECT toDateTime(1700000000) AS t, toString(toDateTime(0)) AS s",
      format: "JSONEachRow" as const,
    };
    expect(await (await cc.query(params)).text()).toBe(await (await oc.query(params)).text());
  });

  it("a session SET of session_timezone renders as the server does", async () => {
    await using oc = official({ session_id: randomUUID() });
    await using cc = compat("tcp", { session_id: randomUUID() });
    const params = {
      query: "SELECT toDateTime(1700000000) AS t, toString(toDateTime(0)) AS s",
      format: "JSON" as const,
    };
    for (const cl of [oc, cc] as ClickHouseClient[]) {
      await cl.command({ query: "SET session_timezone = 'Asia/Tokyo'" });
    }
    compareJson(await (await cc.query(params)).json(), await (await oc.query(params)).json());
  });

  it("a FORMAT clause that differs from format throws as the official client", async () => {
    for (const [query, format] of [
      ["SELECT 1 AS x FORMAT CSV", "JSON"],
      ["SELECT 1 AS x FORMAT jsoneachrow;", "JSONCompactEachRow"],
      ["SELECT 1 AS x FORMAT TSV SETTINGS max_threads = 1 -- note", "JSONEachRow"],
    ] as const) {
      const want = await caught(o.query({ query, format }));
      const got = await caught(c.query({ query, format }));
      expect(got.constructor).toBe(Error);
      expect(got.message).toBe(want.message);
    }
    // The same format, in any case: as without the clause.
    for (const query of [
      "SELECT 1 AS x FORMAT JSONEachRow",
      "SELECT 1 AS x format jsoneachrow; -- c",
    ]) {
      const params = { query, format: "JSONEachRow" as const };
      expect(await (await c.query(params)).text()).toBe(await (await o.query(params)).text());
    }
  });
});

describe("statements that would change a pooled TCP connection", () => {
  it("SET, USE and CREATE TEMPORARY TABLE without a session_id throw RangeError", async () => {
    await using c = compat("tcp");
    for (const query of [
      "SET max_threads = 1",
      "  /* c */ -- c\n# c\n use system",
      "create  temporary table tmp_refused (x UInt8)",
    ]) {
      for (const run of [() => c.command({ query }), () => c.exec({ query })]) {
        const e = await caught(run());
        expect(e).toBeInstanceOf(RangeError);
        expect(e.message).toContain("session_id");
        expect(e.message).toContain("HTTP");
      }
    }
    // In a session they run; other statements are not refused.
    await c.command({ query: "SET max_threads = 1", session_id: randomUUID() });
    await c.command({ query: "SELECT 1 SETTINGS max_threads = 1" });
  });

  it("the cached output settings are the server's, whatever ran before the first query", async () => {
    await using o = official();
    await using c = compat("tcp", { max_open_connections: 1 });
    // Refused without a session; before that rule it changed the connection the cache was read on.
    await c.command({ query: "SET output_format_json_quote_64bit_integers = 1" }).catch(() => {});
    const params = {
      query: "SELECT toUInt64(9007199254740993) AS u",
      format: "JSONEachRow" as const,
    };
    expect(await (await c.query(params)).text()).toBe(await (await o.query(params)).text());
  });
});

describe("fix round 2 over TCP", () => {
  /** The TCP URL of the test server as `user` (no password). */
  function tcpUrlAs(user: string): string {
    const u = new URL(inject("chUrl"));
    u.username = user;
    u.password = "";
    return u.toString();
  }

  it("ping() ends an idle session when the pool is full", async () => {
    await using c = compat("tcp", { max_open_connections: 1 });
    await c.command({ query: "SELECT 1", session_id: randomUUID() });
    expect(await within(c.ping())).toEqual({ success: true });
    await c.command({ query: "SELECT 1", session_id: randomUUID() });
    expect(await within(c.ping({ select: true }))).toEqual({ success: true });
  });

  describe("a user whose profile limits results", () => {
    const id = randomUUID().replaceAll("-", "");
    const table = `default.lim_${id}`;
    const users = { rows: `u_rows_${id}`, bytes: `u_bytes_${id}` };
    beforeAll(async () => {
      await admin.command({ query: `CREATE TABLE ${table} (x UInt8) ENGINE = Memory` });
      await admin.command({
        query: `CREATE SETTINGS PROFILE p_rows_${id} SETTINGS max_result_rows = 5`,
      });
      await admin.command({
        query: `CREATE SETTINGS PROFILE p_bytes_${id} SETTINGS max_result_bytes = 100`,
      });
      await admin.command({
        query: `CREATE USER ${users.rows} IDENTIFIED WITH no_password SETTINGS PROFILE 'p_rows_${id}'`,
      });
      await admin.command({
        query: `CREATE USER ${users.bytes} IDENTIFIED WITH no_password SETTINGS PROFILE 'p_bytes_${id}'`,
      });
      for (const u of Object.values(users)) {
        await admin.command({ query: `GRANT SELECT, INSERT ON ${table} TO ${u}` });
      }
    });
    afterAll(async () => {
      for (const u of Object.values(users)) await admin.command({ query: `DROP USER ${u}` });
      await admin.command({ query: `DROP SETTINGS PROFILE p_rows_${id}, p_bytes_${id}` });
      await admin.command({ query: `DROP TABLE ${table}` });
    });

    it("max_result_rows = 5: ping, command, insert and a JSON query work", async () => {
      await using c = compat("tcp", { url: tcpUrlAs(users.rows) });
      expect(await c.ping()).toEqual({ success: true });
      expect((await c.command({ query: "SELECT 1" })).query_id).toBeTypeOf("string");
      await c.insert({ table, values: [[1]] });
      const rs = await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" });
      expect(await rs.json()).toEqual([{ x: 1 }]);
    });

    it("a failed read of the output settings fails only JSON queries, naming the read", async () => {
      await using c = compat("tcp", { url: tcpUrlAs(users.bytes) });
      expect(await c.ping()).toEqual({ success: true });
      expect((await c.command({ query: "SELECT 1" })).query_id).toBeTypeOf("string");
      await c.insert({ table, values: [[2]] });
      for (let i = 0; i < 2; i++) {
        const e = await caught(c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" }));
        expect(e.message).toContain("system.settings");
      }
      expect(await c.ping()).toEqual({ success: true });
    });
  });

  it("a FORMAT clause is found past comments and literals, as the official client", async () => {
    await using o = official();
    await using c = compat("tcp");
    for (const query of [
      "SELECT 1 AS x FORMAT `CSV`",
      'SELECT 1 AS x FORMAT "CSV"',
      "SELECT 1 AS x FORMAT CSV SETTINGS format_csv_delimiter=';'",
    ]) {
      const want = await caught(o.query({ query, format: "JSON" }));
      const got = await caught(c.query({ query, format: "JSON" }));
      expect(got.constructor).toBe(Error);
      expect(got.message).toBe(want.message);
    }
    for (const query of [
      "SELECT 1 AS x -- output format csv",
      "SELECT 1 AS x # format csv",
      "SELECT 1 AS x /* format csv */",
      "SELECT 'a FORMAT CSV' AS x",
      'SELECT 1 AS "x FORMAT CSV"',
    ]) {
      const params = { query, format: "JSONEachRow" as const };
      expect(await (await c.query(params)).text()).toBe(await (await o.query(params)).text());
    }
  });

  it("CREATE OR REPLACE / IF NOT EXISTS / REPLACE TEMPORARY TABLE need a session_id", async () => {
    await using c = compat("tcp");
    for (const query of [
      "CREATE OR REPLACE TEMPORARY TABLE tmp_r2 (x UInt8)",
      "create temporary table if not exists tmp_r2 (x UInt8)",
      "REPLACE TEMPORARY TABLE tmp_r2 (x UInt8) ENGINE = Memory AS SELECT 1",
    ]) {
      const e = await caught(c.command({ query }));
      expect(e).toBeInstanceOf(RangeError);
      expect(e.message).toContain("session_id");
    }
    const rs = await c.query({
      query: "SELECT count() AS n FROM system.tables WHERE is_temporary AND name = 'tmp_r2'",
      format: "JSONEachRow",
    });
    const [row] = (await rs.json()) as { n: string | number }[];
    expect(Number(row?.n)).toBe(0);
  });

  it("SET DEFAULT ROLE runs without a session; SET ROLE is refused", async () => {
    const user = `u_role_${randomUUID().replaceAll("-", "")}`;
    await admin.command({ query: `CREATE USER ${user} IDENTIFIED WITH no_password` });
    try {
      await using c = compat("tcp");
      await c.command({ query: `SET DEFAULT ROLE NONE TO ${user}` });
      const e = await caught(c.command({ query: "SET ROLE DEFAULT" }));
      expect(e).toBeInstanceOf(RangeError);
    } finally {
      await admin.command({ query: `DROP USER ${user}` });
    }
  });

  it("session_timeout: ignored without a session, checked as the server checks it in one", async () => {
    await using o = official();
    await using c = compat("tcp");
    for (const session_timeout of ["abc", "-1", "1.5"]) {
      const params = { query: "SELECT 1", clickhouse_settings: { session_timeout } };
      await o.command(params);
      await c.command(params);
    }
    for (const session_timeout of ["1.5", "-1", "abc", "100000", "3601"]) {
      const params = {
        query: "SELECT 1",
        clickhouse_settings: { session_timeout },
        session_id: randomUUID(),
      };
      const want = await caught(o.command(params));
      const got = await caught(c.command(params));
      expect(fields(got)).toEqual(fields(want));
    }
    await c.command({
      query: "SELECT 1",
      clickhouse_settings: { session_timeout: "3600" },
      session_id: randomUUID(),
    });
  });

  it("close() rejects a session statement waiting behind an unread result at once", async () => {
    const c = compat("tcp", { session_id: randomUUID() });
    const rs = await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" });
    void rs;
    const waiting = caught(c.command({ query: "SELECT 2" }));
    await sleep(100);
    const started = Date.now();
    await c.close();
    const e = await within(waiting, 2000);
    expect(Date.now() - started).toBeLessThan(1000);
    const after = await caught(c.command({ query: "SELECT 3", session_id: "" }));
    expect(fields(e)).toEqual(fields(after));
  });

  it("a misspelled setting fails with the official client's error code", async () => {
    await using o = official();
    await using c = compat("tcp");
    const params = { query: "SELECT 1", clickhouse_settings: { max_threadz: 1 } };
    const want = (await caught(o.command(params))) as ClickHouseError;
    const got = (await caught(c.command(params))) as ClickHouseError;
    expect(got).toBeInstanceOf(ClickHouseError);
    expect(got.code).toBe(want.code);
    expect(got.type).toBe(want.type);
    // HTTP interface parameters are not settings: accepted as over HTTP.
    await c.command({ query: "SELECT 1", clickhouse_settings: { wait_end_of_query: 1 } });
  });
});

describe("fix round 3 over TCP", () => {
  it("a bad value for a JSON output setting is the server's error, as the official client", async () => {
    await using o = official();
    await using c = compat("tcp");
    for (const [name, value, session] of [
      ["output_format_json_quote_64bit_integers", "abc", false],
      ["date_time_output_format", "nope", false],
      ["output_format_json_named_tuples_as_objects", "x", true],
    ] as const) {
      const params = {
        query: "SELECT 1 AS x",
        format: "JSONEachRow" as const,
        clickhouse_settings: { [name]: value },
        ...(session ? { session_id: randomUUID() } : {}),
      };
      const want = await caught(o.query(params));
      const got = await caught(c.query(params));
      expect(got).toBeInstanceOf(ClickHouseError);
      expect(fields(got)).toEqual(fields(want));
    }
  });

  it("query() runs an INSERT with a FORMAT clause, as the official client", async () => {
    await using o = official();
    await using c = compat("tcp");
    const table = `default.ins_${randomUUID().replaceAll("-", "")}`;
    await admin.command({ query: `CREATE TABLE ${table} (x UInt8) ENGINE = Memory` });
    try {
      const params = { query: `INSERT INTO ${table} SELECT 8 FORMAT CSV`, format: "JSON" as const };
      expect(await (await c.query(params)).text()).toBe(await (await o.query(params)).text());
    } finally {
      await admin.command({ query: `DROP TABLE ${table}` });
    }
  });

  it("a FORMAT clause after a heredoc string is found, as the official client", async () => {
    await using o = official();
    await using c = compat("tcp");
    for (const query of [
      "SELECT $$ -- $$ AS x FORMAT CSV",
      "SELECT $$it's$$ AS x FORMAT CSV",
      "SELECT $t$ it's $$ $t$ AS x FORMAT CSV",
    ]) {
      const want = await caught(o.query({ query, format: "JSON" }));
      const got = await caught(c.query({ query, format: "JSON" }));
      expect(got.message).toBe(want.message);
    }
    const params = { query: "SELECT $$ FORMAT CSV $$ AS x", format: "JSONEachRow" as const };
    expect(await (await c.query(params)).text()).toBe(await (await o.query(params)).text());
  });

  it("CREATE TEMPORARY VIEW needs a session_id", async () => {
    await using c = compat("tcp");
    for (const query of [
      "CREATE TEMPORARY VIEW tmp_v3 AS SELECT 1",
      "create temporary view if not exists tmp_v3 as select 1",
    ]) {
      const e = await caught(c.command({ query }));
      expect(e).toBeInstanceOf(RangeError);
      expect(e.message).toContain("session_id");
    }
    const rs = await c.query({
      query: "SELECT count() AS n FROM system.tables WHERE is_temporary AND name = 'tmp_v3'",
      format: "JSONEachRow",
    });
    const [row] = (await rs.json()) as { n: string | number }[];
    expect(Number(row?.n)).toBe(0);
  });

  it("session_timeout with a leading + or beyond UInt32: as the server parses it", async () => {
    await using o = official();
    await using c = compat("tcp");
    for (const session_timeout of ["+5", "+0"]) {
      const params = {
        query: "SELECT 1",
        clickhouse_settings: { session_timeout },
        session_id: randomUUID(),
      };
      await o.command(params);
      await c.command(params);
    }
    for (const session_timeout of [
      "+",
      "++5",
      "+3601",
      "4294967295",
      "4294967296",
      "99999999999999999999",
    ]) {
      const params = {
        query: "SELECT 1",
        clickhouse_settings: { session_timeout },
        session_id: randomUUID(),
      };
      const want = await caught(o.command(params));
      const got = await caught(c.command(params));
      expect(fields(got)).toEqual(fields(want));
    }
  });
});

describe("fix round 4 over TCP", () => {
  it("the statement after a bad setting value does not get the connection the server closed", async () => {
    await using o = official();
    await using c = compat("tcp", { max_open_connections: 1 });
    // The server sends the error, then closes the TCP connection (probed on 26.8).
    const bad = { query: "SELECT 1", clickhouse_settings: { max_threads: "abc" as never } };
    const want = await caught(o.command(bad));
    expect(fields(await caught(c.command(bad)))).toEqual(fields(want));
    const rs = await c.query({ query: "SELECT 2 AS x", format: "JSONEachRow" });
    expect(await rs.json()).toEqual([{ x: 2 }]);
    // In a session: its connection is gone, but the next statement runs.
    const session_id = randomUUID();
    expect(fields(await caught(c.command({ ...bad, session_id })))).toEqual(fields(want));
    await c.command({ query: "SELECT 3", session_id });
  });

  it("query() runs WITH … INSERT and an INSERT without data, as the official client", async () => {
    await using o = official();
    await using c = compat("tcp");
    const table = `default.ins_${randomUUID().replaceAll("-", "")}`;
    await admin.command({ query: `CREATE TABLE ${table} (x UInt8) ENGINE = Memory` });
    try {
      for (const query of [
        `WITH 1 AS y INSERT INTO ${table} SELECT y FORMAT CSV`,
        `/* c */ with (select 2) as y insert into ${table} select y format CSV`,
        `INSERT INTO ${table} FORMAT CSV`,
        `WITH 1 AS y INSERT INTO ${table} FORMAT CSV`,
      ]) {
        const params = { query, format: "JSON" as const };
        expect(await (await c.query(params)).text()).toBe(await (await o.query(params)).text());
      }
      const rs = await admin.query({
        query: `SELECT x, count() AS n FROM ${table} GROUP BY x ORDER BY x`,
        format: "JSONEachRow",
      });
      expect(await rs.json()).toEqual([
        { x: 1, n: 2 },
        { x: 2, n: 2 },
      ]);
    } finally {
      await admin.command({ query: `DROP TABLE ${table}` });
    }
  });
});

describe("final fix wave over TCP", () => {
  it("query() aborted before the first block rejects at once; the connection is reused", async () => {
    await using c = compat("tcp", { max_open_connections: 1 });
    const started = Date.now();
    const e = await caught(
      within(c.query({ query: "SELECT sleep(3)", abort_signal: AbortSignal.timeout(200) })),
    );
    expect(e.message).toBe("The user aborted a request.");
    // The official client rejects in about 200 ms; waiting for the server's cancel took 3 s.
    expect(Date.now() - started).toBeLessThan(1000);
    // The one connection comes back once the cancel completes.
    const rs = await within(c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" }));
    expect(await rs.json()).toEqual([{ x: 1 }]);
  });
});

describe("exec() of WITH … INSERT over TCP", () => {
  it("runs it as an insert without data, as the official client", async () => {
    await using c = compat("tcp");
    const table = `default.ins_${randomUUID().replaceAll("-", "")}`;
    await admin.command({ query: `CREATE TABLE ${table} (x UInt8) ENGINE = Memory` });
    try {
      for (const query of [
        `WITH 1 AS y INSERT INTO ${table} FORMAT CSV`,
        `WITH 1 AS y INSERT INTO ${table} SELECT y`,
      ]) {
        const r = await within(c.exec({ query }));
        expect(await new Response(Readable.toWeb(r.stream) as ReadableStream).text()).toBe("");
      }
      const rs = await admin.query({ query: `SELECT x FROM ${table}`, format: "JSONEachRow" });
      expect(await rs.json()).toEqual([{ x: 1 }]);
    } finally {
      await admin.command({ query: `DROP TABLE ${table}` });
    }
  });
});
