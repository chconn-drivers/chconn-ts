import type { Column } from "../columns/column.js";
import { registerZstd } from "../compress/frame.js";
import {
  ConnectionBusyError,
  ConnectionClosedError,
  ConnectionError,
  DecodeError,
  MaxPendingBytesError,
  ProtocolError,
} from "../errors.js";
import type { Block } from "../format/block.js";
import { driveDecoder } from "../format/drive.js";
import { StreamDecoder } from "../format/stream-decoder.js";
import { ByteWriter } from "../internal/bytes.js";
import {
  encodeCancel,
  encodeData,
  encodeDataAsync,
  encodeEmptyData,
  encodePing,
  encodeQuery,
} from "../protocol/client-packets.js";
import { CLIENT_REVISION } from "../protocol/constants.js";
import { encodeAddendum, encodeClientHello, type ServerInfo } from "../protocol/hello.js";
import type { ParamValue } from "../protocol/params.js";
import {
  decodeServerMessage,
  type PacketContext,
  type Progress,
  type ServerMessage,
} from "../protocol/server-packets.js";
import type { SettingValue } from "../protocol/settings.js";
import { type ClientEnvironment, clientEnvironment } from "../transport/env.js";
import { openTcp, type Transport } from "../transport/tcp.js";
import { nodeZstd } from "../transport/zstd.js";
import { asChannel, type Connection } from "./channel.js";
import {
  type ConnectOptions,
  parseConnectionUrl,
  type ResolvedOptions,
  redact,
  resolveOptions,
} from "./config.js";
import { HttpConnection } from "./http-connection.js";
import { InsertStream, type InsertStreamOptions } from "./insert.js";
import { asyncIterable, type JsonEachRowInsert, jsonInsert, jsonRowsText } from "./json-rows.js";
import { type QueryOptions, QueryResult } from "./query.js";
import { insertSql, isInsert, jsonInsertSql, mayTakeData } from "./sql.js";

registerZstd(nodeZstd);

export type ConnectionState = "idle" | "busy" | "closed";

const utf8 = new TextEncoder();

export interface StatementOptions {
  /** Default empty: the server assigns one. */
  queryId?: string;
  /** Settings for this statement, over the connection's (over HTTP, as ConnectOptions.settings). */
  settings?: Record<string, SettingValue>;
  /**
   * Values for `{name:Type}` placeholders. A JS `Date` binds to `DateTime` / `DateTime64` as an
   * absolute instant (see ParamValue); pass a `Date` (calendar day) as a `'YYYY-MM-DD'` string.
   */
  params?: Record<string, ParamValue>;
  /** Aborting cancels the statement (the connection stays usable) and rejects with the reason. */
  signal?: AbortSignal;
  /**
   * Over HTTP, called once, at the end, with the `X-ClickHouse-Summary` header: the server sends
   * it with the response headers, so for a result larger than its response buffer it covers only
   * the part read by then.
   */
  onProgress?: (p: Progress) => void;
  /** Server log rows (with the `send_logs_level` setting). Never called over HTTP. */
  onLog?: (b: Block) => void;
  /** Never called over HTTP. */
  onProfileEvents?: (b: Block) => void;
  /**
   * @internal TCP: parameters already in the text of an HTTP `param_<name>` URL parameter (the
   * compat layer formats them as @clickhouse/client does), sent as that text; over `params`.
   */
  paramTexts?: Readonly<Record<string, string>>;
  /**
   * @internal TCP `exec`: the rest of the query text after `sql`, encoded a chunk at a time as it
   * is written. No chunk may end inside a surrogate pair; `byteLength` is their UTF-8 length.
   */
  sqlData?: { chunks: readonly string[]; byteLength: number };
}

/**
 * Opens a connection: TCP (or TLS), then the ClickHouse handshake; with the `http` transport
 * (`http://` and `https://` URLs), `GET /ping` and a query for the server info. A server
 * exception (such as a wrong password) rejects with ClickHouseError; a network error or
 * `connectTimeoutMs` with ConnectionError; aborting `signal` with its reason.
 */
