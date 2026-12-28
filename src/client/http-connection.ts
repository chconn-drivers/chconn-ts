import type { Column } from "../columns/column.js";
import { encodeFrame, FrameDecoder, registerZstd } from "../compress/frame.js";
import { ClickHouseError } from "../errors/clickhouse-error.js";
import {
  ConnectionBusyError,
  ConnectionClosedError,
  ConnectionError,
  DecodeError,
  MaxPendingBytesError,
  ProtocolError,
} from "../errors.js";
import { Block, type BlockDecodeOptions, decodeBlock } from "../format/block.js";
import { driveDecoder } from "../format/drive.js";
import { StreamDecoder } from "../format/stream-decoder.js";
import { ByteReader, ByteWriter } from "../internal/bytes.js";
import { encodeNativeBlock, encodeNativeBlockAsync } from "../protocol/client-packets.js";
import { CLIENT_REVISION } from "../protocol/constants.js";
import type { ServerInfo } from "../protocol/hello.js";
import type { Progress, ServerMessage } from "../protocol/server-packets.js";
import type { SettingValue } from "../protocol/settings.js";
import {
  createHttpAgent,
  type HttpAgent,
  type HttpRequestOptions,
  type HttpResponse,
  httpRequest,
} from "../transport/http.js";
import { nodeZstd } from "../transport/zstd.js";
import { asChannel, type Connection } from "./channel.js";
import { type ResolvedOptions, redact } from "./config.js";
import type { ConnectionState, StatementOptions } from "./connection.js";
import {
  errorBodyText,
  foreignResponse,
  foreignText,
  isFromClickHouse,
  parseHttpError,
  type SplitBody,
  splitStreamException,
} from "./http-errors.js";
import {
  buildRequest,
  checkHttpHeaders,
  checkHttpSettings,
  checkRawSettings,
  checkSession,
  type HttpStatement,
  type HttpTarget,
  userAgent,
} from "./http-request.js";
import { InsertStream, type InsertStreamOptions } from "./insert.js";
import {
  type JsonEachRowInsert,
  type JsonRows,
  jsonInsert,
  serializeJsonRows,
} from "./json-rows.js";
import { type QueryOptions, QueryResult } from "./query.js";
import {
  awaitsData,
  httpInsertSql,
  insertColumnList,
  insertStatement,
  jsonInsertSql,
  mayTakeData,
} from "./sql.js";

registerZstd(nodeZstd);

/** What is read of a body that is not ClickHouse's, for an error message. */
const MAX_FOREIGN_BYTES = 16 << 10;

const SERVER_INFO_SQL =
  "SELECT version() AS v, timezone() AS tz, displayName() AS name FORMAT JSONEachRow";

const utf8 = new TextDecoder();
const encoder = new TextEncoder();

/**
 * A query's result format. With a `client_protocol_version`, the server writes Native blocks as
 * in TCP Data packets (BlockInfo, custom-serialization byte) and keeps the timezone of `DateTime`
 * columns, which it drops for version 0 (probed on 26.8).
 */
const NATIVE_RESULT = { default_format: "Native", client_protocol_version: CLIENT_REVISION };
const BLOCK_FORMAT: BlockDecodeOptions = { blockInfo: true, customSerialization: true };

/**
 * A connection over ClickHouse's HTTP interface: each statement is one request, on a keep-alive
 * agent of its own. It runs one statement at a time, as over TCP: starting another while one runs
 * throws ConnectionBusyError. Unlike TCP, a network error (ConnectionError) also ends only the
 * statement: the connection has no session state to lose, so it stays usable.
 */
export class HttpConnection implements Connection {
  private current: ConnectionState = "busy";
  private info: ServerInfo | undefined;
  /** The options without the password, which is kept apart in `#password`. */
  private readonly options: Omit<ResolvedOptions, "password">;
  /** Sent with every request: in the X-ClickHouse-Key header, or in Basic auth (buildRequest). */
  readonly #password: string;
  private readonly agent: HttpAgent;
  private readonly label: string;
  /** Aborts the running statement's request (on `close()`). */
  private request: AbortController | undefined;
  /** The running query's result body. */
  private result: NativeBody | undefined;
  /** The running INSERT. */
  private inserting: HttpInsert | undefined;
  /** Counts statements: the running one's token (see `endStatement`). */
  private statementId = 0;

  private constructor(o: ResolvedOptions) {
    const { password, ...options } = o;
    this.options = options;
    this.#password = password;
    this.agent = createHttpAgent(o.tls !== false, o.idleSocketTtlMs);
    this.label = `${o.host}:${o.port}`;
  }

  // The statements run in a server session: the `sessionId` option or a `session_id` setting.
  private get inSession(): boolean {
    return this.options.sessionId !== undefined || this.options.settings.session_id !== undefined;
  }

  /** @internal */
  static create(o: ResolvedOptions): HttpConnection {
    return new HttpConnection(o);
  }

  /**
   * Server name, version, timezone and display name, from `SELECT version(), timezone(),
   * displayName()` at connect. HTTP has no protocol revision: `revision` is undefined.
   */
  get serverInfo(): ServerInfo {
    return this.info as ServerInfo;
  }

  /** HTTP has no protocol revision. */
  get revision(): undefined {
    return undefined;
  }

  get state(): ConnectionState {
    return this.current;
  }

