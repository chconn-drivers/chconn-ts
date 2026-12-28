import { type ConnectOptions, isHttpPort } from "../client/config.js";
import { ClickHouseLogLevel, DefaultLogger, type Logger, LogWriter } from "./logger.js";

/** ClickHouse settings, sent as `clickhouse_settings`. */
export type ClickHouseSettings = Record<string, unknown>;

/** ClickHouse settings without `SettingsMap` values. Names and value types are not checked. */
export type ClickHouseSettingsInterface = Record<string, number | string | boolean | undefined>;

/** MergeTree table settings. Names and value types are not checked. */
export type MergeTreeSettings = Record<string, number | string | undefined>;

/** `json` hooks: used to parse results and summaries and to encode inserted values. */
export interface JSONHandling {
  /**
   * In `ResultSet.json()` each line's text is a slice of the string decoded from a whole body
   * chunk: a `parse` that keeps its input (returns or caches it) keeps that chunk alive.
   */
  parse: <T>(input: string) => T;
  stringify: <T = unknown>(input: T) => string;
}

/**
 * `createClient` options: those of @clickhouse/client 1.25.0 in chconn/compat's scope. The
 * options listed as unsupported throw TypeError when set to a value that changes behaviour; their
 * no-op defaults (`set_basic_auth_header: true`, `false` for the boolean ones) are accepted.
 */
export interface ClickHouseClientConfigOptions {
  /**
   * Default `http://localhost:8123`. `http://`/`https://` use ClickHouse's HTTP interface;
   * `clickhouse://`/`clickhouses://` the native TCP protocol, or HTTP with port 8123 or 8443.
   * URL parameters are read as by @clickhouse/client, and win over these options (with a warning).
   */
  url?: string | URL;
  /**
   * Not in the official client. `tcp`: a `clickhouse://` URL with port 8123 or 8443 is the native
   * protocol, which without it is HTTP. `http`: such a URL is HTTP with any port.
   */
  transport?: "tcp" | "http";
  /** @deprecated Use `url`. */
  host?: string;
  /** The path requests go to, for a proxy. A path in `url` is the database. */
  pathname?: string;
  /** Default 30000 ms. */
  request_timeout?: number;
  /** Default 10. */
  max_open_connections?: number;
  /**
   * `true` compresses with ClickHouse's LZ4 framing, not HTTP gzip. `{ codec: 'zstd' }` uses ZSTD
   * frames instead (over HTTP the server still answers with LZ4 frames). Another codec object
   * (`{ codec: 'gzip' }`, ...) throws TypeError.
   */
  compression?: { response?: boolean | { codec: string }; request?: boolean | { codec: string } };
  /** Default `default`. */
  username?: string;
  /** Default empty. */
  password?: string;
  /** Put before the client's User-Agent. */
  application?: string;
  /** Default `default`. */
  database?: string;
  clickhouse_settings?: ClickHouseSettings;
  log?: { LoggerClass?: new () => Logger; level?: ClickHouseLogLevel };
  session_id?: string;
  role?: string | string[];
  /**
   * `Authorization`, `Connection` and `User-Agent` are dropped, as the official client overrides
   * them. Unlike it, headers that the driver sets or that change how a request is framed
   * (`X-ClickHouse-*`, `Content-*`, `Transfer-Encoding`, ...) throw RangeError.
   */
  http_headers?: Record<string, string>;
  /** @deprecated Use `http_headers`. */
  additional_headers?: Record<string, string>;
  /**
   * `enabled` defaults to true. `idle_socket_ttl` defaults to 2500 ms; 0 turns keep-alive off.
   * `eagerly_destroy_stale_sockets`: not supported.
   */
  keep_alive?: {
    enabled?: boolean;
    idle_socket_ttl?: number;
    eagerly_destroy_stale_sockets?: unknown;
  };
  json?: Partial<JSONHandling>;
  /** Accepted; has no effect without a tracer. */
  dangerously_log_query_text?: boolean;
  /** Not supported by chconn/compat. */
  access_token?: unknown;
  /** Not supported by chconn/compat (use a `clickhouses://` or `https://` URL). */
  tls?: unknown;
  /** Not supported by chconn/compat. */
  tracer?: unknown;
  /** Not supported by chconn/compat. */
  use_multipart_params?: unknown;
  /** Not supported by chconn/compat. */
  use_multipart_params_auto?: unknown;
  /** Not supported by chconn/compat. */
  http_agent?: unknown;
  /** Not supported by chconn/compat. */
  connection?: unknown;
  /** Not supported by chconn/compat. */
  capture_enhanced_stack_trace?: unknown;
  /** Not supported by chconn/compat. */
  max_response_headers_size?: unknown;
  /** Not supported by chconn/compat. */
  set_basic_auth_header?: unknown;
}