export async function connect(
  urlOrOptions: string | ConnectOptions,
  opts: { signal?: AbortSignal } = {},
): Promise<Connection> {
  const o = resolveOptions(
    typeof urlOrOptions === "string" ? parseConnectionUrl(urlOrOptions) : urlOrOptions,
  );
  if (o.transport === "http") return connectHttp(o, opts.signal);
  const deadline = Date.now() + o.connectTimeoutMs;
  const transport = await openTcp({
    host: o.host,
    port: o.port,
    tls: o.tls,
    connectTimeoutMs: Math.min(o.connectTimeoutMs, o.socketTimeoutMs ?? Number.POSITIVE_INFINITY),
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  });
  return handshake(transport, o, clientEnvironment(), {
    deadline,
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  });
}

/**
 * @internal Runs the ClickHouse handshake over an open transport, bounded by `deadline` (epoch ms;
 * default now + `connectTimeoutMs`): `connect` sets it once, before TCP, so the TCP and TLS
 * connect and the handshake share one `connectTimeoutMs` budget. On failure the transport is
 * closed.
 */
export async function handshake(
  transport: Transport,
  o: ResolvedOptions,
  env: ClientEnvironment,
  opts: { signal?: AbortSignal; deadline?: number } = {},
): Promise<TcpConnection> {
  const conn = TcpConnection.create(transport, o, env);
  const label = `${o.host}:${o.port}`;
  const remaining = (opts.deadline ?? Date.now() + o.connectTimeoutMs) - Date.now();
  try {
    if (remaining <= 0) {
      throw new ConnectionError(
        `connection to ${label} timed out after ${o.connectTimeoutMs}ms`,
        "ETIMEDOUT",
      );
    }
    await bounded(conn.start(o), remaining, opts.signal, label, o.connectTimeoutMs);
  } catch (e) {
    await conn.close();
    throw e;
  }
  return conn;
}

/** `connectTimeoutMs` bounds the whole start; on failure the connection is closed. */
async function connectHttp(
  o: ResolvedOptions,
  signal: AbortSignal | undefined,
): Promise<HttpConnection> {
  signal?.throwIfAborted(); // before start(): sends nothing when already aborted
  const conn = HttpConnection.create(o);
  try {
    await bounded(
      conn.start(),
      o.connectTimeoutMs,
      signal,
      `${o.host}:${o.port}`,
      o.connectTimeoutMs,
    );
  } catch (e) {
    await conn.close();
    throw e;
  }
  return conn;
}

/**
 * Rejects with ConnectionError on timeout, with the signal's reason on abort; `p` keeps running
 * (the caller cleans up).
 */
function bounded<T>(
  p: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
  label: string,
  budgetMs: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      settle();
      reject(signal?.reason);
    };
    const timer =
      ms === Number.POSITIVE_INFINITY
        ? undefined
        : setTimeout(() => {
            settle();
            reject(
              new ConnectionError(
                `connection to ${label} timed out after ${budgetMs}ms`,
                "ETIMEDOUT",
              ),
            );
          }, ms);
    // Handle `p` first: on an early abort its later rejection is then not unhandled.
    p.then(
      (v) => {
        settle();
        resolve(v);
      },
      (e: unknown) => {
        settle();
        reject(e);
      },
    );
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The core's own setting on JSON inserts: unknown keys are an error, as over HTTP. */
const JSON_INSERT_SETTINGS: Readonly<Record<string, SettingValue>> = {
  input_format_skip_unknown_fields: 0,
};

/** A setting as `TcpConnection` remembers it accepted. */
const settingKey = (name: string, value: SettingValue): string => `${name}\0${String(value)}`;

/** The core's own JSON insert setting parses on every server. */
const ALWAYS_ACCEPTED = new Set(
  Object.entries(JSON_INSERT_SETTINGS).map(([k, v]) => settingKey(k, v)),
);

/**
 * READONLY and SETTING_CONSTRAINT_VIOLATION: checks of a statement's settings that 25.8 and 26.2
 * make after reading the Query packet; they then read its Data packet as unexpected and close the
 * connection (probed), whether or not the settings parsed before.
 */
const SETTINGS_CHECK_CODES = new Set([164, 452]);

/** Most accepted settings a connection remembers; past it, it forgets them all (a bound on memory). */
const MAX_ACCEPTED_SETTINGS = 1024;