  /** @internal `GET /ping`, then the server-info query. */
  async start(): Promise<void> {
    await this.pingRequest(undefined);
    if (this.current === "closed") throw new ConnectionClosedError();
    // `raw`, as JSON that is cut does not parse, and the compat layer takes such answers.
    const res = await this.post({ sql: SERVER_INFO_SQL }, undefined, undefined, { raw: true });
    const { body: json, error } = await this.drain(res, true);
    if (error !== undefined) throw error;
    const body = utf8.decode(json);
    let row: { v?: unknown; tz?: unknown; name?: unknown };
    try {
      row = JSON.parse(body) as typeof row;
    } catch {
      throw new ProtocolError("unexpected reply to the server info query");
    }
    if (typeof row.v !== "string" || typeof row.tz !== "string" || typeof row.name !== "string") {
      throw new ProtocolError("unexpected reply to the server info query");
    }
    const [major = 0, minor = 0, patch = 0] = row.v.split(".").map(Number);
    this.info = {
      name: "ClickHouse",
      major,
      minor,
      patch,
      revision: undefined,
      timezone: row.tz,
      displayName: row.name,
    };
    this.current = "idle";
  }

  /** `GET /ping`. Aborting rejects with the reason; the connection stays usable. */
  async ping(opts: { signal?: AbortSignal } = {}): Promise<void> {
    this.beginStatement();
    try {
      opts.signal?.throwIfAborted();
      await this.pingRequest(opts.signal);
    } finally {
      this.endStatement(true);
    }
  }

  /**
   * Runs a statement to its end, discarding any result. An INSERT given without its data
   * (`INSERT INTO t VALUES`) inserts zero rows.
   */
  async exec(sql: string, opts: StatementOptions = {}): Promise<void> {
    checkHttpSettings(opts.settings, this.inSession);
    this.beginStatement();
    try {
      opts.signal?.throwIfAborted();
      await this.run(
        { sql, params: opts.params, settings: opts.settings, queryId: opts.queryId },
        opts.signal,
        opts.onProgress,
      );
    } finally {
      this.endStatement(true);
    }
  }

  /**
   * Runs a statement and resolves once its first result block arrives (or the result ends). The
   * result is read as Native (the `default_format` setting). A FORMAT clause naming another format
   * is seen only in the response, after the server has started the statement: the request is then
   * dropped (cancelling a read-only query) and `query()` rejects with RangeError. An INSERT that
   * ends with `VALUES` or `FORMAT <name>` waits for data: it rejects with RangeError before
   * anything is sent (use `insert()` or `insertStream()`). Other INSERTs (`INSERT … SELECT`,
   * inline `VALUES (…)`) run and give an empty result, as over TCP. Over
   * HTTP an empty result has no columns, and `totals`, `extremes` and `profileInfo` stay
   * undefined: Native over HTTP carries none of them.
   */
  async query(sql: string, opts: QueryOptions = {}): Promise<QueryResult> {
    if (awaitsData(sql)) {
      throw new RangeError("statement expects data; use insert() or insertStream()");
    }
    checkHttpSettings(opts.settings, this.inSession);
    this.beginStatement();
    try {
      opts.signal?.throwIfAborted();
      const res = await this.post(
        {
          sql,
          params: opts.params,
          settings: { ...opts.settings, ...NATIVE_RESULT },
          queryId: opts.queryId,
        },
        opts.signal,
      );
      // A FORMAT clause in the SQL overrides default_format (names are case-insensitive).
      const format = res.headers.get("X-ClickHouse-Format");
      if (format !== null && format.toLowerCase() !== "native") {
        throw new RangeError(`query() reads results as Native, not FORMAT ${format}`);
      }
      this.result = new NativeBody(
        res,
        this.options.compression !== "none",
        this.options.maxPendingBytes,
        (cause) => this.reset(cause),
      );
    } catch (e) {
      this.endStatement(false); // drops the request, if it is still running
      throw e;
    }
    return QueryResult.open(asChannel(this), opts);
  }

