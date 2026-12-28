import { describe, expect, it } from "vitest";
import { type ClickHouseClientConfigOptions, resolveConfig } from "../../src/compat/config.js";
import { createClient } from "../../src/compat/index.js";
import { ClickHouseLogLevel, type Logger, type WarnLogParams } from "../../src/compat/logger.js";

const PW = "s3cr3t-pw";

/** A LoggerClass that records warnings into `out`. */
function capture(out: string[]): new () => Logger {
  return class implements Logger {
    trace() {}
    debug() {}
    info() {}
    warn(p: WarnLogParams) {
      out.push(p.message);
    }
    error() {}
  };
}

const resolve = (config: ClickHouseClientConfigOptions, warnings: string[] = []) =>
  resolveConfig({ ...config, log: { LoggerClass: capture(warnings), ...config.log } });

describe("resolveConfig defaults", () => {
  it("connects to http://localhost:8123 as default with the official defaults", () => {
    const c = resolve({});
    expect(c.transport).toBe("http");
    expect(c.connect).toEqual({
      transport: "http",
      host: "localhost",
      port: 8123,
      user: "default",
      password: "",
      database: "",
      compression: "none",
      socketTimeoutMs: 30_000,
      pathname: "/",
      httpHeaders: {},
      idleSocketTtlMs: 2500,
    });
    expect(c.maxOpenConnections).toBe(10);
    expect(c.requestTimeout).toBe(30_000);
    expect(c.compression).toEqual({ request: false, response: false });
    expect(c.settings).toEqual({});
    expect(c.sessionId).toBeUndefined();
    expect(c.role).toBeUndefined();
    expect(c.log.level).toBe(ClickHouseLogLevel.WARN);
    expect(c.json.parse).toBe(JSON.parse);
    expect(c.json.stringify).toBe(JSON.stringify);
  });

  it("maps the object options", () => {
    const parse = <T>(s: string): T => JSON.parse(s) as T;
    const c = resolve({
      url: "https://ch.example:8443",
      username: "alice",
      password: PW,
      database: "db1",
      application: "app",
      clickhouse_settings: { max_threads: 2 },
      compression: { request: true, response: false },
      request_timeout: 5000,
      max_open_connections: 3,
      keep_alive: { idle_socket_ttl: 1000 },
      http_headers: { "X-Custom": "1" },
      session_id: "s1",
      role: ["r1", "r2"],
      pathname: "/proxy",
      json: { parse },
    });
    expect(c.connect).toEqual({
      transport: "http",
      host: "ch.example",
      port: 8443,
      tls: true,
      user: "alice",
      password: PW,
      database: "db1",
      compression: "lz4",
      pathname: "/proxy",
      httpHeaders: { "X-Custom": "1" },
      idleSocketTtlMs: 1000,
      application: "app",
      socketTimeoutMs: 5000,
    });
    expect(c.compression).toEqual({ request: true, response: false });
    expect(c.settings).toEqual({ max_threads: 2 });
    expect(c.requestTimeout).toBe(5000);
    expect(c.maxOpenConnections).toBe(3);
    expect(c.sessionId).toBe("s1");
    expect(c.role).toEqual(["r1", "r2"]);
    expect(c.json.parse).toBe(parse);
    expect(c.json.stringify).toBe(JSON.stringify);
  });

  it("request_timeout times each socket (connect and inactivity), not the whole start", () => {
    const start = (c: ReturnType<typeof resolve>) => [
      c.connect.connectTimeoutMs,
      c.connect.socketTimeoutMs,
    ];
    expect(start(resolve({ request_timeout: 500 }))).toEqual([undefined, 500]);
    expect(start(resolve({ request_timeout: 0.5 }))).toEqual([undefined, 1]);
    expect(start(resolve({ request_timeout: 60_000 }))).toEqual([undefined, 60_000]);
    expect(start(resolve({ request_timeout: 0 }))).toEqual([undefined, undefined]);
    expect(start(resolve({ request_timeout: 2 ** 31 }))).toEqual([undefined, undefined]);
  });

  it("keep_alive.enabled false turns keep-alive off", () => {
    expect(resolve({ keep_alive: { enabled: false } }).connect.idleSocketTtlMs).toBe(0);
  });

  it("a URL with no port uses the scheme's port, as the official client", () => {
    expect(resolve({ url: "http://h" }).connect.port).toBe(80);
    expect(resolve({ url: "https://h" }).connect.port).toBe(443);
  });

  it("silently drops the headers the official client overrides", () => {
    const c = resolve({
      http_headers: { Authorization: "x", connection: "close", "USER-AGENT": "u", "X-A": "1" },
    });
    expect(c.connect.httpHeaders).toEqual({ "X-A": "1" });
  });

  it("warns about a long request_timeout without progress headers", () => {
    const w: string[] = [];
    resolve({ request_timeout: 120_000 }, w);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/^request_timeout is set to 120000ms, but send_progress_in_http_headers/);
    const w2: string[] = [];
    resolve({ request_timeout: 120_000, log: { level: ClickHouseLogLevel.ERROR } }, w2);
    expect(w2).toEqual([]);
  });

  it("supports the deprecated host and additional_headers aliases with a warning", () => {
    const w: string[] = [];
    const c = resolve(
      { host: "http://h2:1", url: "http://h1:2", additional_headers: { "X-B": "2" } },
      w,
    );
    expect(c.connect.host).toBe("h2");
    expect(c.connect.httpHeaders).toEqual({ "X-B": "2" });
    expect(w).toEqual([
      '"additional_headers" is deprecated. Use "http_headers" instead.',
      '"host" is deprecated. Use "url" instead.',
    ]);
  });
});

