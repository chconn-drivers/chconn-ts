import { FrameDecoder } from "../compress/frame.js";
import { ClickHouseError } from "../errors/clickhouse-error.js";
import { DecodeError, ProtocolError } from "../errors.js";

const CODE_HEADER = "X-ClickHouse-Exception-Code";
const TAG_HEADER = "X-ClickHouse-Exception-Tag";
const UNKNOWN_EXCEPTION = 1002;
/** Body text kept in the message of an error that is not ClickHouse's (a proxy's page). */
const MAX_FOREIGN_TEXT = 4096;

/** `Code: 60. DB::Exception: ` */
const HEAD = /^Code: (\d+)\. ([A-Za-z_][\w:]*): /;
/** `. (UNKNOWN_TABLE) (version 26.8.47.5 (official build))`, which the TCP message lacks. */
const TAIL = /\.? \([A-Z0-9_]+\)(?: \(version [^\n]*\))?\s*$/;

const utf8 = new TextDecoder();
const ascii = new TextEncoder();

/**
 * @internal Turns a ClickHouse HTTP error body (`Code: N. DB::Exception: … (NAME) (version …)`)
 * into the ClickHouseError TCP would give: same code and message, with no stack trace (HTTP sends
 * none). A body that is not a ClickHouse error (a proxy's page) keeps the header's code, or
 * UNKNOWN_EXCEPTION, with `HTTP <status>: <body>` as the message (body cut at 4096 characters). Only server text is used, so no
 * credential can appear in it.
 */
export function parseHttpError(
  status: number,
  headers: Headers,
  bodyText: string,
): ClickHouseError {
  const e = fromBody(status, headers, bodyText);
  serverTexts.set(e, bodyText);
  return e;
}

/** @internal Whether a response has a header of ClickHouse; one that a proxy gave has none. */
export function isFromClickHouse(headers: Headers): boolean {
  for (const name of headers.keys()) if (name.startsWith("x-clickhouse-")) return true;
  return false;
}

/** @internal The error for a 200 response that is not ClickHouse's. */
export function foreignResponse(body: Uint8Array = new Uint8Array()): ProtocolError {
  const text = foreignText(body);
  return new ProtocolError(
    `the response is not from ClickHouse: HTTP 200${text === "" ? "" : `: ${text}`}`,
  );
}

/** @internal The start of a body that is not ClickHouse's, for an error message. */
export function foreignText(body: Uint8Array): string {
  const text = utf8.decode(body).trim();
  return text.length > MAX_FOREIGN_TEXT ? `${text.slice(0, MAX_FOREIGN_TEXT)}…` : text;
}

/** The body text each HTTP ClickHouseError was parsed from. */
const serverTexts = new WeakMap<ClickHouseError, string>();

/**
 * @internal The server text `e` was parsed from (an HTTP error body or stream trailer), for the
 * compat layer to parse as the official client does; undefined for an error that came over TCP.
 */
export function serverTextOf(e: ClickHouseError): string | undefined {
  return serverTexts.get(e);
}

function fromBody(status: number, headers: Headers, bodyText: string): ClickHouseError {
  const m = HEAD.exec(bodyText);
  if (m) {
    return new ClickHouseError({
      code: Number(m[1]),
      serverName: m[2] as string,
      message: bodyText.slice(m[0].length).replace(TAIL, "").trim(),
      stackTrace: "",
    });
  }
  const header = headers.get(CODE_HEADER) ?? "";
  const trimmed = bodyText.trim();
  const text =
    trimmed.length > MAX_FOREIGN_TEXT ? `${trimmed.slice(0, MAX_FOREIGN_TEXT)}…` : trimmed;
  return new ClickHouseError({
    code: /^\d+$/.test(header) ? Number(header) : UNKNOWN_EXCEPTION,
    serverName: "",
    message: text === "" ? `HTTP ${status}` : `HTTP ${status}: ${text}`,
    stackTrace: "",
  });
}

/**
 * @internal The text of an error response body. With `compress=1` the server frames the body of
 * an exception raised while the query runs, and the message is the last frame (any frames before
 * it are buffered result data); errors raised before that (unknown database or setting) come
 * unframed, so a body that is not valid frames is read as plain text.
 */
export function errorBodyText(body: Uint8Array, compressed: boolean): string {
  if (compressed) {
    try {
      const dec = new FrameDecoder();
      const frames = dec.push(body);
      dec.end();
      const last = frames.at(-1);
      if (last !== undefined) return utf8.decode(last);
    } catch (e) {
      if (!(e instanceof DecodeError)) throw e;
    }
  }
  return utf8.decode(body);
}

/** @internal A response body with any trailing server exception split off. */
export interface SplitBody {
  /** The data, decompressed when `compressed`, without the exception trailer. */
  readonly chunks: AsyncIterable<Uint8Array>;
  /** The exception the body ended with; set once `chunks` has finished. */
  readonly error: ClickHouseError | undefined;
}

/**
 * @internal Splits off the exception ClickHouse 26.8 appends to a body after status 200 has been
 * sent. Every response carries a random `X-ClickHouse-Exception-Tag`, and the exception comes as
 * `\r\n__exception__\r\n<tag>\r\n<message><length> <tag>\r\n__exception__\r\n` at the end of the
 * (decompressed) data, after which the server drops the connection without ending the body.
 *
 * Detection keys on the opening marker with the exact tag, so data containing the marker text
 * with any other tag passes through; data would have to contain this response's 16 random
 * letters to be mistaken for a trailer. Only a tail of a chunk that could begin the marker is
 * held back until the next chunk. Without the tag header the body passes through unchanged.
 *
 * Reading stops at the end of the trailer, before the dropped connection surfaces. If the source
 * ends or fails inside the trailer, the exception is built from what arrived; a source failure
 * before any trailer is rethrown. A compressed body cut inside a frame throws DecodeError.
 */
