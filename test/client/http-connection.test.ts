import http from "node:http";
import type net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { asChannel, type Connection } from "../../src/client/channel.js";
import type { ConnectOptions } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import { HttpConnection } from "../../src/client/http-connection.js";
import type { InsertStream } from "../../src/client/insert.js";
import { createPool, Pool } from "../../src/client/pool.js";
import { createColumn } from "../../src/columns/factory.js";
import { createClient } from "../../src/compat/index.js";
import { encodeFrame } from "../../src/compress/frame.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import {
  ConnectionBusyError,
  ConnectionClosedError,
  ConnectionError,
  ProtocolError,
} from "../../src/errors.js";
import { createHttpAgent } from "../../src/transport/http.js";
import { VERSION } from "../../src/version.js";

/** A fake ClickHouse HTTP server: `/ping`, the server-info query, then `onQuery` for the rest. */
type QueryHandler = (sql: string, req: http.IncomingMessage, res: http.ServerResponse) => void;

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

interface Fake {
  url: string;
  port: number;
  requests: http.IncomingHttpHeaders[];
  /** Each request's URL path and query. */
  urls: string[];
  /** The server's open sockets. */
  sockets: Set<net.Socket>;
}

async function fake(
  onQuery: QueryHandler = (_s, _q, res) => res.end(),
  ping = "Ok.\n",
  /** An INSERT (its query in the URL): the handler owns the request body. */
  onInsert?: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  /** Every answer to a query has no length and ends with its connection. */
  noLength = false,
): Promise<Fake> {
  const requests: http.IncomingHttpHeaders[] = [];
  const urls: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    requests.push(req.headers);
    urls.push(req.url ?? "");
    if (req.method === "GET" && req.url?.endsWith("/ping")) return void res.end(ping);
    res.setHeader("X-ClickHouse-Query-Id", "q");
    if (noLength) {
      res.useChunkedEncodingByDefault = false;
      res.shouldKeepAlive = false;
      res.flushHeaders();
    }
    if (onInsert && new URL(req.url ?? "/", "http://x").searchParams.has("query")) {
      return onInsert(req, res);
    }
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const sql = Buffer.concat(parts).toString();
      if (sql.startsWith("SELECT version()")) {
        return void res.end('{"v":"26.8.47.5","tz":"Europe/Berlin","name":"fake-host"}\n');
      }
      onQuery(sql, req, res);
    });
  });
  server.on("connection", (s: net.Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  const port = (server.address() as net.AddressInfo).port;
  return { url: `http://u:secret-pw@127.0.0.1:${port}/db`, port, requests, urls, sockets };
}

async function open(url: string): Promise<Connection> {
  const conn = await connect(url);
  cleanups.push(() => conn.close());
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

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("HttpConnection (fake server)", () => {
  it("connects: pings, reads the server info, sends credentials only as headers", async () => {
    const f = await fake();
    const conn = await open(f.url);
    expect(conn.state).toBe("idle");
    expect(conn.revision).toBeUndefined();
    expect(conn.serverInfo).toEqual({
      name: "ClickHouse",
      major: 26,
      minor: 8,
      patch: 47,
      revision: undefined,
      timezone: "Europe/Berlin",
      displayName: "fake-host",
    });
    expect(f.requests).toHaveLength(2);
    for (const h of f.requests) expect(h.authorization).toBeUndefined();
    expect(f.requests[1]?.["x-clickhouse-user"]).toBe("u");
    expect(f.requests[1]?.["x-clickhouse-key"]).toBe("secret-pw");
    expect(String(conn)).toBe(`Connection(http://u:***@127.0.0.1:${f.port}/db, idle)`);
    expect(JSON.stringify(conn)).not.toContain("secret-pw");
  });

  it("rejects connect() with ProtocolError when /ping does not answer Ok.", async () => {
    const f = await fake(undefined, "nope");
    expect(await caught(connect(f.url))).toBeInstanceOf(ProtocolError);
  });

  it("rejects connect() with ConnectionError when nothing listens", async () => {
    const e = await caught(connect("http://127.0.0.1:1"));
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toBe("ECONNREFUSED");
  });

  it("times connect() out within connectTimeoutMs and drops the request", async () => {
    const server = http.createServer(() => {
      // never answers
    });
    const sockets = new Set<net.Socket>();
    server.on("connection", (s: net.Socket) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => {
      for (const s of sockets) s.destroy();
      server.close();
    });
    const port = (server.address() as net.AddressInfo).port;
    const e = await caught(connect(`http://127.0.0.1:${port}?connect_timeout_ms=200`));
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toBe("ETIMEDOUT");
    await until(() => sockets.size === 0);
  });

  it("maps a non-200 reply to ClickHouseError and stays idle", async () => {
    const f = await fake((_sql, _req, res) => {
      res.statusCode = 400;
      res.setHeader("X-ClickHouse-Exception-Code", "62");
      res.end("Code: 62. DB::Exception: Syntax error. (SYNTAX_ERROR) (version 26.8.47.5)\n");
    });
    const conn = await open(f.url);
    const e = await caught(conn.exec("SELEC 1"));
    expect(e).toBeInstanceOf(ClickHouseError);
    expect((e as ClickHouseError).code).toBe(62);
    expect(conn.state).toBe("idle");
  });

  it("a body cut short without an exception is ConnectionError ECONNRESET; the connection stays idle", async () => {
    let cut = true;
    const f = await fake((_sql, _req, res) => {
      if (!cut) return void res.end();
      res.writeHead(200, { "Content-Length": "100" });
      res.write("partial");
      setTimeout(() => res.destroy(), 20);
    });
    const conn = await open(f.url);
    const e = await caught(conn.exec("SELECT 1"));
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toBe("ECONNRESET");
    expect(conn.state).toBe("idle");
    cut = false;
    await conn.exec("SELECT 1");
  });

  it("refuses reserved statement settings with RangeError before sending anything", async () => {
    const f = await fake();
    const conn = await open(f.url);
    const sent = f.requests.length;
    const settings = { query_id: "q" };
    await expect(conn.exec("SELECT 1", { settings })).rejects.toThrow(RangeError);
    await expect(conn.query("SELECT 1", { settings: { param_x: 1 } })).rejects.toThrow(RangeError);
    await expect(conn.insertStream("INSERT INTO t", { settings })).rejects.toThrow(RangeError);
    await expect(
      conn.insert("INSERT INTO t", { format: "JSONEachRow", values: [] }, { settings }),
    ).rejects.toThrow(RangeError);
    expect(f.requests.length).toBe(sent);
    expect(conn.state).toBe("idle");
  });

  it("a late end of a cancelled statement does not end the statement that followed it", async () => {
    let release: (() => void) | undefined;
    const f = await fake((_sql, _req, res) => {
      release = () => res.end();
    });
    const conn = (await open(f.url)) as HttpConnection;
    const ch = asChannel(conn);
    // A statement is cancelled (the connection turns idle) before its own end has run...
    conn.beginStatement();
    const stale = ch.statement;
    await ch.cancelAndDrain();
    // ...and the next statement starts in that window.
    const running = conn.exec("SELECT 2");
    await until(() => release !== undefined);
    ch.endStatement(true, stale); // the first statement's late finish
    expect(conn.state).toBe("busy");
    await expect(conn.exec("SELECT 3")).rejects.toBeInstanceOf(ConnectionBusyError);
    release?.();
    await running;
    expect(conn.state).toBe("idle");
  });

  /** One Native block as sent with a client_protocol_version: column `x` UInt8 = [7, 8]. */
  const BLOCK = Buffer.from([
    0x01, 0x00, 0x02, 0xff, 0xff, 0xff, 0xff, 0x00, 0x01, 0x02, 0x01, 0x78, 0x05, 0x55, 0x49, 0x6e,
    0x74, 0x38, 0x00, 0x07, 0x08,
  ]);

  for (const [label, body] of [
    ["inside a block", BLOCK.subarray(0, 15)],
    ["after a block", BLOCK],
  ] as const) {
    it(`query(): a body cut short ${label} is ConnectionError ECONNRESET; the connection stays idle`, async () => {
      const f = await fake((_sql, _req, res) => {
        res.writeHead(200, { "Content-Length": "1000" });
        res.write(body);
        setTimeout(() => res.destroy(), 20);
      });
      const conn = await open(f.url);
      const e = await caught(
        (async () => {
          for await (const _ of await conn.query("SELECT x")) {
            // drain
          }
        })(),
      );
      expect(e).toBeInstanceOf(ConnectionError);
      expect((e as ConnectionError).code).toBe("ECONNRESET");
      expect(conn.state).toBe("idle");
    });
  }

  it("query(): sends SQL that mentions format; a non-Native format header is RangeError", async () => {
    const sent: string[] = [];
    const f = await fake((sql, _req, res) => {
      sent.push(sql);
      const json = /FORMAT JSON$/.test(sql);
      res.writeHead(200, {
        "X-ClickHouse-Format": json ? "JSON" : sql.endsWith("native") ? "native" : "Native",
      });
      res.end(json ? "{}" : BLOCK);
    });
    const conn = await open(f.url);
    for (const sql of [
      "SELECT format FROM t ORDER BY format DESC",
      "SELECT 1 -- output format CSV",
      "SELECT x FORMAT native",
    ]) {
      const res = await conn.query(sql);
      expect(res.columns).toEqual([{ name: "x", type: "UInt8" }]);
      for await (const _ of res) {
        // drain
      }
    }
    const e = await caught(conn.query("SELECT 1 FORMAT JSON"));
    expect(e).toBeInstanceOf(RangeError);
    expect(conn.state).toBe("idle");
    expect(sent).toHaveLength(4);
  });

  it("query(): refuses an INSERT that ends with VALUES or FORMAT before sending anything", async () => {
    const sent: string[] = [];
    const f = await fake((sql, _req, res) => {
      sent.push(sql);
      res.end();
    });
    const conn = await open(f.url);
    for (const sql of ["INSERT INTO t VALUES", "insert into t format Native;"]) {
      const e = await caught(conn.query(sql));
      expect(e).toBeInstanceOf(RangeError);
      expect((e as Error).message).toBe("statement expects data; use insert() or insertStream()");
    }
    expect(sent).toEqual([]);
    expect(conn.state).toBe("idle");
  });

  it("query(): runs INSERT … SELECT and inline VALUES, as TCP does: no columns, no blocks", async () => {
    const sent: string[] = [];
    const f = await fake((sql, _req, res) => {
      sent.push(sql);
      res.end();
    });
    const conn = await open(f.url);
    for (const sql of ["INSERT INTO t SELECT 1", "INSERT INTO t VALUES (1)"]) {
      const res = await conn.query(sql);
      expect(res.columns).toEqual([]);
      for await (const _ of res) throw new Error("no blocks expected");
      expect(conn.state).toBe("idle");
    }
    expect(sent).toEqual(["INSERT INTO t SELECT 1", "INSERT INTO t VALUES (1)"]);
  });

  it("insertStream(): refuses a statement that is not an INSERT before sending anything", async () => {
    let requests = 0;
    const f = await fake(undefined, undefined, (_req, res) => {
      requests++;
      res.end();
    });
    const conn = await open(f.url);
    const e = await caught(conn.insert("CREATE TABLE t (n UInt8) ENGINE = Memory", {}));
    expect(e).toBeInstanceOf(RangeError);
    expect((e as Error).message).toBe("statement does not accept data; use exec()");
    expect(requests).toBe(0);
    expect(conn.state).toBe("idle");
  });

  it("insert() with JSONEachRow refuses a statement that takes no data before sending", async () => {
    let requests = 0;
    const f = await fake(
      () => requests++,
      undefined,
      () => requests++,
    );
    const conn = await open(f.url);
    for (const sql of ["CREATE TABLE t (n UInt8) ENGINE = Memory", "SELECT 1"]) {
      const e = await caught(conn.insert(sql, { format: "JSONEachRow", values: [{ n: 1 }] }));
      expect(e).toBeInstanceOf(RangeError);
      expect((e as Error).message).toBe("statement does not accept data; use exec()");
    }
    expect(requests).toBe(0);
    expect(conn.state).toBe("idle");
  });

  it("insertStream(): sends WITH … INSERT", async () => {
    const queries: string[] = [];
    const f = await fake(undefined, undefined, (req, res) => {
      queries.push(new URL(req.url ?? "/", "http://x").searchParams.get("query") ?? "");
      req.resume();
      req.on("end", () => res.end());
    });
    const conn = await open(f.url);
    const a = createColumn("UInt8");
    a.append(1);
    await conn.insert("WITH 1 AS x INSERT INTO t (a)", { a });
    expect(queries).toEqual(["WITH 1 AS x INSERT INTO t (a)\nFORMAT Native"]);
    expect(conn.state).toBe("idle");
  });

  it("insert: an exception trailer after status 200 rejects end() with ClickHouseError", async () => {
    const tag = "abcdefghijklmnop";
    const message =
      "Code: 241. DB::Exception: Memory limit exceeded. (MEMORY_LIMIT_EXCEEDED) (version 26.8.47.5 (official build))\n";
    const f = await fake(undefined, undefined, (req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "X-ClickHouse-Exception-Tag": tag });
        res.write(
          `\r\n__exception__\r\n${tag}\r\n${message}${Buffer.byteLength(message)} ${tag}\r\n__exception__\r\n`,
          () => req.socket.destroy(),
        );
      });
    });
    const conn = await open(f.url);
    const n = createColumn("UInt8");
    n.append(1);
    const err = await caught(conn.insert("INSERT INTO t (n)", { n }));
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(241);
    expect(conn.state).toBe("idle");
  });

  it("query(): sends default_format and client_protocol_version; the summary's missing fields are 0", async () => {
    let url = "";
    const f = await fake((_sql, req, res) => {
      url = req.url ?? "";
      res.writeHead(200, { "X-ClickHouse-Summary": '{"read_rows":"2","elapsed_ns":"x"}' });
      res.end(BLOCK);
    });
    const conn = await open(f.url);
    const progress: unknown[] = [];
    const res = await conn.query("SELECT x", { onProgress: (p) => progress.push(p) });
    expect(res.columns).toEqual([{ name: "x", type: "UInt8" }]);
    const got: unknown[] = [];
    for await (const b of res) for (let i = 0; i < b.rows; i++) got.push(b.columns[0]?.at(i));
    expect(got).toEqual([7, 8]);
    const q = new URL(url, "http://h").searchParams;
    expect(q.get("default_format")).toBe("Native");
    expect(q.get("client_protocol_version")).toMatch(/^\d+$/);
    expect(progress).toEqual([
      {
        readRows: 2n,
        readBytes: 0n,
        totalRowsToRead: 0n,
        totalBytesToRead: 0n,
        writtenRows: 0n,
        writtenBytes: 0n,
        elapsedNs: 0n,
      },
    ]);
  });

  /** Queues `blocks` blocks of 1 MiB of strings into an insert, without waiting. */
  async function queueBlocks(conn: Connection, blocks: number): Promise<InsertStream> {
    const into = [createColumn("String")];
    const s = await conn.insertStream("INSERT INTO t (s)", { into, blockRows: 1 });
    const big = "x".repeat(1024 * 1024);
    for (let i = 0; i < blocks; i++) s.append(big);
    return s;
  }

  it("insert: close() mid-body rejects pending and later flushes with ConnectionClosedError", async () => {
    let seen = false;
    // Reads nothing of the body, so the blocks stay queued.
    const f = await fake(undefined, undefined, (req) => {
      seen = true;
      req.pause();
    });
    const conn = await open(f.url);
    const s = await queueBlocks(conn, 10);
    const flushed = caught(s.flush());
    await until(() => seen);
    await conn.close();
    expect(await flushed).toBeInstanceOf(ConnectionClosedError);
    expect(await caught(s.flush())).toBeInstanceOf(ConnectionClosedError);
  });

  it("insert: a request the server fails mid-body rejects pending writes with its error", async () => {
    // Answers with an exception before reading the body, then drops the connection.
    const f = await fake(undefined, undefined, (req, res) => {
      req.pause();
      res.writeHead(500, { "X-ClickHouse-Exception-Code": "60" });
      res.end("Code: 60. DB::Exception: Table default.t does not exist. (UNKNOWN_TABLE)\n", () =>
        req.socket.destroy(),
      );
    });
    const conn = await open(f.url);
    const s = await queueBlocks(conn, 10);
    const err = await caught(s.flush());
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(60);
    expect(conn.state).toBe("idle");
    expect(await caught(s.end())).toBe(err);
  });

  it("insert: a response that comes before the body is taken rejects the untaken writes", async () => {
    // Answers 200 at once and reads nothing: the queued blocks were never sent.
    const f = await fake(undefined, undefined, (req, res) => {
      req.pause();
      res.writeHead(200);
      res.flushHeaders();
    });
    const conn = await open(f.url);
    const s = await queueBlocks(conn, 10);
    const err = await caught(s.flush());
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as ConnectionError).code).toBe("ECONNRESET");
    expect(String(err)).toMatch(/before its body was sent/);
    expect(conn.state).toBe("idle");
  });

  // A proxy that takes the upload and answers 200 itself: the rows are not stored.
  it.each(["", "<html>Sign in</html>"])(
    "a 200 answer %j that is not ClickHouse's rejects inserts and exec",
    async (page) => {
      const f = await fake(
        (_sql, _req, res) => {
          res.removeHeader("X-ClickHouse-Query-Id");
          res.end(page);
        },
        undefined,
        (req, res) => {
          req.resume();
          res.removeHeader("X-ClickHouse-Query-Id");
          req.on("end", () => res.end(page));
        },
      );
      const conn = await open(f.url);
      const n = createColumn("UInt8");
      n.append(1);
      for (const run of [
        () => conn.insert("INSERT INTO t (n)", { n }),
        () => conn.insert("INSERT INTO t", { format: "JSONEachRow", values: [{ n: 1 }] }),
        () => conn.exec("CREATE TABLE t (n UInt8) ENGINE = Memory"),
      ]) {
        const err = await caught(run());
        expect(err).toBeInstanceOf(ProtocolError);
        expect(String(err)).toContain(`not from ClickHouse: HTTP 200${page && `: ${page}`}`);
        expect(conn.state).toBe("idle");
      }
      if (page === "") {
        const read = async () => {
          const r = await conn.query("SELECT 1");
          for await (const _ of r) {
          }
        };
        expect(await caught(read())).toBeInstanceOf(ProtocolError);
      }
    },
  );

  it("insert: a 200 answer with a text that is no known error rejects", async () => {
    const text = "std::exception. Code: 1001, type: std::bad_alloc";
    const f = await fake(
      (_sql, _req, res) => res.end(text),
      undefined,
      (req, res) => {
        req.resume();
        req.on("end", () => res.end(text));
      },
    );
    const conn = await open(f.url);
    const n = createColumn("UInt8");
    n.append(1);
    for (const p of [
      () => conn.insert("INSERT INTO t (n)", { n }),
      () => conn.insert("INSERT INTO t", { format: "JSONEachRow", values: [{ n: 1 }] }),
      () => conn.exec("INSERT INTO t SELECT 1"),
      () => conn.exec("WITH (SELECT 1) AS x INSERT INTO t SELECT x"),
    ]) {
      expect(String(await caught(p()))).toMatch(/std::bad_alloc/);
    }
  });

  it("reads only the start of an endless answer that is not ClickHouse's", async () => {
    const f = await fake((_sql, _req, res) => {
      res.sendDate = false;
      for (const name of res.getHeaderNames()) res.removeHeader(name);
      const more = () => {
        while (!res.destroyed && res.write("<html>".repeat(1000)));
      };
      res.on("drain", more);
      more();
    });
    const conn = await open(f.url);
    const e = await caught(conn.exec("CREATE TABLE t (n UInt8) ENGINE = Memory"));
    expect(String(e)).toMatch(/not from ClickHouse: HTTP 200: <html>/);
  });

  it.each(["", "Transfer-Encoding: identity\r\n", "Transfer-Encoding: x-chunked\r\n"])(
    "a 200 answer without a length that ends with the connection rejects (%j)",
    async (header) => {
      const f = await fake((_sql, req) => {
        req.socket.end(
          `HTTP/1.1 200 OK\r\nX-ClickHouse-Query-Id: q\r\n${header}Connection: close\r\n\r\n`,
        );
      });
      const conn = await open(f.url);
      expect(String(await caught(conn.query("SELECT 1")))).toMatch(/can be cut/);
      // The compat ping drops the result.
      await (conn as HttpConnection).selectDetached("SELECT 1", "q");
    },
  );

  it("the compat client takes answers without a length, from its first request on", async () => {
    const f = await fake((_sql, _req, res) => res.end("1\n"), undefined, undefined, true);
    const client = createClient({ url: f.url });
    const rs = await client.query({ query: "SELECT 1", format: "TabSeparated" });
    expect(await rs.text()).toBe("1\n");
    await client.close();
    expect(String(await caught((await open(f.url)).exec("SELECT 1")))).toMatch(/can be cut/);
  });

  it("insert: a connection dropped mid-body rejects pending writes with ConnectionError", async () => {
    const f = await fake(undefined, undefined, (req) => {
      req.once("data", () => req.socket.destroy());
    });
    const conn = await open(f.url);
    const s = await queueBlocks(conn, 10);
    const err = await caught(s.flush());
    expect(err).toBeInstanceOf(ConnectionError);
    expect(conn.state).toBe("idle");
  });
});

