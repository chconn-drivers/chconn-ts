import { checkZstd } from "../compress/frame.js";
import type { SettingValue } from "../protocol/settings.js";
import type { TcpOptions } from "../transport/tcp.js";
import {
  checkHttpHeaders,
  checkHttpSettings,
  checkSession,
  hasControlChar,
  needsBasicAuth,
} from "./http-request.js";

export interface ConnectOptions {
  /**
   * `tcp`: the native protocol. `http`: ClickHouse's HTTP interface, one request per statement.
   * The default is `http` with port 8123 or 8443 (the latter with `tls`, unless that is `false`),
   * which are HTTP's, and `tcp` otherwise.
   */
  transport?: "tcp" | "http";
  /** Default `localhost`. */
  host?: string;
  /** Default 9000, or 9440 with `tls`; over HTTP 8123, or 8443 with `tls`. */
  port?: number;
  /** Default `default`. */
  database?: string;
  /** Default `default`. */
  user?: string;
  /**
   * Default empty. Never included in errors or `toString()`. Over HTTP the user and password go
   * in the X-ClickHouse-User / X-ClickHouse-Key headers, or in `Authorization: Basic` (UTF-8) when
   * either has a character beyond Latin-1 or surrounding whitespace; control characters, or such
   * credentials with a `:` in the user name, throw RangeError naming the field.
   */
  password?: string;
  /** `true` or Node TLS options to connect over TLS. */
  tls?: TcpOptions["tls"];
  /**
   * Compression of data blocks on the wire. Default `none`. Over HTTP the server always answers
   * with LZ4 frames, so `zstd` applies to the data chconn sends (inserts). `zstd` needs ZSTD in
   * `node:zlib` (Node has it; Bun and Deno only where their `node:zlib` does): RangeError otherwise.
   */
  compression?: "lz4" | "zstd" | "none";
  /**
   * One deadline for the TCP connect, the TLS handshake and the ClickHouse handshake together:
   * 1 to 2^31-1, or Infinity for none. Default 10000.
   */
  connectTimeoutMs?: number;
  /**
   * @internal The compat layer's `request_timeout`, timing each socket as the official client
   * does: it bounds each TCP or TLS connect and the socket's inactivity: over HTTP each
   * request's (the requests that open the connection included), over TCP the ClickHouse
   * handshake's, each statement's and each ping's (Progress packets count as activity), within
   * `connectTimeoutMs` for what opens the connection. 1 to 2^31-1.
   */
  socketTimeoutMs?: number;
  /**
   * How long cancelling a statement may drain the server's reply before the socket is destroyed:
   * 1 to 2^31-1, or Infinity to wait for the drain. Default 5000. TCP only: over HTTP a cancel
   * drops the request at once (still validated).
   */
  cancelTimeoutMs?: number;
  /** Default empty. Sent as `X-ClickHouse-Quota` over HTTP. */
  quotaKey?: string;
  /** Client name the server logs. Default `chconn-ts`. TCP only: ignored over HTTP. */
  clientName?: string;
  /**
   * Settings sent with every statement on the connection. Over HTTP a name the interface reads as
   * its own parameter (`user`, `password`, `query`, `database`, `query_id`, `compress`,
   * `decompress`, `default_format`, `client_protocol_version`, `quota_key`, `role`, `param_*`)
   * throws RangeError; `session_id` is allowed (`sessionId` wins over it), and so are
   * `session_timeout` and `session_check` in a session (`sessionId` or `session_id`).
   */
  settings?: Record<string, SettingValue>;
  /**
   * HTTP only (ignored over TCP): the URL path requests go to, for a proxy that routes on it.
   * Default `/`; a missing leading `/` is added, and `/ping` is appended for pings. A `?` or `#`
   * throws RangeError.
   */
  pathname?: string;
  /**
   * HTTP only (ignored over TCP): headers sent with every request. Headers the client sets
   * itself or that change how a message is framed or encoded (`X-ClickHouse-*`, `Content-*`,
   * `Authorization`, `Connection`, `User-Agent`, `Transfer-Encoding`, `TE`, `Upgrade`,
   * `Keep-Alive`, `Expect`, `Accept-Encoding`, in any case) and headers no request can carry
   * throw RangeError. `Host` is allowed.
   */
  httpHeaders?: Record<string, string>;
  /**
   * HTTP only (ignored over TCP): put before the client's own `User-Agent`, which is
   * `chconn-ts/<version>`, as `<application> chconn-ts/<version>`. A control character throws
   * RangeError.
   */
  application?: string;
  /**
   * HTTP only (ignored over TCP): idle keep-alive sockets are closed after this long, 0 to
   * 2^31-1 ms. Default 25000, under ClickHouse's default `keep_alive_timeout`, so a request never
   * goes out on a socket the server is closing. 0 disables keep-alive: a socket per request.
   */
  idleSocketTtlMs?: number;
  /**
   * HTTP only: runs every statement in this server session (sent as `session_id`), which keeps
   * temporary tables and `SET` between requests. The server runs one request of a session at a
   * time and refuses a concurrent one (SESSION_IS_LOCKED), so do not share a session ID across
   * the connections of a pool. Empty, or over TCP (where the connection is the session), it
   * throws RangeError.
   */
  sessionId?: string;
  /**
   * HTTP only: the roles to use instead of the user's default roles, each sent as a `role`
   * parameter (in a URL: one `role` key per role). An empty role, or roles over TCP, throw
   * RangeError.
   */
  roles?: string[];
  /**
   * Largest packet (and decompressed block) to buffer, in bytes; over HTTP, the largest result
   * block. Default 256 MiB. A larger one fails the statement with MaxPendingBytesError. It bounds
   * the result bytes held, not memory: growing the buffer can allocate about twice the cap. Over
   * HTTP with LZ4, one compressed frame (normally at most the server's `max_compress_block_size`,
   * 1 MiB; up to 128 MiB from a misbehaving server) is buffered before the cap applies.
   */
  maxPendingBytes?: number;
}