describe("resolveConfig URL parameters", () => {
  it("reads credentials, database and every known parameter", () => {
    const c = resolve({
      url:
        `http://al%40ice:${PW}@h:8124/db2?clickhouse_setting_max_threads=4&ch_readonly=1` +
        "&http_header_X-Trace=t1&application=app&pathname=/p&session_id=s2&request_timeout=7000" +
        "&max_open_connections=2&compression_request=1&compression_response=true" +
        "&log_level=ERROR&keep_alive_enabled=false&keep_alive_idle_socket_ttl=9",
    });
    expect(c.connect).toMatchObject({
      host: "h",
      port: 8124,
      user: "al@ice",
      password: PW,
      database: "db2",
      application: "app",
      pathname: "/p",
      httpHeaders: { "X-Trace": "t1" },
      compression: "lz4",
      idleSocketTtlMs: 0, // keep_alive_enabled=false wins over the TTL
    });
    expect(c.settings).toEqual({ max_threads: "4", readonly: "1" });
    expect(c.requestTimeout).toBe(7000);
    expect(c.maxOpenConnections).toBe(2);
    expect(c.compression).toEqual({ request: true, response: true });
    expect(c.log.level).toBe(ClickHouseLogLevel.ERROR);
  });

  it("keep_alive_idle_socket_ttl sets the TTL", () => {
    expect(
      resolve({ url: "http://h?keep_alive_idle_socket_ttl=900" }).connect.idleSocketTtlMs,
    ).toBe(900);
  });

  it("throws the official messages for bad values", () => {
    expect(() => resolve({ url: "http://h?request_timeout=-1" })).toThrow(
      new Error('"request_timeout" value -1 is less than min allowed 0'),
    );
    expect(() => resolve({ url: "http://h?max_open_connections=0" })).toThrow(
      new Error('"max_open_connections" value 0 is less than min allowed 1'),
    );
    expect(() => resolve({ url: "http://h?request_timeout=abc" })).toThrow(
      new Error('"request_timeout" has invalid numeric value: abc'),
    );
    expect(() => resolve({ url: "http://h?compression_request=yes" })).toThrow(
      new Error(
        '"compression_request" has invalid boolean value: yes. Expected one of: 0, 1, true, false.',
      ),
    );
    expect(() => resolve({ url: "http://h?log_level=LOUD" })).toThrow(
      new Error(
        '"log_level" has invalid value: LOUD. Expected one of: TRACE, DEBUG, INFO, WARN, ERROR, OFF.',
      ),
    );
  });

  it("throws on unknown parameters, listing them all", () => {
    expect(() => resolve({ url: "http://h?foo=1&ch_x=1&bar=2&role=r" })).toThrow(
      new Error("Unknown URL parameters: foo, bar, role"),
    );
  });

  it("the URL wins over the object, with a warning per overridden key", () => {
    const w: string[] = [];
    const c = resolve(
      {
        url: "http://u2@h/db2?ch_max_threads=8&request_timeout=100",
        username: "u1",
        database: "db1",
        clickhouse_settings: { max_threads: 1, readonly: 1 },
        request_timeout: 50,
      },
      w,
    );
    expect(c.connect.user).toBe("u2");
    expect(c.connect.database).toBe("db2");
    expect(c.settings).toEqual({ max_threads: "8", readonly: 1 });
    expect(c.requestTimeout).toBe(100);
    expect(w).toEqual([
      '"username" is overridden by a URL parameter.',
      '"database" is overridden by a URL parameter.',
      '"clickhouse_settings.max_threads" is overridden by a URL parameter.',
      '"request_timeout" is overridden by a URL parameter.',
    ]);
  });

  it("the override warning is logged even at log level OFF, as the official client", () => {
    const w: string[] = [];
    resolve({ url: "http://h/db2", database: "db1", log: { level: ClickHouseLogLevel.OFF } }, w);
    expect(w).toEqual(['"database" is overridden by a URL parameter.']);
  });
});