/** @internal The options with every default applied, split into the pool's and the client's. */
export interface ResolvedConfig {
  transport: "http" | "tcp";
  /** For the pool: no settings, which are sent per statement. */
  connect: ConnectOptions;
  maxOpenConnections: number;
  requestTimeout: number;
  compression: { request: boolean; response: boolean };
  settings: ClickHouseSettings;
  sessionId: string | undefined;
  role: string | string[] | undefined;
  json: JSONHandling;
  log: LogWriter;
}

/**
 * The unsupported options, each with the official default that changes nothing (accepted),
 * or `undefined` when any value throws.
 */
const UNSUPPORTED = {
  access_token: undefined,
  tls: undefined,
  tracer: undefined,
  use_multipart_params: false,
  use_multipart_params_auto: false,
  http_agent: undefined,
  connection: undefined,
  capture_enhanced_stack_trace: false,
  max_response_headers_size: undefined,
  set_basic_auth_header: true,
} as const;

/** Headers the official client sets itself, over the user's. */
const OVERRIDDEN_HEADERS = new Set(["authorization", "connection", "user-agent"]);

const SCHEMES: Record<string, { transport: "http" | "tcp"; tls: boolean; port: number }> = {
  "http:": { transport: "http", tls: false, port: 80 },
  "https:": { transport: "http", tls: true, port: 443 },
  "clickhouse:": { transport: "tcp", tls: false, port: 9000 },
  "clickhouses:": { transport: "tcp", tls: true, port: 9440 },
};

/** @internal `headers` without those the official client always sets itself. */
export function withoutOverridden(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(headers).filter(([k]) => !OVERRIDDEN_HEADERS.has(k.toLowerCase())),
  );
}

/** @internal The error for an option chconn/compat does not support. */
export const unsupported = (option: string): TypeError =>
  new TypeError(`${option} is not supported by chconn/compat`);

/** The config, as the official client parses it. */
type Config = Omit<
  ClickHouseClientConfigOptions,
  "url" | "host" | "additional_headers" | "transport"
>;

/** @internal Parses and validates `createClient` options; throws as the official client does. */
export function resolveConfig(options: ClickHouseClientConfigOptions = {}): ResolvedConfig {
  checkSupported(options);
  const logger = options.log?.LoggerClass ? new options.log.LoggerClass() : new DefaultLogger();
  const { url: rawUrl, host, additional_headers, transport, ...base } = options;
  const config: Config = { ...base };
  if (additional_headers !== undefined) {
    logger.warn({
      module: "Config",
      message: '"additional_headers" is deprecated. Use "http_headers" instead.',
    });
    config.http_headers = additional_headers;
  }
  let url: URL;
  if (host !== undefined) {
    logger.warn({ module: "Config", message: '"host" is deprecated. Use "url" instead.' });
    url = createUrl(host);
  } else {
    url = createUrl(rawUrl);
  }
  mergeConfigs(config, configFromUrl(url), logger);
  checkSupported(config);

  let scheme = SCHEMES[url.protocol] as (typeof SCHEMES)[string];
  const port = url.port === "" ? scheme.port : Number(url.port);
  if (transport !== undefined && transport !== "tcp" && transport !== "http") {
    throw new RangeError(`transport must be "tcp" or "http"`);
  }
  if (transport === "tcp" && scheme.transport === "http") {
    throw new RangeError("transport tcp needs a clickhouse:// or clickhouses:// URL");
  }
  if (scheme.transport === "tcp" && (transport ?? (isHttpPort(port) ? "http" : "tcp")) === "http") {
    scheme = { transport: "http", tls: scheme.tls || port === 8443, port };
  }
  const logLevel = config.log?.level ?? ClickHouseLogLevel.WARN;
  const requestTimeout = config.request_timeout ?? 30_000;
  const settings = config.clickhouse_settings ?? {};
  if (logLevel <= ClickHouseLogLevel.WARN) warnTimeout(logger, requestTimeout, settings);
  const request = config.compression?.request;
  const response = config.compression?.response;
  const compression = {
    request: request === true || isZstd(request),
    response: response === true || isZstd(response),
  };
  const method = isZstd(request) || isZstd(response) ? "zstd" : "lz4";
  const httpHeaders = withoutOverridden(config.http_headers) ?? {};
  const role = config.role;

  const connect: ConnectOptions = {
    transport: scheme.transport,
    host: url.hostname.replace(/^\[(.*)\]$/, "$1"),
    port,
    ...(scheme.tls ? { tls: true } : {}),
    user: config.username ?? "default",
    password: config.password ?? "",
    database: config.database ?? "default",
    compression: compression.request || compression.response ? method : "none",
  };
  // As the official client's socket timeout: each connect and each request's inactivity, the
  // requests that open a pooled connection included; chconn's 10 s still bounds the whole start.
  if (requestTimeout > 0 && requestTimeout < 2 ** 31) {
    connect.socketTimeoutMs = Math.max(1, requestTimeout);
  }
  if (scheme.transport === "http") {
    // As the official client: no `database` parameter for `default` (the server then uses the
    // user's default database). Session and roles are sent per statement (see the client).
    if (connect.database === "default") connect.database = "";
    connect.pathname = config.pathname ?? "/";
    connect.httpHeaders = httpHeaders;
    connect.idleSocketTtlMs =
      config.keep_alive?.enabled === false ? 0 : (config.keep_alive?.idle_socket_ttl ?? 2500);
    if (config.application !== undefined) connect.application = config.application;
  } else {
    checkTcp(role, httpHeaders);
    // The client name the server logs, as `application` prefixes the User-Agent over HTTP.
    if (config.application !== undefined) connect.clientName = `${config.application} chconn-ts`;
  }
  return {
    transport: scheme.transport,
    connect,
    maxOpenConnections: config.max_open_connections ?? 10,
    requestTimeout,
    compression,
    settings,
    sessionId: config.session_id,
    role,
    json: { parse: JSON.parse, stringify: JSON.stringify, ...config.json },
    log: new LogWriter(logger, "Connection", logLevel),
  };
}