/** @internal ConnectOptions with every default applied. */
export interface ResolvedOptions {
  transport: "tcp" | "http";
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  tls: NonNullable<TcpOptions["tls"]>;
  compression: "lz4" | "zstd" | "none";
  connectTimeoutMs: number;
  socketTimeoutMs?: number;
  cancelTimeoutMs: number;
  quotaKey: string;
  clientName: string;
  settings: Record<string, SettingValue>;
  maxPendingBytes: number;
  pathname: string;
  httpHeaders: Record<string, string>;
  idleSocketTtlMs: number;
  application: string;
  sessionId?: string;
  roles: string[];
}

const PORT = 9000;
const TLS_PORT = 9440;
const HTTP_PORT = 8123;
const HTTPS_PORT = 8443;

const defaultPort = (transport: "tcp" | "http", tls: boolean): number =>
  transport === "http" ? (tls ? HTTPS_PORT : HTTP_PORT) : tls ? TLS_PORT : PORT;

const SCHEMES: Record<string, { transport: "tcp" | "http"; tls: boolean } | undefined> = {
  "clickhouse:": { transport: "tcp", tls: false },
  "clickhouses:": { transport: "tcp", tls: true },
  "http:": { transport: "http", tls: false },
  "https:": { transport: "http", tls: true },
};

/** @internal Whether a port is one of ClickHouse's HTTP ones, where no transport is named. */
export const isHttpPort = (port: number | undefined): boolean =>
  port === HTTP_PORT || port === HTTPS_PORT;

