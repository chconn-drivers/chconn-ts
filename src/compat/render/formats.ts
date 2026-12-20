import type { Column } from "../../columns/column.js";
import type { Block } from "../../format/block.js";
import {
  compile,
  float64Text,
  type JsonOutputDefaults,
  jsonString,
  type Renderer,
  setKey,
  validUtf8Text,
} from "./json-text.js";

/** The formats the TCP compat path renders. */
export const JSON_FORMATS = [
  "JSON",
  "JSONCompact",
  "JSONEachRow",
  "JSONCompactEachRow",
  "JSONObjectEachRow",
] as const;
export type JsonFormat = (typeof JSON_FORMATS)[number];

/** The renderer's flags, by setting name. */
const FLAGS = {
  output_format_json_quote_64bit_integers: "quote64bit",
  output_format_json_quote_decimals: "quoteDecimals",
  output_format_json_quote_64bit_floats: "quote64bitFloats",
  output_format_json_quote_denormals: "quoteDenormals",
  output_format_json_named_tuples_as_objects: "namedTuplesAsObjects",
  json_type_escape_dots_in_keys: "escapeDotsInKeys",
} as const;

/** Output settings the renderer follows only at these values (ClickHouse 26.8's defaults). */
const FIXED: Readonly<Record<string, string>> = {
  bool_false_representation: "false",
  bool_true_representation: "true",
  date_time_output_format: "simple",
  date_time_64_output_format_cut_trailing_zeros_align_to_groups_of_thousands: "0",
  format_json_object_each_row_column_for_object_name: "",
  // At 0 the TCP header says String where HTTP's meta says LowCardinality(String).
  low_cardinality_allow_in_native_format: "1",
  output_format_always_write_decimal_point_in_float_and_decimal: "0",
  output_format_decimal_trailing_zeros: "0",
  output_format_float_precision: "0",
  output_format_json_array_of_rows: "0",
  output_format_json_escape_forward_slashes: "1",
  output_format_json_map_as_array_of_tuples: "0",
  output_format_json_pretty_print: "1",
  output_format_json_skip_null_value_in_named_tuples: "0",
  output_format_json_validate_utf8: "0",
  output_format_trim_fixed_string: "0",
  output_format_values_escape_quote_with_quote: "0",
  output_format_write_statistics: "1",
  // The TCP side cannot always know rows_before_aggregation, so the field is not rendered.
  rows_before_aggregation: "0",
};

/**
 * The settings that decide JSON output, for `SELECT name, value FROM system.settings WHERE name IN
 * (...) OR name LIKE 'output_format_json%'`. `session_timezone` is among them.
 */
export const JSON_OUTPUT_SETTINGS: readonly string[] = [
  ...Object.keys(FLAGS),
  ...Object.keys(FIXED),
  "session_timezone",
];

const unsupported = (name: string, value: string): RangeError =>
  new RangeError(`${name}=${value} is not supported by the TCP JSON renderer`);

/**
 * The server's JSON output defaults from its `system.settings` values (name → value) and its
 * timezone. Throws RangeError for a value the renderer cannot reproduce, including any
 * `output_format_json_*` setting it does not know. That fails closed on purpose and couples the
 * renderer to the server version: a newer server that adds an `output_format_json*` setting, even
 * one whose default changes nothing, makes every TCP JSON query throw until the renderer knows it.
 */
export function jsonOutputDefaults(
  settings: Readonly<Record<string, string>>,
  serverTimezone: string,
): JsonOutputDefaults {
  const d: JsonOutputDefaults = {
    escapeDotsInKeys: false,
    quote64bit: false,
    quoteDecimals: false,
    quote64bitFloats: false,
    quoteDenormals: false,
    namedTuplesAsObjects: true,
    dateTimeOutputFormat: "simple",
    timezone: settings.session_timezone || serverTimezone,
  };
  for (const [name, value] of Object.entries(settings)) {
    if (Object.hasOwn(FLAGS, name)) {
      if (value !== "0" && value !== "1") throw unsupported(name, value);
      d[FLAGS[name as keyof typeof FLAGS]] = value === "1";
    } else if (Object.hasOwn(FIXED, name)) {
      if (value !== FIXED[name]) throw unsupported(name, value);
    } else if (name.startsWith("output_format_json")) {
      throw unsupported(name, value);
    }
  }
  return d;
}

/** What the end of a JSON/JSONCompact document reports; the other formats ignore it. */
export interface JsonDocumentEnd {
  /** The `WITH TOTALS` block (one row). */
  totals?: Block | undefined;
  /** The `extremes = 1` block (two rows: min, max). */
  extremes?: Block | undefined;
  /** Set when the server applied a LIMIT (ProfileInfo.appliedLimit). */
  rowsBeforeLimitAtLeast?: bigint | undefined;
  statistics: { elapsed: number; rowsRead: bigint; bytesRead: bigint };
}

