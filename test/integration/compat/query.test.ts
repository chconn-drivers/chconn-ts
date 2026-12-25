import { randomUUID } from "node:crypto";
import {
  type ClickHouseClient as OfficialClient,
  SettingsMap as OfficialSettingsMap,
  TupleParam as OfficialTupleParam,
} from "@clickhouse/client";
import { describe, expect, inject, it } from "vitest";
import {
  type ClickHouseClient,
  ClickHouseError,
  type Row,
  SettingsMap,
  TupleParam,
} from "../../../src/compat/index.js";
import { LAST_DATABASE_PARAMETER_WINS, TAGGED_HTTP_EXCEPTION } from "../version-rules.js";
import { compareJson, compat, official } from "./harness.js";

const SQL =
  "SELECT number AS n, toString(number) AS s, toUInt64(number) * 1000000000000 AS big, " +
  "[number, number + 1] AS arr, 'q\"\\\\t\\n' AS esc, toDateTime('2024-01-15 10:00:00', 'UTC') AS dt, " +
  "map('k', number) AS m, (number, 'x') AS t FROM numbers(3)";

const JSON_FORMATS = [
  "JSON",
  "JSONStrings",
  "JSONCompact",
  "JSONCompactStrings",
  "JSONColumnsWithMetadata",
  "JSONObjectEachRow",
  "JSONEachRow",
  "JSONStringsEachRow",
  "JSONCompactEachRow",
  "JSONCompactStringsEachRow",
  "JSONCompactEachRowWithNames",
  "JSONCompactEachRowWithNamesAndTypes",
  "JSONCompactStringsEachRowWithNames",
  "JSONCompactStringsEachRowWithNamesAndTypes",
  "JSONEachRowWithProgress",
] as const;

const RAW_FORMATS = [
  "CSV",
  "CSVWithNames",
  "CSVWithNamesAndTypes",
  "TabSeparated",
  "TabSeparatedRaw",
  "TabSeparatedWithNames",
  "TabSeparatedWithNamesAndTypes",
  "CustomSeparated",
  "CustomSeparatedWithNames",
  "CustomSeparatedWithNamesAndTypes",
] as const;

type Params = Parameters<ClickHouseClient["query"]>[0];

/** Runs `params` on both clients. */
async function both<T>(
  params: Params,
  read: (rs: {
    json(): Promise<unknown>;
    text(): Promise<string>;
    stream(): unknown;
  }) => Promise<T>,
  officialParams: Params = params,
): Promise<[T, T]> {
  await using o = official();
  await using c = compat("http");
  const got = await read(await c.query(params));
  const want = await read(await (o as OfficialClient).query(officialParams as never));
  return [got, want];
}

async function rowsOf(s: unknown): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const rows of s as AsyncIterable<Row[]>) {
    for (const r of rows) out.push({ text: r.text });
  }
  return out;
}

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

