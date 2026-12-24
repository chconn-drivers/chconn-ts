import { formatTopDate } from "../protocol/params.js";

/** A Tuple query parameter, rendered `(a,b,…)`, as in @clickhouse/client. */
export class TupleParam {
  constructor(public readonly values: readonly unknown[]) {}
}

/** A Map-typed setting value, rendered `{'k':'v',…}`, as in @clickhouse/client. */
export class SettingsMap {
  constructor(private readonly record: Record<string, string>) {}

  toString(): string {
    return `{${Object.entries(this.record)
      .map(([k, v]) => `'${k}':'${v}'`)
      .join(",")}}`;
  }

  static from(record: Record<string, string>): SettingsMap {
    return new SettingsMap(record);
  }
}

/**
 * @internal A query parameter in the server's `{name:Type}` text form, as the official
 * `formatQueryParams` except for a top-level `Date` before 1970 or an invalid one.
 */
export function formatQueryParam(value: unknown): string {
  return format(value, false);
}

/** @internal A setting value as the official `formatQuerySettings`. */
export function formatQuerySetting(value: unknown): string {
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return value;
  if (value instanceof SettingsMap) return value.toString();
  throw new Error(`Unsupported value in query settings: [${value as string}].`);
}

const ESCAPES: Record<string, string> = {
  "\t": "\\t",
  "\n": "\\n",
  "\r": "\\r",
  "'": "\\'",
  "\\": "\\\\",
};

/** `inContainer`: inside an array, tuple or map, where strings are quoted and null is `NULL`. */
function format(value: unknown, inContainer: boolean): string {
  if (value === null || value === undefined) return inContainer ? "NULL" : "\\N";
  if (Number.isNaN(value)) return "nan";
  if (value === Number.POSITIVE_INFINITY) return "+inf";
  if (value === Number.NEGATIVE_INFINITY) return "-inf";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") {
    if (inContainer) return value ? "TRUE" : "FALSE";
    return value ? "1" : "0";
  }
  if (typeof value === "string") {
    const escaped = value.replace(/[\t\n\r'\\]/g, (c) => ESCAPES[c] as string);
    return inContainer ? `'${escaped}'` : escaped;
  }
  if (Array.isArray(value)) return `[${value.map((v) => format(v, true)).join(",")}]`;
  if (value instanceof Date) {
    // In a container each element is parsed by its type's own parser, which takes a quoted UTC
    // date for every temporal type; at the top level, unix seconds. Before 1970 the official text
    // is refused by the server or read as another time, so this is the native client's.
    return inContainer ? `'${value.toISOString().slice(0, 10)}'` : formatTopDate(value);
  }
  if (value instanceof TupleParam) return `(${value.values.map((v) => format(v, true)).join(",")})`;
  if (value instanceof Map) return formatEntries(value.entries());
  if (typeof value === "object") return formatEntries(Object.entries(value));
  throw new Error(`Unsupported value in query parameters: [${value as string}].`);
}

/** `{'k1':v1,k2:v2}`: keys and values formatted as in containers. */
function formatEntries(entries: Iterable<[unknown, unknown]>): string {
  const out: string[] = [];
  for (const [k, v] of entries) out.push(`${format(k, true)}:${format(v, true)}`);
  return `{${out.join(",")}}`;
}