/**
 * Parses `clickhouse://user:pass@host:port/db?key=value` (`clickhouses://` for TLS), or the same
 * with `http://` / `https://` for the HTTP transport. Port 8123 is HTTP with `clickhouse://` too,
 * and 8443 HTTPS; for a native protocol on one of them set `transport` to `tcp` in the result (and
 * `tls` for 8443). The keys
 * `compression`, `connect_timeout_ms`, `cancel_timeout_ms`, `quota_key` and `client_name` set the
 * matching option; `user` and `password` throw RangeError (use `user:password@`); every other key
 * becomes a setting (over HTTP, not one the HTTP interface reads as its own parameter). Throws
 * RangeError on another scheme or a bad value. Error messages never contain the URL, which may
 * hold a password.
 */
export function parseConnectionUrl(url: string): ConnectOptions {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new RangeError("invalid connection URL");
  }
  const scheme = SCHEMES[u.protocol];
  if (scheme === undefined) {
    throw new RangeError(
      `unsupported connection URL scheme "${u.protocol}": use clickhouse://, clickhouses://, http:// or https://`,
    );
  }
  const port = u.port === "" ? undefined : Number(u.port);
  const transport = isHttpPort(port) ? "http" : scheme.transport;
  const tls = scheme.tls || (scheme.transport === "tcp" && port === HTTPS_PORT);

  const o: ConnectOptions = {};
  const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
  if (host !== "") o.host = host;
  o.port = port ?? defaultPort(transport, tls);
  if (tls) o.tls = true;
  if (u.username !== "") o.user = decode(u.username, "user");
  if (u.password !== "") o.password = decode(u.password, "password");
  const database = decode(u.pathname.replace(/^\//, ""), "database");
  if (database !== "") o.database = database;

  for (const [key, value] of u.searchParams) {
    switch (key) {
      case "compression":
        if (value !== "lz4" && value !== "zstd" && value !== "none") {
          throw new RangeError(`compression must be "lz4", "zstd" or "none"`);
        }
        o.compression = value;
        break;
      case "connect_timeout_ms":
        o.connectTimeoutMs = millis(key, value);
        break;
      case "cancel_timeout_ms":
        o.cancelTimeoutMs = millis(key, value);
        break;
      case "quota_key":
        o.quotaKey = value;
        break;
      case "client_name":
        o.clientName = value;
        break;
      case "role":
        o.roles ??= [];
        o.roles.push(value);
        break;
      case "user":
      case "password":
        throw new RangeError(
          `the connection URL cannot set ${key} as a query key: use user:password@`,
        );
      default:
        o.settings ??= {};
        o.settings[key] = value;
    }
  }
  o.transport = transport;
  return o;
}

function decode(s: string, what: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new RangeError(`invalid percent-encoding in the connection URL ${what}`);
  }
}

function millis(key: string, value: string): number {
  if (!/^\d+$/.test(value)) throw new RangeError(`${key} must be a non-negative integer`);
  return Number(value);
}

/**
 * @internal A timer delay (setTimeout's range, 1 to 2^31-1) or Infinity for no timer; else
 * RangeError.
 */
export function timeoutMs(name: string, value: number | undefined, fallback: number): number {
  const ms = value ?? fallback;
  if (ms === Number.POSITIVE_INFINITY || (ms >= 1 && ms <= 2 ** 31 - 1)) return ms;
  throw new RangeError(`${name} must be 1 to 2^31-1 or Infinity, got ${ms}`);
}

