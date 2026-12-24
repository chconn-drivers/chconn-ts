import type { ByteWriter } from "../internal/bytes.js";

/**
 * A query parameter value. A `Date` is an absolute instant, sent as its Unix epoch: bind it to a
 * `DateTime` (whole seconds in its range only) or `DateTime64` placeholder and the server gets that instant
 * whatever the session or column timezone. For a `Date` (calendar day) placeholder pass a
 * `'YYYY-MM-DD'` string instead. A top-level `Date` within the second before 1970
 * (-999 to -1 ms) throws RangeError: the server would read it with the wrong sign.
 */
export type ParamValue = string | number | bigint | boolean | Date | null | readonly ParamValue[];

const PARAM_FLAG_CUSTOM = 0x02;

const addSlashes = (s: string): string => s.replace(/[\\']/g, "\\$&");

const TSV_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  "\t": "\\t",
  "\n": "\\n",
  "\r": "\\r",
  "\0": "\\0",
  "\b": "\\b",
  "\f": "\\f",
};

/**
 * The server unquotes a top-level parameter, then parses the content as a TSV-escaped field, so a
 * string is TSV-escaped first (else `\n` would become a newline and `\N` a NULL).
 */
const tsvEscape = (s: string): string =>
  s.replace(/[\\\t\n\r\0\b\f]/g, (c) => TSV_ESCAPES[c] as string);

/** Decimal text without exponent, like Go's strconv.FormatFloat(v, 'f', -1, 64). */
function formatNumber(n: number): string {
  if (!Number.isFinite(n)) throw new RangeError(`cannot encode non-finite number: ${n}`);
  const s = String(n);
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int = "", frac = "", exp = "0"] = m;
  const digits = int + frac;
  const point = int.length + Number(exp);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return sign + digits + "0".repeat(point - digits.length);
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/**
 * The Date's epoch: seconds, plus `.sss` when the milliseconds are not 0 or it is past the last
 * `DateTime`, which then refuses it and would else read another time. 25.8 and 26.3 read whole
 * seconds from the year 2300 on as ticks of a `DateTime64`. The seconds are zero-padded to 10
 * digits (the server reads 1 to 4 digits as a year) and a negative instant is sign-magnitude
 * (`-1.750` is -1.75 s), as ClickHouse 26.8 reads them.
 */
function formatDate(d: Date): string {
  const ms = d.getTime();
  if (Number.isNaN(ms)) throw new RangeError("cannot encode invalid Date");
  const abs = Math.abs(ms);
  const sec = String(Math.trunc(abs / 1000)).padStart(10, "0");
  const whole = abs % 1000 === 0 && abs < 2 ** 32 * 1000;
  const frac = whole ? "" : `.${String(abs % 1000).padStart(3, "0")}`;
  return `${ms < 0 ? "-" : ""}${sec}${frac}`;
}

/** A top-level Date: the server reads `-0.250` as +0.250 s, so that second is refused. */
export function formatTopDate(d: Date): string {
  const ms = d.getTime();
  if (ms < 0 && ms > -1000) {
    throw new RangeError(
      `cannot bind ${d.toISOString()} as a parameter: ClickHouse drops the sign of an epoch between -1 and 0 seconds`,
    );
  }
  return formatDate(d);
}

/**
 * A Date inside an array literal: its epoch quoted, since 25.8 and 26.3 read a bare whole epoch in
 * a DateTime64 array as ticks and refuse a bare fraction. Within the second before 1970 it stays
 * bare: every server drops the sign of a quoted `-0.xxx`; 26.8 reads the bare one, older refuse it.
 */
function formatDateElement(d: Date): string {
  const ms = d.getTime();
  return ms < 0 && ms > -1000 ? formatDate(d) : `'${formatDate(d)}'`;
}

/** An element inside an array literal: strings and dates quoted, the rest bare. */
function formatElement(v: ParamValue): string {
  if (v === null) return "NULL";
  if (typeof v === "string") return `'${addSlashes(v)}'`;
  if (typeof v === "number") return formatNumber(v);
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v instanceof Date) return formatDateElement(v);
  return `[${v.map(formatElement).join(",")}]`;
}

/** Formats a value as the quoted ClickHouse literal chconn's NewParameters would send. */
export function formatParam(v: ParamValue): string {
  // The server parses a top-level value in escaped form, where NULL is \N (it rejects NULL).
  if (v === null) return "'\\\\N'";
  if (typeof v === "string") return `'${addSlashes(tsvEscape(v))}'`;
  if (typeof v === "number") return `'${formatNumber(v)}'`;
  if (typeof v === "bigint") return `'${v}'`;
  if (typeof v === "boolean") return v ? "'true'" : "'false'";
  if (v instanceof Date) return `'${formatTopDate(v)}'`;
  return `'${addSlashes(formatElement(v))}'`;
}

/**
 * Formats a value as the text of an HTTP `param_<name>` URL parameter. The server parses it in
 * TSV-escaped form with no quoting layer, so this is what formatParam puts inside its quotes:
 * strings TSV-escaped, null as `\N`, and arrays as literals (ClickHouse 26.8 probes).
 */
export function formatParamHttp(v: ParamValue): string {
  if (v === null) return "\\N";
  if (typeof v === "string") return tsvEscape(v);
  if (v instanceof Date) return formatTopDate(v);
  return formatElement(v);
}

/** Writes (name, flags 0x02, formatted value) per parameter; the caller writes the terminator. */
export function encodeParams(w: ByteWriter, p: Readonly<Record<string, ParamValue>>): void {
  for (const [name, value] of Object.entries(p)) {
    w.string(name);
    w.u8(PARAM_FLAG_CUSTOM);
    w.string(formatParam(value));
  }
}

/**
 * Writes parameters given as the text of an HTTP `param_<name>` URL parameter: the server reads a
 * native parameter as a quoted string whose content it then parses as that text.
 */
export function encodeParamTexts(w: ByteWriter, p: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(p)) {
    w.string(name);
    w.u8(PARAM_FLAG_CUSTOM);
    w.string(`'${addSlashes(text)}'`);
  }
}
