/// <reference types="node" />
import { randomUUID } from "node:crypto";
import { addAbortSignal, Readable } from "node:stream";
import type { Connection } from "../client/channel.js";
import { resolveOptions } from "../client/config.js";
import { connect, type StatementOptions } from "../client/connection.js";
import { HttpConnection, type RawRequest, type RawResponse } from "../client/http-connection.js";
import { OWN_PARAMETERS } from "../client/http-request.js";
import { createPool, Pool } from "../client/pool.js";
import type { QueryResult as NativeResult } from "../client/query.js";
import { insertStatement } from "../client/sql.js";
import type { Column } from "../columns/column.js";
import { ClickHouseError as ChconnClickHouseError } from "../errors/clickhouse-error.js";
import type { Block } from "../format/block.js";
import type { Progress } from "../protocol/server-packets.js";
import {
  type ClickHouseClientConfigOptions,
  type ClickHouseSettings,
  checkTcp,
  type ResolvedConfig,
  resolveConfig,
  unsupported,
  withoutOverridden,
} from "./config.js";
import { ABORTED, fromChconnError } from "./error.js";
import type { DataFormat } from "./formats.js";
import {
  bytes,
  type ClickHouseSummary,
  encodeInsertValues,
  type InsertColumnsExcept,
  type InsertResult,
  type InsertValues,
  insertQuery,
  insertValuesText,
  isStream,
  type NonEmptyArray,
  validateInsertValues,
} from "./insert.js";
import { formatQueryParam, formatQuerySetting } from "./query-params.js";
import {
  JSON_FORMATS,
  JSON_OUTPUT_SETTINGS,
  type JsonFormat,
  jsonOutputDefaults,
} from "./render/formats.js";
import type { JsonOutputDefaults } from "./render/json-text.js";
import { type NativeBody, type ResponseHeaders, ResultSet } from "./result-set.js";
import { SharedRead } from "./shared-read.js";
import {
  formatClause,
  outputSettingIn,
  statefulStatement,
  withoutTrailingSemi,
} from "./sql-text.js";
import { type Lease, makeLease, sessionTimeoutMs, TcpSessions } from "./tcp-sessions.js";

/** Parameters every statement takes, as @clickhouse/client's `BaseQueryParams`. */
export interface BaseQueryParams {
  /** Merged over the client's `clickhouse_settings`; sent as URL parameters. */
  clickhouse_settings?: ClickHouseSettings;
  /** Values for the query's `{name:Type}` placeholders. */
  query_params?: Record<string, unknown>;
  /**
   * Aborting it before the response rejects with `Error('The user aborted a request.')`; while
   * the result is read, the read fails with Node's `AbortError`.
   */
  abort_signal?: AbortSignal;
  /** Default (also when empty): a random UUID. */
  query_id?: string;
  /** Replaces the client's `session_id`. */
  session_id?: string;
  /** Replaces the client's `role`. */
  role?: string | string[];
  /** Merged over the client's `http_headers`. `Authorization`, `Connection`, `User-Agent` are dropped. */
  http_headers?: Record<string, string>;
  /** Not supported by chconn/compat. */
  auth?: unknown;
  /** Not supported by chconn/compat. */
  span_attributes?: unknown;
  /** Not supported by chconn/compat. */
  use_multipart_params?: unknown;
  /** Not supported by chconn/compat. */
  use_multipart_params_auto?: unknown;
}

/** `query()` parameters. */
export interface QueryParams extends BaseQueryParams {
  /** The statement, sent as written. */
  query: string;
  /** The result format, sent as `default_format`. Default `JSON`. */
  format?: DataFormat;
}

/** `insert()` parameters. */
export interface InsertParams<Stream = unknown, T = unknown> extends BaseQueryParams {
  /** The table, used as written (trimmed): `db.table` or backticked names as needed. */
  table: string;
  values: InsertValues<Stream, T>;
  /** The data's format. Default `JSONCompactEachRow`. */
  format?: DataFormat;
  /** The columns to insert into, or `{ except }` the columns to leave out. Default: all. */
  columns?: NonEmptyArray<string> | InsertColumnsExcept;
}

/** `command()` and `exec()` parameters. */
export interface ExecParams extends BaseQueryParams {
  /**
   * The statement, sent as written in the body; with `values`, sent in the URL (trimmed, trailing
   * semicolons removed) and the values are the body.
   */
  query: string;
  /**
   * Ignored: the stream is always decompressed (chconn compresses with ClickHouse's LZ4 framing,
   * not HTTP gzip).
   */
  decompress_response_stream?: boolean;
  /** Resolve with an error response (its body as the stream) instead of throwing. Default false. */
  ignore_error_response?: boolean;
}

/** `exec()` parameters with data for the statement (an `INSERT … FORMAT x`). */
export interface ExecParamsWithValues<Stream> extends ExecParams {
  /** The data, in the statement's FORMAT: bytes or strings. */
  values: Stream;
}

/** `command()` parameters. */
export type CommandParams = ExecParams;

/** What `command()` resolves with. */
export interface CommandResult {
  query_id: string;
  summary?: ClickHouseSummary | undefined;
  response_headers: ResponseHeaders;
  http_status_code?: number | undefined;
}