/** How long a failed write waits for what the server sent before it closed the connection. */
const REASON_MS = 1000;

/** The stream is out of sync or gone: the connection cannot continue. */
const isFatal = (e: unknown): boolean =>
  e instanceof ProtocolError || e instanceof DecodeError || e instanceof ConnectionError;

/**
 * One ClickHouse native-protocol connection. It runs one statement at a time: starting another
 * while one runs throws ConnectionBusyError. A server exception ends only the statement; a
 * protocol, decode or connection error closes the connection.
 */
export class TcpConnection implements Connection {
  private current: ConnectionState = "busy";
  private info: ServerInfo | undefined;
  private negotiated = CLIENT_REVISION;
  private readonly ctx: PacketContext;
  private readonly messages: AsyncGenerator<ServerMessage, void>;
  private inflight: Promise<ServerMessage> | undefined;
  /** The error of the first write that failed. */
  private failure: Promise<unknown> | undefined;
  /** The transport's chunks ended (the peer or `close()` closed the socket). */
  private sourceEnded = false;
  /**
   * Settings (`settingKey`) that went out with a statement that got past them (its first server
   * packet was not an exception): they parse on this connection.
   */
  private readonly acceptedSettings = new Set<string>();
  /** The statement's settings (`settingKey`), until its first server packet arrives. */
  private unanswered: string[] = [];
  /**
   * The statement sent a setting not accepted yet and its first server packet was an exception:
   * the server may have failed while reading the Query packet (a setting value it cannot parse).
   * 25.8 and 26.2 then read the rest of the packet as the next one and never answer again; 26.3
   * and later close the connection (probed). Such a connection is closed when the statement ends.
   */
  private outOfSync = false;
  /** The options without the password, which is used once for the hello and never kept. */
  private readonly options: Omit<ResolvedOptions, "password">;
  private readonly label: string;
  /** @internal Decode attempts of the message stream (successful or not), for tests. */
  decodeAttempts = 0;
  /** Writes queued behind a block being compressed off the main thread (ZSTD inserts). */
  private asyncWrites = 0;
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(
    private readonly transport: Transport,
    o: ResolvedOptions,
    private readonly env: ClientEnvironment,
  ) {
    const { password: _, ...options } = o;
    this.options = options;
    this.label = `${o.host}:${o.port}`;
    this.ctx = {
      revision: CLIENT_REVISION,
      compression: o.compression !== "none",
      maxBlockBytes: o.maxPendingBytes,
    };
    const dec = new StreamDecoder(
      (r) => {
        this.decodeAttempts++;
        return decodeServerMessage(r, this.ctx);
      },
      {
        maxPendingBytes: o.maxPendingBytes,
      },
    );
    const source = async function* (self: TcpConnection): AsyncGenerator<Uint8Array, void> {
      yield* transport.chunks;
      self.sourceEnded = true;
    };
    this.messages = driveDecoder(dec, source(this));
  }

  /** @internal */
  static create(transport: Transport, o: ResolvedOptions, env: ClientEnvironment): TcpConnection {
    return new TcpConnection(transport, o, env);
  }

  /** Server name, version, revision and timezone, from the handshake. */
  get serverInfo(): ServerInfo {
    return this.info as ServerInfo;
  }

  /** Negotiated protocol revision: min(54464, server revision). */
  get revision(): number {
    return this.negotiated;
  }

  /**
   * Also `'closed'` once the socket has closed while idle (the server or the network closed it):
   * the connection is then closed for good.
   */
  get state(): ConnectionState {
    if (this.current === "idle" && this.transport.closed) this.destroy();
    return this.current;
  }

  /** @internal Hello, server hello, addendum (flushed at once). */
  async start(o: ResolvedOptions): Promise<void> {
    this.idleTimeout(true);
    await this.send((w) => encodeClientHello(w, o));
    const m = await this.next();
    if (m.kind === "exception") throw m.error;
    if (m.kind !== "hello") throw new ProtocolError(`expected the server hello, got ${m.kind}`);
    this.info = m.info;
    this.negotiated = Math.min(CLIENT_REVISION, m.info.revision);
    this.ctx.revision = this.negotiated;
    await this.send((w) => encodeAddendum(w, this.negotiated, this.options.quotaKey));
    this.current = "idle";
    this.idleTimeout(false);
  }

