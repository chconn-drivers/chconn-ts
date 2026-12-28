import { describe, expect, it } from "vitest";
import {
  type ConnectOptions,
  parseConnectionUrl,
  redact,
  resolveOptions,
} from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import { createPool } from "../../src/client/pool.js";

describe("parseConnectionUrl", () => {
  it("parses every part of a clickhouse:// URL", () => {
    expect(
      parseConnectionUrl(
        "clickhouse://alice:pw@db.example:9001/analytics?compression=lz4&connect_timeout_ms=2500",
      ),
    ).toEqual({
      host: "db.example",
      port: 9001,
      user: "alice",
      password: "pw",
      database: "analytics",
      compression: "lz4",
      connectTimeoutMs: 2500,
      transport: "tcp",
    });
  });

  it("defaults the port to 9000 for clickhouse:// and leaves the rest unset", () => {
    expect(parseConnectionUrl("clickhouse://localhost")).toEqual({
      host: "localhost",
      port: 9000,
      transport: "tcp",
    });
  });

  it("sets tls and defaults the port to 9440 for clickhouses://", () => {
    expect(parseConnectionUrl("clickhouses://h/db")).toEqual({
      host: "h",
      port: 9440,
      tls: true,
      database: "db",
      transport: "tcp",
    });
    expect(parseConnectionUrl("clickhouses://h:9999").port).toBe(9999);
  });

  it("selects HTTP for http:// and https://, with default ports 8123 and 8443", () => {
    expect(parseConnectionUrl("http://u:pw@h/db?compression=lz4&max_threads=2")).toEqual({
      host: "h",
      port: 8123,
      user: "u",
      password: "pw",
      database: "db",
      compression: "lz4",
      settings: { max_threads: "2" },
      transport: "http",
    });
    expect(parseConnectionUrl("https://h")).toEqual({
      host: "h",
      port: 8443,
      tls: true,
      transport: "http",
    });
    expect(parseConnectionUrl("http://h:18123").port).toBe(18123);
    expect(parseConnectionUrl("https://[::1]:9").host).toBe("::1");
  });

  it("strips the brackets of an IPv6 host", () => {
    expect(parseConnectionUrl("clickhouse://[::1]:9000").host).toBe("::1");
  });

  it("URL-decodes the user and password", () => {
    const o = parseConnectionUrl("clickhouse://us%40er:p%40ss%3Aw%2Frd%20x@h");
    expect(o.user).toBe("us@er");
    expect(o.password).toBe("p@ss:w/rd x");
  });

  it("maps the option keys and sends every other key as a setting", () => {
    expect(
      parseConnectionUrl(
        "clickhouse://h?cancel_timeout_ms=7&quota_key=q&client_name=app&max_threads=4&readonly=1",
      ),
    ).toEqual({
      host: "h",
      port: 9000,
      cancelTimeoutMs: 7,
      quotaKey: "q",
      clientName: "app",
      settings: { max_threads: "4", readonly: "1" },
      transport: "tcp",
    });
  });

  it("accepts compression=zstd", () => {
    expect(parseConnectionUrl("clickhouse://h?compression=zstd").compression).toBe("zstd");
    expect(resolveOptions({ compression: "zstd" }).compression).toBe("zstd");
  });

  it("selects HTTP for clickhouse:// on port 8123 and HTTPS on 8443", () => {
    const of = (url: string) => {
      const { transport, port, tls } = parseConnectionUrl(url);
      return { transport, port, tls: tls ?? false };
    };
    const http = { transport: "http", port: 8123, tls: false };
    const https = { transport: "http", port: 8443, tls: true };
    expect(of("clickhouse://h:8123/db")).toEqual(http);
    expect(of("clickhouse://h:8443")).toEqual(https);
    expect(of("clickhouses://h:8443")).toEqual(https);
    expect(of("clickhouses://h:8123")).toEqual({ ...http, tls: true });
    expect(of("http://h:8443")).toEqual({ ...http, port: 8443 });
    expect(of("clickhouse://h:9000")).toEqual({ transport: "tcp", port: 9000, tls: false });
    expect(of("clickhouse://h")).toEqual({ transport: "tcp", port: 9000, tls: false });
    expect(of("clickhouses://h")).toEqual({ transport: "tcp", port: 9440, tls: true });
  });

  it("selects HTTP for port 8123 or 8443 in options that name no transport", () => {
    const of = (o: ConnectOptions) => {
      const { transport, tls } = resolveOptions(o);
      return [transport, tls];
    };
    expect(of({ port: 8123 })).toEqual(["http", false]);
    expect(of({ port: 8443 })).toEqual(["http", true]);
    expect(of({ port: 8443, tls: false })).toEqual(["http", false]);
    expect(of({ port: 8443, transport: "tcp" })).toEqual(["tcp", false]);
    expect(of({ port: 8443, transport: "http" })).toEqual(["http", false]);
    expect(of({ port: 9000 })).toEqual(["tcp", false]);
  });

  it("throws RangeError on another scheme or a bad option value", () => {
    expect(() => parseConnectionUrl("ftp://h:9000")).toThrow(RangeError);
    expect(() => parseConnectionUrl("not a url")).toThrow(RangeError);
    expect(() => parseConnectionUrl("clickhouse://h?compression=gzip")).toThrow(RangeError);
    expect(() => parseConnectionUrl("clickhouse://h?connect_timeout_ms=abc")).toThrow(RangeError);
  });

  it("refuses user and password as query keys, for both transports", () => {
    for (const scheme of ["clickhouse", "http"]) {
      for (const key of ["user", "password"]) {
        const e = (() => {
          try {
            parseConnectionUrl(`${scheme}://h/?${key}=hunter2`);
          } catch (x) {
            return x;
          }
        })();
        expect(e).toBeInstanceOf(RangeError);
        expect(String(e)).not.toContain("hunter2");
      }
    }
  });

  it("never puts the password in an error message", () => {
    try {
      parseConnectionUrl("clickhouse://u:hunter2@h?compression=gzip");
      expect.unreachable();
    } catch (e) {
      expect(String(e)).not.toContain("hunter2");
    }
  });
});