/**
 * @internal Throws RangeError for a `role` or `http_headers` that would change a statement over
 * TCP, which carries neither (`http_headers` as filtered by `withoutOverridden`).
 */
export function checkTcp(
  role: string | readonly string[] | undefined,
  httpHeaders: Record<string, string> | undefined,
): void {
  if (role !== undefined && role.length > 0) throw new RangeError("role needs the HTTP transport");
  if (httpHeaders !== undefined && Object.keys(httpHeaders).length > 0) {
    throw new RangeError("http_headers need the HTTP transport");
  }
}

function isZstd(v: unknown): boolean {
  return typeof v === "object" && v !== null && (v as { codec?: unknown }).codec === "zstd";
}

function checkSupported(config: Config): void {
  for (const [option, noOp] of Object.entries(UNSUPPORTED)) {
    const value = config[option as keyof typeof UNSUPPORTED];
    if (value !== undefined && value !== noOp) throw unsupported(option);
  }
  const eager = config.keep_alive?.eagerly_destroy_stale_sockets;
  if (eager !== undefined && eager !== false) {
    throw unsupported("keep_alive.eagerly_destroy_stale_sockets");
  }
  for (const dir of ["request", "response"] as const) {
    const v: unknown = config.compression?.[dir];
    if (v !== undefined && typeof v !== "boolean" && !isZstd(v)) {
      throw unsupported(`compression.${dir}: { codec }`);
    }
  }
}

/**
 * As the official client's `createUrl`, also taking `clickhouse:`/`clickhouses:`. The malformed-URL
 * error carries no cause: the URL parser's error holds the input, which may hold a password.
 */
function createUrl(configUrl: string | URL | undefined): URL {
  if (typeof configUrl !== "string" && !(configUrl instanceof URL)) {
    return new URL("http://localhost:8123");
  }
  let url: URL;
  try {
    url = new URL(configUrl);
  } catch {
    throw new Error(
      "ClickHouse URL is malformed. Expected format: http[s]://[username:password@]hostname:port[/database][?param1=value1&param2=value2]",
    );
  }
  if (SCHEMES[url.protocol] === undefined) {
    throw new Error(
      `ClickHouse URL protocol must be either http, https, clickhouse or clickhouses. Got: ${url.protocol}`,
    );
  }
  return url;
}

