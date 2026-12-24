import { describe, expect, it } from "vitest";
import { ByteWriter } from "../../src/internal/bytes.js";
import { encodeClientInfo } from "../../src/protocol/client-info.js";
import { encodeParams, formatParam } from "../../src/protocol/params.js";
import { encodeSettings } from "../../src/protocol/settings.js";

const utf8 = new TextEncoder();
const str = (s: string): number[] => {
  const b = utf8.encode(s);
  return [b.length, ...b];
};

describe("encodeClientInfo", () => {
  const info = { osUser: "me", hostname: "box", clientName: "chconn-ts", quotaKey: "qk" };

  it("matches the notes 4.2 layout at revision 54464", () => {
    const w = new ByteWriter();
    encodeClientInfo(w, 54464, info);
    const expected = [
      1, // INITIAL_QUERY
      ...str(""), // initial user
      ...str(""), // initial query id
      ...str("[::ffff:127.0.0.1]:0"),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0, // initial_query_start_time_microseconds (>= 54449)
      1, // interface TCP
      ...str("me"),
      ...str("box"),
      ...str("chconn-ts"),
      0,
      1,
      0xc0,
      0xa9,
      0x03, // major, minor, revision 54464
      ...str("qk"), // quota key (>= 54060)
      0, // distributed_depth (>= 54448)
      0, // patch (>= 54401)
      0, // no OpenTelemetry (>= 54442)
      0,
      0,
      0, // parallel replicas (>= 54453)
    ];
    expect([...w.finish()]).toEqual(expected);
  });

  it("omits fields gated above the negotiated revision", () => {
    const w = new ByteWriter();
    encodeClientInfo(w, 54447, info);
    // 54447: no start time, no distributed depth, no parallel replicas; quota key, patch and
    // OpenTelemetry flag remain.
    expect([...w.finish()]).toEqual([
      1,
      ...str(""),
      ...str(""),
      ...str("[::ffff:127.0.0.1]:0"),
      1,
      ...str("me"),
      ...str("box"),
      ...str("chconn-ts"),
      0,
      1,
      0xc0,
      0xa9,
      0x03,
      ...str("qk"),
      0,
      0,
    ]);
  });
});

describe("encodeSettings", () => {
  it("writes name, flags IMPORTANT | CUSTOM and the value as a quoted string literal", () => {
    const w = new ByteWriter();
    encodeSettings(w, {
      max_threads: 4,
      async_insert: true,
      off: false,
      big: 2n ** 64n,
      d: "a'b\\c",
    });
    expect([...w.finish()]).toEqual([
      ...str("max_threads"),
      0x03,
      ...str("'4'"),
      ...str("async_insert"),
      0x03,
      ...str("'1'"),
      ...str("off"),
      0x03,
      ...str("'0'"),
      ...str("big"),
      0x03,
      ...str("'18446744073709551616'"),
      ...str("d"),
      0x03,
      ...str("'a\\'b\\\\c'"),
    ]);
  });

  it("escapes only \\ and ': newline, CR, tab, NUL and non-BMP text go verbatim", () => {
    const w = new ByteWriter();
    encodeSettings(w, { log_comment: "a\nb\r\tc\0d😀" });
    expect([...w.finish()]).toEqual([...str("log_comment"), 0x03, ...str("'a\nb\r\tc\0d😀'")]);
  });
});