/**
 * Streams one result as the text ClickHouse prints in `format`: `begin()`, then `rows()` for each
 * data block, then `end()`. The pieces concatenate to the server's bytes.
 */
export interface JsonRenderer {
  begin(): string;
  rows(block: Block): string;
  end(info: JsonDocumentEnd): string;
}

type Meta = readonly { name: string; type: string }[];

/** A row's fields: `field(renderer, column index, row)` for each column, joined by `sep`. */
type Fields = (
  row: number,
  sep: string,
  field: (r: Renderer, i: number, row: number) => string,
) => string;

/** The block's columns, compiled. `valid`: validate UTF-8. */
const compiled = (block: Block, d: JsonOutputDefaults, valid: boolean): Renderer[] =>
  block.columns.map((c: Column<unknown>) => compile(c, d, valid));

/** The compiled columns `rs` as `Fields`. */
function fields(rs: readonly Renderer[]): Fields {
  return (row, sep, field) => {
    let out = "";
    for (let i = 0; i < rs.length; i++) {
      const v = field(rs[i] as Renderer, i, row);
      out += i === 0 ? v : sep + v;
    }
    return out;
  };
}

const compactField = (r: Renderer, _i: number, row: number): string => r.compact(row);

/**
 * Builds row `row` of the compiled columns `rs` as `JSON.parse` gives it. A builder made with
 * `fills` reads column `i` from `cols[i][j]` where `fills[i]`, as `Renderer.fill` left it.
 */
type RowBuilder = (rs: readonly Renderer[], row: number, cols?: unknown[][], j?: number) => unknown;

/** False once `new Function` was refused (EvalError, as under a CSP): then never tried again. */
let generate = true;

/**
 * @internal The builder of a result's rows: objects keyed by `keys`, or arrays of `keys` values
 * when `keys` is a count. Each is one literal generated per result, so every row has the same fast
 * shape, as JSON.parse's rows do (built a key at a time, a 5M-row select was 13 to 22% slower),
 * and each column's value is read at its own site (from one shared loop the call sees every
 * column's function, and a 200-column select was about 8% slower). A literal defines own
 * properties, as JSON.parse does, with `__proto__` a computed key so that it does too. A key enters
 * the code only as `JSON.stringify(key)`, a closed string literal, so no column name can change
 * the code. Where code cannot be generated, `objectBuilder` or a loop.
 */
export function rowBuilder(
  keys: readonly string[] | number,
  fills?: readonly boolean[],
): RowBuilder {
  const n = typeof keys === "number" ? keys : keys.length;
  const filled = (i: number): boolean => fills?.[i] === true;
  if (generate) {
    const values = Array.from({ length: n }, (_, i) =>
      filled(i) ? `cols[${i}][j]` : `rs[${i}].value(row)`,
    );
    const literal =
      typeof keys === "number"
        ? `[${values.join(",")}]`
        : `{${values
            .map((v, i) => {
              const k = keys[i] as string;
              const key = JSON.stringify(k);
              return `${k === "__proto__" ? `[${key}]` : key}:${v}`;
            })
            .join(",")}}`;
    try {
      return new Function("rs", "row", "cols", "j", `return ${literal};`) as RowBuilder;
    } catch (e) {
      if (e instanceof EvalError) generate = false;
    }
  }
  const value = (
    rs: readonly Renderer[],
    i: number,
    row: number,
    cols?: unknown[][],
    j?: number,
  ) => (filled(i) ? (cols as unknown[][])[i]?.[j as number] : (rs[i] as Renderer).value(row));
  if (typeof keys !== "number") return objectBuilder(keys, value);
  return (rs, row, cols, j) => {
    const out: unknown[] = [];
    for (let i = 0; i < rs.length; i++) out.push(value(rs, i, row, cols, j));
    return out;
  };
}

/** @internal Objects keyed by `keys`, built a key at a time with `setKey`: `rowBuilder`'s fallback. */
export function objectBuilder(
  keys: readonly string[],
  value: (
    rs: readonly Renderer[],
    i: number,
    row: number,
    cols?: unknown[][],
    j?: number,
  ) => unknown = (rs, i, row) => (rs[i] as Renderer).value(row),
): RowBuilder {
  return (rs, row, cols, j) => {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < rs.length; i++) setKey(out, keys[i] as string, value(rs, i, row, cols, j));
    return out;
  };
}

/** Rows a chunk is read for at a time (see `rowReader`). */
const CHUNK = 1024;