  /**
   * Inserts one block: `insertStream(sql)`, `write(columns)`, `end()`. The server matches the
   * columns by name; a wrong type or an unknown name rejects with ClickHouseError. The columns are
   * not reset.
   */
  insert(
    sql: string,
    columns: Record<string, Column<unknown>>,
    opts?: StatementOptions,
  ): Promise<void>;
  /**
   * A JSONEachRow insert (see JsonEachRowInsert). `\nFORMAT JSONEachRow` is appended when `sql`
   * has no FORMAT clause; VALUES or another FORMAT rejects with RangeError before sending. The
   * body is streamed: rows are read from `values` only as the socket drains, in 64 KiB chunks
   * (LZ4 frames with compression). Unknown keys are an error (`input_format_skip_unknown_fields`
   * is 0 unless set); a row the server cannot parse rejects with ClickHouseError naming it. Date
   * fields are sent as ISO strings, which rely on the server's `date_time_input_format=best_effort`
   * (the 26.8 default); with `basic`, pass strings in the form the server expects.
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
    if (json !== undefined) return this.insertJson(sql, json.values, opts);
    const s = await this.insertStream(sql, opts);
    try {
      await s.write(data as Record<string, Column<unknown>>);
      await s.end();
    } finally {
      await s[Symbol.asyncDispose]();
    }
  }

  private async insertJson(sql: string, values: JsonRows, opts: StatementOptions): Promise<void> {
    if (!mayTakeData(sql)) throw new RangeError("statement does not accept data; use exec()");
    const text = jsonInsertSql(sql);
    checkHttpSettings(opts.settings, this.inSession);
    this.beginStatement();
    try {
      opts.signal?.throwIfAborted();
      const chunks = serializeJsonRows(values);
      await this.run(
        {
          sql: text,
          params: opts.params,
          settings: {
            input_format_skip_unknown_fields: 0,
            ...this.options.settings,
            ...opts.settings,
          },
          queryId: opts.queryId,
          body: "json",
        },
        opts.signal,
        opts.onProgress,
        this.options.compression === "none" ? chunks : frames(chunks, this.options.compression),
      );
    } catch (e) {
      this.endStatement(false); // drops the request, if it is still running
      throw e;
    }
    this.endStatement(true);
  }

  /**
   * Starts an INSERT and resolves with its stream at once: HTTP has no insert header (see
   * InsertStream). `sql` is `INSERT INTO t (a, b)` or `INSERT INTO t` (`SETTINGS …` may follow);
   * a trailing `VALUES` becomes `FORMAT Native`, which is appended when missing, and another
   * FORMAT rejects with RangeError. `into` needs the column list, one name per `into` column. The
   * request starts with the first block (or at `end()`), and its body is pulled as the socket
   * drains: `write`, `flush` and `end` wait for the server to take the data. Unknown column names
   * are an error (`input_format_skip_unknown_fields` is 0 unless set). Errors, including an
   * unknown table, come from `write`, `flush` or `end`. A statement that starts with neither
   * INSERT nor WITH (`WITH … INSERT`) rejects with RangeError before anything is sent.
   */
  async insertStream(sql: string, opts: InsertStreamOptions = {}): Promise<InsertStream> {
    if (!mayTakeData(sql)) throw new RangeError("statement does not accept data; use exec()");
    if (opts.blockRows !== undefined && !(opts.blockRows >= 1)) {
      throw new RangeError(`blockRows must be at least 1, got ${opts.blockRows}`);
    }
    const text = httpInsertSql(sql);
    checkHttpSettings(opts.settings, this.inSession);
    const names = opts.into === undefined ? [] : insertColumnList(sql);
    if (names === undefined) {
      throw new RangeError("`into` over HTTP needs the column list: INSERT INTO t (a, b)");
    }
    if (opts.into !== undefined && names.length !== opts.into.length) {
      throw new RangeError(
        `the column list has ${names.length} columns (${names.join(", ")}), into has ${opts.into.length}`,
      );
    }
    this.beginStatement();
    try {
      opts.signal?.throwIfAborted();
      const ins: HttpInsert = {
        statement: {
          sql: text,
          params: opts.params,
          settings: {
            input_format_skip_unknown_fields: 0,
            ...this.options.settings,
            ...opts.settings,
          },
          queryId: opts.queryId,
          body: "native",
        },
        signal: opts.signal,
        body: new InsertBody(() => this.bodyCutShort(ins)),
        pushes: undefined,
        response: undefined,
        reply: undefined,
        failure: undefined,
      };
      this.inserting = ins;
      return InsertStream.headerless(asChannel(this), opts, names);
    } catch (e) {
      this.endStatement(true);
      throw e;
    }
  }