export function splitStreamException(
  headers: Headers,
  source: AsyncIterable<Uint8Array>,
  compressed: boolean,
): SplitBody {
  let error: ClickHouseError | undefined;
  const tag = headers.get(TAG_HEADER);
  const open = tag === null ? undefined : ascii.encode(`\r\n__exception__\r\n${tag}\r\n`);
  const close = tag === null ? undefined : ascii.encode(` ${tag}\r\n__exception__\r\n`);

  async function* run(): AsyncGenerator<Uint8Array, void> {
    const frames = compressed ? new FrameDecoder() : undefined;
    const it = source[Symbol.asyncIterator]();
    /** A tail of the data that may be the start of the opening marker. */
    let held = new Uint8Array(0);
    /** Everything after the opening marker, once it has been seen. */
    let trailer: Uint8Array | undefined;
    try {
      for (;;) {
        let r: IteratorResult<Uint8Array>;
        try {
          r = await it.next();
        } catch (e) {
          if (trailer === undefined) throw e;
          break;
        }
        if (r.done) {
          frames?.end();
          break;
        }
        for (const part of frames ? frames.push(r.value) : [r.value]) {
          if (trailer !== undefined) {
            trailer = join(trailer, part);
          } else if (open === undefined) {
            if (part.length > 0) yield part;
            continue;
          } else {
            const buf = held.length > 0 ? join(held, part) : part;
            const at = indexOf(buf, open);
            if (at < 0) {
              const keep = markerPrefixAtEnd(buf, open);
              if (buf.length > keep) yield buf.subarray(0, buf.length - keep);
              held = buf.slice(buf.length - keep);
              continue;
            }
            if (at > 0) yield buf.subarray(0, at);
            held = new Uint8Array(0);
            trailer = buf.slice(at + open.length);
          }
          if (close !== undefined && endsWith(trailer, close)) {
            error = trailerError(
              headers,
              trailer.subarray(0, trailer.length - close.length),
              close,
              true,
            );
            return;
          }
        }
      }
      if (trailer !== undefined) {
        error = trailerError(headers, trailer, close as Uint8Array, false);
      } else if (held.length > 0) yield held;
    } finally {
      Promise.resolve(it.return?.()).catch(() => {});
    }
  }

  return {
    chunks: run(),
    get error() {
      return error;
    },
  };
}

/**
 * The exception in a trailer: `<message><length>` when complete, else a prefix of
 * `<message><length><close>`. `<length>` counts the message's UTF-8 bytes, so the split is made on
 * bytes before decoding.
 */
function trailerError(
  headers: Headers,
  bytes: Uint8Array,
  close: Uint8Array,
  complete: boolean,
): ClickHouseError {
  return parseHttpError(
    200,
    headers,
    utf8.decode(bytes.subarray(0, messageEnd(bytes, close, complete))),
  );
}

/** Byte length of the message in a trailer (all of it when no length can be located). */
function messageEnd(b: Uint8Array, close: Uint8Array, complete: boolean): number {
  const low = Math.max(0, b.length - (complete ? 10 : 10 + close.length));
  for (let len = b.length - 1; len >= low; len--) {
    const want = String(len);
    let d = 0;
    while (len + d < b.length && d < want.length && b[len + d] === want.charCodeAt(d)) d++;
    const rest = b.subarray(len + d);
    if (complete) {
      if (d === want.length && rest.length === 0) return len;
      continue;
    }
    // Cut short: the message ends with its newline, then a prefix of `<length><close>`.
    if (d === 0 || b[len - 1] !== 0x0a) continue;
    if (rest.length === 0 || (d === want.length && startsWith(close, rest))) return len;
  }
  return b.length;
}

function startsWith(hay: Uint8Array, prefix: Uint8Array): boolean {
  if (prefix.length > hay.length) return false;
  for (let j = 0; j < prefix.length; j++) if (hay[j] !== prefix[j]) return false;
  return true;
}

function join(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function indexOf(hay: Uint8Array, needle: Uint8Array): number {
  const first = needle[0] as number;
  for (let i = hay.indexOf(first); i >= 0 && i <= hay.length - needle.length; ) {
    let j = 1;
    while (j < needle.length && hay[i + j] === needle[j]) j++;
    if (j === needle.length) return i;
    i = hay.indexOf(first, i + 1);
  }
  return -1;
}

function endsWith(hay: Uint8Array, needle: Uint8Array): boolean {
  if (hay.length < needle.length) return false;
  const off = hay.length - needle.length;
  for (let j = 0; j < needle.length; j++) if (hay[off + j] !== needle[j]) return false;
  return true;
}

/** Length of the longest proper prefix of `needle` that `buf` ends with. */
function markerPrefixAtEnd(buf: Uint8Array, needle: Uint8Array): number {
  for (let k = Math.min(needle.length - 1, buf.length); k > 0; k--) {
    let j = 0;
    while (j < k && buf[buf.length - k + j] === needle[j]) j++;
    if (j === k) return k;
  }
  return 0;
}