  // A line comment, kept out of the published types: `socketTimeoutMs` (the compat layer's
  // `request_timeout`) bounds the socket's inactivity while the connection starts and while a
  // statement runs; the server's Progress packets count as activity. An idle connection has no
  // limit.
  private idleTimeout(on: boolean): void {
    const ms = this.options.socketTimeoutMs;
    if (ms !== undefined) this.transport.setIdleTimeout?.(on ? ms : 0);
  }

  /** Round-trips a Ping. Aborting closes the connection. */
  async ping(opts: { signal?: AbortSignal } = {}): Promise<void> {
    this.beginStatement();
    let written = false;
    try {
      opts.signal?.throwIfAborted();
      written = true;
      await this.send(encodePing);
      for (;;) {
        const m = await this.recv(opts.signal);
        if (m.kind === "pong") return this.endStatement(true);
        if (m.kind === "exception") {
          this.endStatement(true);
          throw m.error;
        }
        if (m.kind !== "progress" && m.kind !== "log" && m.kind !== "profileEvents") {
          throw new ProtocolError(`unexpected ${m.kind} packet in reply to a ping`);
        }
      }
    } catch (e) {
      // A ping cannot be cancelled: once it is written, an early exit closes the connection.
      if (this.current === "busy") this.endStatement(!written);
      throw e;
    }
  }

  /**
   * Runs a statement to its end, discarding any result blocks. An INSERT given without its data
   * (`INSERT INTO t VALUES`) inserts zero rows.
   */
  async exec(sql: string, opts: StatementOptions = {}): Promise<void> {
    this.beginStatement();
    try {
      opts.signal?.throwIfAborted();
      await this.sendQuery(sql, opts);
    } catch (e) {
      this.endStatement(true); // nothing was written, or the connection is already closed
      throw e;
    }
    const insert = isInsert(sql);
    let tableColumns = false;
    let dataEnded = false;
    try {
      for (;;) {
        const m = await this.recv(opts.signal);
        if (m.kind === "end") return this.endStatement(true);
        if (m.kind === "exception") {
          this.endStatement(true);
          throw m.error;
        }
        if (m.kind === "tableColumns") tableColumns = true;
        if (m.kind === "data" && !dataEnded && (insert || tableColumns)) {
          // The insert header: the server waits for data. Send none (a zero-row insert).
          dataEnded = true;
          await this.sendEndOfData();
          continue;
        }
        this.dispatch(m, opts);
      }
    } catch (e) {
      if (this.current === "busy") {
        if (isFatal(e)) this.endStatement(false);
        else await this.cancelAndDrain(); // abort or a throwing callback
      }
      throw e;
    }
  }

  /**
   * Runs a SELECT (or any statement) and resolves once the result's header arrives (at once, with
   * no columns, for a statement that returns no block). The connection stays busy until the
   * result is iterated to its end, cancelled or disposed. An INSERT that waits for data
   * (`INSERT INTO t VALUES`) is cancelled, inserting nothing, and rejects with RangeError: use
   * `insert()` or `insertStream()`.
   */
  async query(sql: string, opts: QueryOptions = {}): Promise<QueryResult> {
    this.beginStatement();
    try {
      opts.signal?.throwIfAborted();
      await this.sendQuery(sql, opts);
    } catch (e) {
      this.endStatement(true); // nothing was written, or the connection is already closed
      throw e;
    }
    return QueryResult.open(asChannel(this), opts, isInsert(sql));
  }