/** What `exec()` resolves with: the response body as a byte stream, which must be consumed. */
export interface ExecResult<Stream> {
  stream: Stream;
  query_id: string;
  summary?: ClickHouseSummary | undefined;
  response_headers: ResponseHeaders;
  http_status_code?: number | undefined;
}

/** `QueryParams` with `format` as a type parameter. */
export type QueryParamsWithFormat<Format extends DataFormat> = Omit<QueryParams, "format"> & {
  format?: Format;
};

type IsSame<A, B> = [A] extends [B] ? (B extends A ? true : false) : false;

/** `ResultSet<unknown>` when the format is not a literal type. */
export type QueryResult<Format extends DataFormat> =
  IsSame<Format, DataFormat> extends true ? ResultSet<unknown> : ResultSet<Format>;

/** Per-call options that are not supported, with the value that changes nothing (accepted). */
const UNSUPPORTED_PARAMS = {
  auth: undefined,
  span_attributes: undefined,
  use_multipart_params: false,
  use_multipart_params_auto: false,
} as const;

/** `ping()` parameters, as in @clickhouse/client. */
export type PingParams =
  | { select: false; abort_signal?: AbortSignal; http_headers?: Record<string, string> }
  | {
      select: true;
      abort_signal?: AbortSignal;
      http_headers?: Record<string, string>;
      query_id?: string;
    };

/** `ping()` never throws: a failure is `{ success: false, error }`. */
export type PingResult = { success: true } | { success: false; error: Error };

const PING_QUERY = "SELECT 'ping'";

/**
 * TCP: what a statement sends besides its SQL, the session it runs in ('' for none) and how long
 * that session lives idle after it (`session_timeout`, not sent: the server has no such setting).
 */
interface TcpStatement {
  opts: StatementOptions & { settings: Record<string, string> };
  sessionId: string;
  sessionTimeoutMs: number;
}

/**
 * HTTP interface parameters that are not settings and mean nothing over TCP: not sent (the server
 * would fail them as unknown settings), as over HTTP they are not settings either.
 */
const HTTP_ONLY_PARAMETERS = new Set([
  "quota_key",
  "stacktrace",
  "buffer_size",
  "wait_end_of_query",
  "session_check",
  "close_session",
  "client_protocol_version",
]);

/**
 * HTTP interface parameters `clickhouse_settings` may not set, over either transport: chconn sends
 * the credentials and the compression itself (TypeError, as an unsupported option).
 */
const REFUSED_PARAMETERS: readonly string[] = ["user", "password", "compress", "decompress"];

/** After a failed read of the server's output settings, how long before a query reads again. */
const OUTPUT_RETRY_MS = 1000;

/** A client with the API of @clickhouse/client's `ClickHouseClient`. Create it with `createClient`. */
export class ClickHouseClient implements AsyncDisposable {
  readonly #config: ResolvedConfig;
  readonly #pool: Pool;
  /** HTTP: sends pings outside the pool, never started, as the official client's pings need no
   *  started (authenticated) connection. */
  readonly #pinger: HttpConnection | undefined;
  /** Connections lent to a statement or an unread result; `close()` closes them too. */
  readonly #held = new Set<{ close(): Promise<void> }>();
  /** TCP: the connection pinned to each session ID, and the waits for it. */
  readonly #sessions: TcpSessions;
  /**
   * TCP: the server's JSON output settings (`system.settings`), read on the client's first
   * connection right after it opens, before any statement can have changed them. A server error
   * of the read is rethrown by JSON queries only; a connect or a query reads again once
   * `OUTPUT_RETRY_MS` have passed.
   */
  readonly #serverOutput = new SharedRead<Record<string, string>>(OUTPUT_RETRY_MS);