  /**
   * @internal Sends one statement as written and hands back the response as it comes: any FORMAT
   * and any body format. Nothing is added but the connection's settings, the request defaults and
   * what the options set (no `default_format` or `client_protocol_version` of its own).
   * `settings` are checked as for the other statements (RangeError for the interface's own
   * parameters): `defaultFormat`, `database` and `queryId` set those. `params` are `param_*`
   * values already in the server's text form; `sessionId`, `roles` and `headers` replace the
   * connection's (headers are merged over its `httpHeaders`). With a `body`, the SQL goes in the
   * URL. `compressRequest` and `compressResponse` (default: the connection's compression) use
   * ClickHouse's LZ4 framing; `chunks` is always decompressed.
   *
   * A non-200 status rejects with ClickHouseError, or with `ignoreErrorResponse` resolves with
   * the (decompressed) error body as `chunks`. The connection stays busy until `chunks` ends,
   * throws or is left early, or `release()` is called; `release()` drops an unfinished
   * response's socket.
   */
  async raw(o: RawRequest): Promise<RawResponse> {
    checkHttpSettings(o.settings, o.sessionId === undefined ? this.inSession : o.sessionId !== "");
    checkRawSettings(o.rawSettings);
    checkHttpHeaders(o.headers);
    checkSession(
      o.sessionId === "" ? undefined : o.sessionId,
      o.allowEmptyRoles ? undefined : o.roles,
    );
    this.beginStatement();
    const token = this.statementId;
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      this.endStatement(ok, token);
    };
    const compressResponse = o.compressResponse ?? this.options.compression !== "none";
    const compressRequest = o.compressRequest ?? this.options.compression !== "none";
    const method = this.options.compression === "zstd" ? "zstd" : "lz4";
    let res: HttpResponse;
    try {
      o.signal?.throwIfAborted();
      const base = this.target();
      const target: HttpTarget = {
        ...base,
        database: o.database ?? base.database,
        sessionId: o.sessionId === "" ? undefined : (o.sessionId ?? base.sessionId),
        roles: o.roles ?? base.roles,
        headers: mergeHeaders(base.headers, o.headers),
      };
      const settings =
        o.defaultFormat === undefined
          ? o.settings
          : { ...o.settings, default_format: o.defaultFormat };
      const data =
        o.body === undefined ? undefined : compressRequest ? frames(o.body, method) : o.body;
      res = await this.post(
        {
          sql: o.sql,
          formattedParams: o.params,
          settings,
          rawSettings: o.rawSettings,
          coreDefaults: o.coreDefaults,
          queryId: o.queryId,
          compressRequest,
          body: o.body === undefined ? "none" : "raw",
        },
        o.signal,
        data,
        {
          target,
          compression: compressResponse,
          anyStatus: o.ignoreErrorResponse === true,
          raw: true,
        },
      );
    } catch (e) {
      // Drops the request, if it is still running. After a non-200 response post() has read the
      // body to its end, so the response has ended and detached from the signal: aborting it
      // here changes nothing.
      finish(false);
      throw e;
    }
    // Both bodies are read only when `chunks` is: a release() before that drops the response
    // with no read pending.
    const gen =
      res.status === 200
        ? this.rawBody(res, compressResponse)
        : errorBody(() => this.readAll(res, false), compressResponse);
    async function* chunks(): AsyncGenerator<Uint8Array, void> {
      let ok = false;
      try {
        yield* gen;
        ok = true;
      } finally {
        finish(ok);
      }
    }
    const it = chunks();
    return {
      status: res.status,
      headers: headerRecord(res.headers),
      chunks: {
        [Symbol.asyncIterator]: () => ({
          next: () => it.next(),
          // Also when the iterator is returned before it started, which skips the generator's finally.
          return: () => {
            finish(false);
            return it.return();
          },
        }),
      },
      release: () => finish(false),
    };
  }

  /** A 200 body: decompressed, the exception trailer split off and thrown at the end. */
  private async *rawBody(res: HttpResponse, compressed: boolean): AsyncGenerator<Uint8Array> {
    const split = splitStreamException(res.headers, res.chunks, compressed);
    yield* this.data(res, split);
    if (split.error !== undefined) throw split.error;
  }

  /** Aborts a running statement and closes the agent's sockets. Idempotent. */
  async close(): Promise<void> {
    if (this.current === "closed") return;
    this.current = "closed";
    this.inserting?.body.abandon({ e: new ConnectionClosedError() });
    this.request?.abort(new ConnectionClosedError());
    this.request = undefined;
    this.agent.destroy();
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

  /** @internal Takes the busy lock, synchronously. */
  beginStatement(): void {
    if (this.current === "closed") throw new ConnectionClosedError();
    if (this.current === "busy") throw new ConnectionBusyError();
    this.current = "busy";
    this.statementId++;
  }

  /** @internal The running statement's token, for `endStatement`. */
  get statement(): number {
    return this.statementId;
  }

  /**
   * @internal Releases the lock. The connection is idle either way: each statement is its own
   * request, so nothing of this one can reach the next. Not `ok`: the request is dropped. With the
   * token of an earlier statement (one cancelled, then followed by another): a no-op.
   */
  endStatement(ok: boolean, statement?: number): void {
    if (this.current === "closed") return;
    if (statement !== undefined && statement !== this.statementId) return;
    if (!ok) this.request?.abort(new ConnectionError("statement abandoned", "ECONNABORTED"));
    this.request = undefined;
    this.result = undefined;
    this.inserting?.body.abandon();
    this.inserting = undefined;
    this.current = "idle";
  }

  /**
   * @internal The running statement's next message; `into` applies to data blocks. For an INSERT
   * (after `sendEndOfData`): the response's summary as `progress`, then `end`; or `exception`.
   */
  next(into?: readonly Column<unknown>[]): Promise<ServerMessage> {
    if (this.current === "closed") return Promise.reject(new ConnectionClosedError());
    const ins = this.inserting;
    if (ins !== undefined) {
      if (ins.response === undefined) {
        return Promise.reject(new ProtocolError("the insert has not sent its end of data"));
      }
      ins.reply ??= this.insertReply(ins.response);
      return ins.reply.then((m) => m.shift() ?? { kind: "end" });
    }
    if (this.result === undefined) return Promise.reject(new ProtocolError("no query is running"));
    return this.result.next(into);
  }

  /**
   * @internal Encodes one block now and queues it as body data, starting the request if needed.
   * Resolves once the request has taken the block; rejects if the request failed first.
   */
  sendData(columns: Record<string, Column<unknown>>): Promise<void> {
    const ins = this.runningInsert();
    if (ins instanceof Error) return Promise.reject(ins);
    const compression = this.options.compression;
    if (compression === "zstd") {
      // ZSTD compresses on zlib's threads while the caller builds the next block.
      let data: Promise<Uint8Array>;
      try {
        data = encodeNativeBlockAsync(columns, compression, this.info);
      } catch (e) {
        return Promise.reject(e);
      }
      data.catch(() => {}); // handled below, in order
      this.startInsert(ins);
      const push = (ins.pushes ?? Promise.resolve()).then(async () => ins.body.push(await data));
      ins.pushes = push.catch(() => {});
      return push;
    }
    const w = new ByteWriter();
    try {
      encodeNativeBlock(w, columns, compression, this.info);
    } catch (e) {
      return Promise.reject(e);
    }
    this.startInsert(ins);
    return ins.body.push(w.finish());
  }

  /** @internal Ends the body (starting the request, with an empty body, if needed). */
  sendEndOfData(): Promise<void> {
    const ins = this.runningInsert();
    if (ins instanceof Error) return Promise.reject(ins);
    this.startInsert(ins);
    if (ins.pushes === undefined) {
      ins.body.close();
      return Promise.resolve();
    }
    return ins.pushes.then(() => ins.body.close());
  }

  private runningInsert(): HttpInsert | Error {
    if (this.current === "closed") return new ConnectionClosedError();
    return this.inserting ?? new ProtocolError("no insert is running");
  }

  private startInsert(ins: HttpInsert): void {
    if (ins.response !== undefined) return;
    ins.response = this.post(ins.statement, ins.signal, ins.body);
    // The request is over: blocks still queued, or queued later, were not sent.
    ins.response.then(
      () => ins.body.abandon({ e: this.bodyCutShort(ins) }),
      (e: unknown) => {
        ins.failure = { e };
        ins.body.abandon({ e });
      },
    );
  }

  /** Why an INSERT's request ended before taking all of its body. */
  private bodyCutShort(ins: HttpInsert): unknown {
    if (this.current === "closed") return new ConnectionClosedError();
    if (ins.failure !== undefined) return ins.failure.e;
    return new ConnectionError("the request ended before its body was sent", "ECONNRESET");
  }

  /**
   * The messages that end an INSERT, from its response: an exception trailer in a 200 body is
   * `exception`, as a non-200 status is.
   */
  private async insertReply(response: Promise<HttpResponse>): Promise<ServerMessage[]> {
    let res: HttpResponse;
    try {
      res = await response;
    } catch (e) {
      if (e instanceof ClickHouseError) return [{ kind: "exception", error: e }];
      throw e;
    }
    await this.checkOrigin(res);
    const { error } = await this.drainInsert(res);
    if (error !== undefined) return [{ kind: "exception", error }];
    const progress = summary(res.headers);
    return progress === undefined
      ? [{ kind: "end" }]
      : [{ kind: "progress", progress }, { kind: "end" }];
  }

  /** @internal Drops the running request and ends the statement. Never rejects. */
  async cancelAndDrain(after?: Promise<unknown>): Promise<void> {
    after?.catch(() => {});
    this.endStatement(false);
  }

  private target(): HttpTarget {
    return {
      secure: this.options.tls !== false,
      host: this.options.host,
      port: this.options.port,
      database: this.options.database,
      user: this.options.user,
      password: this.#password,
      quotaKey: this.options.quotaKey,
      pathname: this.options.pathname,
      sessionId: this.options.sessionId,
      roles: this.options.roles,
      headers: this.options.httpHeaders,
      application: this.options.application,
    };
  }

  // A line comment, kept out of the published types: sends one request of the running
  // statement; `close()` aborts it. `socketTimeoutMs` bounds the connect and the socket's
  // inactivity.
  private send(
    r: Pick<HttpRequestOptions, "url" | "method" | "headers" | "body">,
    signal: AbortSignal | undefined,
  ): Promise<HttpResponse> {
    const ac = new AbortController();
    this.request = ac;
    return httpRequest({
      ...r,
      signal: signal === undefined ? ac.signal : AbortSignal.any([ac.signal, signal]),
      timeoutMs: Math.min(
        this.options.connectTimeoutMs,
        this.options.socketTimeoutMs ?? Number.POSITIVE_INFINITY,
      ),
      ...(this.options.socketTimeoutMs === undefined
        ? {}
        : { idleTimeoutMs: this.options.socketTimeoutMs }),
      tls: this.options.tls,
      agent: this.agent,
    });
  }

  /**
   * @internal `GET <pathname>/ping` with the configured headers and User-Agent, outside the
   * statement lock and without `start()`: no credentials are checked. For the compat `ping()`.
   */
  async pingDetached(signal?: AbortSignal): Promise<void> {
    if (this.current === "closed") throw new ConnectionClosedError();
    await this.pingRequest(signal);
  }

  /**
   * @internal Runs `sql` with the credentials and configured headers but no database, session or
   * roles, outside the statement lock and without `start()`, discarding the result. For the
   * compat `ping({ select: true })`.
   */
  async selectDetached(sql: string, queryId: string, signal?: AbortSignal): Promise<void> {
    if (this.current === "closed") throw new ConnectionClosedError();
    const target = { ...this.target(), database: "", sessionId: undefined, roles: undefined };
    const res = await this.post({ sql, queryId }, signal, undefined, { target, raw: true });
    await this.readAll(res);
  }

  private async pingRequest(signal: AbortSignal | undefined): Promise<void> {
    const t = this.target();
    const host = t.host.includes(":") ? `[${t.host}]` : t.host;
    const path = `${this.options.pathname.replace(/\/$/, "")}/ping`;
    const url = `${t.secure ? "https" : "http"}://${host}:${t.port}${path}`;
    const headers = new Headers(this.options.httpHeaders);
    headers.set("User-Agent", userAgent(this.options.application));
    const res = await this.send({ url, method: "GET", headers }, signal);
    const body = await this.readAll(res);
    if (res.status !== 200) {
      throw parseHttpError(res.status, res.headers, errorBodyText(body, false));
    }
    if (utf8.decode(body) !== "Ok.\n") throw new ProtocolError("unexpected reply to /ping");
  }

  /**
   * POSTs a statement (with `data` as the body, for an INSERT); resolves at a 200 response,
   * rejects with ClickHouseError for others (unless `anyStatus`). `target` and `compression`
   * default to the connection's.
   */
  private async post(
    s: Omit<HttpStatement, "compression">,
    signal: AbortSignal | undefined,
    data?: AsyncIterable<Uint8Array | string>,
    o: {
      target?: HttpTarget;
      compression?: boolean;
      anyStatus?: boolean;
      /** For `raw()`, whose caller gets the response as it is. */
      raw?: boolean;
    } = {},
  ): Promise<HttpResponse> {
    const compressed = o.compression ?? this.options.compression !== "none";
    const req = buildRequest(o.target ?? this.target(), {
      ...s,
      settings: { ...this.options.settings, ...s.settings },
      compression: compressed,
    });
    const res = await this.send(data === undefined ? req : { ...req, body: data }, signal);
    if (res.status !== 200 && o.anyStatus !== true) {
      const body = await this.readAll(res, false);
      throw parseHttpError(res.status, res.headers, errorBodyText(body, compressed));
    }
    if (
      o.raw !== true &&
      !res.headers.has("content-length") &&
      !/(?:^|,)\s*chunked\s*$/i.test(res.headers.get("transfer-encoding") ?? "")
    ) {
      await res.chunks[Symbol.asyncIterator]().return?.();
      throw new ProtocolError(
        "the response has no length and is not chunked, so it can be cut without a sign of it",
      );
    }
    return res;
  }

  /**
   * POSTs a statement (with `data` as the request body, for an INSERT) and reads its response
   * body to the end. A non-200 status or an exception at the end of the body rejects with
   * ClickHouseError; a body cut short without one with ConnectionError `ECONNRESET`. At the end,
   * `onProgress` gets the summary header.
   */
  private async run(
    s: Omit<HttpStatement, "compression">,
    signal: AbortSignal | undefined,
    onProgress?: (p: Progress) => void,
    data?: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    const res = await this.post(s, signal, data);
    await this.checkOrigin(res);
    const { error } =
      s.body === "json" || insertStatement(s.sql)
        ? await this.drainInsert(res)
        : await this.drain(res, false);
    if (error !== undefined) throw error;
    const progress = summary(res.headers);
    if (progress !== undefined) onProgress?.(progress);
  }

  /**
   * Reads a 200 response body to its end, with any exception trailer split off and returned as
   * `error` (the data is kept only when `keep`, up to `limit` bytes). A body cut short without a trailer, or a
   * compressed one cut inside a frame, rejects with ConnectionError `ECONNRESET`.
   */
  private async drain(
    res: HttpResponse,
    keep: boolean,
    limit = Number.POSITIVE_INFINITY,
  ): Promise<{ body: Uint8Array; error: ClickHouseError | undefined }> {
    const split = splitStreamException(
      res.headers,
      res.chunks,
      this.options.compression !== "none",
    );
    const kept: Uint8Array[] = [];
    let size = 0;
    for await (const c of this.data(res, split)) {
      if (!keep || size >= limit) continue;
      kept.push(c.slice(0, limit - size));
      size += c.length;
    }
    return { body: concat(kept), error: split.error };
  }

  /** Rejects with ProtocolError a 200 response that a proxy gave in place of ClickHouse. */
  private async checkOrigin(res: HttpResponse): Promise<void> {
    if (isFromClickHouse(res.headers)) return;
    const kept: Uint8Array[] = [];
    let size = 0;
    for await (const c of res.chunks) {
      kept.push(c.slice(0, MAX_FOREIGN_BYTES - size));
      size += c.length;
      if (size >= MAX_FOREIGN_BYTES) break; // closes the response
    }
    throw foreignResponse(concat(kept));
  }

  /** `drain` for the response of an INSERT, which has no data: any is a ProtocolError. */
  private async drainInsert(res: HttpResponse): ReturnType<HttpConnection["drain"]> {
    const r = await this.drain(res, true, MAX_FOREIGN_BYTES);
    if (r.error === undefined && r.body.length > 0) {
      throw new ProtocolError(`unexpected response to an INSERT: ${foreignText(r.body)}`);
    }
    return r;
  }

  /**
   * The data of a split 200 body. A body cut short without an exception trailer, or a compressed
   * one cut inside a frame, throws ConnectionError `ECONNRESET`; a trailer is left in `split`.
   */
  private async *data(res: HttpResponse, split: SplitBody): AsyncGenerator<Uint8Array, void> {
    try {
      yield* split.chunks;
    } catch (e) {
      // A compressed body cut inside a frame.
      if (e instanceof DecodeError && !res.complete) throw this.reset(e);
      throw e;
    }
    if (split.error === undefined && !res.complete) throw this.reset();
  }

  /** The whole body; a truncated one is ConnectionError `ECONNRESET` when `strict`. */
  private async readAll(res: HttpResponse, strict = true): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for await (const c of res.chunks) parts.push(c.slice());
    if (strict && !res.complete) throw this.reset();
    return concat(parts);
  }

  private reset(cause?: unknown): ConnectionError {
    return new ConnectionError(
      `connection to ${this.label} closed by the server`,
      "ECONNRESET",
      cause === undefined ? undefined : { cause },
    );
  }
}

