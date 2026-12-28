import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { resolveOptions } from "../../src/client/config.js";
import { handshake, type TcpConnection } from "../../src/client/connection.js";
import { createColumn } from "../../src/columns/factory.js";
import { encodeFrame } from "../../src/compress/frame.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import {
  ConnectionBusyError,
  ConnectionClosedError,
  ConnectionError,
  MaxPendingBytesError,
  ProtocolError,
} from "../../src/errors.js";
import { encodeBlock } from "../../src/format/block.js";
import { ByteWriter } from "../../src/internal/bytes.js";
import { encodeEmptyData } from "../../src/protocol/client-packets.js";
import type { Transport } from "../../src/transport/tcp.js";

/** In-memory transport: the test plays the server. */
class FakeTransport implements Transport {
  readonly writes: Uint8Array[] = [];
  readonly remoteAddress = "127.0.0.1:9000";
  closed = false;
  private queue: Uint8Array[] = [];
  private wake: (() => void) | undefined;
  /** Called after each write, to script the server's reply. */
  onWrite: ((data: Uint8Array) => void) | undefined;

  readonly chunks: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<Uint8Array>> => {
        for (;;) {
          const c = this.queue.shift();
          if (c) return { done: false, value: c };
          if (this.closed) return { done: true, value: undefined };
          await new Promise<void>((r) => {
            this.wake = r;
          });
        }
      },
      return: async () => {
        this.close();
        return { done: true, value: undefined };
      },
    }),
  };

  serve(bytes: Uint8Array): void {
    this.queue.push(bytes);
    this.wake?.();
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.closed) throw new ConnectionError("write after close", "EPIPE");
    this.writes.push(data.slice());
    this.onWrite?.(data);
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }
}

const packet = (build: (w: ByteWriter) => void): Uint8Array => {
  const w = new ByteWriter();
  build(w);
  return w.finish().slice();
};

const serverHello = (revision = 54464) =>
  packet((w) => {
    w.uvarint(0);
    w.string("ClickHouse");
    w.uvarint(26);
    w.uvarint(8);
    w.uvarint(revision);
    w.string("UTC");
    w.string("server-1");
    w.uvarint(47);
    w.uvarint(0); // password rules
    w.u64(0n); // nonce
  });

const exception = (code: number, message: string) =>
  packet((w) => {
    w.uvarint(2);
    w.i32(code);
    w.string("DB::Exception");
    w.string(message);
    w.string("stack");
    w.u8(0);
  });

const env = { osUser: "", hostname: "" };

/** A Data packet: table "", BlockInfo, 1 column `1` UInt8, 1 row = 1. */
const SELECT_ONE_ROW = packet((w) => {
  w.uvarint(1);
  w.string("");
  for (const b of [0x01, 0x00, 0x02, 0xff, 0xff, 0xff, 0xff, 0x00]) w.u8(b);
  w.uvarint(1);
  w.uvarint(1);
  w.string("1");
  w.string("UInt8");
  w.u8(0); // has_custom
  w.u8(1);
});

const PONG = Uint8Array.of(4);
const END = Uint8Array.of(5);
const PROGRESS = Uint8Array.of(3, 1, 2, 3, 4, 0, 0, 5);