  /** As `createClient(config)`. */
  constructor(config: ClickHouseClientConfigOptions = {}) {
    this.#config = resolveConfig(config);
    const max = this.#config.maxOpenConnections;
    if (this.#config.transport === "http") {
      this.#pool = createPool(this.#config.connect, { max });
      this.#pinger = HttpConnection.create(resolveOptions(this.#config.connect));
    } else {
      resolveOptions(this.#config.connect); // validates now, not at the first connect
      this.#pool = Pool.create(() => this.#open(), { max }, "tcp");
      this.#pinger = undefined;
    }
    this.#sessions = new TcpSessions(this.#pool, this.#config.requestTimeout);
  }

  /**
   * TCP: opens a pooled connection; the client's first also reads the server's output settings.
   * A failed read does not fail the connect (only JSON queries need them).
   */
  async #open(): Promise<Connection> {
    const conn = await connect(this.#config.connect);
    if (this.#serverOutput.due()) {
      try {
        await this.#serverOutput.get(() => readOutputSettings(conn, {}));
      } catch (e) {
        // A read that broke the connection: as a connect that failed.
        if (conn.state === "closed") throw e;
      }
    }
    return conn;
  }

  /**
   * Checks the server is reachable. Never throws: a failure is `{ success: false, error }`,
   * logged at WARN with the ping's `query_id`.
   *
   * Over HTTP, as the official client: by default `GET <pathname>/ping`, which checks no
   * credentials; with `select: true`, `SELECT 'ping'` with the credentials but no database or
   * session. Per-call `http_headers` are not sent (the official client ignores them too).
   * Over TCP both forms send a native ping on a pooled connection, so bad credentials or an
   * unknown database fail it, unlike over HTTP; `request_timeout` bounds its inactivity.
   */
  async ping(params: PingParams = { select: false }): Promise<PingResult> {
    const signal = params.abort_signal;
    const queryId = (params.select ? params.query_id : undefined) ?? randomUUID();
    try {
      if (this.#pinger === undefined) {
        // Through #lease, which ends idle sessions when the pool is full.
        const lease = await this.#lease("", 0, signal);
        try {
          await lease.conn.ping(signal === undefined ? {} : { signal });
        } finally {
          lease.done();
        }
      } else if (params.select) {
        await this.#pinger.selectDetached(PING_QUERY, queryId, signal);
      } else {
        await this.#pinger.pingDetached(signal);
      }
      return { success: true };
    } catch (e) {
      const error = fromChconnError(e) as Error;
      this.#config.log.warn({
        message: "Ping: HTTP request error.",
        err: error,
        args: { query_id: queryId },
      });
      return { success: false, error };
    }
  }

  /**
   * Runs a query, as @clickhouse/client: the SQL as written, the format as `default_format`
   * (default `JSON`). Resolves once the response headers arrive; the ResultSet holds its pooled
   * connection until it is read to the end, closed or fails. A FORMAT clause that differs from
   * `format` throws (the result set is closed).
   */
  async query<Format extends DataFormat = "JSON">(
    params: QueryParamsWithFormat<Format>,
  ): Promise<QueryResult<Format>> {
    const format = params.format ?? "JSON";
    const queryId = params.query_id || randomUUID();
    if (this.#config.transport !== "http") {
      return (await this.#tcpQuery(params, format, queryId)) as QueryResult<Format>;
    }
    const request = this.#request(params, { default_format: format }, queryId);
    // As the official client: query() drops an X-ClickHouse-Format header (the format is
    // `default_format`); the other operations send it, which chconn refuses as any X-ClickHouse-*.
    request.headers = Object.fromEntries(
      Object.entries(request.headers ?? {}).filter(
        ([k]) => k.toLowerCase() !== "x-clickhouse-format",
      ),
    );
    let sent: { res: RawResponse; release: () => void };
    try {
      sent = await this.#send(request);
    } catch (e) {
      this.#logFailure(
        "Query",
        params,
        queryId,
        e as Error,
        // The response codec: chconn compresses with LZ4 framing, not HTTP gzip.
        { decompress_response: request.compressResponse ? "lz4" : undefined },
        { default_format: format },
      );
      throw e;
    }
    const { res, release } = sent;
    const rs = new ResultSet(
      bodyStream(res, release, params.abort_signal),
      format,
      queryId,
      this.#logResultSetError(params, queryId),
      res.headers,
      this.#config.json,
    );
    const header = res.headers["x-clickhouse-format"];
    const serverFormat = Array.isArray(header) ? header[0] : header;
    if (serverFormat !== undefined && serverFormat.toLowerCase() !== format.toLowerCase()) {
      rs.close();
      throw formatMismatch(serverFormat, format);
    }
    return rs as QueryResult<Format>;
  }

  /**
   * Inserts `values` into `table`, as @clickhouse/client: `INSERT INTO <table> [(columns)]
   * FORMAT <format>` (default `JSONCompactEachRow`; identifiers are not quoted) in the URL, the
   * data as the body. Arrays, `{meta, data}` and `JSONObjectEachRow` objects and objectMode
   * streams are sent as one `json.stringify(value)` line each; a byte stream is sent as it is.
   * An empty array sends nothing and resolves with `executed: false`.
   */
  async insert<T>(params: InsertParams<Readable, T>): Promise<InsertResult> {
    if (Array.isArray(params.values) && params.values.length === 0) {
      return { executed: false, query_id: "", response_headers: {} };
    }
    const format = params.format || "JSONCompactEachRow";
    validateInsertValues(params.values, format);
    const query = insertQuery(params, format);
    const queryId = params.query_id || randomUUID();
    if (this.#config.transport !== "http") {
      if (isStream(params.values)) {
        throw new RangeError("streamed inserts need the HTTP transport");
      }
      // Inline data: the server reads what follows FORMAT in the query text.
      const chunks = insertValuesText(params.values, format, this.#config.json.stringify);
      const byteLength = chunks.reduce((n, s) => n + Buffer.byteLength(s), 0);
      const summary = await this.#tcpRun("Insert", params, queryId, (lease, opts) =>
        lease.conn
          .exec(`${query}\n`, { ...opts, sqlData: { chunks, byteLength } })
          .finally(lease.done),
      );
      return { query_id: queryId, summary, response_headers: {}, executed: true };
    }
    const request = this.#request({ ...params, query }, {}, queryId, true);
    request.body = encodeInsertValues(
      params.values,
      format,
      this.#config.json.stringify,
      this.#config.compression.request,
    );
    // The official client asks for no response compression on an insert.
    request.compressResponse = false;
    const source = isStream(params.values) ? params.values : undefined;
    try {
      const { res, release } = await this.#send(request);
      await drain(res, release, params.abort_signal);
      return {
        query_id: queryId,
        summary: this.#summary("Insert", res.headers["x-clickhouse-summary"]),
        response_headers: res.headers,
        http_status_code: res.status,
        executed: true,
      };
    } catch (e) {
      // As the official client's pipeline: the source is not read further.
      if (source !== undefined && !source.destroyed) source.destroy();
      this.#logFailure("Insert", params, queryId, e as Error);
      throw e;
    }
  }

  /**
   * Runs a statement whose result is not needed (DDL and the like), as @clickhouse/client: the
   * SQL as written in the body; the response is read to its end and dropped. With
   * `ignore_error_response`, an error response resolves too.
   */
  async command(params: CommandParams): Promise<CommandResult> {
    if (this.#config.transport !== "http") {
      this.#checkStateless(params);
      const queryId = params.query_id || randomUUID();
      const summary = await this.#tcpRun("Command", params, queryId, async (lease, opts) => {
        try {
          await lease.conn.exec(params.query, opts);
        } catch (e) {
          if (!(params.ignore_error_response === true && e instanceof ChconnClickHouseError)) {
            throw e;
          }
        } finally {
          lease.done();
        }
      });
      return { query_id: queryId, summary, response_headers: {} };
    }
    const { res, release, queryId } = await this.#exec("Command", params);
    await drain(res, release, params.abort_signal);
    return {
      query_id: queryId,
      summary: this.#summary("Command", res.headers["x-clickhouse-summary"]),
      response_headers: res.headers,
    };
  }

  /**
   * Runs a statement and resolves with its response body as a byte stream, as
   * @clickhouse/client. With `values`, the SQL goes in the URL (trimmed, trailing semicolons
   * removed) and `values` is the body. The stream holds its pooled connection until it is read
   * to the end, fails or is destroyed: consume or destroy it. With `ignore_error_response`, an
   * error response resolves with its body as the stream.
   */
  async exec(params: ExecParams | ExecParamsWithValues<Readable>): Promise<ExecResult<Readable>> {
    if (this.#config.transport !== "http") return this.#tcpExec(params);
    const { res, release, queryId } = await this.#exec("Exec", params);
    return {
      stream: bodyStream(res, release, params.abort_signal),
      query_id: queryId,
      summary: this.#summary("Exec", res.headers["x-clickhouse-summary"]),
      response_headers: res.headers,
      http_status_code: res.status,
    };
  }

  /**
   * Closes every pooled connection and socket, as the official client destroys its agent: also
   * those of statements still running and of results not yet read, which then fail.
   */
  async close(): Promise<void> {
    await Promise.all([
      this.#sessions.close(),
      ...[...this.#held].map((c) => c.close()),
      this.#pool.close(),
      this.#pinger?.close(),
    ]);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /**
   * Logs a failed request as the official client logs it: `extra` goes in before the settings
   * (the official key order), `last` is merged over them.
   */
  #logFailure(
    op: "Query" | "Insert" | "Command" | "Exec",
    params: BaseQueryParams,
    queryId: string,
    err: Error,
    extra: Record<string, unknown> = {},
    last: Record<string, unknown> = {},
  ): void {
    this.#config.log.error({
      message: `${op}: HTTP request error.`,
      err,
      args: {
        operation: op,
        query_id: queryId,
        with_abort_signal: params.abort_signal !== undefined,
        session_id: params.session_id ?? this.#config.sessionId,
        ...extra,
        clickhouse_settings: { ...this.#config.settings, ...params.clickhouse_settings, ...last },
      },
    });
  }

  /** A ResultSet's error log, as the official client's. */
  #logResultSetError(params: BaseQueryParams, queryId: string): (err: Error) => void {
    const sessionId = params.session_id ?? this.#config.sessionId;
    const role = params.role ?? this.#config.role;
    return (err) =>
      this.#config.log.error({
        err,
        module: "Client",
        message: "Error while processing the ResultSet.",
        args: { session_id: sessionId, role, query_id: queryId },
      });
  }

  // The HTTP transport.

  /** `X-ClickHouse-Summary` parsed with the `json.parse` hook, as the official client. */
  #summary(op: string, header: string | string[] | undefined): ClickHouseSummary | undefined {
    if (typeof header !== "string") return undefined;
    try {
      return this.#config.json.parse<ClickHouseSummary>(header);
    } catch (err) {
      this.#config.log.error({
        message: `${op}: failed to parse X-ClickHouse-Summary header.`,
        err: err as Error,
        args: { operation: op, "X-ClickHouse-Summary": header },
      });
      return undefined;
    }
  }

  /** Sends a `command()` or `exec()` request; a failure is logged as the official client logs it. */
  async #exec(
    op: "Command" | "Exec",
    params: ExecParams | ExecParamsWithValues<Readable>,
  ): Promise<{ res: RawResponse; release: () => void; queryId: string }> {
    const values = "values" in params ? params.values : undefined;
    const queryId = params.query_id || randomUUID();
    const query = values === undefined ? params.query : withoutTrailingSemi(params.query.trim());
    const request = this.#request({ ...params, query }, {}, queryId, values !== undefined);
    if (values !== undefined) request.body = bytes(values as AsyncIterable<unknown>);
    // Nothing of a command's response is used.
    if (op === "Command") request.compressResponse = false;
    if (params.ignore_error_response === true) request.ignoreErrorResponse = true;
    try {
      const { res, release } = await this.#send(request);
      return { res, release, queryId };
    } catch (e) {
      if (values !== undefined && !values.destroyed) values.destroy();
      this.#logFailure(op, params, queryId, e as Error);
      throw e;
    }
  }

  /**
   * The raw() request for a statement, as the official client builds its URL:
   * `clickhouse_settings` (the client's, then the call's, then `last`) formatted as it does and
   * sent verbatim. A setting named as one of the HTTP interface's own parameters gets the
   * outcome the official client's URL gets from the server, where the first `query_id`,
   * `session_id` and `param_*` and the last `database` win, every `role` applies and `query` is
   * put before the SQL in the body, or replaces the SQL in the URL (`sqlInUrl`, an insert's);
   * `user`, `password`, `compress` and `decompress` throw TypeError.
   */
  #request(
    params: BaseQueryParams & { query: string },
    last: Record<string, unknown>,
    queryId: string,
    sqlInUrl = false,
  ): RawRequest {
    checkParams(params);
    const formattedParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(params.query_params ?? {})) {
      formattedParams[k] = formatQueryParam(v);
    }
    const merged = { ...this.#config.settings, ...params.clickhouse_settings, ...last };
    const rawSettings: Record<string, string> = {};
    const own: Record<string, string> = {};
    for (const [k, v] of Object.entries(merged)) {
      if (v === undefined) continue;
      const text = formatQuerySetting(v);
      if (k.startsWith("param_")) {
        formattedParams[k.slice("param_".length)] ??= text;
      } else if (OWN_PARAMETERS.has(k)) {
        own[k] = text;
      } else {
        rawSettings[k] = text;
      }
    }
    for (const k of REFUSED_PARAMETERS) {
      if (own[k] !== undefined) throw unsupported(`clickhouse_settings.${k}`);
    }
    // The official client sends `database` only when it is not `default` (the connection's is
    // then empty): with none, the server uses the user's default database.
    const configured = this.#config.connect.database ?? "";
    const callSession = params.session_id ?? this.#config.sessionId;
    const callRole = params.role ?? this.#config.role;
    const roles = [
      ...(own.role === undefined ? [] : [own.role]),
      ...(typeof callRole === "string" ? (callRole === "" ? [] : [callRole]) : (callRole ?? [])),
    ];
    const headers = withoutOverridden(params.http_headers) ?? {};
    const request: RawRequest = {
      sql:
        own.query === undefined
          ? params.query
          : sqlInUrl
            ? own.query
            : `${own.query}\n${params.query}`,
      params: formattedParams,
      rawSettings,
      queryId,
      defaultFormat: own.default_format,
      database: configured !== "" ? configured : (own.database ?? ""),
      // Empty: no session, even when the client has one.
      sessionId: own.session_id ?? (callSession || ""),
      roles,
      allowEmptyRoles: true,
      coreDefaults: false,
      headers,
      compressRequest: this.#config.compression.request,
      compressResponse: this.#config.compression.response,
    };
    if (params.abort_signal !== undefined) request.signal = params.abort_signal;
    return request;
  }

  /**
   * Sends a request on a pooled connection held until `release()`. Rejects as the official
   * client: `The user aborted a request.` when the signal aborted first, a server error parsed
   * by `parseError`.
   */
  async #send(request: RawRequest): Promise<{ res: RawResponse; release: () => void }> {
    const signal = request.signal;
    if (signal?.aborted) throw new Error(ABORTED);
    let conn: HttpConnection | undefined;
    try {
      const held = await this.#pool.holdHttp((c) => {
        conn = c;
        this.#held.add(c);
        // Before holdHttp releases `c`, which may hand it to a waiting statement at once.
        return c.raw(request).catch((e: unknown) => {
          this.#held.delete(c);
          throw e;
        });
      }, signal);
      let released = false;
      return {
        res: held.value,
        release: () => {
          if (released) return;
          released = true;
          if (conn !== undefined) this.#held.delete(conn);
          held.value.release();
          held.release();
        },
      };
    } catch (e) {
      if (signal?.aborted) throw new Error(ABORTED);
      throw fromChconnError(e);
    }
  }

  // The TCP transport.

  /**
   * TCP `query()`: one of the five JSON formats, from the Native blocks as the server
   * prints it with its own output settings. The ResultSet renders the text, or builds the values
   * the text parses to (see `NativeBody`). `stream()` emits one `Row[]` per block.
   */
  async #tcpQuery(
    params: QueryParams,
    format: DataFormat,
    queryId: string,
  ): Promise<ResultSet<DataFormat>> {
    if (!(JSON_FORMATS as readonly string[]).includes(format)) {
      throw new RangeError(
        `the ${format} format needs the HTTP transport; over TCP: ${JSON_FORMATS.join(", ")}`,
      );
    }
    // As the official client, which compares the server's X-ClickHouse-Format with `format`;
    // the server sends none for an INSERT.
    const insert = insertStatement(params.query);
    const clause = insert ? undefined : formatClause(params.query);
    if (clause !== undefined && clause.toLowerCase() !== format.toLowerCase()) {
      throw formatMismatch(clause, format);
    }
    const named = outputSettingIn(params.query);
    if (named !== undefined) {
      throw new RangeError(
        `the SQL names the output setting ${named}: over TCP, pass it in clickhouse_settings instead, or use the HTTP transport`,
      );
    }
    const progress = progressTotals();
    let body: Readable | undefined;
    let native: NativeBody | undefined;
    await this.#tcpRun(
      "Query",
      params,
      queryId,
      async (lease, opts) => {
        if (insert) {
          // An empty body, as over HTTP; without data (`FORMAT CSV` and none), a zero-row insert.
          await lease.conn.exec(params.query, opts).finally(lease.done);
          body = new Readable({
            read() {
              this.push(null);
            },
          });
          return;
        }
        const defaults = await this.#outputDefaults(lease, opts.settings, params.abort_signal);
        const result = await lease.conn.query(params.query, opts);
        // Given back once the statement ends, an aborted one included: its cancel runs on.
        lease.deferRelease(result.finished);
        lease.done();
        // Resolve once the first rows (or the end) arrive, as the official client resolves on the
        // HTTP response headers, which the server sends with its first output: an abort or a
        // server error before then rejects query(), an abort at once (not after the cancel).
        const blocks = result[Symbol.asyncIterator]();
        const first = await unlessAborted(blocks.next(), params.abort_signal);
        body = blockBody(result, blocks, first, params.abort_signal);
        native = {
          format: format as JsonFormat,
          columns: result.columns,
          defaults,
          end: () => {
            const info = result.profileInfo;
            const p = progress.total;
            return {
              totals: result.totals,
              extremes: result.extremes,
              rowsBeforeLimitAtLeast: info?.appliedLimit ? info.rowsBeforeLimit : undefined,
              statistics: {
                elapsed: Number(p.elapsedNs) / 1e9,
                rowsRead: p.readRows,
                bytesRead: p.readBytes,
              },
            };
          },
        };
      },
      progress,
    );
    return new ResultSet(
      body as Readable,
      format,
      queryId,
      this.#logResultSetError(params, queryId),
      {},
      this.#config.json,
      native,
    );
  }

  /**
   * TCP `exec()`: a statement with no result, and an empty stream. A statement that
   * returns data is cancelled and drained, then throws RangeError. Data (`values`) and error
   * bodies (`ignore_error_response`) need HTTP.
   */
  async #tcpExec(
    params: ExecParams | ExecParamsWithValues<Readable>,
  ): Promise<ExecResult<Readable>> {
    if ("values" in params && params.values !== undefined) {
      throw new RangeError("exec() values need the HTTP transport");
    }
    if (params.ignore_error_response === true) {
      throw new RangeError("exec() ignore_error_response needs the HTTP transport");
    }
    this.#checkStateless(params);
    const queryId = params.query_id || randomUUID();
    const summary = await this.#tcpRun("Exec", params, queryId, async (lease, opts) => {
      try {
        if (insertStatement(params.query)) {
          // With no data, a zero-row insert, as over HTTP with an empty body.
          await lease.conn.exec(params.query, opts);
          return;
        }
        const result = await lease.conn.query(params.query, opts);
        if (result.columns.length > 0) {
          await result.cancel();
          throw new RangeError("exec() result data needs the HTTP transport");
        }
      } finally {
        lease.done();
      }
    });
    const stream = new Readable({
      read() {
        this.push(null);
      },
    });
    return { stream, query_id: queryId, summary, response_headers: {} };
  }

  /**
   * Runs a TCP statement: `run` gets a connection (the session's, if any) and must give it back
   * (`lease.done()`), at once or when its result ends. Resolves with the summary of the
   * statement's Progress. Rejects as the official client: `The user aborted a request.` when the
   * signal aborted, the compat error otherwise; a failure is logged as over HTTP.
   */
  async #tcpRun(
    op: "Query" | "Insert" | "Command" | "Exec",
    params: BaseQueryParams,
    queryId: string,
    run: (lease: Lease, opts: TcpStatement["opts"]) => Promise<void>,
    progress = progressTotals(),
  ): Promise<ClickHouseSummary> {
    const st = this.#tcpStatement(params, queryId);
    st.opts.onProgress = progress.add;
    const signal = params.abort_signal;
    try {
      if (signal?.aborted) throw new Error(ABORTED);
      const lease = await this.#lease(st.sessionId, st.sessionTimeoutMs, signal);
      try {
        await run(lease, st.opts);
      } catch (e) {
        lease.done();
        throw e;
      }
    } catch (e) {
      const err = signal?.aborted ? new Error(ABORTED) : (fromChconnError(e) as Error);
      this.#logFailure(op, params, queryId, err);
      throw err;
    }
    return progress.summary();
  }

  /**
   * The settings, parameters and session of a TCP statement. `query_params` are formatted as the
   * official client formats them; `clickhouse_settings` named `param_<x>` are parameters unless
   * `query_params` has `x`. The other HTTP interface parameters need HTTP (RangeError), except
   * `user`, `password`, `compress` and `decompress` (TypeError, as over HTTP); so do `role` and
   * `http_headers`.
   */
  #tcpStatement(params: BaseQueryParams, queryId: string): TcpStatement {
    checkParams(params);
    checkTcp(params.role, withoutOverridden(params.http_headers));
    const paramTexts: Record<string, string> = {};
    for (const [k, v] of Object.entries(params.query_params ?? {})) {
      paramTexts[k] = formatQueryParam(v);
    }
    const settings: Record<string, string> = {};
    let sessionTimeout: string | undefined;
    for (const [k, v] of Object.entries({
      ...this.#config.settings,
      ...params.clickhouse_settings,
    })) {
      if (v === undefined) continue;
      const text = formatQuerySetting(v);
      if (k.startsWith("param_")) {
        paramTexts[k.slice("param_".length)] ??= text;
      } else if (REFUSED_PARAMETERS.includes(k)) {
        throw unsupported(`clickhouse_settings.${k}`);
      } else if (OWN_PARAMETERS.has(k)) {
        throw new RangeError(`clickhouse_settings.${k} needs the HTTP transport`);
      } else if (k === "session_timeout") {
        sessionTimeout = text;
      } else if (!HTTP_ONLY_PARAMETERS.has(k)) {
        settings[k] = text;
      }
    }
    const opts: TcpStatement["opts"] = { queryId, settings, paramTexts };
    if (params.abort_signal !== undefined) opts.signal = params.abort_signal;
    const sessionId = params.session_id ?? this.#config.sessionId ?? "";
    return { opts, sessionId, sessionTimeoutMs: sessionTimeoutMs(sessionId, sessionTimeout) };
  }

  /**
   * TCP without a session: refuses SET, USE and CREATE TEMPORARY TABLE, which would change the
   * pooled connection for the statements that reuse it (over HTTP they last for their request).
   */
  #checkStateless(params: ExecParams): void {
    if ((params.session_id ?? this.#config.sessionId ?? "") !== "") return;
    const statement = statefulStatement(params.query);
    if (statement === undefined) return;
    throw new RangeError(
      `${statement} over TCP needs a session_id (it would change a pooled connection other statements reuse), or use the HTTP transport`,
    );
  }

  /**
   * A pooled TCP connection for one statement: with a session ID, the session's (`TcpSessions`).
   */
  async #lease(
    sessionId: string,
    sessionTimeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<Lease> {
    if (sessionId !== "") return this.#sessions.lease(sessionId, sessionTimeoutMs, signal);
    const conn = await this.#sessions.acquire(signal === undefined ? {} : { signal });
    this.#held.add(conn);
    return makeLease(conn, false, () => {
      this.#held.delete(conn);
      conn.release();
    });
  }

  /**
   * The JSON output settings a statement's result is rendered with: the server's own (read once
   * per client), or, when the statement sets one of them or runs in a session (where `SET` may
   * have changed them), read for the statement on its connection. A value the renderer cannot
   * reproduce throws RangeError naming the setting.
   */
  async #outputDefaults(
    lease: Lease,
    settings: Record<string, string>,
    signal: AbortSignal | undefined,
  ): Promise<JsonOutputDefaults> {
    const own = Object.fromEntries(
      Object.entries(settings).filter(
        ([k]) => JSON_OUTPUT_SETTINGS.includes(k) || k.startsWith("output_format_json"),
      ),
    );
    let values: Record<string, string>;
    if (Object.keys(own).length > 0 || lease.session) {
      // The statement's own read: its errors are the statement's, as over HTTP.
      values = await readOutputSettings(lease.conn, own, signal);
    } else {
      try {
        values = await this.#serverOutput.get(
          () => readOutputSettings(lease.conn, {}),
          signal,
          // The read runs on this statement's connection: give it back only once the read ends.
          lease.deferRelease,
        );
      } catch (e) {
        // A server error names the read; a timeout or a broken connection is the statement's.
        if (!(e instanceof ChconnClickHouseError)) throw e;
        const cause = fromChconnError(e) as Error;
        throw new Error(
          `TCP query() renders JSON with the server's output settings, and reading them from system.settings failed: ${cause.message}`,
          { cause },
        );
      }
    }
    return jsonOutputDefaults(values, lease.conn.serverInfo.timezone);
  }
}