  /**
   * Inserts one block: `insertStream(sql)`, `write(columns)`, `end()`. `sql` is the INSERT without
   * data, `INSERT INTO t (a, b)` or `INSERT INTO t` (see `insertStream`). The columns must match
   * the table's insert header (names in any order, canonical types, equal lengths), or this
   * rejects with RangeError and inserts nothing. The columns are not reset. A statement that
   * takes no data rejects with RangeError as in `insertStream`, after it has run.
   */
  insert(
    sql: string,
    columns: Record<string, Column<unknown>>,
    opts?: StatementOptions,
  ): Promise<void>;
  /**
   * A JSONEachRow insert (see JsonEachRowInsert). The native protocol carries data only as Native
   * blocks, but the server reads data that follows `FORMAT JSONEachRow` in the query text itself
   * (probed on 26.8). So over TCP the values must be in memory (an AsyncIterable rejects with
   * RangeError: stream over HTTP) and are sent inline, as `sql + '\n' + rows`, in one statement:
   * the whole body is held in memory, while HTTP streams it. `max_query_size` limits only the SQL
   * before FORMAT, not the inline data (probed on 26.8). Date fields are sent as ISO strings,
   * which rely on the server's `date_time_input_format=best_effort` (the 26.8 default); with
   * `basic`, pass strings in the form the server expects. VALUES or another FORMAT rejects with
   * RangeError.
   */
  insert(sql: string, data: JsonEachRowInsert, opts?: StatementOptions): Promise<void>;
  /** Either form of data, as the two overloads above. */
  insert(
    sql: string,
    data: Record<string, Column<unknown>> | JsonEachRowInsert,
    opts?: StatementOptions,
  ): Promise<void>;
  async insert(
    sql: string,
    data: Record<string, Column<unknown>> | JsonEachRowInsert,
    opts: StatementOptions = {},
  ): Promise<void> {
    const json = jsonInsert(data);
    if (json !== undefined) return this.insertJson(sql, json, opts);
    const s = await this.insertStream(sql, opts);
    try {
      await s.write(data as Record<string, Column<unknown>>);
      await s.end();
    } finally {
      await s[Symbol.asyncDispose]();
    }
  }

  private async insertJson(
    sql: string,
    { values }: JsonEachRowInsert,
    opts: StatementOptions,
  ): Promise<void> {
    if (!mayTakeData(sql)) throw new RangeError("statement does not accept data; use exec()");
    if (typeof values !== "string" && asyncIterable(values)) {
      throw new RangeError(
        "JSONEachRow inserts over TCP take in-memory values (an Iterable or a string); " +
          "streaming an AsyncIterable needs the HTTP transport",
      );
    }
    await this.exec(`${jsonInsertSql(sql)}\n${jsonRowsText(values)}`, {
      ...opts,
      // Unknown keys are an error, as over HTTP (the server default skips them).
      settings: { ...JSON_INSERT_SETTINGS, ...this.options.settings, ...opts.settings },
    });
  }

  /**
   * Starts an INSERT and resolves with its stream once the server's insert header arrives. `sql`
   * is `INSERT INTO t (a, b)` or `INSERT INTO t` (`SETTINGS …` may follow): ` FORMAT Native` is
   * appended unless it already ends with `VALUES` or `FORMAT <name>` (ignoring trailing
   * whitespace and `;`). A statement that takes no data (`INSERT … SELECT`, DDL) rejects with
   * RangeError and the connection is idle again; the server has already run that statement by
   * then (the rows are inserted, the table created). The connection stays busy until the stream
   * ends or is disposed.
   */
  async insertStream(sql: string, opts: InsertStreamOptions = {}): Promise<InsertStream> {
    if (opts.blockRows !== undefined && !(opts.blockRows >= 1)) {
      throw new RangeError(`blockRows must be at least 1, got ${opts.blockRows}`);
    }
    this.beginStatement();
    try {
      opts.signal?.throwIfAborted();
      await this.sendQuery(insertSql(sql), opts);
    } catch (e) {
      this.endStatement(true); // nothing was written, or the connection is already closed
      throw e;
    }
    return InsertStream.open(asChannel(this), opts);
  }

  /** Closes the socket. Idempotent; a running statement is abandoned. */
  async close(): Promise<void> {
    this.destroy();
  }