const utf8 = new TextDecoder();

async function text(chunks: AsyncIterable<Uint8Array>): Promise<string> {
  let out = "";
  for await (const c of chunks) out += utf8.decode(c, { stream: true });
  return out;
}

async function* bytes(...parts: string[]): AsyncGenerator<Uint8Array> {
  for (const p of parts) yield new TextEncoder().encode(p);
}

/** Options for the fake at `f`, over HTTP. */
const httpOptions = (f: Fake, more: ConnectOptions = {}): ConnectOptions => ({
  transport: "http",
  host: "127.0.0.1",
  port: f.port,
  user: "u",
  password: "secret-pw",
  ...more,
});

async function openHttp(f: Fake, more: ConnectOptions = {}): Promise<HttpConnection> {
  const conn = await connect(httpOptions(f, more));
  cleanups.push(() => conn.close());
  return conn as HttpConnection;
}

const TAG = "abcdefghijklmnop";
const TRAILER_MESSAGE =
  "Code: 241. DB::Exception: Memory limit exceeded. (MEMORY_LIMIT_EXCEEDED) (version 26.8.47.5 (official build))\n";
const TRAILER = `\r\n__exception__\r\n${TAG}\r\n${TRAILER_MESSAGE}${Buffer.byteLength(TRAILER_MESSAGE)} ${TAG}\r\n__exception__\r\n`;