const conns: TcpConnection[] = [];
afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function open(
  options: Parameters<typeof resolveOptions>[0] = {},
): Promise<{ conn: TcpConnection; t: FakeTransport }> {
  const t = new FakeTransport();
  t.serve(serverHello());
  const conn = await handshake(t, resolveOptions(options), { osUser: "me", hostname: "box" });
  conns.push(conn);
  t.writes.length = 0;
  return { conn, t };
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("handshake", () => {
  it("writes the hello, reads the server hello and flushes the addendum", async () => {
    const t = new FakeTransport();
    t.serve(serverHello(54470));
    const conn = await handshake(t, resolveOptions({ quotaKey: "qk" }), {
      osUser: "me",
      hostname: "box",
    });
    conns.push(conn);
    expect(conn.state).toBe("idle");
    expect(conn.revision).toBe(54464);
    expect(conn.serverInfo).toMatchObject({ name: "ClickHouse", revision: 54470, timezone: "UTC" });
    expect(t.writes).toHaveLength(2);
    expect(t.writes[0]?.[0]).toBe(0); // Hello
    expect(Array.from(t.writes[1] ?? [])).toEqual([2, 0x71, 0x6b]); // addendum: quota key "qk"
  });

  it("negotiates down to an older server revision", async () => {
    const t = new FakeTransport();
    t.serve(serverHello(54460));
    const conn = await handshake(t, resolveOptions({}), { osUser: "", hostname: "" });
    conns.push(conn);
    expect(conn.revision).toBe(54460);
  });

  it("rejects with ClickHouseError and closes the transport on a server exception", async () => {
    const t = new FakeTransport();
    t.serve(exception(516, "default: Authentication failed"));
    const err = await caught(
      handshake(t, resolveOptions({ password: "pw-secret" }), { osUser: "", hostname: "" }),
    );
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(516);
    expect(String(err)).not.toContain("pw-secret");
    expect(t.closed).toBe(true);
  });

  it("rejects with ProtocolError on an unexpected first packet", async () => {
    const t = new FakeTransport();
    t.serve(PONG);
    const err = await caught(handshake(t, resolveOptions({}), { osUser: "", hostname: "" }));
    expect(err).toBeInstanceOf(ProtocolError);
    expect(t.closed).toBe(true);
  });

  it("times out after connectTimeoutMs without a server hello", async () => {
    const t = new FakeTransport();
    const err = await caught(
      handshake(t, resolveOptions({ connectTimeoutMs: 20 }), { osUser: "", hostname: "" }),
    );
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as ConnectionError).code).toBe("ETIMEDOUT");
    expect(t.closed).toBe(true);
  });

  it("with connectTimeoutMs Infinity, waits for the server hello (no timer)", async () => {
    const t = new FakeTransport();
    setTimeout(() => t.serve(serverHello()), 30);
    const conn = await handshake(t, resolveOptions({ connectTimeoutMs: Infinity }), env);
    conns.push(conn);
    expect(conn.state).toBe("idle");
  });

  it("rejects with the abort reason when aborted before the server hello", async () => {
    const t = new FakeTransport();
    const ac = new AbortController();
    const p = caught(
      handshake(t, resolveOptions({}), { osUser: "", hostname: "" }, { signal: ac.signal }),
    );
    const reason = new Error("stop");
    ac.abort(reason);
    expect(await p).toBe(reason);
    expect(t.closed).toBe(true);
  });

  it("with a signal aborted before it starts, rejects with the reason and leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const t = new FakeTransport();
      const reason = new Error("stop early");
      const err = await caught(
        handshake(t, resolveOptions({}), env, { signal: AbortSignal.abort(reason) }),
      );
      expect(err).toBe(reason);
      expect(t.closed).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("TcpConnection", () => {
  it("ping writes Ping and resolves on Pong", async () => {
    const { conn, t } = await open();
    t.onWrite = () => t.serve(PONG);
    await conn.ping();
    expect(Array.from(t.writes[0] ?? [])).toEqual([4]);
    expect(conn.state).toBe("idle");
  });

  it("exec sends Query + empty Data, reports progress and drains to EndOfStream", async () => {
    const { conn, t } = await open();
    t.onWrite = () => {
      t.serve(PROGRESS);
      t.serve(END);
    };
    const progress: bigint[] = [];
    await conn.exec("CREATE TABLE x", { onProgress: (p) => progress.push(p.readRows) });
    expect(progress).toEqual([1n]);
    expect(t.writes).toHaveLength(1);
    expect(t.writes[0]?.[0]).toBe(1); // Query
    const empty = packet((w) => encodeEmptyData(w, 54464, "none"));
    expect(Array.from(t.writes[0]?.slice(-empty.length) ?? [])).toEqual(Array.from(empty));
    expect(conn.state).toBe("idle");
  });

  it("throws ConnectionBusyError before writing anything while a statement runs", async () => {
    const { conn, t } = await open();
    const first = conn.exec("SELECT sleep(1)");
    expect(conn.state).toBe("busy");
    const writes = t.writes.length;
    await expect(conn.exec("SELECT 2")).rejects.toBeInstanceOf(ConnectionBusyError);
    await expect(conn.ping()).rejects.toBeInstanceOf(ConnectionBusyError);
    expect(() => conn.beginStatement()).toThrow(ConnectionBusyError);
    expect(t.writes.length).toBe(writes);
    t.serve(END);
    await first;
    expect(conn.state).toBe("idle");
    t.onWrite = () => t.serve(PONG);
    await conn.ping();
  });

  it("stays usable after a server exception", async () => {
    const { conn, t } = await open();
    t.onWrite = () => t.serve(exception(395, "boom"));
    const err = await caught(conn.exec("SELECT throwIf(1)"));
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).codeName).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
    expect(conn.state).toBe("idle");
    t.onWrite = () => t.serve(PONG);
    await conn.ping();
  });

  // The server may have failed while reading the Query packet (a setting value it cannot parse):
  // 25.8 and 26.2 then read the rest of the packet as the next one and hang (probed).
  it.each([
    ["exec", (c: TcpConnection) => c.exec("SELECT 1", { settings: { max_threads: "abc" } })],
    ["query", (c: TcpConnection) => c.query("SELECT 1", { settings: { max_threads: "abc" } })],
  ])(
    "%s closes after an exception before any other packet of a statement with settings",
    async (_, run) => {
      const { conn, t } = await open();
      t.onWrite = () => t.serve(exception(27, "Cannot parse input"));
      expect(await caught(run(conn))).toBeInstanceOf(ClickHouseError);
      expect(conn.state).toBe("closed");
      expect(t.closed).toBe(true);
      await expect(conn.exec("SELECT 1")).rejects.toBeInstanceOf(ConnectionClosedError);
    },
  );

  it("counts the connection's own settings as settings sent", async () => {
    const { conn, t } = await open({ settings: { max_threads: "abc" } });
    t.onWrite = () => t.serve(exception(27, "Cannot parse input"));
    expect(await caught(conn.exec("SELECT 1"))).toBeInstanceOf(ClickHouseError);
    expect(conn.state).toBe("closed");
  });

  it("does not count settings this connection already accepted", async () => {
    const { conn, t } = await open();
    const settings = { max_threads: 2 };
    t.onWrite = () => t.serve(END);
    await conn.exec("SELECT 1", { settings });
    t.onWrite = () => t.serve(exception(62, "Syntax error"));
    expect(await caught(conn.exec("SELEC 1", { settings }))).toBeInstanceOf(ClickHouseError);
    expect(conn.state).toBe("idle");
    // A value it has not seen accepted still counts.
    t.onWrite = () => t.serve(exception(27, "Cannot parse input"));
    const bad = { settings: { max_threads: "abc" } };
    expect(await caught(conn.exec("SELECT 1", bad))).toBeInstanceOf(ClickHouseError);
    expect(conn.state).toBe("closed");
  });

  it("forgets the accepted settings past 1024, which bounds their memory", async () => {
    const { conn, t } = await open();
    t.onWrite = () => t.serve(END);
    for (let i = 0; i <= 1024; i++)
      await conn.exec("SELECT 1", { settings: { log_comment: `${i}` } });
    t.onWrite = () => t.serve(exception(62, "Syntax error"));
    await caught(conn.exec("SELEC 1", { settings: { log_comment: "1024" } }));
    expect(conn.state).toBe("idle"); // accepted after the reset
    await caught(conn.exec("SELEC 1", { settings: { log_comment: "0" } }));
    expect(conn.state).toBe("closed"); // forgotten
  });

  // 25.8 and 26.2 check the settings after reading the Query packet, then read its Data packet
  // as unexpected and close (probed): accepted settings do not help.
  it.each([
    [164, "READONLY"],
    [452, "SETTING_CONSTRAINT_VIOLATION"],
  ])("closes after %i (%s) first, even with accepted settings", async (code) => {
    const { conn, t } = await open();
    const settings = { max_threads: 2 };
    t.onWrite = () => t.serve(END);
    await conn.exec("SELECT 1", { settings });
    t.onWrite = () => t.serve(exception(code, "settings check"));
    expect(await caught(conn.exec("SELECT 1", { settings }))).toBeInstanceOf(ClickHouseError);
    expect(conn.state).toBe("closed");
  });

  it("keeps the connection after 164 first from a statement without settings", async () => {
    const { conn, t } = await open();
    t.onWrite = () => t.serve(exception(164, "readonly"));
    expect(await caught(conn.exec("CREATE TABLE x (a UInt8) ENGINE = Memory"))).toBeInstanceOf(
      ClickHouseError,
    );
    expect(conn.state).toBe("idle");
  });

  it("does not accept settings whose statement got an exception first", async () => {
    const { conn, t } = await open();
    const settings = { max_threads: 2 };
    t.onWrite = () => t.serve(exception(62, "Syntax error"));
    await caught(conn.exec("SELEC 1", { settings }));
    expect(conn.state).toBe("closed");
  });

  it("does not count the core's own JSON insert setting", async () => {
    const { conn, t } = await open();
    t.onWrite = () => t.serve(exception(27, "Cannot parse input (at row 2)"));
    const err = await caught(
      conn.insert("INSERT INTO t", { format: "JSONEachRow", values: [{ a: 1 }] }),
    );
    expect(err).toBeInstanceOf(ClickHouseError);
    expect(conn.state).toBe("idle");
  });

  it("stays usable after an exception that follows another packet of a statement with settings", async () => {
    const { conn, t } = await open();
    t.onWrite = () => {
      t.serve(PROGRESS);
      t.serve(exception(395, "boom"));
    };
    const err = await caught(conn.exec("SELECT throwIf(1)", { settings: { max_threads: 2 } }));
    expect(err).toBeInstanceOf(ClickHouseError);
    expect(conn.state).toBe("idle");
    t.onWrite = () => t.serve(PONG);
    await conn.ping();
  });

  it("closes on a protocol error", async () => {
    const { conn, t } = await open();
    t.onWrite = () => t.serve(Uint8Array.of(99));
    await expect(conn.exec("SELECT 1")).rejects.toBeInstanceOf(ProtocolError);
    expect(conn.state).toBe("closed");
    expect(t.closed).toBe(true);
  });

  it("closes when the server closes the socket mid-statement", async () => {
    const { conn, t } = await open();
    t.onWrite = () => t.close();
    await expect(conn.exec("SELECT 1")).rejects.toBeInstanceOf(ConnectionError);
    expect(conn.state).toBe("closed");
  });

  it("reports closed once the transport closes while idle", async () => {
    const { conn, t } = await open();
    expect(conn.state).toBe("idle");
    t.close(); // the server closed the socket; nothing is reading
    expect(conn.state).toBe("closed");
    await expect(conn.exec("SELECT 1")).rejects.toBeInstanceOf(ConnectionClosedError);
  });

  it("throws ConnectionClosedError after close()", async () => {
    const { conn, t } = await open();
    await conn.close();
    expect(conn.state).toBe("closed");
    expect(t.closed).toBe(true);
    await expect(conn.ping()).rejects.toBeInstanceOf(ConnectionClosedError);
    await expect(conn.exec("SELECT 1")).rejects.toBeInstanceOf(ConnectionClosedError);
    await conn.close(); // idempotent
  });

  it("closes on Symbol.asyncDispose", async () => {
    const { conn } = await open();
    await conn[Symbol.asyncDispose]();
    expect(conn.state).toBe("closed");
  });

  it("an aborted exec cancels, drains and rejects with the abort reason", async () => {
    const { conn, t } = await open();
    const ac = new AbortController();
    t.onWrite = (d) => {
      if (d[0] === 3) t.serve(END); // the Cancel
    };
    const p = conn.exec("SELECT sleep(10)", { signal: ac.signal });
    const reason = new Error("stop");
    ac.abort(reason);
    expect(await caught(p)).toBe(reason);
    expect(conn.state).toBe("idle");
    expect(t.writes.at(-1)?.[0]).toBe(3);
  });

  it("with cancelTimeoutMs Infinity, waits for the drain instead of closing", async () => {
    const { conn, t } = await open({ cancelTimeoutMs: Infinity });
    const ac = new AbortController();
    t.onWrite = (d) => {
      if (d[0] === 3) setTimeout(() => t.serve(END), 50); // answers the Cancel late
    };
    const p = conn.exec("SELECT sleep(10)", { signal: ac.signal });
    const reason = new Error("stop");
    ac.abort(reason);
    expect(await caught(p)).toBe(reason);
    expect(conn.state).toBe("idle");
  });

  it("a pre-aborted signal rejects without writing", async () => {
    const { conn, t } = await open();
    const ac = new AbortController();
    ac.abort(new Error("early"));
    await expect(conn.exec("SELECT 1", { signal: ac.signal })).rejects.toThrow("early");
    expect(t.writes).toHaveLength(0);
    expect(conn.state).toBe("idle");
  });

  it("redacts the password from toString, toJSON and inspect", async () => {
    const { conn } = await open({ user: "u", password: "hunter2-pw" });
    for (const s of [String(conn), JSON.stringify(conn), inspect(conn, { depth: 10 })]) {
      expect(s).not.toContain("hunter2-pw");
    }
    expect(String(conn)).toBe("Connection(clickhouse://u:***@localhost:9000/default, idle)");
  });
});