describe("resolveOptions", () => {
  it("fills the defaults", () => {
    expect(resolveOptions({})).toEqual({
      host: "localhost",
      port: 9000,
      database: "default",
      user: "default",
      password: "",
      tls: false,
      compression: "none",
      connectTimeoutMs: 10000,
      cancelTimeoutMs: 5000,
      quotaKey: "",
      clientName: "chconn-ts",
      settings: {},
      maxPendingBytes: 256 * 1024 * 1024,
      transport: "tcp",
      pathname: "/",
      httpHeaders: {},
      idleSocketTtlMs: 25_000,
      application: "",
      roles: [],
    });
  });

  it("defaults the HTTP port to 8123, or 8443 with tls, and checks the transport", () => {
    expect(resolveOptions({ transport: "http" }).port).toBe(8123);
    expect(resolveOptions({ transport: "http", tls: true }).port).toBe(8443);
    expect(resolveOptions({ transport: "http", port: 1 }).port).toBe(1);
    expect(() => resolveOptions({ transport: "udp" as "tcp" })).toThrow(RangeError);
  });

  it("defaults the port to 9440 with tls", () => {
    expect(resolveOptions({ tls: true }).port).toBe(9440);
    expect(resolveOptions({ tls: { servername: "h" } }).port).toBe(9440);
  });

  it("accepts timeouts of 1 to 2^31-1 ms, or Infinity", () => {
    for (const ms of [1, 1.5, 2 ** 31 - 1, Number.POSITIVE_INFINITY]) {
      const r = resolveOptions({ connectTimeoutMs: ms, cancelTimeoutMs: ms });
      expect(r.connectTimeoutMs).toBe(ms);
      expect(r.cancelTimeoutMs).toBe(ms);
    }
  });

  it("rejects other timeouts with RangeError", () => {
    for (const ms of [0, -1, 0.5, 2 ** 31, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(() => resolveOptions({ connectTimeoutMs: ms })).toThrow(RangeError);
      expect(() => resolveOptions({ cancelTimeoutMs: ms })).toThrow(RangeError);
    }
    expect(() =>
      resolveOptions(parseConnectionUrl("clickhouse://h/?connect_timeout_ms=0")),
    ).toThrow("connectTimeoutMs must be 1 to 2^31-1 or Infinity, got 0");
  });

  it("validates the timeouts at connect() and createPool(), before any I/O", async () => {
    // Port 1 on localhost: a connect attempt would fail with ConnectionError, not RangeError.
    await expect(connect({ host: "127.0.0.1", port: 1, connectTimeoutMs: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(connect({ host: "127.0.0.1", port: 1, cancelTimeoutMs: -5 })).rejects.toThrow(
      RangeError,
    );
    expect(() => createPool({ cancelTimeoutMs: 0 })).toThrow(RangeError);
    expect(() => createPool("clickhouse://127.0.0.1:1/?cancel_timeout_ms=0")).toThrow(RangeError);
  });

  describe("HTTP credentials", () => {
    const SECRET = "SECRET-pw-7f3a";
    /** The RangeError thrown by `f`; neither its message nor its stack holds the secret. */
    const rangeError = (f: () => unknown): RangeError => {
      let err: unknown;
      try {
        f();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RangeError);
      const e = err as RangeError;
      expect(e.message).not.toContain(SECRET);
      expect(String(e.stack)).not.toContain(SECRET);
      return e;
    };

    it("refuses control characters in user, password and quota key, never echoing the value", () => {
      for (const c of ["\r", "\n", "\r\n", "\0", "\t", "\x01", "\x7f"]) {
        for (const field of ["user", "password", "quotaKey"] as const) {
          const e = rangeError(() =>
            resolveOptions({ transport: "http", [field]: `${SECRET}${c}x` }),
          );
          expect(e.message).toBe(`${field} contains characters an HTTP header cannot carry`);
        }
      }
    });

    it("refuses a quota key beyond Latin-1 or with surrounding whitespace", () => {
      for (const q of ["qф", " q"]) {
        const e = rangeError(() => resolveOptions({ transport: "http", quotaKey: q }));
        expect(e.message).toBe("quotaKey contains characters an HTTP header cannot carry");
      }
    });

    it("refuses Basic-only credentials when the user name has a colon", () => {
      expect(
        rangeError(() => resolveOptions({ transport: "http", user: "a:b", password: `${SECRET}ф` }))
          .message,
      ).toBe("password contains characters an HTTP header cannot carry");
      expect(rangeError(() => resolveOptions({ transport: "http", user: "a:ф" })).message).toBe(
        "user contains characters an HTTP header cannot carry",
      );
    });

    it("accepts credentials that Basic auth or the headers carry, and leaves TCP alone", () => {
      for (const password of [`${SECRET}ф`, " pw ", "péw"]) {
        expect(resolveOptions({ transport: "http", password }).password).toBe(password);
      }
      expect(resolveOptions({ transport: "http", user: "a:b", password: "péw" }).user).toBe("a:b");
      expect(resolveOptions({ password: `${SECRET}\r\n`, quotaKey: "qф" }).password).toBe(
        `${SECRET}\r\n`,
      );
    });

    it("checks them at connect() and createPool(), before any I/O", async () => {
      const bad = {
        transport: "http",
        host: "127.0.0.1",
        port: 1,
        password: `${SECRET}\n`,
      } as const;
      const e = await connect(bad).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RangeError);
      expect(String((e as Error).stack)).not.toContain(SECRET);
      expect(() => createPool(bad)).toThrow(RangeError);
    });
  });

  it("refuses settings the HTTP interface reads as its own parameters (not session_id)", () => {
    const reserved = [
      "user",
      "password",
      "query",
      "database",
      "query_id",
      "compress",
      "decompress",
      "default_format",
      "client_protocol_version",
      "param_x",
    ];
    for (const name of reserved) {
      expect(() => resolveOptions({ transport: "http", settings: { [name]: "1" } })).toThrow(
        RangeError,
      );
      expect(() => resolveOptions(parseConnectionUrl(`http://h/?${name}=1`))).toThrow(RangeError);
      if (name !== "user" && name !== "password") {
        expect(resolveOptions({ settings: { [name]: "1" } }).settings[name]).toBe("1"); // TCP
      }
    }
    expect(resolveOptions({ transport: "http", settings: { session_id: "s" } }).settings).toEqual({
      session_id: "s",
    });
  });

  it("keeps given values", () => {
    const r = resolveOptions(parseConnectionUrl("clickhouse://u:p@h:1/d?compression=lz4&x=1"));
    expect(r).toMatchObject({
      host: "h",
      port: 1,
      user: "u",
      password: "p",
      database: "d",
      compression: "lz4",
      settings: { x: "1" },
    });
  });
});

describe("redact", () => {
  it("hides the password", () => {
    const s = redact({ host: "h", port: 9000, user: "u", password: "hunter2", database: "d" });
    expect(s).not.toContain("hunter2");
    expect(s).toBe("clickhouse://u:***@h:9000/d");
  });

  it("formats defaults, tls and IPv6 hosts", () => {
    expect(redact({})).toBe("clickhouse://default:***@localhost:9000/default");
    expect(redact({ host: "::1", tls: { passphrase: "secret" } })).toBe(
      "clickhouses://default:***@[::1]:9440/default",
    );
  });

  it("uses the http and https schemes for the HTTP transport", () => {
    expect(redact({ transport: "http", password: "hunter2" })).toBe(
      "http://default:***@localhost:8123/default",
    );
    expect(redact({ transport: "http", tls: true })).toBe(
      "https://default:***@localhost:8443/default",
    );
  });
});