describe("HttpConnection.raw (fake server)", () => {
  it("returns the status, lower-case headers and the bytes", async () => {
    let url = "";
    let sent = "";
    const f = await fake((sql, req, res) => {
      url = req.url ?? "";
      sent = sql;
      res.writeHead(200, {
        "X-ClickHouse-Query-Id": "server-qid",
        "X-ClickHouse-Format": "CSV",
        "X-ClickHouse-Summary": '{"read_rows":"2","written_rows":"0"}',
      });
      res.end('1,"a"\n2,"b"\n');
    });
    const conn = await openHttp(f);
    const r = await conn.raw({
      sql: "SELECT {x:String}",
      defaultFormat: "CSV",
      queryId: "mine",
      params: { x: "a\\tb" },
      settings: { max_threads: 2 },
    });
    expect(r.status).toBe(200);
    expect(r.headers["x-clickhouse-format"]).toBe("CSV");
    expect(r.headers["x-clickhouse-query-id"]).toBe("server-qid");
    expect(r.headers["x-clickhouse-summary"]).toBe('{"read_rows":"2","written_rows":"0"}');
    // The lock is held until the body is read.
    expect(conn.state).toBe("busy");
    await expect(conn.exec("SELECT 1")).rejects.toBeInstanceOf(ConnectionBusyError);
    expect(await text(r.chunks)).toBe('1,"a"\n2,"b"\n');
    expect(conn.state).toBe("idle");
    expect(sent).toBe("SELECT {x:String}");
    const q = new URL(url, "http://h").searchParams;
    expect(q.get("default_format")).toBe("CSV");
    expect(q.get("query_id")).toBe("mine");
    expect(q.get("param_x")).toBe("a\\tb");
    expect(q.get("max_threads")).toBe("2");
    expect(q.has("client_protocol_version")).toBe(false);
    expect(q.has("compress")).toBe(false);
    await conn.exec("SELECT 1");
  });

  it("sends rawSettings verbatim; refuses one the request sets itself before taking the lock", async () => {
    let url = "";
    const f = await fake((_sql, req, res) => {
      url = req.url ?? "";
      res.end("x");
    });
    const conn = await openHttp(f);
    await expect(conn.raw({ sql: "SELECT 1", rawSettings: { database: "x" } })).rejects.toThrow(
      RangeError,
    );
    expect(conn.state).toBe("idle");
    const r = await conn.raw({ sql: "SELECT 1", rawSettings: { session_timeout: "60" } });
    expect(await text(r.chunks)).toBe("x");
    expect(new URL(url, "http://h").searchParams.get("session_timeout")).toBe("60");
  });

  it("splits off an exception trailer and throws it at the end; the connection is idle", async () => {
    const f = await fake((_sql, req, res) => {
      res.writeHead(200, { "X-ClickHouse-Exception-Tag": TAG });
      res.write(`1\n2\n${TRAILER}`, () => req.socket.destroy());
    });
    const conn = await openHttp(f);
    const r = await conn.raw({ sql: "SELECT 1" });
    const got: string[] = [];
    const err = await caught(
      (async () => {
        for await (const c of r.chunks) got.push(utf8.decode(c));
      })(),
    );
    expect(got.join("")).toBe("1\n2\n");
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(241);
    expect(conn.state).toBe("idle");
  });

  it("a body cut short without a trailer throws ConnectionError ECONNRESET", async () => {
    const f = await fake((_sql, _req, res) => {
      res.writeHead(200, { "Content-Length": "100" });
      res.write("partial");
      setTimeout(() => res.destroy(), 20);
    });
    const conn = await openHttp(f);
    const r = await conn.raw({ sql: "SELECT 1" });
    const err = await caught(text(r.chunks));
    expect(err).toBeInstanceOf(ConnectionError);
    expect((err as ConnectionError).code).toBe("ECONNRESET");
    expect(conn.state).toBe("idle");
  });

  it("release() ends the statement and drops an unfinished response's socket; it is idempotent", async () => {
    let closed = false;
    const f = await fake((_sql, req, res) => {
      req.socket.on("close", () => {
        closed = true;
      });
      res.writeHead(200);
      res.write("first");
    });
    const conn = await openHttp(f);
    const r = await conn.raw({ sql: "SELECT 1" });
    expect(conn.state).toBe("busy");
    r.release();
    expect(conn.state).toBe("idle");
    r.release();
    expect(conn.state).toBe("idle");
    await until(() => closed);
  });

  it("leaving the loop early (or returning the iterator unstarted) releases the lock", async () => {
    const f = await fake((_sql, _req, res) => {
      res.writeHead(200);
      res.write("first");
    });
    const conn = await openHttp(f);
    const r = await conn.raw({ sql: "SELECT 1" });
    for await (const _ of r.chunks) break;
    expect(conn.state).toBe("idle");
    const r2 = await conn.raw({ sql: "SELECT 2" });
    await r2.chunks[Symbol.asyncIterator]().return?.();
    expect(conn.state).toBe("idle");
  });

  it("a late release() does not end the statement that followed", async () => {
    const f = await fake((_sql, _req, res) => res.end("ok"));
    const conn = await openHttp(f);
    const r = await conn.raw({ sql: "SELECT 1" });
    await text(r.chunks);
    const r2 = await conn.raw({ sql: "SELECT 2" });
    r.release();
    expect(conn.state).toBe("busy");
    expect(await text(r2.chunks)).toBe("ok");
  });

  it("a non-200 response rejects with ClickHouseError, or with ignoreErrorResponse is the body", async () => {
    const body = "Code: 60. DB::Exception: Unknown table. (UNKNOWN_TABLE) (version 26.8.47.5)\n";
    const f = await fake((_sql, _req, res) => {
      res.writeHead(404, { "X-ClickHouse-Exception-Code": "60" });
      res.end(body);
    });
    const conn = await openHttp(f);
    const err = await caught(conn.raw({ sql: "SELECT * FROM nope" }));
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(60);
    expect(conn.state).toBe("idle");
    const r = await conn.raw({ sql: "SELECT * FROM nope", ignoreErrorResponse: true });
    expect(r.status).toBe(404);
    expect(r.headers["x-clickhouse-exception-code"]).toBe("60");
    expect(await text(r.chunks)).toBe(body);
    expect(conn.state).toBe("idle");
  });

  it("ignoreErrorResponse: release() before reading a slow error body leaves no unhandled rejection", async () => {
    let closed = false;
    const f = await fake((_sql, req, res) => {
      req.socket.on("close", () => {
        closed = true;
      });
      res.writeHead(500);
      res.write("Code: 1");
    });
    const conn = await openHttp(f);
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const r = await conn.raw({ sql: "SELECT 1", ignoreErrorResponse: true });
      expect(r.status).toBe(500);
      r.release();
      expect(conn.state).toBe("idle");
      await until(() => closed);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("decompresses a compressed response, also an error body with ignoreErrorResponse", async () => {
    let status = 200;
    let url = "";
    const f = await fake((_sql, req, res) => {
      url = req.url ?? "";
      res.writeHead(status);
      res.end(
        Buffer.concat([
          encodeFrame(new TextEncoder().encode("ab"), "lz4"),
          encodeFrame(new TextEncoder().encode("cd"), "lz4"),
        ]),
      );
    });
    const conn = await openHttp(f);
    const r = await conn.raw({ sql: "SELECT 1", compressResponse: true });
    expect(await text(r.chunks)).toBe("abcd");
    expect(new URL(url, "http://h").searchParams.get("compress")).toBe("1");
    status = 500;
    const e = await conn.raw({
      sql: "SELECT 1",
      compressResponse: true,
      ignoreErrorResponse: true,
    });
    expect(await text(e.chunks)).toBe("abcd");
  });

  it("sends a body with the SQL in the URL, compressed when asked", async () => {
    const got: { query: string | null; decompress: string | null; body: Buffer }[] = [];
    const f = await fake(undefined, undefined, (req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        const q = new URL(req.url ?? "/", "http://x").searchParams;
        got.push({
          query: q.get("query"),
          decompress: q.get("decompress"),
          body: Buffer.concat(parts),
        });
        res.end();
      });
    });
    const conn = await openHttp(f);
    const r = await conn.raw({ sql: "INSERT INTO t FORMAT CSV", body: bytes("1\n", "2\n") });
    expect(await text(r.chunks)).toBe("");
    const c = await conn.raw({
      sql: "INSERT INTO t FORMAT CSV",
      body: bytes("3\n"),
      compressRequest: true,
    });
    await text(c.chunks);
    expect(got[0]).toEqual({
      query: "INSERT INTO t FORMAT CSV",
      decompress: null,
      body: Buffer.from("1\n2\n"),
    });
    expect(got[1]?.decompress).toBe("1");
    expect(got[1]?.body).toEqual(Buffer.from(encodeFrame(new TextEncoder().encode("3\n"), "lz4")));
  });

  it("refuses reserved settings and headers with RangeError before sending anything", async () => {
    const f = await fake();
    const conn = await openHttp(f);
    const sent = f.requests.length;
    for (const settings of [{ default_format: "CSV" }, { database: "x" }, { role: "r" }]) {
      await expect(conn.raw({ sql: "SELECT 1", settings })).rejects.toThrow(RangeError);
    }
    await expect(
      conn.raw({ sql: "SELECT 1", headers: { "X-ClickHouse-Format": "CSV" } }),
    ).rejects.toThrow(RangeError);
    await expect(conn.raw({ sql: "SELECT 1", roles: ["r", ""] })).rejects.toThrow(RangeError);
    expect(f.requests.length).toBe(sent);
    expect(conn.state).toBe("idle");
  });

  it("sessionId '' sends none; allowEmptyRoles sends role=; coreDefaults false sends no defaults", async () => {
    let url = "";
    const f = await fake((_sql, req, res) => {
      url = req.url ?? "";
      res.end();
    });
    const conn = await openHttp(f, { sessionId: "s1" });
    await text(
      (
        await conn.raw({
          sql: "SELECT 1",
          sessionId: "",
          roles: ["", "r"],
          allowEmptyRoles: true,
          coreDefaults: false,
        })
      ).chunks,
    );
    const q = new URL(url, "http://h").searchParams;
    expect(q.has("session_id")).toBe(false);
    expect(q.getAll("role")).toEqual(["", "r"]);
    expect(q.has("cancel_http_readonly_queries_on_client_close")).toBe(false);
    expect(q.has("send_progress_in_http_headers")).toBe(false);
    await text((await conn.raw({ sql: "SELECT 1" })).chunks);
    const d = new URL(url, "http://h").searchParams;
    expect(d.get("session_id")).toBe("s1");
    expect(d.get("send_progress_in_http_headers")).toBe("0");
  });

  it("the database option overrides the connection's", async () => {
    let url = "";
    const f = await fake((_sql, req, res) => {
      url = req.url ?? "";
      res.end();
    });
    const conn = await openHttp(f, { database: "db1" });
    await text((await conn.raw({ sql: "SELECT 1", database: "db2" })).chunks);
    expect(new URL(url, "http://h").searchParams.getAll("database")).toEqual(["db2"]);
  });
});