describe("statement lifecycle and close errors", () => {
  it("endStatement(true) with a read in flight closes the connection", async () => {
    const { conn } = await open();
    conn.beginStatement();
    const abandoned = conn.next();
    conn.endStatement(true);
    expect(conn.state).toBe("closed");
    await expect(abandoned).rejects.toBeInstanceOf(ConnectionClosedError);
  });

  it("a reused in-flight read keeps the columns it started with", async () => {
    const { conn, t } = await open();
    conn.beginStatement();
    const first = conn.next();
    const into = [createColumn("UInt8")];
    expect(conn.next(into)).toBe(first);
    t.serve(SELECT_ONE_ROW);
    const m = await first;
    expect(m.kind).toBe("data");
    expect(into[0]?.length).toBe(0); // decoded into fresh columns, not `into`
    expect(m.kind === "data" && m.block.columns[0]?.at(0)).toBe(1);
  });

  it("close() makes pending and later reads reject with ConnectionClosedError", async () => {
    const { conn, t } = await open();
    conn.beginStatement();
    const pending = conn.next();
    t.serve(Uint8Array.of(1, 0)); // a Data packet cut short: undecoded bytes at the end
    await new Promise((r) => setTimeout(r, 5));
    await conn.close();
    await expect(pending).rejects.toBeInstanceOf(ConnectionClosedError);
    await expect(conn.next()).rejects.toBeInstanceOf(ConnectionClosedError);
  });

  it("the server closing mid-packet rejects with ConnectionError ECONNRESET", async () => {
    const { conn, t } = await open();
    conn.beginStatement();
    const pending = conn.next();
    t.serve(Uint8Array.of(1, 0));
    await new Promise((r) => setTimeout(r, 5));
    t.close();
    const err = await caught(pending);
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as ConnectionError).code).toBe("ECONNRESET");
    expect(conn.state).toBe("closed");
  });

  it("a block over maxPendingBytes found once the server has closed stays MaxPendingBytesError", async () => {
    const { conn, t } = await open({ compression: "lz4", maxPendingBytes: 1000 });
    conn.beginStatement();
    const pending = conn.next();
    // A Data packet whose LZ4 frame declares 2000 bytes. The header arrives in two chunks, the
    // second too small for the decoder to retry before the end of the stream.
    const frame = encodeFrame(new Uint8Array(2000), "lz4");
    t.serve(Uint8Array.of(1, 0, ...frame.subarray(0, 20)));
    t.serve(frame.subarray(20, 25));
    t.close();
    expect(await caught(pending)).toBeInstanceOf(MaxPendingBytesError);
    expect(conn.state).toBe("closed");
  });
});