describe("compat query() over HTTP equals the official client", () => {
  for (const format of JSON_FORMATS) {
    it(`${format}: json()`, async () => {
      const [got, want] = await both({ query: SQL, format }, (rs) => rs.json());
      compareJson(got, want);
    });
  }

  for (const format of JSON_FORMATS.filter(
    (f) => !/^JSON(Strings|Compact|CompactStrings|ColumnsWithMetadata|ObjectEachRow)?$/.test(f),
  )) {
    if (format === "JSONEachRowWithProgress") continue; // progress rows carry timings
    it(`${format}: stream() rows and text()`, async () => {
      const [got, want] = await both({ query: SQL, format }, (rs) => rowsOf(rs.stream()));
      expect(got).toEqual(want);
      const [gt, wt] = await both({ query: SQL, format }, (rs) => rs.text());
      expect(gt).toBe(wt);
    });
  }

  for (const format of RAW_FORMATS) {
    it(`${format}: text() and stream()`, async () => {
      const [got, want] = await both({ query: SQL, format }, (rs) => rs.text());
      expect(got).toBe(want);
      const [gr, wr] = await both({ query: SQL, format }, (rs) => rowsOf(rs.stream()));
      expect(gr).toEqual(wr);
    });
  }

  it("the default format is JSON", async () => {
    const [got, want] = await both({ query: "SELECT 1 AS x" }, (rs) => rs.json());
    compareJson(got, want);
    expect((got as { data: unknown }).data).toEqual([{ x: 1 }]);
  });

  it("keeps a trailing semicolon and comments in the SQL", async () => {
    const q = "SELECT 1 AS x -- trailing comment\n;";
    const [got, want] = await both({ query: q, format: "JSONEachRow" }, (rs) => rs.json());
    expect(got).toEqual(want);
  });

  // Not compared with the official client, whose text a server refuses or reads as another time.
  it("query_params: a Date before 1970 or after 2299", async () => {
    for (const transport of ["http", "tcp"] as const) {
      await using c = compat(transport);
      for (const ms of [
        -1_000, -1_500, -86_401_500, -12_345_678_900, -2_208_988_800_000, 10_413_792_000_000,
      ]) {
        const rs = await c.query({
          query: "SELECT toString(toUnixTimestamp64Milli({d:DateTime64(3)})) AS ms",
          format: "JSONEachRow",
          query_params: { d: new Date(ms) },
        });
        expect(await rs.json()).toEqual([{ ms: String(ms) }]);
      }
      // Past the range of a DateTime, which would read it as another time.
      const past = c.query({
        query: "SELECT {d:DateTime} AS d",
        format: "JSONEachRow",
        query_params: { d: new Date(4_294_967_296_000) },
      });
      await expect(past).rejects.toBeInstanceOf(ClickHouseError);
    }
  });

  it("query_params: scalars, strings with escapes, Tuple, Map, Date, arrays, null", async () => {
    const query =
      "SELECT {i:Int32} AS i, {s:String} AS s, {t:Tuple(Int32, String)} AS t, " +
      "{m:Map(String, Array(UInt8))} AS m, {d:DateTime64(3, 'UTC')} AS d, {ds:Array(Date)} AS ds, " +
      "{n:Nullable(String)} AS n, {b:Bool} AS b, {f:Float64} AS f, {o:Map(String, String)} AS o";
    const common = {
      i: -7,
      s: "a\tb\nc'd\\e",
      m: new Map([["k", [1, 2]]]),
      d: new Date(Date.UTC(2024, 0, 15, 10, 0, 0, 123)),
      ds: [new Date(Date.UTC(2024, 0, 15))],
      n: null,
      b: true,
      f: Number.NEGATIVE_INFINITY,
      o: { x: "y" },
    };
    const [got, want] = await both(
      { query, format: "JSONEachRow", query_params: { ...common, t: new TupleParam([1, "x"]) } },
      (rs) => rs.json(),
      {
        query,
        format: "JSONEachRow",
        query_params: { ...common, t: new OfficialTupleParam([1, "x"]) },
      },
    );
    expect(got).toEqual(want);
    expect(got).toEqual([
      {
        i: -7,
        s: "a\tb\nc'd\\e",
        t: [1, "x"],
        m: { k: [1, 2] },
        d: "2024-01-15 10:00:00.123",
        ds: ["2024-01-15"],
        n: null,
        b: true,
        f: null,
        o: { x: "y" },
      },
    ]);
  });

  it("settings: booleans, numbers, strings and SettingsMap, client then call", async () => {
    const query =
      "SELECT number, getSetting('max_threads') AS mt, getSetting('output_format_json_quote_64bit_integers') AS q FROM system.numbers LIMIT 5";
    await using o = official({ clickhouse_settings: { max_threads: 3 } });
    await using c = compat("http", { clickhouse_settings: { max_threads: 3 } });
    const call = (map: unknown) => ({
      output_format_json_quote_64bit_integers: false,
      max_block_size: "100",
      additional_table_filters: map,
      unused: undefined,
    });
    const got = await (
      await c.query({
        query,
        format: "JSONEachRow",
        clickhouse_settings: call(SettingsMap.from({ "system.numbers": "number != 3" })),
      })
    ).json();
    const want = await (
      await o.query({
        query,
        format: "JSONEachRow",
        clickhouse_settings: call(
          OfficialSettingsMap.from({ "system.numbers": "number != 3" }),
        ) as never,
      })
    ).json();
    expect(got).toEqual(want);
    expect((got as { number: unknown }[]).map((r) => r.number)).toEqual([0, 1, 2, 4, 5]);
    expect(got).toEqual(expect.arrayContaining([expect.objectContaining({ mt: 3, q: false })]));
  });

  it("an unsupported setting value: the official error", async () => {
    await using c = compat("http");
    const e = await caught(c.query({ query: "SELECT 1", clickhouse_settings: { x: { a: 1 } } }));
    expect(e.message).toBe("Unsupported value in query settings: [[object Object]].");
  });

  describe("HTTP interface parameters in clickhouse_settings give the official outcome", () => {
    const query = "SELECT currentDatabase() AS db, queryID() AS q";
    const cases: [string, Record<string, unknown>, Record<string, unknown>?][] = [
      ["database", { database: "system" }],
      [
        "database, with a configured one",
        { database: "system" },
        { database: "information_schema" },
      ],
      ["query_id", { query_id: "from-settings" }],
      ["default_format", { default_format: "CSV" }],
      ["param_x", { param_x: "5" }],
      ["session_id", { session_id: "compat-settings-session" }],
      ["query", { query: "SELECT 'prefix'" }],
    ];
    for (const [name, settings, config] of cases) {
      it(name, async () => {
        await using o = official(config ?? {});
        await using c = compat("http", config ?? {});
        const outcome = async (cl: ClickHouseClient | OfficialClient, suffix: string) => {
          const own = { ...settings };
          for (const id of ["query_id", "session_id"]) if (id in own) own[id] += suffix;
          try {
            const rs = await (cl as ClickHouseClient).query({
              query: name === "param_x" ? "SELECT {x:UInt8} AS x" : query,
              format: "JSONEachRow",
              query_id: `given-id${suffix}`,
              clickhouse_settings: own,
            });
            return { ok: await rs.json(), query_id: rs.query_id };
          } catch (e) {
            return { err: fields(e as Error) };
          }
        };
        // Each client has its own ids: the server can still hold those of a query that was
        // just answered, and refuses a second one with them.
        const run = async (cl: ClickHouseClient | OfficialClient) => {
          const suffix = `-${randomUUID()}`;
          return JSON.parse(JSON.stringify(await outcome(cl, suffix)).replaceAll(suffix, ""));
        };
        // Version rule LAST_DATABASE_PARAMETER_WINS: the official URL holds the setting's
        // database, then the configured one, and 25.8 and 26.3 use the first. compat sends only
        // the configured one, the 26.8 outcome.
        if (name === "database, with a configured one" && !LAST_DATABASE_PARAMETER_WINS) {
          expect(await run(o)).toMatchObject({ ok: [{ db: "system" }] });
          expect(await run(c)).toMatchObject({ ok: [{ db: "information_schema" }] });
          return;
        }
        expect(await run(c)).toEqual(await run(o));
      });
    }

    it("param_x with the same query parameter: the query parameter wins", async () => {
      await using o = official();
      await using c = compat("http");
      const p = {
        query: "SELECT {x:UInt8} AS x",
        format: "JSONEachRow" as const,
        query_params: { x: 1 },
        clickhouse_settings: { param_x: "2" },
      };
      const got = await (await c.query(p)).json();
      expect(got).toEqual(await (await o.query(p)).json());
      expect(got).toEqual([{ x: 1 }]);
    });

    for (const name of ["user", "password", "compress", "decompress"]) {
      it(`${name}: TypeError (documented)`, async () => {
        await using c = compat("http");
        const e = await caught(
          c.query({ query: "SELECT 1", clickhouse_settings: { [name]: "1" } }),
        );
        expect(e).toBeInstanceOf(TypeError);
        expect(e.message).toBe(`clickhouse_settings.${name} is not supported by chconn/compat`);
      });
    }
  });

  it("query_id: the given one, else a random UUID", async () => {
    await using c = compat("http");
    const rs = await c.query({
      query: "SELECT queryID() AS q",
      format: "JSONEachRow",
      query_id: "my-id",
    });
    expect(rs.query_id).toBe("my-id");
    expect(await rs.json()).toEqual([{ q: "my-id" }]);
    for (const query_id of [undefined, ""]) {
      const r2 = await c.query({
        query: "SELECT queryID() AS q",
        format: "JSONEachRow",
        ...(query_id === undefined ? {} : { query_id }),
      });
      expect(r2.query_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(await r2.json()).toEqual([{ q: r2.query_id }]);
    }
  });

  it("response_headers: the same names as the official client", async () => {
    const [got, want] = await both({ query: "SELECT 1", format: "CSV" }, async (rs) => {
      const h = (rs as unknown as { response_headers: Record<string, unknown> }).response_headers;
      await rs.text();
      return h;
    });
    for (const k of [
      "x-clickhouse-format",
      "x-clickhouse-query-id",
      "x-clickhouse-summary",
      "x-clickhouse-timezone",
      "content-type",
    ]) {
      expect(got[k]).toBeDefined();
      expect(typeof got[k]).toBe(typeof want[k]);
    }
    expect(got["x-clickhouse-format"]).toBe("CSV");
    expect(Object.isFrozen(got)).toBe(true);
  });

  it("strips an X-ClickHouse-Format header given per call", async () => {
    const [got, want] = await both(
      {
        query: "SELECT 1 AS x",
        format: "JSONEachRow",
        http_headers: { "x-clickhouse-format": "CSV" },
      },
      (rs) => rs.json(),
    );
    expect(got).toEqual(want);
    expect(got).toEqual([{ x: 1 }]);
  });

  it("an X-ClickHouse-Format header given to command() or exec(): RangeError, as other X-ClickHouse-*", async () => {
    await using c = compat("http");
    for (const name of ["X-ClickHouse-Format", "X-ClickHouse-Other"]) {
      const http_headers = { [name]: "CSV" };
      await expect(c.command({ query: "SELECT 1", http_headers })).rejects.toThrow(RangeError);
      await expect(c.exec({ query: "SELECT 1", http_headers })).rejects.toThrow(RangeError);
    }
  });

  it("a FORMAT clause that differs from format: the official error", async () => {
    await using o = official();
    await using c = compat("http", { max_open_connections: 1 });
    const q = { query: "SELECT 1 FORMAT CSV", format: "JSONEachRow" as const };
    const want = await caught(o.query(q));
    const got = await caught(c.query(q));
    expect(fields(got)).toEqual(fields(want));
    expect(got.message).toMatch(
      /^The server responded in the CSV format, but the JSONEachRow format was requested/,
    );
    // The result set was closed: the one connection is free.
    expect(await (await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" })).json()).toEqual(
      [{ x: 1 }],
    );
    // A matching clause (in any case) is fine.
    const ok = await c.query({ query: "SELECT 1 AS x FORMAT jsoneachrow", format: "JSONEachRow" });
    expect(await ok.json()).toEqual([{ x: 1 }]);
  });

  it("a server error: the same ClickHouseError", async () => {
    await using o = official();
    await using c = compat("http");
    const q = { query: "SELECT * FROM no_such_table_compat" };
    const got = await caught(c.query(q));
    expect(got).toBeInstanceOf(ClickHouseError);
    expect(fields(got)).toEqual(fields(await caught(o.query(q))));
  });

  describe("a mid-stream exception", () => {
    const query =
      "SELECT number, throwIf(number = 30000, 'mid stream') AS t FROM system.numbers LIMIT 40000";
    const settings = { max_block_size: "1000" };

    /**
     * Expects `got` to be the official client's error. That client finds the error only where the
     * last chunk of the response holds all of it, which the network decides.
     */
    const expectSameError = (got: Error, want: Error): void => {
      expect(fields(got)).toEqual({
        ctor: "ClickHouseError",
        message: expect.stringMatching(/^mid stream: while executing/),
        code: "395",
        type: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO",
      });
      if ((want as { code?: unknown }).code === "395") {
        expect(fields(got)).toEqual({ ...fields(want), ctor: "ClickHouseError" });
      }
    };

    /**
     * Version rule TAGGED_HTTP_EXCEPTION: 25.8 writes the exception into the body and drops the
     * connection, and both clients pass that on. A row format's stream ends with a
     * `{"exception": …}` row (JSONEachRow) or fails with ECONNRESET (CSV); `JSON` has an
     * `exception` key; CSV text() fails with ECONNRESET.
     */
    const untagged = async (
      cl: ClickHouseClient | OfficialClient,
      format: "JSONEachRow" | "CSV" | "JSON",
      how: "stream" | "json" | "text",
    ): Promise<unknown> => {
      const rs = await (cl as ClickHouseClient).query({
        query,
        format,
        clickhouse_settings: settings,
      });
      try {
        if (how === "text") return { text: (await rs.text()).length > 0 };
        if (how === "json") {
          const v = (await rs.json()) as { exception?: string } | { exception?: string }[];
          return { exception: (Array.isArray(v) ? v.at(-1) : v)?.exception?.slice(0, 10) };
        }
        let last: Row | undefined;
        for await (const batch of rs.stream() as AsyncIterable<Row[]>) last = batch.at(-1) ?? last;
        return { exception: last?.json<{ exception?: string }>().exception?.slice(0, 10) };
      } catch (e) {
        return { code: (e as { code?: unknown }).code };
      }
    };

    for (const format of ["JSONEachRow", "CSV"] as const) {
      it(`${format}: stream() errors with the same ClickHouseError after the rows before it`, async () => {
        if (!TAGGED_HTTP_EXCEPTION) {
          await using o = official();
          await using c = compat("http");
          const want = format === "CSV" ? { code: "ECONNRESET" } : { exception: "Code: 395." };
          expect(await untagged(o, format, "stream")).toEqual(want);
          expect(await untagged(c, format, "stream")).toEqual(want);
          return;
        }
        const run = async (cl: ClickHouseClient | OfficialClient) => {
          const rs = await (cl as ClickHouseClient).query({
            query,
            format,
            clickhouse_settings: settings,
          });
          let rows = 0;
          try {
            for await (const batch of rs.stream() as AsyncIterable<Row[]>) rows += batch.length;
          } catch (e) {
            return { rows, err: e as Error };
          }
          throw new Error("expected the stream to fail");
        };
        await using o = official();
        await using c = compat("http", { max_open_connections: 1 });
        const got = await run(c);
        const want = await run(o);
        expect(got.err).toBeInstanceOf(ClickHouseError);
        expectSameError(got.err, want.err);
        expect(got.rows).toBeGreaterThan(0);
        expect(got.rows).toBeLessThanOrEqual(30000);
        // The connection was released.
        expect(
          await (await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" })).json(),
        ).toEqual([{ x: 1 }]);
      });
    }

    it("JSONEachRow json(): the same ClickHouseError", async () => {
      await using o = official();
      await using c = compat("http");
      if (!TAGGED_HTTP_EXCEPTION) {
        const want = { exception: "Code: 395." };
        expect(await untagged(o, "JSONEachRow", "json")).toEqual(want);
        expect(await untagged(c, "JSONEachRow", "json")).toEqual(want);
        return;
      }
      const q = { query, format: "JSONEachRow" as const, clickhouse_settings: settings };
      const got = await caught((await c.query(q)).json());
      const want = await caught((await o.query(q)).json());
      expectSameError(got, want);
    });

    it("text() and JSON json(): ClickHouseError (the official client: Error('aborted'), documented)", async () => {
      await using c = compat("http", { max_open_connections: 1 });
      if (!TAGGED_HTTP_EXCEPTION) {
        await using o = official();
        for (const cl of [o, c]) {
          expect(await untagged(cl, "CSV", "text")).toEqual({ code: "ECONNRESET" });
          expect(await untagged(cl, "JSON", "json")).toEqual({ exception: "Code: 395." });
        }
        return;
      }
      for (const format of ["CSV", "JSON"] as const) {
        const rs = await c.query({ query, format, clickhouse_settings: settings });
        const e = await caught(format === "CSV" ? rs.text() : rs.json());
        expect(e).toBeInstanceOf(ClickHouseError);
        expect((e as ClickHouseError).code).toBe("395");
        // The connection was released.
        expect(
          await (await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" })).json(),
        ).toEqual([{ x: 1 }]);
      }
    });
  });

  describe("abort_signal", () => {
    it("aborted while waiting for the response: The user aborted a request.", async () => {
      await using o = official();
      await using c = compat("http", { max_open_connections: 1 });
      const run = async (cl: ClickHouseClient | OfficialClient) => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 200);
        return caught(
          (cl as ClickHouseClient).query({ query: "SELECT sleep(2)", abort_signal: ac.signal }),
        );
      };
      const got = await run(c);
      expect(fields(got)).toEqual(fields(await run(o)));
      expect(got.message).toBe("The user aborted a request.");
      expect(
        await (await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" })).json(),
      ).toEqual([{ x: 1 }]);
    });

    it("already aborted: The user aborted a request. (documented: the official client ignores it)", async () => {
      await using c = compat("http");
      const e = await caught(c.query({ query: "SELECT 1", abort_signal: AbortSignal.abort() }));
      expect(e.message).toBe("The user aborted a request.");
    });

    it("aborted while the stream is read: Node's AbortError (documented: the official client ignores it)", async () => {
      await using c = compat("http", { max_open_connections: 1 });
      const ac = new AbortController();
      const rs = await c.query({
        query: "SELECT number FROM system.numbers LIMIT 50000000",
        format: "JSONEachRow",
        abort_signal: ac.signal,
      });
      let n = 0;
      const e = await caught(
        (async () => {
          for await (const rows of rs.stream()) {
            n += rows.length;
            if (n > 10_000) ac.abort();
          }
        })(),
      );
      expect(e.name).toBe("AbortError");
      expect((e as Error & { code?: string }).code).toBe("ABORT_ERR");
      expect(
        await (await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" })).json(),
      ).toEqual([{ x: 1 }]);
    });
  });

  it("aborted during text(): Node's AbortError, and the connection is released", async () => {
    await using c = compat("http", { max_open_connections: 1 });
    const ac = new AbortController();
    const rs = await c.query({
      query: "SELECT number FROM system.numbers LIMIT 50000000",
      format: "CSV",
      abort_signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 20);
    const e = await caught(rs.text());
    expect(e.name).toBe("AbortError");
    expect(await (await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" })).json()).toEqual(
      [{ x: 1 }],
    );
  });

  describe("as the official client: database, session, role and request settings", () => {
    const user = "compat_default_db_user";
    it("no database parameter for `default`: a user's default database applies", async () => {
      await using o = official();
      await o.command({
        query: `CREATE USER IF NOT EXISTS ${user} IDENTIFIED WITH no_password DEFAULT DATABASE system`,
      });
      await o.command({ query: `GRANT SELECT ON *.* TO ${user}` });
      // Without the harness URL's credentials, which win over the options.
      const u = new URL(inject("chHttpUrl"));
      const url = `${u.protocol}//${u.host}`;
      await using ou = official({ url, username: user, password: "" });
      await using cu = compat("http", { url, username: user, password: "" });
      const q = { query: "SELECT currentDatabase() AS db", format: "JSONEachRow" as const };
      const got = await (await cu.query(q)).json();
      expect(got).toEqual(await (await ou.query(q)).json());
      expect(got).toEqual([{ db: "system" }]);
      // An explicit `default` is not sent either, as the official client.
      await using od = official({ url, username: user, password: "", database: "default" });
      await using cd = compat("http", { url, username: user, password: "", database: "default" });
      expect(await (await cd.query(q)).json()).toEqual(await (await od.query(q)).json());
      expect(await cu.ping({ select: true })).toEqual({ success: true });
    });

    it("session_id: '' per call runs outside the client's session", async () => {
      const session_id = `compat-session-${Date.now()}`;
      await using o = official({ session_id });
      await using c = compat("http", { session_id });
      await o.command({ query: "SET max_threads = 3" });
      const q = { query: "SELECT getSetting('max_threads') AS t", format: "JSONEachRow" as const };
      const inSession = await (await c.query(q)).json();
      expect(inSession).toEqual(await (await o.query(q)).json());
      expect(inSession).toEqual([{ t: 3 }]);
      const outside = await (await c.query({ ...q, session_id: "" })).json();
      expect(outside).toEqual(await (await o.query({ ...q, session_id: "" })).json());
      expect(outside).not.toEqual([{ t: 3 }]);
    });

    for (const role of ["", [""], ["", "no_such_role_x"]] as const) {
      it(`role ${JSON.stringify(role)}: the official outcome`, async () => {
        await using o = official();
        await using c = compat("http");
        const run = async (cl: ClickHouseClient | OfficialClient) => {
          try {
            const rs = await (cl as ClickHouseClient).query({
              query: "SELECT 1 AS x",
              format: "JSONEachRow",
              role: role as string | string[],
            });
            return { ok: await rs.json() };
          } catch (e) {
            return { err: fields(e as Error) };
          }
        };
        expect(await run(c)).toEqual(await run(o));
      });
    }

    it("no request defaults of the core client are sent", async () => {
      const q = {
        query:
          "SELECT getSetting('cancel_http_readonly_queries_on_client_close') AS c, " +
          "getSetting('send_progress_in_http_headers') AS s",
        format: "JSONEachRow" as const,
      };
      const [got, want] = await both(q, (rs) => rs.json());
      expect(got).toEqual(want);
    });
  });

  describe("connections", () => {
    it("an unconsumed ResultSet holds its connection until close()", async () => {
      await using c = compat("http", { max_open_connections: 1 });
      const rs = await c.query({ query: "SELECT number FROM numbers(100000)", format: "CSV" });
      const waiting = c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" });
      const raced = await Promise.race([
        waiting.then(() => "ran"),
        new Promise((r) => setTimeout(() => r("held"), 300)),
      ]);
      expect(raced).toBe("held");
      rs.close();
      expect(await (await waiting).json()).toEqual([{ x: 1 }]);
    });

    it("close() mid-stream releases the connection", async () => {
      await using c = compat("http", { max_open_connections: 1 });
      const rs = await c.query({
        query: "SELECT number FROM system.numbers LIMIT 10000000",
        format: "CSV",
      });
      const e = await caught(
        (async () => {
          for await (const _rows of rs.stream()) rs.close();
        })(),
      );
      expect(e.message).toBe("ResultSet has been closed");
      expect(
        await (await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" })).json(),
      ).toEqual([{ x: 1 }]);
    });

    it("[Symbol.dispose] releases the connection", async () => {
      await using c = compat("http", { max_open_connections: 1 });
      {
        using _rs = await c.query({ query: "SELECT number FROM numbers(100000)", format: "CSV" });
      }
      expect(
        await (await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" })).json(),
      ).toEqual([{ x: 1 }]);
    });
  });
});