describe("HttpConnection options (fake server)", () => {
  it("sends every request to the pathname, with session_id, role and the custom headers; raw() overrides them", async () => {
    const f = await fake((_sql, _req, res) => res.end());
    const conn = await openHttp(f, {
      pathname: "/proxy/ch",
      sessionId: "s1",
      roles: ["r1", "r2"],
      httpHeaders: { "X-Trace": "t1" },
    });
    await conn.exec("SELECT 1");
    await text(
      (
        await conn.raw({
          sql: "SELECT 2",
          sessionId: "s2",
          roles: ["r3"],
          headers: { "x-trace": "t2", "X-More": "m" },
        })
      ).chunks,
    );
    const [ping, info, exec, raw] = f.urls.map((u) => new URL(u, "http://h"));
    expect(ping?.pathname).toBe("/proxy/ch/ping");
    for (const u of [info, exec]) {
      expect(u?.pathname).toBe("/proxy/ch");
      expect(u?.searchParams.getAll("session_id")).toEqual(["s1"]);
      expect(u?.searchParams.getAll("role")).toEqual(["r1", "r2"]);
    }
    expect(raw?.pathname).toBe("/proxy/ch");
    expect(raw?.searchParams.getAll("session_id")).toEqual(["s2"]);
    expect(raw?.searchParams.getAll("role")).toEqual(["r3"]);
    expect(f.requests.map((h) => h["x-trace"])).toEqual(["t1", "t1", "t1", "t2"]);
    expect(f.requests[3]?.["x-more"]).toBe("m");
  });

  it("sends User-Agent chconn-ts/<version>, with the application before it", async () => {
    const f = await fake();
    const conn = await openHttp(f);
    await conn.exec("SELECT 1");
    expect(f.requests.map((h) => h["user-agent"])).toEqual(Array(3).fill(`chconn-ts/${VERSION}`));
    const g = await fake();
    await openHttp(g, { application: "my-app/1.2" });
    expect(g.requests.map((h) => h["user-agent"])).toEqual(
      Array(2).fill(`my-app/1.2 chconn-ts/${VERSION}`),
    );
  });

  it("refuses custom headers the client sets itself", async () => {
    const f = await fake();
    for (const name of ["Authorization", "X-ClickHouse-User", "Content-Type", "Connection"]) {
      const e = await caught(connect(httpOptions(f, { httpHeaders: { [name]: "x" } })));
      expect(e, name).toBeInstanceOf(RangeError);
    }
    expect(f.requests).toEqual([]);
  });

  it("closes idle sockets after idleSocketTtlMs", async () => {
    const f = await fake();
    await openHttp(f, { idleSocketTtlMs: 100 });
    expect(f.sockets.size).toBeGreaterThan(0);
    await until(() => f.sockets.size === 0);
  });

  it("idleSocketTtlMs 0 disables keep-alive", async () => {
    const f = await fake();
    const conn = await openHttp(f, { idleSocketTtlMs: 0 });
    await conn.exec("SELECT 1");
    expect(f.requests.map((h) => h.connection)).toEqual(["close", "close", "close"]);
  });

  it("createHttpAgent: keep-alive with the TTL as the socket timeout, or none for 0", () => {
    const a = createHttpAgent(false, 1234) as unknown as {
      keepAlive: boolean;
      options: { timeout?: number };
    };
    expect(a.keepAlive).toBe(true);
    expect(a.options.timeout).toBe(1234);
    const b = createHttpAgent(true, 0) as unknown as { keepAlive: boolean };
    expect(b.keepAlive).toBe(false);
  });
});