describe("resolveConfig scheme and URL errors", () => {
  it("picks the backend by scheme", () => {
    expect(resolve({ url: "http://h" }).transport).toBe("http");
    expect(resolve({ url: "https://h" }).transport).toBe("http");
    const tcp = resolve({ url: `clickhouse://bob:${PW}@h2/db3?ch_max_threads=2` });
    expect(tcp.transport).toBe("tcp");
    expect(tcp.connect).toEqual({
      transport: "tcp",
      host: "h2",
      port: 9000,
      user: "bob",
      password: PW,
      database: "db3",
      compression: "none",
      socketTimeoutMs: 30_000,
    });
    expect(tcp.settings).toEqual({ max_threads: "2" });
    const tls = resolve({ url: "clickhouses://h:9441" });
    expect(tls.connect).toMatchObject({ transport: "tcp", tls: true, port: 9441 });
    expect(resolve({ url: "clickhouses://h" }).connect.port).toBe(9440);
    const http = resolve({ url: "clickhouse://h:8123", http_headers: { a: "b" } });
    expect(http.transport).toBe("http");
    expect(http.connect).toMatchObject({ transport: "http", port: 8123, httpHeaders: { a: "b" } });
    expect(http.connect.tls).toBeUndefined();
    const https = resolve({ url: "clickhouse://h:8443" });
    expect(https.connect).toMatchObject({ transport: "http", port: 8443, tls: true });
    const native = resolve({ url: "clickhouse://h:8443", transport: "tcp" });
    expect(native.connect).toMatchObject({ transport: "tcp", port: 8443 });
    expect(native.connect.tls).toBeUndefined();
    expect(resolve({ url: "clickhouse://h:18123", transport: "http" }).transport).toBe("http");
    expect(() => resolve({ url: "http://h", transport: "tcp" })).toThrow(RangeError);
  });

  it("accepts a URL object", () => {
    expect(resolve({ url: new URL("http://h:1") }).connect.port).toBe(1);
  });

  it("uses the official messages for malformed URLs and other schemes", () => {
    expect(() => resolve({ url: "not a url" })).toThrow(
      new Error(
        "ClickHouse URL is malformed. Expected format: http[s]://[username:password@]hostname:port[/database][?param1=value1&param2=value2]",
      ),
    );
    expect(() => resolve({ url: "ftp://h" })).toThrow(
      new Error(
        "ClickHouse URL protocol must be either http, https, clickhouse or clickhouses. Got: ftp:",
      ),
    );
  });

  it("never puts credentials in an error, its message or its cause", () => {
    const bad = [
      `http://u:${PW}@h:notaport`,
      `http://u:${PW}@h?unknown=1`,
      `http://u:${PW}@h?request_timeout=x`,
      `ftp://u:${PW}@h`,
      `http://u:${PW}@h?access_token=t`,
    ];
    for (const url of bad) {
      let err: unknown;
      try {
        resolve({ url });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      const seen = JSON.stringify(err, Object.getOwnPropertyNames(err));
      expect(seen).not.toContain(PW);
      expect(String((err as Error).cause ?? "")).not.toContain(PW);
      expect((err as Error).cause).toBeUndefined();
    }
  });
});

describe("Unsupported options throw TypeError", () => {
  const cases: [string, ClickHouseClientConfigOptions][] = [
    ["access_token", { access_token: "t" }],
    ["tls", { tls: {} }],
    ["tracer", { tracer: {} }],
    ["use_multipart_params", { use_multipart_params: true }],
    ["use_multipart_params_auto", { use_multipart_params_auto: true }],
    ["http_agent", { http_agent: {} }],
    ["connection", { connection: {} }],
    ["capture_enhanced_stack_trace", { capture_enhanced_stack_trace: true }],
    ["max_response_headers_size", { max_response_headers_size: 1 }],
    ["set_basic_auth_header", { set_basic_auth_header: false }],
    [
      "keep_alive.eagerly_destroy_stale_sockets",
      { keep_alive: { eagerly_destroy_stale_sockets: true } },
    ],
    ["compression.request: { codec }", { compression: { request: { codec: "gzip" } } }],
    ["compression.response: { codec }", { compression: { response: { codec: "br" } } }],
  ];
  for (const [option, config] of cases) {
    it(option, () => {
      expect(() => resolve(config)).toThrow(
        new TypeError(`${option} is not supported by chconn/compat`),
      );
      expect(() => resolve(config)).toThrow(TypeError);
    });
  }

  it("maps { codec: 'zstd' } to ZSTD framing", () => {
    const both = resolve({
      compression: { request: { codec: "zstd" }, response: { codec: "zstd" } },
    });
    expect(both.connect.compression).toBe("zstd");
    expect(both.compression).toEqual({ request: true, response: true });
    const response = resolve({ compression: { response: { codec: "zstd" } } });
    expect(response.connect.compression).toBe("zstd");
    expect(response.compression).toEqual({ request: false, response: true });
  });

  it("accepts the no-op defaults and undefined", () => {
    const noOps: ClickHouseClientConfigOptions[] = [
      { set_basic_auth_header: true },
      { capture_enhanced_stack_trace: false },
      { keep_alive: { eagerly_destroy_stale_sockets: false } },
      { use_multipart_params: false },
      { use_multipart_params_auto: false },
      {
        access_token: undefined,
        tls: undefined,
        tracer: undefined,
        use_multipart_params: undefined,
        use_multipart_params_auto: undefined,
        http_agent: undefined,
        connection: undefined,
        capture_enhanced_stack_trace: undefined,
        max_response_headers_size: undefined,
        set_basic_auth_header: undefined,
        keep_alive: { eagerly_destroy_stale_sockets: undefined },
      },
    ];
    for (const config of noOps) expect(() => resolve(config)).not.toThrow();
  });

  it("access_token from the URL", () => {
    expect(() => resolve({ url: "http://h?access_token=t" })).toThrow(
      new TypeError("access_token is not supported by chconn/compat"),
    );
  });
});

describe("createClient", () => {
  it("validates at creation, as the official client", () => {
    expect(() => createClient({ url: "http://h?nope=1" })).toThrow("Unknown URL parameters: nope");
    expect(() => createClient({ tls: {} })).toThrow(TypeError);
  });

  it("refuses a header that changes the request framing (stricter than the official client)", () => {
    expect(() => createClient({ http_headers: { "Content-Length": "1" } })).toThrow(RangeError);
  });

  it("creates a client without connecting", async () => {
    const c = createClient({ url: "http://127.0.0.1:1" });
    await c.close();
  });
});