/** An INSERT in progress; its request starts with the first block or at the end of the data. */
interface HttpInsert {
  readonly statement: Omit<HttpStatement, "compression">;
  readonly signal: AbortSignal | undefined;
  readonly body: InsertBody;
  /** The last ZSTD block's push, compressed off the main thread; later pushes go after it. */
  pushes: Promise<void> | undefined;
  response: Promise<HttpResponse> | undefined;
  /** What `next()` returns, in order, once the response is read. */
  reply: Promise<ServerMessage[]> | undefined;
  /** The request's error, once it failed. */
  failure: { e: unknown } | undefined;
}

/**
 * An INSERT's request body. The transport pulls one block at a time, only once the socket has
 * drained the previous one; `push` resolves when its block is pulled, so the blocks waiting here
 * are those the caller queued without waiting.
 */
class InsertBody implements AsyncIterable<Uint8Array> {
  private readonly queue: {
    data: Uint8Array;
    taken: () => void;
    dropped: (e: unknown) => void;
  }[] = [];
  private waiting: ((r: IteratorResult<Uint8Array>) => void) | undefined;
  private closed = false;
  /** Set once the request is over: `failure` holds its error, if it failed. */
  private over: { failure: { e: unknown } | undefined } | undefined;

  /** `ended()`: the error for blocks not sent because the request stopped pulling the body. */
  constructor(private readonly ended: () => unknown) {}