describe("Pool.holdHttp (fake server)", () => {
  it("runs fn on a pooled HttpConnection", async () => {
    const f = await fake((_sql, _req, res) => res.end("ok"));
    const pool = createPool(httpOptions(f), { max: 1 });
    cleanups.push(() => pool.close());
    const held = await pool.holdHttp(async (c) => {
      expect(c).toBeInstanceOf(HttpConnection);
      return text((await c.raw({ sql: "SELECT 1" })).chunks);
    });
    expect(held.value).toBe("ok");
    held.release();
    expect(pool.stats).toMatchObject({ idle: 1, inUse: 0 });
  });

  it("holdHttp keeps the connection until release(), for a streamed result", async () => {
    const f = await fake((_sql, _req, res) => res.end("streamed"));
    const pool = createPool(httpOptions(f), { max: 1 });
    cleanups.push(() => pool.close());
    const held = await pool.holdHttp((c) => c.raw({ sql: "SELECT 1" }));
    expect(pool.stats).toMatchObject({ inUse: 1 });
    expect(await text(held.value.chunks)).toBe("streamed");
    expect(pool.stats).toMatchObject({ inUse: 1 });
    held.release();
    held.release();
    expect(pool.stats).toMatchObject({ idle: 1, inUse: 0 });
  });

  it("holdHttp releases the connection when fn rejects", async () => {
    const f = await fake();
    const pool = createPool(httpOptions(f), { max: 1 });
    cleanups.push(() => pool.close());
    await expect(
      pool.holdHttp(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(pool.stats).toMatchObject({ idle: 1, inUse: 0 });
  });

  it("refuses a pool whose factory opens another kind of connection, and releases it", async () => {
    const other = {
      state: "idle",
      close: async () => {},
    } as unknown as Connection;
    const pool = Pool.create(async () => other, { max: 1 });
    cleanups.push(() => pool.close());
    await expect(pool.holdHttp(async () => 1)).rejects.toThrow(RangeError);
    expect(pool.stats).toMatchObject({ idle: 1, inUse: 0 });
  });

  it("refuses a TCP pool with RangeError", async () => {
    const pool = createPool("clickhouse://127.0.0.1:1", { max: 1 });
    cleanups.push(() => pool.close());
    // The transport is known from the options: nothing is opened.
    await expect(pool.holdHttp(async () => 1)).rejects.toThrow(RangeError);
  });
});

describe("session_timeout and session_check over HTTP (fake server)", () => {
  it("sends them as URL parameters in a session, as before the sessionId option", async () => {
    const urls: string[] = [];
    const f = await fake((_sql, req, res) => {
      urls.push(req.url ?? "");
      res.end("");
    });
    const conn = await openHttp(f, {
      sessionId: "s1",
      settings: { session_timeout: 120 },
    });
    await conn.exec("SELECT 1", { settings: { session_check: 1 } });
    const q = new URL(urls.at(-1) as string, "http://h").searchParams;
    expect(q.get("session_id")).toBe("s1");
    expect(q.get("session_timeout")).toBe("120");
    expect(q.get("session_check")).toBe("1");
    const plain = await openHttp(f);
    await expect(plain.exec("SELECT 1", { settings: { session_timeout: 1 } })).rejects.toThrow(
      RangeError,
    );
  });
});
