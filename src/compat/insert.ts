/// <reference types="node" />
import type { Readable } from "node:stream";
import { JSON_CHUNK_SIZE } from "../client/json-rows.js";
import { isJsonFormat, SupportedRawFormats } from "./formats.js";
import type { ResponseHeaders } from "./result-set.js";

/** An array with at least one element. */
export type NonEmptyArray<T> = [T, ...T[]];

/** The `JSON` formats' document as insert input. */
export interface InputJSON<T = unknown> {
  meta: { name: string; type: string }[];
  data: T[];
}

/** `JSONObjectEachRow` insert input: rows keyed by name. */
export type InputJSONObjectEachRow<T = unknown> = Record<string, T>;

/** What `insert()` takes as `values`. */
export type InsertValues<Stream, T = unknown> =
  | ReadonlyArray<T>
  | Stream
  | InputJSON<T>
  | InputJSONObjectEachRow<T>;

/** Columns to leave out: `(* EXCEPT (...))`. */
export interface InsertColumnsExcept {
  except: NonEmptyArray<string>;
}

/** The parsed `X-ClickHouse-Summary` header: every value a string. */
export interface ClickHouseSummary {
  read_rows: string;
  read_bytes: string;
  written_rows: string;
  written_bytes: string;
  total_rows_to_read: string;
  result_rows: string;
  result_bytes: string;
  elapsed_ns: string;
  /** Peak memory usage of the query, in bytes. */
  memory_usage?: string;
  real_time_microseconds?: string;
}

/** A result that may carry the summary. */
export interface WithClickHouseSummary {
  summary?: ClickHouseSummary;
}

/** What `insert()` resolves with. */
export interface InsertResult {
  /** False when `values` was an empty array: no request was sent. */
  executed: boolean;
  /** Empty when not executed; else `query_id`, or the random UUID sent. */
  query_id: string;
  summary?: ClickHouseSummary | undefined;
  response_headers: ResponseHeaders;
  http_status_code?: number | undefined;
}

/** True for what @clickhouse/client takes as a stream: an object with `pipe` and `on`. */
export function isStream(v: unknown): v is Readable {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { pipe?: unknown }).pipe === "function" &&
    typeof (v as { on?: unknown }).on === "function"
  );
}

/** The INSERT statement, as @clickhouse/client builds it (identifiers are not quoted). */
export function insertQuery(
  params: { table: string; columns?: NonEmptyArray<string> | InsertColumnsExcept | undefined },
  format: string,
): string {
  const columns = params.columns as unknown;
  let part = "";
  if (columns !== undefined) {
    if (Array.isArray(columns) && columns.length > 0) {
      part = ` (${columns.join(", ")})`;
    } else if (
      typeof columns === "object" &&
      columns !== null &&
      Object.hasOwn(columns, "except") &&
      (columns as InsertColumnsExcept).except.length > 0
    ) {
      part = ` (* EXCEPT (${(columns as InsertColumnsExcept).except.join(", ")}))`;
    }
  }
  return `INSERT INTO ${params.table.trim()}${part} FORMAT ${format}`;
}

/** Throws as @clickhouse/client's `validateInsertValues`. */
export function validateInsertValues(values: unknown, format: string): void {
  if (!Array.isArray(values) && !isStream(values) && typeof values !== "object") {
    throw new Error(
      `Insert expected "values" to be an array, a stream of values or a JSON object, got: ${typeof values}`,
    );
  }
  if (isStream(values)) {
    if ((SupportedRawFormats as readonly string[]).includes(format)) {
      if (values.readableObjectMode) {
        throw new Error(`Insert for ${format} expected Readable Stream with disabled object mode.`);
      }
    } else if (!values.readableObjectMode) {
      throw new Error(`Insert for ${format} expected Readable Stream with enabled object mode.`);
    }
  }
}

function encodeJSON(value: unknown, format: string, stringify: (v: unknown) => string): string {
  if (isJsonFormat(format)) return `${stringify(value)}\n`;
  throw new Error(`The client does not support JSON encoding in [${format}] format.`);
}

const utf8 = new TextEncoder();

/**
 * The request body for validated `values`, as @clickhouse/client encodes it: each array element,
 * or the object, as `stringify(v) + '\n'` (encoded now, so an error throws before any request);
 * an objectMode stream's objects the same way, read only as the body is sent; a byte stream as
 * it is. An array's or object's text is sent as string chunks (Node writes them as UTF-8), or
 * with `asBytes` (for LZ4 frames) as UTF-8 in chunks of up to 64 KiB; an objectMode stream's
 * lines are sent in UTF-8 chunks of about 64 KiB.
 */
export function encodeInsertValues(
  values: unknown,
  format: string,
  stringify: (v: unknown) => string,
  asBytes: boolean,
): AsyncIterable<Uint8Array | string> {
  if (isStream(values)) {
    const source = values as Readable & AsyncIterable<unknown>;
    return values.readableObjectMode
      ? chunked(source, (v) => encodeJSON(v, format, stringify))
      : bytes(source);
  }
  const text = insertValuesText(values, format, stringify);
  return asBytes ? slices(text) : strings(text);
}

/**
 * In-memory `values` (an array or an object) as `encodeInsertValues` sends them, as text in chunks
 * of whole lines, about 64 Ki characters each. Text, not bytes: holding the bytes of a large
 * insert makes V8 collect garbage over and over while the rows are alive.
 */
export function insertValuesText(
  values: unknown,
  format: string,
  stringify: (v: unknown) => string,
): string[] {
  if (!Array.isArray(values)) return [encodeJSON(values, format, stringify)];
  const chunks: string[] = [];
  let lines: string[] = [];
  let length = 0;
  for (const v of values) {
    const line = encodeJSON(v, format, stringify);
    lines.push(line);
    length += line.length;
    if (length >= JSON_CHUNK_SIZE) {
      chunks.push(lines.join(""));
      lines = [];
      length = 0;
    }
  }
  if (length > 0) chunks.push(lines.join(""));
  return chunks;
}

async function* strings(text: string[]): AsyncGenerator<string> {
  yield* text;
}

async function* slices(text: string[]): AsyncGenerator<Uint8Array> {
  for (const s of text) {
    const data = utf8.encode(s);
    for (let i = 0; i < data.length; i += JSON_CHUNK_SIZE) {
      yield data.subarray(i, i + JSON_CHUNK_SIZE);
    }
  }
}

async function* chunked(
  rows: AsyncIterable<unknown>,
  encode: (v: unknown) => string,
): AsyncGenerator<Uint8Array> {
  let buf = "";
  for await (const row of rows) {
    buf += encode(row);
    if (buf.length >= JSON_CHUNK_SIZE) {
      yield utf8.encode(buf);
      buf = "";
    }
  }
  if (buf !== "") yield utf8.encode(buf);
}

/** A byte stream's chunks as bytes: strings are UTF-8 encoded. */
export async function* bytes(chunks: AsyncIterable<unknown>): AsyncGenerator<Uint8Array> {
  for await (const c of chunks) yield typeof c === "string" ? utf8.encode(c) : (c as Uint8Array);
}