  push(data: Uint8Array): Promise<void> {
    if (this.over !== undefined) {
      const f = this.over.failure;
      return f === undefined ? Promise.resolve() : Promise.reject(f.e);
    }
    const waiting = this.waiting;
    if (waiting !== undefined) {
      this.waiting = undefined;
      waiting({ done: false, value: data });
      return Promise.resolve();
    }
    return new Promise<void>((taken, dropped) => this.queue.push({ data, taken, dropped }));
  }

  /** The end of the data: the body ends once the queued blocks are pulled. */
  close(): void {
    this.closed = true;
    if (this.queue.length === 0) this.wakeDone();
  }

  /**
   * The request is over, or dropped: queued and later blocks are discarded, and their pushes
   * reject with `failure.e`; without a failure (the statement ended or was cancelled by its
   * stream) they resolve. The first call wins.
   */
  abandon(failure?: { e: unknown }): void {
    if (this.over !== undefined) return;
    this.over = { failure };
    for (const item of this.queue.splice(0)) {
      if (failure === undefined) item.taken();
      else item.dropped(failure.e);
    }
    this.wakeDone();
  }

  private wakeDone(): void {
    const waiting = this.waiting;
    this.waiting = undefined;
    waiting?.({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: () => {
        const item = this.queue.shift();
        if (item !== undefined) {
          item.taken();
          return Promise.resolve({ done: false, value: item.data });
        }
        if (this.closed || this.over !== undefined) {
          return Promise.resolve({ done: true, value: undefined });
        }
        return new Promise((resolve) => {
          this.waiting = resolve;
        });
      },
      // The transport stops pulling: the request failed or was dropped.
      return: () => {
        this.abandon({ e: this.ended() });
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}

/**
 * A query's Native response body as the messages QueryResult reads. Native over HTTP has no header
 * block: the first read decodes the first block and returns its 0-row header, and the next read
 * returns that block (decoded again into `into` when given). The body's end gives the summary as a
 * `progress` message, then `end`; an exception trailer gives `exception`.
 */
class NativeBody {
  private readonly split: SplitBody;
  private readonly blocks: AsyncGenerator<{ block: Block; raw: Uint8Array }, void>;
  /** Where the decoder puts the block being read. */
  private into: readonly Column<unknown>[] | undefined;
  private started = false;
  private hasData = false;
  /** The first block, read for the header and not returned yet; `raw` is its bytes. */
  private first: { block: Block; raw: Uint8Array } | undefined;
  /** `end`, once the summary was returned before it. */
  private ending = false;

  constructor(
    private readonly res: HttpResponse,
    compressed: boolean,
    maxPendingBytes: number,
    private readonly reset: (cause?: unknown) => ConnectionError,
  ) {
    this.split = splitStreamException(res.headers, res.chunks, compressed);
    // StreamDecoder never overwrites bytes a decoded item may view, so `raw` stays valid.
    const dec = new StreamDecoder(
      (r: ByteReader) => {
        const start = r.offset;
        const block = decodeBlock(r, this.into, BLOCK_FORMAT);
        // StreamDecoder caps only bytes it could not decode yet: a block that arrived whole (in
        // one chunk, or one LZ4 frame of up to max_compress_block_size) is checked here.
        if (r.offset - start > maxPendingBytes) {
          throw new MaxPendingBytesError(`block exceeds maxPendingBytes (${maxPendingBytes})`);
        }
        return { block, raw: r.buffer.subarray(start, r.offset) };
      },
      { maxPendingBytes },
    );
    this.blocks = driveDecoder(dec, this.split.chunks);
  }

  async next(into: readonly Column<unknown>[] | undefined): Promise<ServerMessage> {
    if (this.ending) return { kind: "end" };
    if (!this.started) {
      this.started = true;
      this.first = await this.pull(undefined);
      if (this.first === undefined) return this.end();
      this.hasData = true;
      const { names, columns, types } = this.first.block;
      return { kind: "data", block: Block.create(0, names, columns, types) };
    }
    const first = this.first;
    if (first !== undefined) {
      this.first = undefined;
      const block =
        into === undefined
          ? first.block
          : decodeBlock(new ByteReader(first.raw), into, BLOCK_FORMAT);
      return { kind: "data", block };
    }
    const b = await this.pull(into);
    return b === undefined ? this.end() : { kind: "data", block: b.block };
  }

  /** The next block, or undefined at the end of the data (an exception trailer may follow). */
  private async pull(
    into: readonly Column<unknown>[] | undefined,
  ): Promise<{ block: Block; raw: Uint8Array } | undefined> {
    this.into = into;
    try {
      const r = await this.blocks.next();
      return r.done ? undefined : r.value;
    } catch (e) {
      // The exception cut the last block short: its bytes are not data.
      if (this.split.error !== undefined) return undefined;
      // A block over maxPendingBytes is not a body cut short.
      if (e instanceof DecodeError && !(e instanceof MaxPendingBytesError) && !this.res.complete) {
        throw this.reset(e);
      }
      throw e;
    }
  }

  private end(): ServerMessage {
    const error = this.split.error;
    if (error !== undefined) return { kind: "exception", error };
    if (!this.res.complete) throw this.reset();
    if (!this.hasData && !isFromClickHouse(this.res.headers)) throw foreignResponse();
    this.ending = true;
    const progress = summary(this.res.headers);
    return progress === undefined ? { kind: "end" } : { kind: "progress", progress };
  }
}

/** @internal What `HttpConnection.raw` sends (see there). */
export interface RawRequest {
  sql: string;
  /** Strings are sent as UTF-8; with `compressRequest`, each chunk is one LZ4 frame. */
  body?: AsyncIterable<Uint8Array | string> | undefined;
  settings?: Readonly<Record<string, SettingValue>> | undefined;
  /**
   * Settings sent verbatim after `settings`, without its check (for the compat layer, which sends
   * `clickhouse_settings` as the official client does). The parameters the request sets itself
   * (`query`, `query_id`, `database`, `default_format`, `compress`, `decompress`, `user`,
   * `password`, `session_id`, `role`, `param_*`) throw RangeError: the options set those.
   */
  rawSettings?: Readonly<Record<string, string>> | undefined;
  /** `param_<name>` values, already in the server's text form. */
  params?: Readonly<Record<string, string>> | undefined;
  queryId?: string | undefined;
  /** Sent as `default_format`. */
  defaultFormat?: string | undefined;
  /** Replaces the connection's database; empty: none is sent. */
  database?: string | undefined;
  /** Replaces the connection's session; empty: none. */
  sessionId?: string | undefined;
  roles?: readonly string[] | undefined;
  /** Sends empty roles as they are (`role=`) instead of throwing RangeError (compat layer). */
  allowEmptyRoles?: boolean | undefined;
  /**
   * Whether the request defaults (`cancel_http_readonly_queries_on_client_close=1`,
   * `send_progress_in_http_headers=0`) are sent. Default true; the compat layer sends none, as
   * the official client.
   */
  coreDefaults?: boolean | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
  compressRequest?: boolean | undefined;
  compressResponse?: boolean | undefined;
  signal?: AbortSignal | undefined;
  ignoreErrorResponse?: boolean | undefined;
}

/** @internal What `HttpConnection.raw` resolves with. */
export interface RawResponse {
  readonly status: number;
  /** Lower-case names; `set-cookie` as an array. */
  readonly headers: Record<string, string | string[]>;
  /** The decompressed body; a 200 body's exception trailer is thrown at its end. */
  readonly chunks: AsyncIterable<Uint8Array>;
  /** Ends the statement now, dropping an unfinished response. Idempotent. */
  release(): void;
}

/** `over` replaces headers of `base` of the same name, in any case. */
function mergeHeaders(
  base: Readonly<Record<string, string>> | undefined,
  over: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const h = new Headers(base);
  for (const [k, v] of Object.entries(over ?? {})) h.set(k, v);
  return Object.fromEntries(h);
}

function headerRecord(headers: Headers): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  headers.forEach((v, k) => {
    out[k] = v;
  });
  const cookies = headers.getSetCookie();
  if (cookies.length > 0) out["set-cookie"] = cookies;
  return out;
}

/**
 * A non-200 body, decompressed: all of its frames, or the bytes as they are when they are not
 * frames (errors raised before the query runs come unframed).
 */
async function* errorBody(
  read: () => Promise<Uint8Array>,
  compressed: boolean,
): AsyncGenerator<Uint8Array> {
  const bytes = await read();
  if (compressed) {
    try {
      const dec = new FrameDecoder();
      const frames = dec.push(bytes);
      dec.end();
      yield concat(frames);
      return;
    } catch (e) {
      if (!(e instanceof DecodeError)) throw e;
    }
  }
  yield bytes;
}

/** Each chunk as one ClickHouse compressed frame (a `decompress=1` body); strings as UTF-8. */
async function* frames(
  chunks: AsyncIterable<Uint8Array | string>,
  method: "lz4" | "zstd",
): AsyncGenerator<Uint8Array, void> {
  for await (const c of chunks)
    yield encodeFrame(typeof c === "string" ? encoder.encode(c) : c, method);
}

const SUMMARY_HEADER = "X-ClickHouse-Summary";

/**
 * The `X-ClickHouse-Summary` header as Progress (absent or unreadable fields are 0). The server
 * sends it with the response headers, so it covers the whole statement only when the result fit
 * in the server's response buffer.
 */
function summary(headers: Headers): Progress | undefined {
  const text = headers.get(SUMMARY_HEADER);
  if (text === null) return undefined;
  let fields: Record<string, unknown> = {};
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "object" && v !== null) fields = v as Record<string, unknown>;
  } catch {
    // unreadable: all zero
  }
  const n = (k: string): bigint => {
    const v = fields[k];
    return typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : 0n;
  };
  return {
    readRows: n("read_rows"),
    readBytes: n("read_bytes"),
    totalRowsToRead: n("total_rows_to_read"),
    totalBytesToRead: n("total_bytes_to_read"),
    writtenRows: n("written_rows"),
    writtenBytes: n("written_bytes"),
    elapsedNs: n("elapsed_ns"),
  };
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0] as Uint8Array;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
