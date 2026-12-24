import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { type ConnectOptions, parseConnectionUrl } from "../../src/client/config.js";
import { connect, type TcpConnection } from "../../src/client/connection.js";
import type { QueryResult } from "../../src/client/query.js";
import { createColumn } from "../../src/columns/factory.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import type { Block } from "../../src/format/block.js";
import { TRANSPORTS, urlOf } from "./transports.js";
import { TYPES } from "./v1-types.js";
import { BARE_SUBSECOND_EPOCH_IN_ARRAY } from "./version-rules.js";

const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

/** Every row of every yielded block, as arrays of values. */
async function rows(res: QueryResult): Promise<unknown[][]> {
  const out: unknown[][] = [];
  for await (const b of res) {
    for (let i = 0; i < b.rows; i++) out.push(b.columns.map((c) => c.at(i)));
  }
  return out;
}

async function one(conn: Connection, sql: string): Promise<unknown> {
  const r = await rows(await conn.query(sql));
  return r[0]?.[0];
}

/** The TCP connection's decode counter (an internal of its receiver). */
const decodeAttempts = (conn: Connection): number => (conn as TcpConnection).decodeAttempts;

describe.each(TRANSPORTS)("Connection.query over %s (integration)", (transport) => {
  const url = urlOf(transport);

  async function open(extra: ConnectOptions = {}): Promise<Connection> {
    const conn = await connect({ ...parseConnectionUrl(url), ...extra });
    conns.push(conn);
    return conn;
  }

  it("streams typed blocks", async () => {
    const conn = await open();
    const res = await conn.query("SELECT number, toString(number) AS s FROM numbers(10)");
    expect(res.columns).toEqual([
      { name: "number", type: "UInt64" },
      { name: "s", type: "String" },
    ]);
    const got = await rows(res);
    expect(got).toEqual(Array.from({ length: 10 }, (_, i) => [BigInt(i), String(i)]));
    expect(conn.state).toBe("idle");
  });

  it("decodes NULL, [] and map() literals (Nothing)", async () => {
    const conn = await open();
    const sql = "SELECT NULL AS n, [] AS a, map() AS m, [NULL] AS an, (NULL, []) AS t";
    const got = await rows(await conn.query(sql));
    expect(got).toEqual([[null, [], new Map(), [null], [null, []]]]);
  });

  for (const compression of ["none", "lz4", "zstd"] as const) {
    it(`round-trips every v1 type (compression ${compression})`, async () => {
      const conn = await open({ compression });
      const sql = `SELECT ${TYPES.map(([e], i) => `${e} AS c${i}`).join(", ")}`;
      const res = await conn.query(sql, {
        settings: { allow_suspicious_low_cardinality_types: 1 },
      });
      expect(res.columns).toEqual(TYPES.map(([, type], i) => ({ name: `c${i}`, type })));
      const got = await rows(res);
      expect(got).toHaveLength(1);
      TYPES.forEach(([expr, , value], i) => {
        expect({ expr, value: got[0]?.[i] }).toEqual({ expr, value });
      });
    });
  }

  it("round-trips Nested through a table", async () => {
    const conn = await open();
    await conn.exec("DROP TABLE IF EXISTS chconn_ts_query_nested");
    await conn.exec(
      "CREATE TABLE chconn_ts_query_nested (n Nested(a UInt8, b String)) ENGINE = Memory",
      { settings: { flatten_nested: 0 } },
    );
    await conn.exec("INSERT INTO chconn_ts_query_nested VALUES ([(1, 'x'), (2, 'y')])");
    const res = await conn.query("SELECT n FROM chconn_ts_query_nested");
    expect(res.columns).toEqual([{ name: "n", type: "Nested(a UInt8, b String)" }]);
    expect(await rows(res)).toEqual([
      [
        [
          { a: 1, b: "x" },
          { a: 2, b: "y" },
        ],
      ],
    ]);
    await conn.exec("DROP TABLE chconn_ts_query_nested");
  });

  // The rows a sparse column leaves out are 0, not the default of the type, its lowest entry.
  it("reads 0 for the rows that a sparse Enum column leaves out", async () => {
    const conn = await open();
    const t = `chconn_ts_sparse_enum_${transport}`;
    const e = "Enum8('a' = -1, 'z' = 0, 'b' = 1)";
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(
      `CREATE TABLE ${t} (n UInt8, e ${e}, t Tuple(x ${e})) ENGINE = MergeTree ORDER BY n
        SETTINGS ratio_of_defaults_for_sparse_serialization = 0.5`,
    );
    await conn.exec(
      `INSERT INTO ${t} SELECT number, if(number = 7, 'b', 'z') AS e, tuple(e) FROM numbers(20)`,
    );
    expect(
      await one(
        conn,
        `SELECT serialization_kind FROM system.parts_columns
          WHERE database = currentDatabase() AND table = '${t}' AND active AND column = 'e'`,
      ),
    ).toBe("Sparse");
    const want = Array.from({ length: 20 }, (_, n) => (n === 7 ? "b" : "z"));
    const sql = `SELECT e, t FROM ${t} ORDER BY n`;
    expect(await rows(await conn.query(sql))).toEqual(want.map((v) => [v, { x: v }]));
    const into = [createColumn(e), createColumn(`Tuple(x ${e})`)];
    for (const c of into) c.appendDefault();
    expect(await rows(await conn.query(sql, { into }))).toEqual(want.map((v) => [v, { x: v }]));
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("decodes every block into `into`", async () => {
    const conn = await open();
    const n = createColumn("UInt64");
    const s = createColumn("String");
    const res = await conn.query("SELECT number, toString(number) FROM numbers(25)", {
      into: [n, s],
      settings: { max_block_size: 10 },
    });
    let blocks = 0;
    const seen: bigint[] = [];
    for await (const b of res) {
      blocks++;
      expect(b.columns[0]).toBe(n);
      expect(b.columns[1]).toBe(s);
      for (let i = 0; i < b.rows; i++) {
        seen.push(n.at(i) as bigint);
        expect(s.at(i)).toBe(String(n.at(i)));
      }
    }
    expect(blocks).toBeGreaterThanOrEqual(3);
    expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => BigInt(i)));
  });

  it("rejects a mismatched `into` and stays usable", async () => {
    const conn = await open();
    const typeErr = await caught(
      conn.query("SELECT number AS n, toString(number) AS s FROM numbers(100000)", {
        into: [createColumn("UInt64"), createColumn("UInt8")],
      }),
    );
    expect(typeErr).toBeInstanceOf(RangeError);
    expect(String(typeErr)).toMatch(/"s".*String.*UInt8/);
    expect(conn.state).toBe("idle");
    const countErr = await caught(
      conn.query("SELECT 1 AS a, 2 AS b", { into: [createColumn("UInt8")] }),
    );
    expect(countErr).toBeInstanceOf(RangeError);
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT 42")).toBe(42);
  });

  // Native over HTTP carries no totals, extremes or profile info (probed on 26.8): see the next test.
  it.runIf(transport === "tcp")("stores totals and extremes without yielding them", async () => {
    const conn = await open();
    const res = await conn.query(
      "SELECT number % 2 AS k, count() AS c FROM numbers(10) GROUP BY k WITH TOTALS ORDER BY k",
      { settings: { extremes: 1 } },
    );
    const got = await rows(res);
    expect(got).toEqual([
      [0, 5n],
      [1, 5n],
    ]);
    const totals = res.totals as Block;
    expect(totals.rows).toBe(1);
    expect(totals.columns[1]?.at(0)).toBe(10n);
    const extremes = res.extremes as Block;
    expect(extremes.rows).toBe(2);
    expect(extremes.columns[0]?.at(0)).toBe(0);
    expect(extremes.columns[0]?.at(1)).toBe(1);
    expect(res.profileInfo?.rows).toBe(2n);
  });

  it.runIf(transport === "http")(
    "yields only the data rows WITH TOTALS and extremes=1; totals and extremes stay undefined",
    async () => {
      const conn = await open();
      const res = await conn.query(
        "SELECT number % 2 AS k, count() AS c FROM numbers(10) GROUP BY k WITH TOTALS ORDER BY k",
        { settings: { extremes: 1 } },
      );
      expect(await rows(res)).toEqual([
        [0, 5n],
        [1, 5n],
      ]);
      expect(res.totals).toBeUndefined();
      expect(res.extremes).toBeUndefined();
      expect(res.profileInfo).toBeUndefined();
    },
  );

  it("binds parameters", async () => {
    const conn = await open();
    const res = await conn.query(
      "SELECT {a:UInt64}, {s:String}, {arr:Array(String)}, {n:Nullable(UInt8)}",
      {
        params: { a: 18446744073709551615n, s: 'it\'s \\ "q"', arr: ["x", "y'z"], n: null },
      },
    );
    expect(await rows(res)).toEqual([[18446744073709551615n, 'it\'s \\ "q"', ["x", "y'z"], null]]);
  });

  it("binds 64-bit and wider integer extremes, floats and booleans", async () => {
    const conn = await open();
    const res = await conn.query(
      "SELECT {a:Int64}, {b:Int128}, {c:UInt256}, {f:Float64}, {g:Float64}, {t:Bool}, {u:Bool}",
      {
        params: {
          a: -(2n ** 63n),
          b: -(2n ** 127n),
          c: 2n ** 256n - 1n,
          f: 1e21,
          g: 1e-7,
          t: true,
          u: false,
        },
      },
    );
    expect(await rows(res)).toEqual([
      [-(2n ** 63n), -(2n ** 127n), 2n ** 256n - 1n, 1e21, 1e-7, true, false],
    ]);
  });

  it("binds nested arrays and NULLs inside arrays", async () => {
    const conn = await open();
    const res = await conn.query(
      "SELECT {a:Array(Array(UInt8))}, {b:Array(UInt8)}, {c:Array(Nullable(UInt8))}",
      { params: { a: [[1, 2], [3]], b: [], c: [1, null] } },
    );
    expect(await rows(res)).toEqual([[[[1, 2], [3]], [], [1, null]]]);
  });

  it("round-trips strings with escapes through String, Nullable and Array params", async () => {
    const conn = await open();
    const values = [
      "a\\nb\\tc",
      "line\nbreak",
      "tab\there",
      "\\N",
      "O'Brien",
      "back\\slash",
      "\\\\",
      "quote' and \\' mix",
      "cr\r nul\0 bs\b ff\f",
      // URL-significant characters and non-ASCII text (HTTP sends params in the URL).
      "a+b c&d=e%f#g?h",
      "héllo, 世界 🎉",
    ];
    for (const v of values) {
      const res = await conn.query(
        "SELECT {s:String}, {n:Nullable(String)}, {a:Array(String)}, {an:Array(Nullable(String))}",
        { params: { s: v, n: v, a: [v, v], an: [null, v] } },
      );
      expect({ v, got: await rows(res) }).toEqual({ v, got: [[v, v, [v, v], [null, v]]] });
    }
  });

  for (const tz of ["UTC", "Asia/Tehran"]) {
    it(`binds a Date as an absolute instant to DateTime and DateTime64 (session_timezone ${tz})`, async () => {
      const conn = await open();
      const settings = { session_timezone: tz };
      const whole = [new Date(1704067200000), new Date(5000), new Date(0)];
      for (const d of whole) {
        const res = await conn.query(
          "SELECT toUnixTimestamp({d:DateTime}), toUnixTimestamp({u:DateTime('UTC')})",
          { params: { d, u: d }, settings },
        );
        expect({ d, got: await rows(res) }).toEqual({
          d,
          got: [[d.getTime() / 1000, d.getTime() / 1000]],
        });
      }
      const instants = [
        ...whole,
        new Date(1704067200123),
        new Date(5250),
        new Date(-1750),
        new Date(-86400000),
        new Date(Date.UTC(1900, 0, 1, 0, 0, 0, 1)),
        new Date(Date.UTC(2106, 1, 8)),
        new Date(Date.UTC(2500, 0, 1)),
      ];
      for (const d of instants) {
        const res = await conn.query(
          "SELECT toUnixTimestamp64Milli({d:DateTime64(3)}), toUnixTimestamp64Milli({u:DateTime64(3, 'UTC')})",
          { params: { d, u: d }, settings },
        );
        const ms = BigInt(d.getTime());
        expect({ d, got: await rows(res) }).toEqual({ d, got: [[ms, ms]] });
      }
      // Version rule BARE_SUBSECOND_EPOCH_IN_ARRAY: 25.8 and 26.3 refuse new Date(-250) here.
      const inArray = BARE_SUBSECOND_EPOCH_IN_ARRAY ? [...instants, new Date(-250)] : instants;
      const arr = await conn.query(
        "SELECT arrayMap(x -> toUnixTimestamp(x), {a:Array(DateTime)}), arrayMap(x -> toUnixTimestamp64Milli(x), {b:Array(DateTime64(3))})",
        { params: { a: whole, b: inArray }, settings },
      );
      expect(await rows(arr)).toEqual([
        [whole.map((d) => d.getTime() / 1000), inArray.map((d) => BigInt(d.getTime()))],
      ]);
      if (!BARE_SUBSECOND_EPOCH_IN_ARRAY) {
        const sub = conn.query("SELECT {b:Array(DateTime64(3))}", {
          params: { b: [new Date(-250)] },
          settings,
        });
        await expect(sub).rejects.toBeInstanceOf(ClickHouseError);
        await expect(sub).rejects.toMatchObject({ code: 130 }); // CANNOT_READ_ARRAY_FROM_TEXT
      }
    });
  }

  it("a DateTime refuses a Date past its range", async () => {
    const conn = await open();
    const query = (d: Date) =>
      conn.query("SELECT toUnixTimestamp({d:DateTime}), toUnixTimestamp({a:Array(DateTime)}[1])", {
        params: { d, a: [d] },
      });
    expect(await rows(await query(new Date(4294967295000)))).toEqual([[4294967295, 4294967295]]);
    const past = new Date(4294967296000);
    await expect(query(past)).rejects.toBeInstanceOf(ClickHouseError);
    await expect(
      conn.query("SELECT {a:Array(DateTime)}", { params: { a: [past] } }),
    ).rejects.toBeInstanceOf(ClickHouseError);
  });

  it("binds a calendar day to a Date placeholder as a 'YYYY-MM-DD' string", async () => {
    const conn = await open();
    const res = await conn.query("SELECT toString({d:Date})", {
      params: { d: "2024-01-02" },
      settings: { session_timezone: "Asia/Tehran" },
    });
    expect(await rows(res)).toEqual([["2024-01-02"]]);
  });

  it("splits a result by max_block_size and reports progress", async () => {
    const conn = await open();
    let progress = 0;
    const res = await conn.query("SELECT number FROM numbers(10000)", {
      settings: { max_block_size: 1000 },
      onProgress: () => {
        progress++;
      },
    });
    let blocks = 0;
    let total = 0;
    for await (const b of res) {
      blocks++;
      total += b.rows;
    }
    expect(blocks).toBeGreaterThanOrEqual(10);
    expect(total).toBe(10000);
    expect(progress).toBeGreaterThanOrEqual(1);
  });

  it("gives an empty, finished result for DDL", async () => {
    const conn = await open();
    const res = await conn.query("DROP TABLE IF EXISTS chconn_ts_query_none");
    expect(res.columns).toEqual([]);
    expect(conn.state).toBe("idle");
    expect(await rows(res)).toEqual([]);
    expect(await one(conn, "SELECT 1")).toBe(1);
  });

  // Native over HTTP sends no block for an empty result (probed on 26.8): no header, no columns.
  it("gives no blocks for a 0-row SELECT; columns only over TCP", async () => {
    const conn = await open();
    const res = await conn.query("SELECT number FROM numbers(10) WHERE 0");
    expect(res.columns).toEqual(transport === "tcp" ? [{ name: "number", type: "UInt64" }] : []);
    let blocks = 0;
    for await (const _ of res) blocks++;
    expect(blocks).toBe(0);
    expect(conn.state).toBe("idle");
  });

  it("throws TypeError when iterated twice; cancel after the end is a no-op", async () => {
    const conn = await open();
    const res = await conn.query("SELECT 1");
    await rows(res);
    expect(() => res[Symbol.asyncIterator]()).toThrow(TypeError);
    await res.cancel();
    expect(conn.state).toBe("idle");
  });

  it("cancels on break and on dispose, then the connection is reusable", async () => {
    const conn = await open();
    const res = await conn.query("SELECT number FROM numbers(100000000)", {
      settings: { max_block_size: 1000 },
    });
    for await (const b of res) {
      expect(b.rows).toBeGreaterThan(0);
      break;
    }
    expect(conn.state).toBe("idle");
    {
      await using r2 = await conn.query("SELECT number FROM numbers(100000000)");
      expect(r2.columns).toHaveLength(1);
    }
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT 7")).toBe(7);
  });

  it("rejects with the abort reason and stays usable", async () => {
    const conn = await open();
    const ac = new AbortController();
    const res = await conn.query(
      "SELECT sleepEachRow(0.1) FROM numbers(100) SETTINGS max_block_size=1",
      {
        signal: ac.signal,
      },
    );
    const reason = new Error("stop");
    setTimeout(() => ac.abort(reason), 150);
    expect(await caught(rows(res))).toBe(reason);
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT 1")).toBe(1);
  });

  // A counter of the TCP receiver (HTTP decodes through driveDecoder).
  it.runIf(transport === "tcp")(
    "decodes > 8 MiB of compressed strings with bounded decode attempts",
    async () => {
      const conn = await open({ compression: "lz4" });
      const before = decodeAttempts(conn);
      const res = await conn.query("SELECT repeat('x', 1000) FROM numbers(10000)");
      let blocks = 0;
      let bytes = 0;
      for await (const b of res) {
        blocks++;
        const s = b.columns[0];
        for (let i = 0; i < b.rows; i++) bytes += String(s?.at(i)).length;
      }
      expect(bytes).toBe(10_000_000);
      expect(blocks).toBeGreaterThanOrEqual(1);
      expect((decodeAttempts(conn) - before) / blocks).toBeLessThanOrEqual(30);
      expect(conn.state).toBe("idle");
      expect(await one(conn, "SELECT 1")).toBe(1);
    },
  );

  for (const compression of ["lz4", "zstd", "none"] as const) {
    it(`decodes ~10 MB of incompressible strings in one block (${compression})`, async () => {
      const conn = await open({ compression });
      const before = transport === "tcp" ? decodeAttempts(conn) : 0;
      const res = await conn.query(
        "SELECT randomPrintableASCII(1000) AS s FROM numbers(10000) SETTINGS max_block_size = 10000",
      );
      let blocks = 0;
      let rowCount = 0;
      let maxRows = 0;
      for await (const b of res) {
        blocks++;
        rowCount += b.rows;
        maxRows = Math.max(maxRows, b.rows);
        const s = b.column("s");
        for (let i = 0; i < b.rows; i++) expect(String(s.at(i)).length).toBe(1000);
      }
      expect(rowCount).toBe(10000);
      // The TCP receiver's counter.
      if (transport === "tcp") {
        expect((decodeAttempts(conn) - before) / blocks).toBeLessThanOrEqual(30);
      }
      // Frames per block, inferred: ClickHouse compresses its output in frames of at most
      // max_compress_block_size (default 1 MiB) uncompressed, so a block holding >= 1 MiB of
      // string data must span several frames. (Temporary counters measured, for the whole query
      // with lz4, 19-21 LZ4 frames and 155 socket chunks for this one ~10 MB block.)
      expect(maxRows * 1000).toBeGreaterThan(1024 * 1024);
      expect(conn.state).toBe("idle");
      expect(await one(conn, "SELECT 1")).toBe(1);
    });
  }
});