describe("formatParam", () => {
  it("quotes and escapes strings", () => {
    expect(formatParam("O'Brien")).toBe("'O\\'Brien'");
    // TSV-escaped first (the server parses the unquoted content as a TSV field), then quoted.
    expect(formatParam("a\\b")).toBe("'a\\\\\\\\b'");
    expect(formatParam("a\nb\tc")).toBe("'a\\\\nb\\\\tc'");
    expect(formatParam("\\N")).toBe("'\\\\\\\\N'");
    expect(formatParam("\r\0\b\f")).toBe("'\\\\r\\\\0\\\\b\\\\f'");
    expect(formatParam("q' \\'")).toBe("'q\\' \\\\\\\\\\''");
  });

  it("formats numbers and bigints", () => {
    expect(formatParam(123)).toBe("'123'");
    expect(formatParam(1.5)).toBe("'1.5'");
    expect(formatParam(1e21)).toBe("'1000000000000000000000'");
    expect(formatParam(1e-7)).toBe("'0.0000001'");
    expect(formatParam(2n ** 64n - 1n)).toBe("'18446744073709551615'");
  });

  it("formats booleans and null", () => {
    expect(formatParam(true)).toBe("'true'");
    expect(formatParam(false)).toBe("'false'");
    // Quoted, escaped \N: the server reads a top-level value in TSV-escaped form (NULL is rejected).
    expect(formatParam(null)).toBe("'\\\\N'");
  });

  it("formats a Date as its epoch: whole seconds, or with exactly 3 fractional digits", () => {
    expect(formatParam(new Date(1704067200000))).toBe("'1704067200'");
    expect(formatParam(new Date(1704067200123))).toBe("'1704067200.123'");
    expect(formatParam(new Date(1704067200100))).toBe("'1704067200.100'");
    expect(formatParam(new Date(1704067200007))).toBe("'1704067200.007'");
    // The server reads 1 to 4 digits as a year, not an epoch: the seconds are zero-padded to 10.
    expect(formatParam(new Date(0))).toBe("'0000000000'");
    expect(formatParam(new Date(5250))).toBe("'0000000005.250'");
    expect(formatParam(new Date(Date.UTC(2299, 11, 31, 23, 59, 59)))).toBe("'10413791999.000'");
  });

  // Without it 25.8 and 26.3 read the epoch from 2300 on as ticks of a DateTime64, and every server
  // reads one past a DateTime as another time.
  it("formats whole seconds past the last DateTime with a fraction", () => {
    expect(formatParam(new Date(4294967295000))).toBe("'4294967295'");
    expect(formatParam(new Date(4294967296000))).toBe("'4294967296.000'");
    expect(formatParam([new Date(16725225600000)])).toBe("'[\\'16725225600.000\\']'");
  });

  it("formats a pre-1970 Date sign-magnitude, as the server reads it", () => {
    // ClickHouse 26.8 reads '-1.750' as -1.75 s (the sign covers the fraction), not as -1 s + 0.75 s.
    expect(formatParam(new Date(-1750))).toBe("'-0000000001.750'");
    expect(formatParam(new Date(-86400000))).toBe("'-0000086400'");
    expect(formatParam(new Date(Date.UTC(1900, 0, 1, 0, 0, 0, 1)))).toBe("'-2208988799.999'");
  });

  it("rejects a top-level Date within the second before 1970 (the server drops the sign of -0.xxx)", () => {
    expect(() => formatParam(new Date(-250))).toThrow(RangeError);
    expect(() => formatParam(new Date(-999))).toThrow(RangeError);
    // Inside an array a bare element keeps the sign (26.8; older servers refuse it as unparsable).
    expect(formatParam([new Date(-250)])).toBe("'[-0000000000.250]'");
  });

  it("formats Dates in arrays quoted (25.8 and 26.3 read a bare whole epoch in DateTime64 as ticks)", () => {
    expect(formatParam([new Date(1704067200000), new Date(5000), new Date(-1750)])).toBe(
      "'[\\'1704067200\\',\\'0000000005\\',\\'-0000000001.750\\']'",
    );
  });

  it("throws RangeError on an invalid Date", () => {
    expect(() => formatParam(new Date(Number.NaN))).toThrow(RangeError);
    expect(() => formatParam([new Date(Number.NaN)])).toThrow(RangeError);
  });

  it("formats arrays like chconn", () => {
    expect(formatParam([1, 2])).toBe("'[1,2]'");
    // Go: StringSliceParameter("p", []string{"a'b"}) -> inner `['a\'b']`, addSlashes of that
    // -> `[\'a\\\'b\']`, wrapped in quotes.
    expect(formatParam(["a'b"])).toBe("'[\\'a\\\\\\'b\\']'");
    expect(formatParam([])).toBe("'[]'");
    expect(formatParam([[1, 2], [3]])).toBe("'[[1,2],[3]]'");
  });

  it("throws RangeError on non-finite numbers", () => {
    expect(() => formatParam(Number.NaN)).toThrow(RangeError);
    expect(() => formatParam(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => formatParam([1, Number.NaN])).toThrow(RangeError);
  });
});

describe("encodeParams", () => {
  it("writes name, flags 0x02 and the formatted value without a terminator", () => {
    const w = new ByteWriter();
    encodeParams(w, { id: 7, name: "x'y" });
    expect([...w.finish()]).toEqual([
      ...str("id"),
      2,
      ...str("'7'"),
      ...str("name"),
      2,
      ...str("'x\\'y'"),
    ]);
  });
});