/** `p`, or a rejection with the official abort error as soon as `signal` aborts. */
function unlessAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error(ABORTED));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Reads a response to its end and releases its connection. Aborting `signal` meanwhile rejects
 * with `The user aborted a request.`, as aborting while waiting for the response.
 */
async function drain(res: RawResponse, release: () => void, signal?: AbortSignal): Promise<void> {
  try {
    for await (const _ of res.chunks);
  } catch (e) {
    throw signal?.aborted ? new Error(ABORTED) : fromChconnError(e);
  } finally {
    release();
  }
}

/**
 * A response body as a byte `Readable`, as the official client's. Its end, an error or
 * `destroy()` release the connection; a server error in the body is the compat ClickHouseError.
 * Aborting `signal` destroys it with Node's AbortError.
 */
function bodyStream(res: RawResponse, release: () => void, signal?: AbortSignal): Readable {
  const it = res.chunks[Symbol.asyncIterator]();
  const body = new Readable({
    read() {
      it.next().then(
        (r) => {
          if (this.destroyed) return;
          if (r.done) {
            release();
            this.push(null);
          } else {
            // A copy: the transport may reuse the chunk's memory.
            this.push(r.value.slice());
          }
        },
        (e: unknown) => {
          release();
          if (!this.destroyed) this.destroy(fromChconnError(e) as Error);
        },
      );
    },
    destroy(err, callback) {
      release();
      it.return?.().catch(() => {});
      callback(err);
    },
  });
  if (signal !== undefined) addAbortSignal(signal, body);
  return body;
}

