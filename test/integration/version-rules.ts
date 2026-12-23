import { expect, inject } from "vitest";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { ConnectionError } from "../../src/errors.js";

// Version rules: server behaviours the integration suite depends on that differ across the CI
// matrix (ClickHouse 25.8, 26.3 and 26.8; probed on 25.8.33, 26.3.74 and 26.8.47). A test that
// depends on one checks it here by name and asserts the older server's behaviour instead, so no
// test is skipped. A cut-off is the
// first matrix version where the behaviour was seen, not the ClickHouse release that changed it
// (only TAGGED_HTTP_EXCEPTION's 25.11 is sourced), so a server between matrix versions may fail.

const { major, minor } = inject("chVersion");
const since = (ma: number, mi: number): boolean => major > ma || (major === ma && minor >= mi);

/**
 * An exception raised after an HTTP 200 comes tagged (`X-ClickHouse-Exception-Tag`, 25.11), so a
 * client splits it off the body. On 25.8 it is written in the output format, as a
 * `{"exception": …}` row in the JSON formats or `__exception__` and the text otherwise, and the
 * server drops the connection: chconn reports `ConnectionError` ECONNRESET there, and the official
 * client an `ECONNRESET` error or the exception row.
 */
export const TAGGED_HTTP_EXCEPTION = since(25, 11);

/**
 * Checks the error of a statement that fails with `throwIf` (395) while its HTTP body streams, and
 * says whether it is the ClickHouseError. Version rule TAGGED_HTTP_EXCEPTION: on 25.8 it is
 * ConnectionError ECONNRESET once the status was sent, or ClickHouseError when the server still
 * held the whole reply and answered 500 instead.
 */
export function expectMidBodyError(err: unknown): err is ClickHouseError {
  if (TAGGED_HTTP_EXCEPTION || err instanceof ClickHouseError) {
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(395);
    return true;
  }
  expect(err).toBeInstanceOf(ConnectionError);
  expect((err as ConnectionError).code).toBe("ECONNRESET");
  return false;
}

/**
 * `date_time_input_format` defaults to `best_effort` (26.8), which reads the ISO string chconn sends
 * for a Date in a JSONEachRow insert. 25.8 and 26.3 default to `basic`.
 */
export const BEST_EFFORT_DATE_INPUT = since(26, 8);

/**
 * A bare epoch within the second before 1970 (`-0000000000.250`) in an array parameter is read
 * with its sign (26.8). 25.8 and 26.3 refuse to parse it (quoted, every server drops the sign).
 */
export const BARE_SUBSECOND_EPOCH_IN_ARRAY = since(26, 8);

/** With two `database` URL parameters 26.8 uses the last one; 25.8 and 26.3 use the first. */
export const LAST_DATABASE_PARAMETER_WINS = since(26, 8);

/** A BFloat16 `-0` written to a MergeTree table reads back as `-0` (26.8); 25.8 and 26.3 store `+0`. */
export const BFLOAT16_NEGATIVE_ZERO_STORED = since(26, 8);

/**
 * A DateTime64 before 1900 prints as its value (26.8). 25.8 and 26.3 print its whole seconds
 * clamped to `1900-01-01 00:00:00` and keep the fraction; the Native value is the same.
 */
export const DATETIME64_BEFORE_1900_PRINTED = since(26, 8);

/**
 * Date32 and DateTime64 print as their value from the year 0000 to 9999 (26.8). 25.8 and 26.3 print
 * any Date32 outside 1900 to 2299 as `2299-12-31`, and a DateTime64 after 2299 within its last day;
 * the Native values are the same.
 */
export const DATES_OUTSIDE_1900_2299_PRINTED = since(26, 8);

/**
 * Pretty `JSON` prints an array of scalars on one line (26.3 and 26.8); 25.8 spreads every array
 * over lines, and writes a `JSON` column's keys as `"key" : value`. compat renders the 26.8 layout.
 */
export const PRETTY_JSON_INLINE_ARRAYS = since(26, 3);

/** The SQL parser reads the subnormal literal `5e-324` (26.3); 25.8 fails with SYNTAX_ERROR. */
export const SUBNORMAL_FLOAT_LITERAL = since(26, 3);
