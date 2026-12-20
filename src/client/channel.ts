import type { Column } from "../columns/column.js";
import type { ServerInfo } from "../protocol/hello.js";
import type { ServerMessage } from "../protocol/server-packets.js";
import type { ConnectionState, StatementOptions, TcpConnection } from "./connection.js";
import type { HttpConnection } from "./http-connection.js";
import type { InsertStream, InsertStreamOptions } from "./insert.js";
import type { JsonEachRowInsert } from "./json-rows.js";
import type { QueryOptions, QueryResult } from "./query.js";

/**
 * @internal What QueryResult and InsertStream need from the transport that runs their statement.
 * `endStatement(true)` only after the final read resolved; `cancelAndDrain` never rejects and
 * always ends the statement.
 */
export interface StatementChannel {
  next(into?: readonly Column<unknown>[]): Promise<ServerMessage>;
  sendData(columns: Record<string, Column<unknown>>): Promise<void>;
  sendEndOfData(): Promise<void>;
  cancelAndDrain(after?: Promise<unknown>): Promise<void>;
  /** Ends a statement after an exception that came once data was sent (TCP); never rejects. */
  endAfterDataError?(signal?: AbortSignal): Promise<void>;
  /**
   * `statement`: the token read from `statement` when the statement began; ending with a token
   * that is no longer current is a no-op (a late end of a cancelled statement).
   */
  endStatement(ok: boolean, statement?: number): void;
  /** The running statement's token, where the transport has one (HTTP). */
  readonly statement?: number;
  /** Decode attempts of the message stream (successful or not), for tests. */
  readonly decodeAttempts?: number;
}

/**
 * @internal Hands a connection to a statement as its channel. The classes do not declare
 * `implements StatementChannel` (stripInternal would drop that name from its published
 * declaration), so this call is where the compiler checks the two still match.
 */
export const asChannel = (conn: TcpConnection | HttpConnection): StatementChannel => conn;

/** A ClickHouse connection: one statement at a time, whatever the transport. */
export interface Connection extends AsyncDisposable {
  readonly state: ConnectionState;
  /**
   * Server name, version, revision and timezone: from the handshake over TCP; over HTTP from a
   * query at connect (`SELECT version(), timezone(), displayName()`), with `revision` undefined.
   */
  readonly serverInfo: ServerInfo;
  /** Negotiated protocol revision, or undefined where the transport has none. */
  readonly revision: number | undefined;
  ping(opts?: { signal?: AbortSignal }): Promise<void>;
  exec(sql: string, opts?: StatementOptions): Promise<void>;
  query(sql: string, opts?: QueryOptions): Promise<QueryResult>;
  insert(
    sql: string,
    columns: Record<string, Column<unknown>>,
    opts?: StatementOptions,
  ): Promise<void>;
  /**
   * A JSONEachRow insert (see JsonEachRowInsert): the server parses the JSON. Over HTTP the body
   * is streamed; over TCP the values must be in memory (not an AsyncIterable) and the whole body
   * is held in memory, inline in the query text. Date fields rely on the server's
   * `date_time_input_format=best_effort` (the 26.8 default); with `basic`, pass strings in the
   * form the server expects.
   */
  insert(sql: string, data: JsonEachRowInsert, opts?: StatementOptions): Promise<void>;
  /** Either form of data, as the two overloads above. */
  insert(
    sql: string,
    data: Record<string, Column<unknown>> | JsonEachRowInsert,
    opts?: StatementOptions,
  ): Promise<void>;
  insertStream(sql: string, opts?: InsertStreamOptions): Promise<InsertStream>;
  close(): Promise<void>;
}