describe("connect deadline", () => {
  it("gives the handshake only what is left of connectTimeoutMs", async () => {
    const t = new FakeTransport(); // never answers the hello
    const started = Date.now();
    const err = await caught(
      handshake(t, resolveOptions({ connectTimeoutMs: 5000 }), env, {
        deadline: Date.now() + 30,
      }),
    );
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as ConnectionError).code).toBe("ETIMEDOUT");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(t.closed).toBe(true);
  });

  it("fails with ETIMEDOUT at once when the deadline already passed", async () => {
    const t = new FakeTransport();
    t.serve(serverHello());
    const err = await caught(handshake(t, resolveOptions({}), env, { deadline: Date.now() - 1 }));
    expect((err as ConnectionError).code).toBe("ETIMEDOUT");
    expect(t.writes).toHaveLength(0);
    expect(t.closed).toBe(true);
  });
});

describe("cancelAndDrain", () => {
  it("sends Cancel, drains to EndOfStream and leaves the connection idle", async () => {
    const { conn, t } = await open();
    conn.beginStatement();
    t.onWrite = () => {
      t.serve(PROGRESS);
      t.serve(END);
    };
    await conn.cancelAndDrain();
    expect(Array.from(t.writes[0] ?? [])).toEqual([3]);
    expect(conn.state).toBe("idle");
    t.onWrite = () => t.serve(PONG);
    await conn.ping();
  });

  it("an exception also ends the drain", async () => {
    const { conn, t } = await open();
    conn.beginStatement();
    t.onWrite = () => t.serve(exception(394, "cancelled"));
    await conn.cancelAndDrain();
    expect(conn.state).toBe("idle");
  });

  it("destroys the socket when draining exceeds cancelTimeoutMs", async () => {
    const { conn, t } = await open({ cancelTimeoutMs: 20 });
    conn.beginStatement();
    t.onWrite = () => t.serve(PROGRESS);
    await conn.cancelAndDrain();
    expect(conn.state).toBe("closed");
    expect(t.closed).toBe(true);
  });

  it("does not lose a message an abandoned read already took", async () => {
    // exec aborts while its read is pending; the END that read receives must end the drain.
    const { conn, t } = await open({ cancelTimeoutMs: 2000 });
    const ac = new AbortController();
    const p = conn.exec("SELECT 1", { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 5));
    t.onWrite = () => {};
    ac.abort(new Error("x"));
    await new Promise((r) => setTimeout(r, 5));
    t.serve(END);
    await caught(p);
    expect(conn.state).toBe("idle");
  });
});