/**
 * The official client's error for a result whose format (`server`: the server's, or the query's
 * FORMAT clause over TCP) is not the `requested` one.
 */
function formatMismatch(server: string, requested: string): Error {
  return new Error(
    `The server responded in the ${server} format, but the ${requested} format was requested. ` +
      `The query probably has its own FORMAT ${server} clause: remove it and use the \`format\` option instead, ` +
      "or use `exec()` if you need to write the full SQL yourself.",
  );
}

/** Throws for a per-call option that is not supported. */
function checkParams(params: BaseQueryParams): void {
  for (const [option, noOp] of Object.entries(UNSUPPORTED_PARAMS)) {
    const value = params[option as keyof typeof UNSUPPORTED_PARAMS];
    if (value !== undefined && value !== noOp) throw unsupported(option);
  }
}

/** The server's JSON output settings (name → value) on `conn`, with `settings` applied. */
async function readOutputSettings(
  conn: Connection,
  settings: Record<string, string>,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const names = JSON_OUTPUT_SETTINGS.map((name) => `'${name}'`).join(", ");
  // One row, so that a profile's `max_result_rows` cannot fail it (a readonly user cannot lift it
  // with a SETTINGS clause).
  const result = await conn.query(
    `SELECT groupArray(name), groupArray(value) FROM system.settings WHERE name IN (${names}) OR name LIKE 'output_format_json%'`,
    signal === undefined ? { settings } : { settings, signal },
  );
  const values: Record<string, string> = {};
  for await (const block of result) {
    const [name, value] = block.columns as [Column<string[]>, Column<string[]>];
    for (let i = 0; i < block.rows; i++) {
      const v = value.at(i);
      name.at(i).forEach((n, j) => {
        values[n] = v[j] as string;
      });
    }
  }
  return values;
}

