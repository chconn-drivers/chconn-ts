import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { type ConnectOptions, parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import type { InsertStream } from "../../src/client/insert.js";
import type { Column } from "../../src/columns/column.js";
import { createColumn } from "../../src/columns/factory.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { ChconnError, StatementClosedError } from "../../src/errors.js";
import { appendColumns, TRANSPORTS, urlOf } from "./transports.js";
import { TYPES } from "./v1-types.js";

const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function openAt(url: string, extra: ConnectOptions = {}): Promise<Connection> {
  const conn = await connect({ ...parseConnectionUrl(url), ...extra });
  conns.push(conn);
  return conn;
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

async function rows(conn: Connection, sql: string): Promise<unknown[][]> {
  const out: unknown[][] = [];
  for await (const b of await conn.query(sql)) {
    for (let i = 0; i < b.rows; i++) out.push(b.columns.map((c) => c.at(i)));
  }
  return out;
}

async function one(conn: Connection, sql: string): Promise<unknown> {
  return (await rows(conn, sql))[0]?.[0];
}

function col(type: string, values: unknown[]): Column<unknown> {
  const c = createColumn(type);
  for (const v of values) c.append(v);
  return c;
}

/** Data packets the stream has sent (internal counter). */
const sent = (s: InsertStream): number => (s as unknown as { dataPackets: number }).dataPackets;

async function table(conn: Connection, name: string, ddl: string): Promise<void> {
  await conn.exec(`DROP TABLE IF EXISTS ${name}`);
  await conn.exec(`CREATE TABLE ${name} ${ddl}`, {
    settings: { allow_suspicious_low_cardinality_types: 1, flatten_nested: 0 },
  });
}

describe.each(TRANSPORTS)("Connection.insert over %s (integration)", (transport) => {
  const open = (extra: ConnectOptions = {}) => openAt(urlOf(transport), extra);

  it("stores dates outside 1900 to 2299 exactly", async () => {
    const conn = await open();
    const t = "chconn_ts_insert_far_dates";
    await table(conn, t, "(d Date32, t DateTime64(3, 'UTC')) ENGINE = MergeTree ORDER BY tuple()");
    const vals = [-8.64e15, -62_167_219_200_000, -3e12, 10_413_792_000_000, 8.64e15].map(
      (ms) => new Date(ms),
    );
    await conn.insert(`INSERT INTO ${t}`, {
      d: col("Date32", vals),
      t: col("DateTime64(3, 'UTC')", vals),
    });
    // The server's text of them is another date before 26.7: compare the stored numbers.
    const got = await rows(conn, `SELECT d, toInt32(d), t, reinterpretAsInt64(t) FROM ${t}`);
    const day = (v: Date) => Math.floor(v.getTime() / 86_400_000);
    expect(got).toEqual(
      vals.map((v) => [new Date(day(v) * 86_400_000), day(v), v, BigInt(v.getTime())]),
    );
    await conn.exec(`DROP TABLE ${t}`);
  });

  for (const compression of ["none", "lz4", "zstd"] as const) {
    it(`round-trips every v1 type through a table (compression ${compression})`, async () => {
      const conn = await open({ compression });
      const t = `chconn_ts_insert_types_${compression}`;
      await table(
        conn,
        t,
        `(${TYPES.map(([, type], i) => `c${i} ${type}`).join(", ")}) ENGINE = Memory`,
      );
      const columns: Record<string, Column<unknown>> = {};
      // Two identical rows: the LowCardinality(Nullable(String)) column is all null.
      TYPES.forEach(([, type, value], i) => {
        columns[`c${i}`] = col(type, [value, value]);
      });
      await conn.insert(`INSERT INTO ${t} VALUES`, columns);
      expect(conn.state).toBe("idle");
      const got = await rows(conn, `SELECT * FROM ${t}`);
      expect(got).toHaveLength(2);
      for (const row of got) {
        TYPES.forEach(([expr, , value], i) => {
          expect({ expr, value: row[i] }).toEqual({ expr, value });
        });
      }
      // insert never resets the caller's columns.
      expect(columns.c0?.length).toBe(2);
      await conn.exec(`DROP TABLE ${t}`);
    });
  }

  it("accepts an all-null LowCardinality(Nullable(String)) column", async () => {
    const conn = await open();
    await table(
      conn,
      "chconn_ts_insert_lcn",
      "(s LowCardinality(Nullable(String))) ENGINE = Memory",
    );
    await conn.insert("INSERT INTO chconn_ts_insert_lcn VALUES", {
      s: col("LowCardinality(Nullable(String))", [null, null, null]),
    });
    expect(await rows(conn, "SELECT s, isNull(s) FROM chconn_ts_insert_lcn")).toEqual([
      [null, 1],
      [null, 1],
      [null, 1],
    ]);
    await conn.exec("DROP TABLE chconn_ts_insert_lcn");
  });

  it("round-trips Nested", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_insert_nested", "(n Nested(a UInt8, b String)) ENGINE = Memory");
    const value = [
      { a: 1, b: "x" },
      { a: 2, b: "y" },
    ];
    await conn.insert("INSERT INTO chconn_ts_insert_nested VALUES", {
      n: col("Nested(a UInt8, b String)", [value, []]),
    });
    expect(await rows(conn, "SELECT n FROM chconn_ts_insert_nested")).toEqual([[value], [[]]]);
    await conn.exec("DROP TABLE chconn_ts_insert_nested");
  });

  it("sends nothing for a 0-row write", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_insert_empty", "(a UInt8) ENGINE = Memory");
    await conn.insert("INSERT INTO chconn_ts_insert_empty VALUES", { a: createColumn("UInt8") });
    const s = await conn.insertStream("INSERT INTO chconn_ts_insert_empty VALUES");
    await s.write({ a: createColumn("UInt8") });
    await s.end();
    expect(sent(s)).toBe(0);
    expect(await one(conn, "SELECT count() FROM chconn_ts_insert_empty")).toBe(0n);
    await conn.exec("DROP TABLE chconn_ts_insert_empty");
  });

  it("reorders columns to the header order", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_insert_order", "(a UInt8, b String, c UInt64) ENGINE = Memory");
    const s = await conn.insertStream("INSERT INTO chconn_ts_insert_order VALUES");
    // No insert header over HTTP, so no columns; the server matches them by name.
    expect(s.columns).toEqual(
      transport === "tcp"
        ? [
            { name: "a", type: "UInt8" },
            { name: "b", type: "String" },
            { name: "c", type: "UInt64" },
          ]
        : [],
    );
    await s.write({
      c: col("UInt64", [7n, 8n]),
      a: col("UInt8", [1, 2]),
      b: col("String", ["x", "y"]),
    });
    await s.end();
    expect(await rows(conn, "SELECT a, b, c FROM chconn_ts_insert_order ORDER BY a")).toEqual([
      [1, "x", 7n],
      [2, "y", 8n],
    ]);
    await conn.exec("DROP TABLE chconn_ts_insert_order");
  });

  // HTTP inserts have no server header: the server validates the columns (http-insert.test.ts), and a missing one gets its default.
  it.runIf(transport === "tcp")(
    "rejects missing, extra, mistyped and unequal columns before sending, and stays usable",
    async () => {
      const conn = await open();
      await table(conn, "chconn_ts_insert_bad", "(id UInt64, s String) ENGINE = Memory");
      const sql = "INSERT INTO chconn_ts_insert_bad VALUES";
      const cases: [Record<string, Column<unknown>>, RegExp][] = [
        [{ id: col("UInt64", [1n]) }, /missing.*"s"/],
        [{ id: col("UInt64", [1n]), s: col("String", ["a"]), x: col("UInt8", [1]) }, /extra.*"x"/],
        [{ id: col("String", ["1"]), s: col("String", ["a"]) }, /"id".*UInt64.*String/],
        [{ id: col("UInt64", [1n, 2n]), s: col("String", ["a"]) }, /rows/],
      ];
      for (const [columns, message] of cases) {
        const s = await conn.insertStream(sql);
        const err = await caught(s.write(columns));
        expect(err).toBeInstanceOf(RangeError);
        expect(String(err)).toMatch(message);
        expect(sent(s)).toBe(0);
        await s[Symbol.asyncDispose]();
        expect(conn.state).toBe("idle");
        // insert() too: it disposes the stream itself.
        expect(await caught(conn.insert(sql, columns))).toBeInstanceOf(RangeError);
        expect(conn.state).toBe("idle");
      }
      expect(await one(conn, "SELECT count() FROM chconn_ts_insert_bad")).toBe(0n);
      await conn.exec("DROP TABLE chconn_ts_insert_bad");
    },
  );

  // HTTP inserts have no server header: untyped append needs `into` (the next test runs on both).
  it.runIf(transport === "tcp")("streams 200k appended rows in blocks of 50k", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_insert_stream", "(n UInt64, s String) ENGINE = Memory");
    const s = await conn.insertStream("INSERT INTO chconn_ts_insert_stream VALUES", {
      blockRows: 50_000,
    });
    let waits = 0;
    for (let i = 0; i < 200_000; i++) {
      if (!s.append(BigInt(i), `r${i}`)) {
        waits++;
        await s.flush();
      }
    }
    expect(waits).toBe(4); // append returns false on the row that queues each block
    await s.end();
    expect(sent(s)).toBe(4);
    expect(conn.state).toBe("idle");
    expect(
      await rows(
        conn,
        "SELECT count(), sum(n), countIf(s = concat('r', toString(n))) FROM chconn_ts_insert_stream",
      ),
    ).toEqual([[200_000n, 19_999_900_000n, 200_000n]]);
    await conn.exec("DROP TABLE chconn_ts_insert_stream");
  });

  it("streams 200k appended rows into caller-owned `into` columns", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_insert_into", "(n UInt64, s String) ENGINE = Memory");
    const n = createColumn("UInt64");
    const str = createColumn("String");
    // The column list names the `into` columns over HTTP.
    const s = await conn.insertStream("INSERT INTO chconn_ts_insert_into (n, s) VALUES", {
      into: [n, str],
      blockRows: 50_000,
    });
    for (let i = 0; i < 200_000; i++) s.append(BigInt(i), `r${i}`);
    await s.flush();
    expect(n.length).toBe(0); // sent blocks reset the `into` columns
    await s.end();
    expect(sent(s)).toBe(4);
    expect(
      await rows(
        conn,
        "SELECT count(), sum(n), countIf(s = concat('r', toString(n))) FROM chconn_ts_insert_into",
      ),
    ).toEqual([[200_000n, 19_999_900_000n, 200_000n]]);
    await conn.exec("DROP TABLE chconn_ts_insert_into");
  });

  it("keeps ZSTD blocks in order while many are compressed at once", async () => {
    const conn = await open({ compression: "zstd" });
    await table(conn, "chconn_ts_insert_zstd_order", "(n UInt64, s String) ENGINE = Memory");
    const n = createColumn("UInt64");
    const str = createColumn("String");
    const s = await conn.insertStream("INSERT INTO chconn_ts_insert_zstd_order (n, s) VALUES", {
      into: [n, str],
      blockRows: 1_000,
    });
    // No flush between blocks: up to 100 blocks are compressing or queued at once.
    for (let i = 0; i < 100_000; i++) s.append(BigInt(i), `r${i}`);
    await s.end();
    expect(sent(s)).toBe(100);
    expect(
      await rows(
        conn,
        "SELECT count(), countIf(n != rowNumberInAllBlocks()), countIf(s != concat('r', toString(n))) " +
          "FROM chconn_ts_insert_zstd_order SETTINGS max_threads = 1",
      ),
    ).toEqual([[100_000n, 0n, 0n]]);
    await conn.exec("DROP TABLE chconn_ts_insert_zstd_order");
  });

  // HTTP inserts have no server header to check `into` types against; HTTP checks the count against the column list (http-insert.test.ts).
  it.runIf(transport === "tcp")("rejects mismatched `into` columns and stays usable", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_insert_into_bad", "(n UInt64, s String) ENGINE = Memory");
    const sql = "INSERT INTO chconn_ts_insert_into_bad VALUES";
    const typeErr = await caught(
      conn.insertStream(sql, { into: [createColumn("UInt64"), createColumn("UInt8")] }),
    );
    expect(typeErr).toBeInstanceOf(RangeError);
    expect(String(typeErr)).toMatch(/"s".*String.*UInt8/);
    expect(conn.state).toBe("idle");
    expect(await caught(conn.insertStream(sql, { into: [createColumn("UInt64")] }))).toBeInstanceOf(
      RangeError,
    );
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT 42")).toBe(42);
    await conn.exec("DROP TABLE chconn_ts_insert_into_bad");
  });

  it("names the column and the row of a value that append refuses", async () => {
    const conn = await open();
    const t = "chconn_ts_insert_append_errors";
    await table(conn, t, "(n UInt8, a Array(UInt8)) ENGINE = Memory");
    // One row is in the columns before the first append; a block is sent after two rows.
    const into = [col("UInt8", [9]), col("Array(UInt8)", [[9]])];
    const s = await conn.insertStream(`INSERT INTO ${t} (n, a) VALUES`, { into, blockRows: 3 });
    const message = (...row: unknown[]) => {
      try {
        s.append(...row);
      } catch (e) {
        expect(e).toBeInstanceOf(RangeError);
        return (e as Error).message;
      }
      throw new Error("expected a throw");
    };
    expect(message(300, [])).toBe('300 is not a valid UInt8 (column "n", row 0)');
    for (let i = 0; i < 4; i++) {
      expect(message(i, [1, 2, 300])).toBe(`300 is not a valid UInt8 (column "a", row ${i})`);
      s.append(i, [i]);
    }
    await s.end();
    expect(await one(conn, `SELECT groupArray(n) FROM ${t}`)).toEqual([9, 0, 1, 2, 3]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("refuses a FixedString of another length that starts as one in the dictionary", async () => {
    const conn = await open();
    const t = "chconn_ts_insert_lc_fixed";
    const types = ["LowCardinality(FixedString(3))", "LowCardinality(Nullable(FixedString(3)))"];
    await table(conn, t, `(a ${types[0]}, b ${types[1]}) ENGINE = Memory`);
    const into = types.map((type) => createColumn(type));
    const s = await conn.insertStream(`INSERT INTO ${t} (a, b) VALUES`, { into });
    const [good, long] = [Buffer.from("wxy"), Buffer.from("wxyz")];
    s.append(good, good);
    expect(() => s.append(long, good)).toThrow('expected 3 bytes, got 4 (column "a", row 1)');
    expect(() => s.append(good, long)).toThrow('expected 3 bytes, got 4 (column "b", row 1)');
    s.append(good, null);
    await s.end();
    expect(await rows(conn, `SELECT toString(a), toString(b) FROM ${t}`)).toEqual([
      ["wxy", "wxy"],
      ["wxy", null],
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  // HTTP inserts have no server header: untyped append needs `into`.
  it.runIf(transport === "tcp")(
    "checks append arity and values, leaving the buffered rows unchanged",
    async () => {
      const conn = await open();
      await table(conn, "chconn_ts_insert_append", "(n UInt8, s String) ENGINE = Memory");
      const s = await conn.insertStream("INSERT INTO chconn_ts_insert_append VALUES");
      s.append(1, "a");
      expect(() => s.append(2)).toThrow(RangeError);
      expect(() => s.append(2, 3)).toThrow(RangeError); // n accepted, s rejected: n rolled back
      expect(() => s.append(300, "c")).toThrow(RangeError);
      s.append(4, "d");
      await s.end();
      expect(await rows(conn, "SELECT n, s FROM chconn_ts_insert_append ORDER BY n")).toEqual([
        [1, "a"],
        [4, "d"],
      ]);
      await conn.exec("DROP TABLE chconn_ts_insert_append");
    },
  );

  it("rejects end() with ClickHouseError on a server-side rejection and stays usable", async () => {
    const conn = await open();
    await table(
      conn,
      "chconn_ts_insert_check",
      "(n UInt8, CONSTRAINT small CHECK n < 10) ENGINE = Memory",
    );
    const err = await caught(
      conn.insert("INSERT INTO chconn_ts_insert_check VALUES", { n: col("UInt8", [1, 50]) }),
    );
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).codeName).toBe("VIOLATED_CONSTRAINT");
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT count() FROM chconn_ts_insert_check")).toBe(0n);
    await conn.exec("DROP TABLE chconn_ts_insert_check");
  });

  // HTTP inserts have no server header: insertStream() cannot learn the statement takes no data; the server runs it.
  it.runIf(transport === "tcp")(
    "refuses INSERT … SELECT and leaves the connection idle",
    async () => {
      const conn = await open();
      await table(conn, "chconn_ts_insert_select", "(n UInt64) ENGINE = Memory");
      const err = await caught(
        conn.insertStream("INSERT INTO chconn_ts_insert_select SELECT number FROM numbers(3)"),
      );
      expect(err).toBeInstanceOf(RangeError);
      expect((err as Error).message).toBe("statement does not accept data; use exec()");
      expect(conn.state).toBe("idle");
      expect(await one(conn, "SELECT count() FROM chconn_ts_insert_select")).toBe(3n);
      await conn.exec("DROP TABLE chconn_ts_insert_select");
    },
  );

  // TCP learns from the server that the statement takes no data, after running it; HTTP has no
  // insert header, so it refuses a statement that is not an INSERT before sending it.
  it("refuses DDL with RangeError (TCP: after the server has run it; HTTP: before sending)", async () => {
    const conn = await open();
    await conn.exec("DROP TABLE IF EXISTS chconn_ts_insert_ddl");
    const err = await caught(
      conn.insert("CREATE TABLE chconn_ts_insert_ddl (n UInt64) ENGINE = Memory", {}),
    );
    expect(err).toBeInstanceOf(RangeError);
    expect((err as Error).message).toBe("statement does not accept data; use exec()");
    expect(conn.state).toBe("idle");
    expect(await one(conn, "EXISTS TABLE chconn_ts_insert_ddl")).toBe(transport === "tcp" ? 1 : 0);
    await conn.exec("DROP TABLE IF EXISTS chconn_ts_insert_ddl");
  });

  // HTTP inserts have no server header: insertStream() resolves at once and the error comes from end() (http-insert.test.ts).
  it.runIf(transport === "tcp")(
    "rejects with ClickHouseError for an unknown table and stays usable",
    async () => {
      const conn = await open();
      const err = await caught(conn.insertStream("INSERT INTO chconn_ts_no_such_table VALUES"));
      expect(err).toBeInstanceOf(ClickHouseError);
      expect(conn.state).toBe("idle");
      expect(await one(conn, "SELECT 1")).toBe(1);
    },
  );

  it("inserts through WITH … INSERT: JSONEachRow on both, Native over TCP only", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_insert_with", "(a UInt8) ENGINE = Memory");
    const sql = "WITH 1 AS x INSERT INTO chconn_ts_insert_with (a)";
    const native = conn.insert(sql, { a: col("UInt8", [3, 4]) });
    if (transport === "tcp") {
      await native;
    } else {
      // Probed on 26.8: over HTTP the server reads the body of a WITH … INSERT as SQL text, so a
      // Native (binary) body is a syntax error (code 62); text formats such as JSONEachRow work.
      const err = await caught(native);
      expect(err).toBeInstanceOf(ClickHouseError);
      expect((err as ClickHouseError).code).toBe(62);
    }
    expect(conn.state).toBe("idle");
    await conn.insert(sql, { format: "JSONEachRow", values: [{ a: 5 }] });
    expect(await rows(conn, "SELECT a FROM chconn_ts_insert_with ORDER BY a")).toEqual(
      transport === "tcp" ? [[3], [4], [5]] : [[5]],
    );
    await conn.exec("DROP TABLE chconn_ts_insert_with");
  });

  it("inserts a 5 MiB string column with lz4", async () => {
    const conn = await open({ compression: "lz4" });
    await table(conn, "chconn_ts_insert_lz4", "(s String) ENGINE = Memory");
    let seed = 1;
    const chars: string[] = [];
    for (let i = 0; i < 5 * 1024 * 1024; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      chars.push(String.fromCharCode(33 + (seed % 90)));
    }
    const big = chars.join("");
    await conn.insert("INSERT INTO chconn_ts_insert_lz4 VALUES", { s: col("String", [big, "x"]) });
    const got = await rows(conn, "SELECT s FROM chconn_ts_insert_lz4 ORDER BY length(s) DESC");
    expect(got).toHaveLength(2);
    expect(got[0]?.[0] === big).toBe(true);
    expect(got[1]).toEqual(["x"]);
    await conn.exec("DROP TABLE chconn_ts_insert_lz4");
  });

  it("on dispose without end(), commits nothing more and leaves the connection usable or closed", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_insert_dispose", "(n UInt64) ENGINE = MergeTree ORDER BY n");
    {
      // Untyped appends over TCP, `into` over HTTP.
      await using s = await conn.insertStream(
        transport === "tcp"
          ? "INSERT INTO chconn_ts_insert_dispose VALUES"
          : "INSERT INTO chconn_ts_insert_dispose (n) VALUES",
        { blockRows: 10, ...appendColumns(transport, "UInt64") },
      );
      for (let i = 0; i < 10; i++) s.append(BigInt(i)); // sent as one block
      await s.flush();
      for (let i = 10; i < 15; i++) s.append(BigInt(i)); // buffered, never sent
    }
    expect(conn.state).not.toBe("busy");
    // A dropped HTTP request leaves the connection idle.
    if (transport === "http") expect(conn.state).toBe("idle");
    const check = conn.state === "idle" ? conn : await open();
    const committed = await one(check, "SELECT count() FROM chconn_ts_insert_dispose");
    // Documented in InsertStream: a cancelled insert commits no block.
    expect(committed).toBe(0n);
    await new Promise((r) => setTimeout(r, 500));
    expect(await one(check, "SELECT count() FROM chconn_ts_insert_dispose")).toBe(committed);
    await check.exec("DROP TABLE chconn_ts_insert_dispose");
  });

  it("throws StatementClosedError on use after end() or after a cancel", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_insert_closed", "(n UInt64) ENGINE = Memory");
    const ended = await conn.insertStream("INSERT INTO chconn_ts_insert_closed (n)");
    await ended.end();
    expect(() => ended.append(1n)).toThrow(StatementClosedError);
    await expect(ended.flush()).rejects.toBeInstanceOf(StatementClosedError);
    const cancelled = await conn.insertStream("INSERT INTO chconn_ts_insert_closed (n)");
    await cancelled[Symbol.asyncDispose]();
    const err = await caught(cancelled.flush());
    expect(err).toBeInstanceOf(StatementClosedError);
    expect(err).toBeInstanceOf(ChconnError);
    expect((err as Error).message).toBe("the insert stream was cancelled");
    expect(await one(conn, "SELECT count() FROM chconn_ts_insert_closed")).toBe(0n);
    await conn.exec("DROP TABLE chconn_ts_insert_closed");
  });

  it("cancels on abort, rejecting with the reason, and stays usable", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_insert_abort", "(n UInt64) ENGINE = Memory");
    const ac = new AbortController();
    // Untyped appends over TCP, `into` over HTTP.
    const s = await conn.insertStream(
      transport === "tcp"
        ? "INSERT INTO chconn_ts_insert_abort VALUES"
        : "INSERT INTO chconn_ts_insert_abort (n) VALUES",
      { signal: ac.signal, ...appendColumns(transport, "UInt64") },
    );
    s.append(1n);
    const reason = new Error("stop");
    ac.abort(reason);
    expect(await caught(s.end())).toBe(reason);
    expect(() => s.append(2n)).toThrow(reason);
    expect(conn.state).not.toBe("busy");
    if (conn.state === "idle") expect(await one(conn, "SELECT 1")).toBe(1);
    const check = conn.state === "idle" ? conn : await open();
    expect(await one(check, "SELECT count() FROM chconn_ts_insert_abort")).toBe(0n);
    await check.exec("DROP TABLE chconn_ts_insert_abort");
  });
});