/** The insert header: a server Data packet with column `n` UInt64 and 0 rows. */
const INSERT_HEADER = packet((w) => {
  w.uvarint(1);
  w.string("");
  encodeBlock(w, { n: createColumn("UInt64") }, { blockInfo: true, customSerialization: true });
});

describe("insert() with JSONEachRow", () => {
  it("refuses a statement that takes no data before sending anything", async () => {
    const { conn, t } = await open();
    for (const sql of ["CREATE TABLE t (n UInt8) ENGINE = Memory", "SELECT 1"]) {
      const e = await caught(conn.insert(sql, { format: "JSONEachRow", values: [{ n: 1 }] }));
      expect(e).toBeInstanceOf(RangeError);
      expect((e as Error).message).toBe("statement does not accept data; use exec()");
    }
    expect(t.writes).toHaveLength(0);
    expect(conn.state).toBe("idle");
  });
});

describe("InsertStream", () => {
  async function stream(options: Parameters<typeof resolveOptions>[0] = {}, blockRows = 2) {
    const { conn, t } = await open(options);
    t.onWrite = () => {
      t.onWrite = undefined;
      t.serve(INSERT_HEADER);
    };
    const s = await conn.insertStream("INSERT INTO t VALUES", { blockRows });
    return { conn, t, s };
  }

  it("append returns false once a block is queued, true again after flush", async () => {
    const { s, t } = await stream();
    t.writes.length = 0;
    expect(s.append(1n)).toBe(true);
    expect(s.append(2n)).toBe(false); // this row queued a block
    expect(s.append(3n)).toBe(false);
    await s.flush();
    expect(t.writes).toHaveLength(2); // the queued block, then row 3
    expect(s.append(4n)).toBe(true);
    t.onWrite = () => t.serve(END); // answer the Cancel
    await s[Symbol.asyncDispose]();
  });

  it("checks the connection with a ping after an exception that came once data was sent", async () => {
    const { conn, t } = await open();
    t.onWrite = () => {
      t.onWrite = undefined;
      t.serve(INSERT_HEADER);
    };
    const n = createColumn("UInt64");
    n.append(1n);
    let writes = 0;
    const p = conn.insert("INSERT INTO t VALUES", { n }).catch((e: unknown) => e);
    t.onWrite = (d) => {
      writes++;
      // After the data and its end: the exception; then answer the ping.
      if (writes === 1) t.serve(exception(27, "cannot parse"));
      if (d.length === 1 && d[0] === 4) t.serve(PONG);
    };
    expect(await p).toBeInstanceOf(ClickHouseError);
    expect(conn.state).toBe("idle");
  });

  it("a write that fails gives the exception that the server sent before", async () => {
    // The server refuses a block and closes the connection while the client still sends.
    for (const end of [false, true]) {
      for (const reason of [exception(469, "not_five"), undefined]) {
        const { conn, t } = await open();
        t.onWrite = () => {
          t.onWrite = undefined;
          t.serve(INSERT_HEADER);
        };
        const s = await conn.insertStream("INSERT INTO t VALUES");
        s.append(1n);
        await s.flush();
        if (reason !== undefined) t.serve(reason);
        t.closed = true;
        if (!end) s.append(1n);
        const e = await caught(end ? s.end() : s.flush());
        if (reason === undefined) {
          expect(e).toBeInstanceOf(ConnectionError);
          expect((e as ConnectionError).code).toBe("EPIPE");
        } else {
          expect(e).toBeInstanceOf(ClickHouseError);
          expect((e as ClickHouseError).code).toBe(469);
        }
        expect(conn.state).toBe("closed");
      }
    }
  });

  it.each([false, true])("reads what arrived before each queued write (end: %j)", async (end) => {
    const { conn, t } = await open();
    t.onWrite = () => {
      t.onWrite = undefined;
      t.serve(INSERT_HEADER);
    };
    const s = await conn.insertStream("INSERT INTO t VALUES", { blockRows: 1 });
    // The socket reads only in a turn of the event loop, and not once a write failed.
    let arrived: Uint8Array | undefined;
    let writes = 0;
    Object.assign(t, {
      turn: async () => {
        if (arrived !== undefined) t.serve(arrived);
        arrived = undefined;
      },
    });
    t.onWrite = () => {
      if (++writes === 2) {
        arrived = exception(469, "not_five");
        t.closed = true;
      }
    };
    for (let i = 0; i < (end ? 2 : 3); i++) s.append(1n);
    expect(await caught(end ? s.end() : s.flush())).toBeInstanceOf(ClickHouseError);
  });

  it("disposing during the ping after an insert error waits for the connection", async () => {
    const { conn, t } = await open();
    t.onWrite = () => {
      t.onWrite = undefined;
      t.serve(INSERT_HEADER);
    };
    const s = await conn.insertStream("INSERT INTO t VALUES");
    let pinged!: () => void;
    const ping = new Promise<void>((r) => {
      pinged = r;
    });
    let served = false;
    t.onWrite = (d) => {
      if (!served) {
        served = true;
        t.serve(exception(27, "cannot parse"));
      }
      if (d.length === 1 && d[0] === 4) pinged();
    };
    s.append(1n);
    const ended = s.end().catch((e: unknown) => e);
    await ping;
    let disposed = false;
    const dispose = s[Symbol.asyncDispose]().then(() => {
      disposed = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(disposed).toBe(false);
    expect(conn.state).toBe("busy");
    t.serve(PONG);
    await dispose;
    expect(conn.state).toBe("idle");
    expect(await ended).toBeInstanceOf(ClickHouseError);
  });

  it("the ping after an insert error honours the statement's abort signal", async () => {
    const { conn, t } = await open({ cancelTimeoutMs: Number.POSITIVE_INFINITY });
    t.onWrite = () => {
      t.onWrite = undefined;
      t.serve(INSERT_HEADER);
    };
    const ac = new AbortController();
    const n = createColumn("UInt64");
    n.append(1n);
    const p = conn
      .insert("INSERT INTO t VALUES", { n }, { signal: ac.signal })
      .catch((e: unknown) => e);
    let pinged!: () => void;
    const ping = new Promise<void>((r) => {
      pinged = r;
    });
    let served = false;
    t.onWrite = (d) => {
      if (!served) {
        served = true;
        t.serve(exception(27, "cannot parse"));
      }
      if (d.length === 1 && d[0] === 4) pinged(); // never answered
    };
    await ping;
    const reason = new Error("stop");
    ac.abort(reason);
    expect(await p).toBe(reason);
    expect(conn.state).toBe("closed");
  });

  it("dispose settles within cancelTimeoutMs and closes when a write never completes", async () => {
    const { conn, t, s } = await stream({ cancelTimeoutMs: 50 });
    t.write = () => new Promise<void>(() => {}); // the peer stopped reading
    s.append(1n);
    s.append(2n); // queues a block whose write never completes
    const started = Date.now();
    await s[Symbol.asyncDispose]();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(conn.state).toBe("closed");
    expect(t.closed).toBe(true);
  });
});