  private destroy(): void {
    if (this.current === "closed") return;
    this.current = "closed";
    this.transport.close();
    this.messages.return(undefined).catch(() => {});
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  toString(): string {
    return `Connection(${redact(this.options)}, ${this.current})`;
  }

  toJSON(): { url: string; state: ConnectionState; serverInfo: ServerInfo | undefined } {
    return { url: redact(this.options), state: this.current, serverInfo: this.info };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  /**
   * @internal Takes the busy lock. Throws before anything is written. The previous statement must
   * have ended with no read in flight (see `endStatement`), so no packet of it can leak into this one.
   */
  beginStatement(): void {
    if (this.state === "closed") throw new ConnectionClosedError();
    if (this.current === "busy") throw new ConnectionBusyError();
    this.current = "busy";
    this.unanswered = [];
    this.outOfSync = false;
    this.idleTimeout(true);
  }

  /**
   * @internal Releases the lock: idle if the stream is in sync (`ok`), else closes. A read still in
   * flight (an abandoned `next()`) means the stream is not in sync: the connection closes even
   * when `ok`, so that read's packet can never reach the next statement. So does an exception
   * that may have cut the Query packet short (`outOfSync`).
   */
  endStatement(ok: boolean): void {
    if (this.current === "closed") return;
    if (ok && this.inflight === undefined && !this.outOfSync) {
      this.current = "idle";
      this.idleTimeout(false);
    } else this.destroy();
  }

  /**
   * @internal Writes what `build` encodes. `build` runs synchronously, before this returns, so
   * the caller may reuse what it encoded at once. A write failure closes the connection; an error
   * thrown by `build` writes nothing.
   */
  async send(build: (w: ByteWriter) => void): Promise<void> {
    if (this.current === "closed") throw new ConnectionClosedError();
    const w = new ByteWriter();
    build(w);
    const data = w.finish();
    if (data.length === 0) return;
    // Behind a block still being compressed: keep the order.
    if (this.asyncWrites > 0) return this.writeInOrder(Promise.resolve(data));
    try {
      await this.transport.write(data);
    } catch (e) {
      throw await this.writeFailure(e);
    }
  }

  /**
   * Closes the connection after a failed write, and gives its error: the exception that the server
   * sent before it closed the connection, such as for a block it refuses, or else `e`.
   */
  private writeFailure(e: unknown): Promise<unknown> {
    this.failure ??= (async () => {
      if (!(e instanceof ConnectionError) || this.current === "closed") return e;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, REASON_MS, undefined);
      });
      try {
        for (;;) {
          const m = await Promise.race([this.next(), late]);
          if (m === undefined) return e;
          if (m.kind === "exception") return m.error;
        }
      } catch {
        return e; // the end of what the server sent
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => this.destroy());
    return this.failure;
  }

  /** @internal Writes a Query packet and the empty Data block that ends its (empty) input. */
  async sendQuery(sql: string, opts: StatementOptions): Promise<void> {
    const compression = this.options.compression;
    const settings = { ...this.options.settings, ...opts.settings };
    // The server compresses its output with network_compression_method (LZ4 by default).
    if (compression === "zstd" && !Object.hasOwn(settings, "network_compression_method")) {
      settings.network_compression_method = "zstd";
    }
    this.unanswered = Object.entries(settings).map(([k, v]) => settingKey(k, v));
    const { sqlData } = opts;
    let dataAt = 0;
    const encode = (w: ByteWriter) => {
      dataAt = encodeQuery(w, this.negotiated, {
        queryId: opts.queryId ?? "",
        clientInfo: {
          osUser: this.env.osUser,
          hostname: this.env.hostname,
          clientName: this.options.clientName,
          quotaKey: this.options.quotaKey,
        },
        settings,
        compression: compression !== "none",
        sql,
        params: opts.params ?? {},
        ...(opts.paramTexts === undefined ? {} : { paramTexts: opts.paramTexts }),
        ...(sqlData === undefined ? {} : { sqlDataLength: sqlData.byteLength }),
      });
      encodeEmptyData(w, this.negotiated, compression);
    };
    if (sqlData === undefined) return this.send(encode);
    const w = new ByteWriter();
    encode(w);
    const packet = w.finish();
    await this.writeInOrder(Promise.resolve(packet.subarray(0, dataAt)));
    // One buffer for every chunk: each write resolves once its bytes are out.
    const buf = new Uint8Array(sqlData.chunks.reduce((n, s) => Math.max(n, s.length), 0) * 3);
    for (const s of sqlData.chunks) {
      const { written } = utf8.encodeInto(s, buf);
      await this.writeInOrder(Promise.resolve(buf.subarray(0, written)));
    }
    await this.writeInOrder(Promise.resolve(packet.subarray(dataAt)));
  }

  /** @internal Writes one Data packet; its columns are encoded before this returns. */
  sendData(columns: Record<string, Column<unknown>>): Promise<void> {
    const compression = this.options.compression;
    if (this.current === "closed") return Promise.reject(new ConnectionClosedError());
    let data: Promise<Uint8Array>;
    try {
      if (compression === "zstd") {
        // ZSTD compresses on zlib's threads while the caller builds the next block.
        data = encodeDataAsync(this.negotiated, columns, compression, this.info);
      } else {
        const w = new ByteWriter();
        encodeData(w, this.negotiated, columns, compression, this.info);
        data = Promise.resolve(w.finish());
      }
    } catch (e) {
      return Promise.reject(e);
    }
    return this.writeInOrder(data);
  }

  /** Writes `data` once it and every write queued before it are ready; a failure closes. */
  private writeInOrder(data: Promise<Uint8Array>): Promise<void> {
    data.catch(() => {}); // handled below, in order
    this.asyncWrites++;
    const run = this.writeChain.then(async () => {
      try {
        const bytes = await data;
        // Lets the socket read what the server has sent: a write that fails destroys the socket,
        // and with it the exception that says why.
        await this.transport.turn?.();
        if (this.current === "closed") throw new ConnectionClosedError();
        await this.transport.write(bytes);
      } catch (e) {
        throw await this.writeFailure(e);
      } finally {
        this.asyncWrites--;
      }
    });
    this.writeChain = run.catch(() => {});
    return run;
  }

  /** @internal Writes the empty Data block that ends an INSERT's data. */
  sendEndOfData(): Promise<void> {
    if (this.current === "closed") return Promise.reject(new ConnectionClosedError());
    const w = new ByteWriter();
    encodeEmptyData(w, this.negotiated, this.options.compression);
    return this.writeInOrder(Promise.resolve(w.finish()));
  }

  /**
   * @internal Reads the next server message, decoding `data` blocks into `into` when given. A read
   * abandoned by its caller stays pending and is returned by the next call, so no message is lost;
   * that call does not change `into` (the pending read keeps the columns it started with), so
   * callers must not pass `into` while an abandoned read is pending. A statement must not end
   * with a read in flight (`endStatement` then closes the connection).
   *
   * Errors close the connection: after `close()`, pending and later reads reject with
   * ConnectionClosedError; the server closing (even mid-packet) gives ConnectionError
   * `ECONNRESET`; otherwise the DecodeError, ProtocolError or socket error itself.
   */
  next(into?: readonly Column<unknown>[]): Promise<ServerMessage> {
    if (this.inflight) return this.inflight;
    if (this.current === "closed") return Promise.reject(new ConnectionClosedError());
    if (into === undefined) delete this.ctx.into;
    else this.ctx.into = into;
    const p = this.pull();
    this.inflight = p;
    return p;
  }

  private async pull(): Promise<ServerMessage> {
    let r: IteratorResult<ServerMessage, void>;
    try {
      r = await this.messages.next();
    } catch (e) {
      this.inflight = undefined;
      const closedByUs = this.current === "closed";
      this.destroy();
      if (closedByUs) throw new ConnectionClosedError();
      // Undecoded bytes at the end of the stream: the server closed mid-packet.
      if (e instanceof DecodeError && !(e instanceof MaxPendingBytesError) && this.sourceEnded) {
        throw this.reset(e);
      }
      throw e;
    }
    this.inflight = undefined;
    if (!r.done) {
      if (this.unanswered.length > 0) this.answered(r.value);
      return r.value;
    }
    if (this.current === "closed") throw new ConnectionClosedError();
    this.destroy();
    throw this.reset();
  }

  /** The first server packet of a statement that sent settings arrived. */
  private answered(m: ServerMessage): void {
    const sent = this.unanswered;
    this.unanswered = [];
    if (m.kind === "exception") {
      const known = (k: string) => ALWAYS_ACCEPTED.has(k) || this.acceptedSettings.has(k);
      if (SETTINGS_CHECK_CODES.has(m.error.code) || !sent.every(known)) this.outOfSync = true;
      return;
    }
    if (this.acceptedSettings.size + sent.length > MAX_ACCEPTED_SETTINGS) {
      this.acceptedSettings.clear();
    }
    for (const k of sent) this.acceptedSettings.add(k);
  }

  private reset(cause?: unknown): ConnectionError {
    return new ConnectionError(
      `connection to ${this.label} closed by the server`,
      "ECONNRESET",
      cause === undefined ? undefined : { cause },
    );
  }

  /** `next()`, rejecting with the abort reason if `signal` aborts first (the read stays pending). */
  private recv(signal?: AbortSignal): Promise<ServerMessage> {
    const p = this.next();
    if (signal === undefined) return p;
    return new Promise<ServerMessage>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      p.then(
        (m) => {
          signal.removeEventListener("abort", onAbort);
          resolve(m);
        },
        (e: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  }

  /** Statement side channels; result blocks are discarded. */
  private dispatch(m: ServerMessage, opts: StatementOptions): void {
    switch (m.kind) {
      case "progress":
        opts.onProgress?.(m.progress);
        return;
      case "log":
        opts.onLog?.(m.block);
        return;
      case "profileEvents":
        opts.onProfileEvents?.(m.block);
        return;
      case "data":
      case "totals":
      case "extremes":
      case "profileInfo":
      case "tableColumns":
      case "timezone":
        return;
      default:
        throw new ProtocolError(`unexpected ${m.kind} packet during a statement`);
    }
  }

  /**
   * @internal Ends an INSERT the server answered with an exception after data was sent. The
   * server closes the connection when that exception came from data it could not read, and keeps
   * it otherwise (a constraint, say): a ping, answered within `cancelTimeoutMs`, tells which.
   * Idle if it is answered, otherwise (and on an abort of `signal`) closed. Never rejects.
   */
  async endAfterDataError(signal?: AbortSignal): Promise<void> {
    if (this.current !== "busy") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const ms = this.options.cancelTimeoutMs;
    const stop = new Promise<"stop">((resolve) => {
      if (ms !== Number.POSITIVE_INFINITY) timer = setTimeout(() => resolve("stop"), ms);
      if (signal === undefined) return;
      onAbort = () => resolve("stop");
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      if ((await Promise.race([this.send(encodePing), stop])) === "stop") {
        return this.endStatement(false);
      }
      for (;;) {
        const m = await Promise.race([this.next(), stop]);
        if (m === "stop") return this.endStatement(false);
        if (m.kind === "pong") return this.endStatement(true);
        if (m.kind !== "progress" && m.kind !== "log" && m.kind !== "profileEvents") {
          return this.endStatement(false);
        }
      }
    } catch {
      this.endStatement(false);
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * @internal Cancels the running statement: sends Cancel, then drains until
   * EndOfStream or an exception, within `cancelTimeoutMs`. Ends the statement: idle if the drain
   * finished in time, otherwise the socket is destroyed and the connection closed. Never rejects.
   * `after` (writes still queued, which must precede Cancel) is awaited first, within the same
   * budget: a write that never completes (the peer stopped reading) also closes the connection.
   */
  async cancelAndDrain(after?: Promise<void>): Promise<void> {
    if (this.current !== "busy") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ms = this.options.cancelTimeoutMs;
    const timeout = new Promise<"timeout">((resolve) => {
      if (ms !== Number.POSITIVE_INFINITY) timer = setTimeout(() => resolve("timeout"), ms);
    });
    try {
      if (after !== undefined && (await Promise.race([after, timeout])) === "timeout") {
        return this.endStatement(false);
      }
      if ((await Promise.race([this.send(encodeCancel), timeout])) === "timeout") {
        return this.endStatement(false);
      }
      for (;;) {
        const m = await Promise.race([this.next(), timeout]);
        if (m === "timeout") return this.endStatement(false);
        if (m.kind === "end" || m.kind === "exception") return this.endStatement(true);
      }
    } catch {
      this.endStatement(false);
    } finally {
      clearTimeout(timer);
    }
  }
}