/**
 * @internal A result's rows as `rowBuilder(keys)` builds them, read a chunk at a time: each
 * column with a `fill` fills the values of the next `CHUNK` rows in one loop, and the rows are
 * built from those, not with a call per value (a 200-column select was about 30% slower). Only
 * the next row, or the first read, starts a chunk; a row read out of order is built alone.
 */
export function rowReader(
  keys: readonly string[] | number,
): (rs: readonly Renderer[], rows: number) => (row: number) => unknown {
  const alone = rowBuilder(keys);
  const builders = new Map<string, RowBuilder>();
  return (rs, rows) => {
    const fills = rs.map((r) => r.fill !== undefined);
    if (!fills.includes(true)) return (row) => alone(rs, row);
    // The same column types fill the same way in every block, so this is usually one builder.
    const mask = fills.map(Number).join("");
    let build = builders.get(mask);
    if (build === undefined) {
      build = rowBuilder(keys, fills);
      builders.set(mask, build);
    }
    const chunked = build;
    const cols = rs.map((): unknown[] => []);
    let from = 0;
    let to = 0;
    return (row) => {
      if (row < from || row >= to) {
        if (to !== 0 && row !== to) return alone(rs, row);
        from = row;
        to = Math.min(row + CHUNK, rows);
        for (let i = 0; i < rs.length; i++) rs[i]?.fill?.(cols[i] as unknown[], from, to);
      }
      return chunked(rs, row, cols, row - from);
    };
  };
}

/** The formats whose rows are lines: `stream()` emits them. */
export type LineFormat = "JSONEachRow" | "JSONCompactEachRow";

/**
 * One block's rows as a line format prints them: each line's text without its newline, and the
 * value `JSON.parse` gives for that text, built from the columns without it. Both read the block's
 * columns when called.
 */
export interface LineRows {
  text(row: number): string;
  value(row: number): unknown;
}

/**
 * The rows of each block of one result with columns `columns`: JSONEachRow's objects keyed by the
 * column names, or JSONCompactEachRow's arrays.
 */
export function createLineRows(
  format: LineFormat,
  columns: Meta,
  defaults: JsonOutputDefaults,
): (block: Block) => LineRows {
  const objects = format === "JSONEachRow";
  const read = rowReader(objects ? columns.map((c) => c.name) : columns.length);
  const names = columns.map((c) => jsonString(c.name));
  const named = (r: Renderer, i: number, row: number): string => `${names[i]}:${r.compact(row)}`;
  return (block) => {
    const rs = compiled(block, defaults, false);
    const f = fields(rs);
    return {
      text: objects ? (i) => `{${f(i, ",", named)}}` : (i) => `[${f(i, ", ", compactField)}]`,
      value: read(rs, block.rows),
    };
  };
}

/** Renderer for one result with columns `columns` (name and server type, in order). */
export function createJsonRenderer(
  format: JsonFormat,
  columns: Meta,
  defaults: JsonOutputDefaults,
): JsonRenderer {
  if (format === "JSON" || format === "JSONCompact") {
    return documentRenderer(format, columns, defaults);
  }
  // JSONObjectEachRow's rows are JSONEachRow's lines.
  const lines = createLineRows(
    format === "JSONCompactEachRow" ? format : "JSONEachRow",
    columns,
    defaults,
  );
  let count = 0;
  const each = (block: Block, row: (l: LineRows, i: number) => string): string => {
    const l = lines(block);
    let out = "";
    for (let i = 0; i < block.rows; i++) out += row(l, i);
    count += block.rows;
    return out;
  };
  if (format === "JSONObjectEachRow") {
    return {
      begin: () => "{\n",
      rows: (b) =>
        each(b, (l, i) => `${count + i === 0 ? "" : ",\n"}\t"row_${count + i + 1}": ${l.text(i)}`),
      end: () => "\n}\n",
    };
  }
  return {
    begin: () => "",
    rows: (b) => each(b, (l, i) => `${l.text(i)}\n`),
    end: () => "",
  };
}

/**
 * Builds the value `JSON.parse` gives for the whole text of a JSON, JSONCompact or
 * JSONObjectEachRow result, from its blocks without the text: `rows()` for each data block, then
 * `end()`.
 */
export interface JsonDocument {
  rows(block: Block): void;
  end(info: JsonDocumentEnd): unknown;
}