/** Progress totals, and the summary the official client parses from `X-ClickHouse-Summary`. */
function progressTotals(): {
  add(p: Progress): void;
  summary(): ClickHouseSummary;
  total: Progress;
} {
  const total: Progress = {
    readRows: 0n,
    readBytes: 0n,
    totalRowsToRead: 0n,
    totalBytesToRead: 0n,
    writtenRows: 0n,
    writtenBytes: 0n,
    elapsedNs: 0n,
  };
  return {
    total,
    add: (p) => {
      total.readRows += p.readRows;
      total.readBytes += p.readBytes;
      total.totalRowsToRead += p.totalRowsToRead;
      total.totalBytesToRead += p.totalBytesToRead;
      total.writtenRows += p.writtenRows;
      total.writtenBytes += p.writtenBytes;
      total.elapsedNs += p.elapsedNs;
    },
    // As the server's header: the result counts are the written ones (rows a SELECT returns are
    // not counted there either).
    summary: () => ({
      read_rows: String(total.readRows),
      read_bytes: String(total.readBytes),
      written_rows: String(total.writtenRows),
      written_bytes: String(total.writtenBytes),
      total_rows_to_read: String(total.totalRowsToRead),
      result_rows: String(total.writtenRows),
      result_bytes: String(total.writtenBytes),
      elapsed_ns: String(total.elapsedNs),
    }),
  };
}