/** Rejects with "timed out" if `p` has not settled within `ms` (a hang shows as a failure). */
function within<T>(p: Promise<T>, ms = 5_000): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
  ]);
}

describe.each(TRANSPORTS)(
  "exec() and query() on an INSERT that awaits data over %s (integration)",
  (transport) => {
    const open = (extra: ConnectOptions = {}) => openAt(urlOf(transport), extra);
    const T = "chconn_ts_await_data";
    // TableColumns is not sent with input_format_defaults_for_omitted_fields = 0: the statement
    // text is the signal then.
    const variants: [string, Record<string, number>][] = [
      [`INSERT INTO ${T} VALUES`, {}],
      [`INSERT INTO ${T} FORMAT Native`, {}],
      [`insert into ${T} (a) settings async_insert = 0 values`, {}],
      [`INSERT INTO ${T} VALUES`, { input_format_defaults_for_omitted_fields: 0 }],
      [
        `/* lead */ -- line\n INSERT INTO ${T} FORMAT Native`,
        { input_format_defaults_for_omitted_fields: 0 },
      ],
      [`INSERT INTO ${T} SELECT a, b FROM input('a UInt64, b String') FORMAT Native`, {}],
    ];

    for (const engine of ["Memory", "MergeTree ORDER BY a"]) {
      for (const [sql, settings] of variants) {
        it(`exec() completes a zero-row insert: ${JSON.stringify(sql)} ${JSON.stringify(settings)} into ${engine}`, async () => {
          const conn = await open();
          await table(conn, T, `(a UInt64, b String DEFAULT 'x') ENGINE = ${engine}`);
          await within(conn.exec(sql, { settings }));
          expect(conn.state).toBe("idle");
          expect(await one(conn, `SELECT count() FROM ${T}`)).toBe(0n);
          await conn.exec(`DROP TABLE ${T}`);
        });

        it(`query() rejects with RangeError and inserts nothing: ${JSON.stringify(sql)} ${JSON.stringify(settings)} into ${engine}`, async () => {
          const conn = await open();
          await table(conn, T, `(a UInt64, b String DEFAULT 'x') ENGINE = ${engine}`);
          const err = await within(caught(conn.query(sql, { settings })));
          expect(err).toBeInstanceOf(RangeError);
          expect((err as Error).message).toBe(
            "statement expects data; use insert() or insertStream()",
          );
          expect(conn.state).toBe("idle");
          expect(await one(conn, `SELECT count() FROM ${T}`)).toBe(0n);
          await conn.exec(`DROP TABLE ${T}`);
        });
      }
    }

    it("still runs INSERT … SELECT and inline VALUES through exec() and query()", async () => {
      const conn = await open();
      await table(conn, T, "(a UInt64, b String DEFAULT 'x') ENGINE = Memory");
      await conn.exec(`INSERT INTO ${T} (a) SELECT number FROM numbers(2)`);
      await conn.exec(`INSERT INTO ${T} VALUES (7, 'v')`);
      const res = await conn.query(`INSERT INTO ${T} (a) VALUES (8)`);
      expect(res.columns).toEqual([]);
      for await (const _ of res) {
        // no blocks
      }
      expect(conn.state).toBe("idle");
      expect(await one(conn, `SELECT count() FROM ${T}`)).toBe(4n);
      await conn.exec(`DROP TABLE ${T}`);
    });
  },
);