/** The document of one result with columns `columns`, as `createJsonRenderer` prints it. */
export function createJsonDocument(
  format: "JSON" | "JSONCompact" | "JSONObjectEachRow",
  columns: Meta,
  d: JsonOutputDefaults,
): JsonDocument {
  if (format === "JSONObjectEachRow") {
    const read = rowReader(columns.map((c) => c.name));
    const out: Record<string, unknown> = {};
    let count = 0;
    return {
      rows: (block) => {
        const value = read(compiled(block, d, false), block.rows);
        for (let i = 0; i < block.rows; i++) out[`row_${++count}`] = value(i);
      },
      end: () => out,
    };
  }
  // As documentRenderer: UTF-8 validated in values and in the header text.
  const keys = format === "JSON" ? columns.map((c) => validUtf8Text(c.name)) : columns.length;
  const build = rowBuilder(keys);
  const read = rowReader(keys);
  const data: unknown[] = [];
  return {
    rows: (block) => {
      const value = read(compiled(block, d, true), block.rows);
      for (let i = 0; i < block.rows; i++) data.push(value(i));
    },
    end: (info) => {
      const doc: Record<string, unknown> = {
        meta: columns.map((c) => ({ name: validUtf8Text(c.name), type: validUtf8Text(c.type) })),
        data,
      };
      if (info.totals !== undefined) doc.totals = build(compiled(info.totals, d, true), 0);
      if (info.extremes !== undefined) {
        const rs = compiled(info.extremes, d, true);
        doc.extremes = { min: build(rs, 0), max: build(rs, 1) };
      }
      doc.rows = data.length;
      if (info.rowsBeforeLimitAtLeast !== undefined) {
        doc.rows_before_limit_at_least = Number(info.rowsBeforeLimitAtLeast);
      }
      // Number() of a bigint rounds as JSON.parse reads its digits; elapsed prints as the
      // shortest text that reads back as itself (float64Text).
      const s = info.statistics;
      doc.statistics = {
        elapsed: s.elapsed,
        rows_read: Number(s.rowsRead),
        bytes_read: Number(s.bytesRead),
      };
      return doc;
    },
  };
}

function documentRenderer(
  format: "JSON" | "JSONCompact",
  columns: Meta,
  d: JsonOutputDefaults,
): JsonRenderer {
  const compactFormat = format === "JSONCompact";
  // These formats validate UTF-8 in the header text too.
  const names = columns.map((c) => jsonString(validUtf8Text(c.name)));
  let count = 0;
  /** Row `i` of `f` in the document, its fields indented by `indent` tabs; `pretty` for data. */
  const row = (f: Fields, i: number, indent: number, pretty: boolean): string => {
    if (compactFormat) return `[${f(i, ", ", compactField)}]`;
    const t = "\t".repeat(indent);
    // Inline, so unnamed: the build (keepNames) adds a defineProperty to each named closure.
    const fields = f(
      i,
      ",\n",
      (r, c, j) => `${t}\t${names[c]}: ${pretty ? r.pretty(j, indent + 1) : r.compact(j)}`,
    );
    return `{\n${fields}\n${t}}`;
  };
  /** A totals/extremes row: compact values; JSON puts the object on its own line. */
  const keyed = (key: string, f: Fields, i: number, indent: number): string => {
    const t = "\t".repeat(indent);
    return compactFormat
      ? `${t}"${key}": ${row(f, i, indent, false)}`
      : `${t}"${key}":\n${t}${row(f, i, indent, false)}`;
  };
  return {
    begin: () => {
      const meta = columns.map(
        (c, i) =>
          `\t\t{\n\t\t\t"name": ${names[i]},\n\t\t\t"type": ${jsonString(validUtf8Text(c.type))}\n\t\t}`,
      );
      return `{\n\t"meta":\n\t[\n${meta.join(",\n")}\n\t],\n\n\t"data":\n\t[\n`;
    },
    rows: (block) => {
      const f = fields(compiled(block, d, true));
      let out = "";
      for (let i = 0; i < block.rows; i++) {
        if (count + i > 0) out += ",\n";
        out += `\t\t${row(f, i, 2, true)}`;
      }
      count += block.rows;
      return out;
    },
    end: (info) => {
      let out = "\n\t],\n\n";
      if (info.totals !== undefined) {
        out += `${keyed("totals", fields(compiled(info.totals, d, true)), 0, 1)},\n\n`;
      }
      if (info.extremes !== undefined) {
        const f = fields(compiled(info.extremes, d, true));
        out += `\t"extremes":\n\t{\n${keyed("min", f, 0, 2)},\n${keyed("max", f, 1, 2)}\n\t},\n\n`;
      }
      out += `\t"rows": ${count},\n\n`;
      if (info.rowsBeforeLimitAtLeast !== undefined) {
        out += `\t"rows_before_limit_at_least": ${info.rowsBeforeLimitAtLeast},\n\n`;
      }
      const s = info.statistics;
      out += `\t"statistics":\n\t{\n\t\t"elapsed": ${float64Text(s.elapsed)},\n\t\t"rows_read": ${s.rowsRead},\n\t\t"bytes_read": ${s.bytesRead}\n\t}\n}\n`;
      return out;
    },
  };
}
