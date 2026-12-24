import { afterEach, describe, expect, inject, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { type ConnectOptions, parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { ConnectionBusyError, ConnectionClosedError } from "../../src/errors.js";
import { expectMidBodyError } from "./version-rules.js";

const url = inject("chHttpUrl");
const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function open(extra: string | ConnectOptions = {}): Promise<Connection> {
  const conn = await connect(
    typeof extra === "string" ? extra : { ...parseConnectionUrl(url), ...extra },
  );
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

describe("HttpConnection (integration)", () => {
  it("connects over HTTP and reads the server info", async () => {
    const conn = await open(url);
    expect(conn.serverInfo.name).toBe("ClickHouse");
    expect(conn.serverInfo.major).toBe(inject("chVersion").major);
    expect(conn.serverInfo.minor).toBe(inject("chVersion").minor);
    expect(conn.serverInfo.timezone).not.toBe("");
    expect(conn.serverInfo.displayName).not.toBe("");
    expect(conn.revision).toBeUndefined();
    expect(conn.serverInfo.revision).toBeUndefined();
    expect(conn.state).toBe("idle");
  });

  it("connect() rejects with the abort reason, before or during the connect", async () => {
    const reason = new Error("early");
    expect(await caught(connect(url, { signal: AbortSignal.abort(reason) }))).toBe(reason);
    const ac = new AbortController();
    const p = caught(connect(url, { signal: ac.signal }));
    const late = new Error("late");
    ac.abort(late);
    expect(await p).toBe(late);
  });

  it("pings", async () => {
    const conn = await open();
    await conn.ping();
    await conn.ping();
    expect(conn.state).toBe("idle");
  });

  for (const compression of ["none", "lz4", "zstd"] as const) {
    it(`creates and drops a table (compression ${compression})`, async () => {
      const conn = await open({ compression });
      const table = `chconn_ts_http_exec_${compression}`;
      await conn.exec(`DROP TABLE IF EXISTS ${table}`);
      await conn.exec(`CREATE TABLE ${table} (id UInt64, s String) ENGINE = Memory`);
      await conn.exec(`INSERT INTO ${table} SELECT number, toString(number) FROM numbers(10)`);
      await conn.exec(`SELECT * FROM ${table}`);
      await conn.exec("SELECT number FROM numbers(1000000)");
      await conn.exec(`DROP TABLE ${table}`);
      await conn.ping();
    });

    it(`rejects a server exception mid-body with ClickHouseError (compression ${compression})`, async () => {
      const conn = await open({ compression });
      const err = await caught(
        conn.exec(
          "SELECT number, throwIf(number = 300000) FROM numbers(1000000) SETTINGS max_block_size = 1000",
        ),
      );
      expectMidBodyError(err);
      expect(conn.state).toBe("idle");
      await conn.exec("SELECT 1");
    });
  }

  it("rejects a server exception with ClickHouseError and stays usable", async () => {
    const conn = await open();
    const err = await caught(conn.exec("SELECT throwIf(1)"));
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(395);
    expect((err as ClickHouseError).codeName).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
    expect(conn.state).toBe("idle");
    await conn.ping();
  });

  it("a DateTime refuses a Date param past its range", async () => {
    const conn = await open();
    const past = new Date(4294967296000);
    for (const [type, d] of [
      ["DateTime", past],
      ["Array(DateTime)", [past]],
    ] as const) {
      await expect(conn.query(`SELECT {d:${type}}`, { params: { d } })).rejects.toBeInstanceOf(
        ClickHouseError,
      );
    }
  });

  it("passes params and settings", async () => {
    const conn = await open({ settings: { max_threads: 1 } });
    await conn.exec("SELECT throwIf({x:UInt8} != 7 OR getSetting('max_threads') != 1)", {
      params: { x: 7 },
    });
    const err = await caught(
      conn.exec("SELECT throwIf(getSetting('max_threads') != 1)", { settings: { max_threads: 2 } }),
    );
    expect((err as ClickHouseError).code).toBe(395);
  });

  it("rejects a wrong password with code 516 and never echoes a password", async () => {
    const admin = await open();
    await admin.exec(
      "CREATE USER IF NOT EXISTS chconn_ts_http_pw IDENTIFIED WITH plaintext_password BY 'secret-pw'",
    );
    try {
      const err = await caught(open({ user: "chconn_ts_http_pw", password: "wrong-pw" }));
      expect(err).toBeInstanceOf(ClickHouseError);
      expect((err as ClickHouseError).code).toBe(516);
      const text = `${String(err)} ${(err as Error).stack ?? ""}`;
      expect(text).not.toContain("wrong-pw");
      expect(text).not.toContain("secret-pw");
      const ok = await open({ user: "chconn_ts_http_pw", password: "secret-pw" });
      await ok.exec("SELECT 1");
    } finally {
      await admin.exec("DROP USER IF EXISTS chconn_ts_http_pw");
    }
  });

  it("a second statement on a busy connection throws ConnectionBusyError", async () => {
    const a = await open();
    const b = await open();
    const running = a.exec("SELECT sleep(0.5)");
    expect(a.state).toBe("busy");
    await expect(a.exec("SELECT 1")).rejects.toBeInstanceOf(ConnectionBusyError);
    await expect(a.ping()).rejects.toBeInstanceOf(ConnectionBusyError);
    await b.exec("SELECT 1");
    await running;
    expect(a.state).toBe("idle");
    await a.ping();
  });

  it("close() closes; later calls throw ConnectionClosedError", async () => {
    const conn = await open();
    await conn.close();
    expect(conn.state).toBe("closed");
    await expect(conn.ping()).rejects.toBeInstanceOf(ConnectionClosedError);
    await expect(conn.exec("SELECT 1")).rejects.toBeInstanceOf(ConnectionClosedError);
  });

  it("close() aborts a running statement", async () => {
    const conn = await open();
    const p = caught(conn.exec("SELECT sleep(3)"));
    await new Promise((r) => setTimeout(r, 100));
    const t = Date.now();
    await conn.close();
    expect(await p).toBeInstanceOf(ConnectionClosedError);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(conn.state).toBe("closed");
  });

  it("an aborted exec rejects with the reason and leaves the connection usable", async () => {
    const conn = await open({ compression: "lz4" });
    const ac = new AbortController();
    const p = conn.exec(
      "SELECT sleepEachRow(0.01) FROM numbers(100000) SETTINGS max_block_size=1",
      { signal: ac.signal },
    );
    setTimeout(() => ac.abort(new Error("stop")), 100);
    await expect(p).rejects.toThrow("stop");
    expect(conn.state).toBe("idle");
    await conn.ping();
  });
});