/**
 * A TCP result as an objectMode stream of its data blocks, `first` first; each block's columns are
 * its own, so a block stays readable after the next is decoded. `destroy()` cancels the
 * statement; a server error is the compat ClickHouseError. Aborting `signal` destroys it with
 * Node's AbortError.
 */
function blockBody(
  result: NativeResult,
  blocks: AsyncIterator<Block>,
  first: IteratorResult<Block>,
  signal: AbortSignal | undefined,
): Readable {
  let pending: IteratorResult<Block> | undefined = first;
  const body = new Readable({
    objectMode: true,
    // One block ahead, as the byte body of one rendered block per chunk read: a slow reader does
    // not hold more decoded blocks, nor lose more rows to a later server error.
    highWaterMark: 1,
    read() {
      const r = pending ?? blocks.next();
      pending = undefined;
      Promise.resolve(r).then(
        (n) => {
          if (this.destroyed) return;
          this.push(n.done ? null : n.value);
        },
        (e: unknown) => {
          if (!this.destroyed) this.destroy(fromChconnError(e) as Error);
        },
      );
    },
    destroy(err, callback) {
      void result.cancel();
      blocks.return?.().catch(() => {});
      callback(err);
    },
  });
  if (signal !== undefined) addAbortSignal(signal, body);
  return body;
}

/** Creates a client, as @clickhouse/client's `createClient`. Invalid options throw here. */
export function createClient(config?: ClickHouseClientConfigOptions): ClickHouseClient {
  return new ClickHouseClient(config);
}