/** @internal Applies the defaults; throws RangeError on an invalid option. */
export function resolveOptions(o: ConnectOptions): ResolvedOptions {
  const transport = o.transport ?? (isHttpPort(o.port) ? "http" : "tcp");
  const tls = o.tls ?? (o.transport === undefined && o.port === HTTPS_PORT);
  if (transport !== "tcp" && transport !== "http") {
    throw new RangeError(`transport must be "tcp" or "http"`);
  }
  const compression = o.compression ?? "none";
  if (compression !== "lz4" && compression !== "zstd" && compression !== "none") {
    throw new RangeError(`compression must be "lz4", "zstd" or "none"`);
  }
  if (compression === "zstd") checkZstd();
  const user = o.user ?? "default";
  const password = o.password ?? "";
  const quotaKey = o.quotaKey ?? "";
  if (transport === "http") {
    checkHttpCredentials(user, password, quotaKey);
    checkHttpSettings(o.settings, o.sessionId !== undefined);
    checkHttpHeaders(o.httpHeaders);
    checkSession(o.sessionId, o.roles);
    if (o.application !== undefined && hasControlChar(o.application)) {
      throw new RangeError("application contains characters an HTTP header cannot carry");
    }
  } else {
    if (o.sessionId !== undefined) throw new RangeError("sessionId needs the HTTP transport");
    if ((o.roles ?? []).length > 0) throw new RangeError("roles needs the HTTP transport");
  }
  const pathname = o.pathname ?? "/";
  if (/[?#]/.test(pathname)) throw new RangeError("pathname cannot contain ? or #");
  const idleSocketTtlMs = o.idleSocketTtlMs ?? 25_000;
  if (!(Number.isInteger(idleSocketTtlMs) && idleSocketTtlMs >= 0 && idleSocketTtlMs < 2 ** 31)) {
    throw new RangeError(`idleSocketTtlMs must be 0 to 2^31-1, got ${idleSocketTtlMs}`);
  }
  return {
    host: o.host ?? "localhost",
    port: o.port ?? defaultPort(transport, tls !== false),
    database: o.database ?? "default",
    user,
    password,
    tls,
    compression,
    connectTimeoutMs: timeoutMs("connectTimeoutMs", o.connectTimeoutMs, 10_000),
    ...(o.socketTimeoutMs === undefined ? {} : { socketTimeoutMs: o.socketTimeoutMs }),
    cancelTimeoutMs: timeoutMs("cancelTimeoutMs", o.cancelTimeoutMs, 5_000),
    quotaKey,
    clientName: o.clientName ?? "chconn-ts",
    settings: { ...o.settings },
    maxPendingBytes: o.maxPendingBytes ?? 256 * 1024 * 1024,
    transport,
    pathname: pathname.startsWith("/") ? pathname : `/${pathname}`,
    httpHeaders: { ...o.httpHeaders },
    idleSocketTtlMs,
    application: o.application ?? "",
    ...(o.sessionId === undefined ? {} : { sessionId: o.sessionId }),
    roles: [...(o.roles ?? [])],
  };
}

/**
 * Refuses credentials an HTTP request cannot carry (see buildRequest), naming the field and never
 * the value: control characters anywhere; beyond Latin-1 or surrounding whitespace in the quota
 * key, or in the user or password when the user name has a `:` (Basic auth cannot carry it).
 */
function checkHttpCredentials(user: string, password: string, quotaKey: string): void {
  const refuse = (field: string) =>
    new RangeError(`${field} contains characters an HTTP header cannot carry`);
  for (const [field, value] of [
    ["user", user],
    ["password", password],
    ["quotaKey", quotaKey],
  ] as const) {
    if (hasControlChar(value)) throw refuse(field);
  }
  if (needsBasicAuth(quotaKey)) throw refuse("quotaKey");
  if (user.includes(":")) {
    if (needsBasicAuth(user)) throw refuse("user");
    if (needsBasicAuth(password)) throw refuse("password");
  }
}

/** The options as a URL with the password shown as `***` (settings and TLS options left out). */
export function redact(o: ConnectOptions): string {
  const r = resolveOptions(o);
  const host = r.host.includes(":") ? `[${r.host}]` : r.host;
  const scheme =
    r.transport === "http"
      ? r.tls === false
        ? "http"
        : "https"
      : r.tls === false
        ? "clickhouse"
        : "clickhouses";
  return `${scheme}://${encodeURIComponent(r.user)}:***@${host}:${r.port}/${encodeURIComponent(r.database)}`;
}