/** The official client's `loadConfigOptionsFromURL`, with the Node-specific parameter. */
function configFromUrl(url: URL): Config {
  const config: Config = {};
  if (url.username !== "") config.username = decodeURIComponent(url.username);
  if (url.password !== "") config.password = decodeURIComponent(url.password);
  if (url.pathname.trim().length > 1) config.database = url.pathname.slice(1);
  const unknown: string[] = [];
  for (const key of new Set(url.searchParams.keys())) {
    const value = url.searchParams.get(key) as string;
    const setting = /^(?:clickhouse_setting_|ch_)(.*)$/s.exec(key);
    if (setting) {
      config.clickhouse_settings ??= {};
      config.clickhouse_settings[setting[1] as string] = value;
      continue;
    }
    if (key.startsWith("http_header_")) {
      config.http_headers ??= {};
      config.http_headers[key.slice("http_header_".length)] = value;
      continue;
    }
    switch (key) {
      case "application":
        config.application = value;
        break;
      case "pathname":
        config.pathname = value;
        break;
      case "session_id":
        config.session_id = value;
        break;
      case "request_timeout":
        config.request_timeout = numberValue(key, value, 0);
        break;
      case "max_open_connections":
        config.max_open_connections = numberValue(key, value, 1);
        break;
      case "compression_request":
        config.compression ??= {};
        config.compression.request = booleanValue(key, value);
        break;
      case "compression_response":
        config.compression ??= {};
        config.compression.response = booleanValue(key, value);
        break;
      case "log_level":
        config.log ??= {};
        config.log.level = logLevelValue(key, value);
        break;
      case "keep_alive_enabled":
        config.keep_alive ??= {};
        config.keep_alive.enabled = booleanValue(key, value);
        break;
      case "keep_alive_idle_socket_ttl":
        config.keep_alive ??= {};
        config.keep_alive.idle_socket_ttl = numberValue(key, value, 0);
        break;
      case "access_token":
        config.access_token = value;
        break;
      default:
        unknown.push(key);
    }
  }
  if (unknown.length > 0) throw new Error(`Unknown URL parameters: ${unknown.join(", ")}`);
  return config;
}

/** URL values win; each object value they replace is warned about (at any log level). */
function mergeConfigs(base: Config, fromUrl: Config, logger: Logger): void {
  const merge = (into: Record<string, unknown>, from: object, path: string[]) => {
    for (const [key, value] of Object.entries(from)) {
      if (typeof value === "object") {
        into[key] = { ...(into[key] as object | undefined) };
        merge(into[key] as Record<string, unknown>, value, [...path, key]);
        continue;
      }
      if (into[key] !== undefined) {
        logger.warn({
          module: "Config",
          message: `"${[...path, key].join(".")}" is overridden by a URL parameter.`,
        });
      }
      into[key] = value;
    }
  };
  merge(base as Record<string, unknown>, fromUrl, []);
}

function booleanValue(key: string, value: string): boolean {
  const v = value.trim();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  throw new Error(`"${key}" has invalid boolean value: ${v}. Expected one of: 0, 1, true, false.`);
}

function numberValue(key: string, value: string, min: number): number {
  const v = value.trim();
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`"${key}" has invalid numeric value: ${v}`);
  if (n < min) throw new Error(`"${key}" value ${v} is less than min allowed ${min}`);
  return n;
}

function logLevelValue(key: string, value: string): ClickHouseLogLevel {
  const v = value.trim();
  const names = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "OFF"] as const;
  const name = names.find((n) => n === v);
  if (name === undefined) {
    throw new Error(`"${key}" has invalid value: ${v}. Expected one of: ${names.join(", ")}.`);
  }
  return ClickHouseLogLevel[name];
}

function warnTimeout(logger: Logger, requestTimeout: number, settings: ClickHouseSettings): void {
  if (requestTimeout <= 60_000) return;
  const doc =
    "See https://github.com/ClickHouse/clickhouse-js/blob/main/docs/howto/long_running_queries.md for more details.";
  if (String(settings.send_progress_in_http_headers) !== "1") {
    logger.warn({
      module: "Config",
      message: `request_timeout is set to ${requestTimeout}ms, but send_progress_in_http_headers is not enabled. Long-running queries may fail with socket hang-up errors if they exceed the load balancer idle timeout. Consider enabling progress headers with clickhouse_settings: { send_progress_in_http_headers: 1, http_headers_progress_interval_ms: '<interval>' }. ${doc}`,
    });
  } else if (settings.http_headers_progress_interval_ms === undefined) {
    logger.warn({
      module: "Config",
      message: `request_timeout is set to ${requestTimeout}ms and send_progress_in_http_headers is enabled, but http_headers_progress_interval_ms is not set. It is recommended to set http_headers_progress_interval_ms to a value slightly below your load balancer's idle timeout (e.g., '110000' for a 120s LB timeout). ${doc}`,
    });
  }
}
