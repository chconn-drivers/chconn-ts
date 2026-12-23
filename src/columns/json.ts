import { DecodeError } from "../errors.js";
import { type ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";
import { DynamicColumn } from "./dynamic.js";
import { MapColumn } from "./map.js";
import { NullableColumn } from "./nullable.js";
import { re2 } from "./re2.js";
import { decodeSharedValue, encodeSharedValue, objectFromPaths } from "./shared-variant.js";
import { sharedValueWriter, TooDeepError } from "./shared-write.js";
import { StringColumn } from "./string.js";
import {
  checkText,
  isTooDeep,
  MAX_TYPE_DEPTH,
  quote,
  quoteIdent,
  quoteJsonPath,
} from "./type-parser.js";
import { byName, VariantColumn, type VariantValue } from "./variant.js";

/** Path names keep a leading byte order mark: `\uFEFFa` and `a` are two paths. */
const pathDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
const pathEncoder = new TextEncoder();

/** The server's defaults, which it leaves out of a JSON type's name. */
const DEFAULT_MAX_DYNAMIC_PATHS = 1024;
const DEFAULT_MAX_DYNAMIC_TYPES = 32;

/** Sorted, without repeats: the server's order of SKIPs in a type name. */
const sortedUnique = (xs: readonly string[]): string[] => [...new Set(xs)].sort(byName);

// JSON serialization versions: V1 also writes a max dynamic paths count, V2 does not. The string
// (output_format_native_write_json_as_string), flattened and V3 ones are not read.
const V1 = 0n;
const STRING = 1n;
const V2 = 2n;
const FLATTENED = 3n;

/** @internal Byte order, as the server sorts JSON paths. */
export function byBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const U64_MAX = (1n << 64n) - 1n;

/** JSON type parameters other than the typed paths. */
export interface JsonParams {
  maxDynamicPaths?: number;
  maxDynamicTypes?: number;
  /** `SKIP path` paths. */
  skip?: string[];
  /** `SKIP REGEXP` patterns. */
  skipRegexp?: string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Numbers by how they combine: a negative Int64 (`Int64-`), a non-negative one, a UInt64 past the
 * Int64 maximum, and `IntMix`, negative and UInt64 integers together, which only a Float64 among
 * them resolves.
 */
const NUMBERS = ["Int64", "Int64-", "UInt64", "IntMix", "Float64"];

/**
 * The common type of two inferred types: integers and other numbers are Float64, non-negative
 * Int64 and UInt64 are UInt64, an empty array's Nothing takes the other element type. Undefined
 * when there is none. Order does not matter: the whole array decides.
 */
function common(a: string, b: string): string | undefined {
  if (a === b || b === "Nothing") return a;
  if (a === "Nothing") return b;
  const na = NUMBERS.indexOf(a);
  const nb = NUMBERS.indexOf(b);
  if (na >= 0 && nb >= 0) {
    if (a === "Float64" || b === "Float64") return "Float64";
    const pair = new Set([a, b]);
    if (pair.has("IntMix") || (pair.has("Int64-") && pair.has("UInt64"))) return "IntMix";
    return NUMBERS[Math.max(na, nb)];
  }
  if (a.startsWith("Array(") && b.startsWith("Array(")) {
    const inner = common(a.slice(6, -1), b.slice(6, -1));
    return inner === undefined ? undefined : `Array(${inner})`;
  }
  return undefined;
}

/** The inferred type of `v`, with the internal `Int64-` and `Nothing` (see `common`). */
function inferType(v: unknown): string {
  switch (typeof v) {
    case "string":
      return "String";
    case "boolean":
      return "Bool";
    case "number":
      // No integer type has a -0.
      if (!Number.isInteger(v) || Object.is(v, -0)) return "Float64";
      return intType(BigInt(v)) ?? "Float64";
    case "bigint": {
      const t = intType(v);
      if (t === undefined)
        throw new RangeError(`JSON value ${v} is out of the Int64 and UInt64 ranges`);
      return t;
    }
  }
  if (v instanceof Date) return "DateTime64(3)";
  if (Array.isArray(v)) {
    let inner = "Nothing";
    for (const x of v) {
      const t = common(inner, inferType(x));
      if (t === undefined) {
        throw new RangeError(`JSON array mixes types ${[...new Set(v.map(inferType))]}`);
      }
      inner = t;
    }
    return `Array(${inner})`;
  }
  throw new RangeError(`cannot infer a JSON type for ${v === null ? "null" : typeof v} value`);
}

function intType(v: bigint): string | undefined {
  if (v < I64_MIN || v > U64_MAX) return undefined;
  return v < 0n ? "Int64-" : v > I64_MAX ? "UInt64" : "Int64";
}

/** `v` as a value of the inferred `type`. */
function convert(v: unknown, type: string): unknown {
  if (type === "Int64" || type === "UInt64") return BigInt(v as number | bigint);
  if (type === "Float64") {
    const n = Number(v);
    if (typeof v === "bigint" && BigInt(n) !== v)
      throw new RangeError(`JSON array mixes ${v} with other numbers: a Float64 cannot hold it`);
    return n;
  }
  if (type.startsWith("Array(")) return (v as unknown[]).map((x) => convert(x, type.slice(6, -1)));
  return v;
}

/**
 * The type and value a JSON leaf is written as in a dynamic path, inferred as the server infers
 * JSON input: string → String, boolean → Bool, integer → Int64 (UInt64 from 2^63 to 2^64 - 1,
 * Float64 beyond for a number, RangeError beyond for a bigint), other number and -0 → Float64,
 * Date → DateTime64(3), array → Array(T) of its elements' common type (integers with other
 * numbers are Float64, non-negative integers with UInt64 ones UInt64; an empty array is
 * Array(String)). Any other mix, null inside an array, objects inside an array and anything else
 * are a RangeError.
 */
export function inferJsonValue(v: unknown): VariantValue {
  const inferred = inferType(v);
  if (inferred.includes("IntMix")) {
    throw new RangeError("JSON array mixes negative integers and integers past the Int64 maximum");
  }
  const type = inferred.replaceAll("Int64-", "Int64").replaceAll("Nothing", "String");
  return { type, value: convert(v, type) };
}

/**
 * JSON: an object per row, stored as typed paths (declared in the type, one column each), dynamic
 * paths (a Dynamic column each, listed in the serialization prefix) and shared data (paths beyond
 * max_dynamic_paths). `at` returns a nested object with dotted paths as nested
 * objects (paths below a value as dotted keys, see `objectFromPaths`); NULL and absent paths are
 * left out. `append` flattens nested plain objects into
 * paths: a typed path takes the value as its column does, any other leaf goes to a dynamic path
 * typed by `inferJsonValue`, or, for a path new to a block that has max_dynamic_paths of them or
 * any shared data, to shared data, and null or undefined leaves the path absent (a typed path then
 * gets NULL or its type's default). Paths matching a SKIP are dropped; a SKIP REGEXP matches
 * anywhere in the path, as RE2 does (see `re2`), compiled on the first append that needs it. A path
 * given twice, or a leaf where a typed path continues (`{ a: 1 }` with typed `a.b`), is a
 * RangeError. Typed Variant and Dynamic paths read as bare values, like dynamic paths.
 */
export class JsonColumn implements Column<Record<string, unknown>> {
  readonly type: string;
  private readonly typedPaths: string[];
  private readonly typed: Column<unknown>[];
  private readonly typedIndex: Map<string, number>;
  private readonly skip: string[];
  private readonly skipRegexp: string[];
  /** `skipRegexp` compiled, on the first append that needs it. */
  private skipRe: RegExp[] | undefined;
  private dynamic = new Map<string, DynamicColumn>();
  /** The dynamic paths that rows of this block added, each with its row. */
  private addedAt = new Map<string, number>();
  /** The bytes of the dynamic paths that are not valid UTF-8, as the server sent them. */
  private pathBytes = new Map<string, Uint8Array>();
  private shared = new MapColumn(new StringColumn(), new StringColumn());
  private readonly maxDynamicPaths: number;
  private rows = 0;

  constructor(typed: [path: string, column: Column<unknown>][] = [], params: JsonParams = {}) {
    const sorted = [...typed].sort((a, b) => byName(a[0], b[0]));
    this.typedPaths = sorted.map(([p]) => p);
    this.typed = sorted.map(([, c]) => c);
    this.typedIndex = new Map(this.typedPaths.map((p, i) => [p, i]));
    if (this.typedIndex.size !== sorted.length)
      throw new RangeError("JSON has a duplicate typed path");
    this.skip = sortedUnique(params.skip ?? []);
    this.skipRegexp = sortedUnique(params.skipRegexp ?? []);
    // The server's canonical name: non-default settings, typed paths, SKIPs, SKIP REGEXPs.
    const parts: string[] = [];
    const { maxDynamicTypes, maxDynamicPaths } = params;
    this.maxDynamicPaths = maxDynamicPaths ?? DEFAULT_MAX_DYNAMIC_PATHS;
    if (maxDynamicTypes !== undefined && maxDynamicTypes !== DEFAULT_MAX_DYNAMIC_TYPES)
      parts.push(`max_dynamic_types=${maxDynamicTypes}`);
    if (maxDynamicPaths !== undefined && maxDynamicPaths !== DEFAULT_MAX_DYNAMIC_PATHS)
      parts.push(`max_dynamic_paths=${maxDynamicPaths}`);
    sorted.forEach(([p, c]) => {
      parts.push(`${quoteJsonPath(p)} ${c.type}`);
    });
    for (const p of this.skip) parts.push(`SKIP ${quoteIdent(p)}`);
    for (const re of this.skipRegexp) parts.push(`SKIP REGEXP ${quote(re)}`);
    this.type = parts.length ? `JSON(${parts.join(", ")})` : "JSON";
    if (isTooDeep(this.type))
      throw new RangeError(`JSON has a typed path nested deeper than ${MAX_TYPE_DEPTH - 1} levels`);
  }

  get length(): number {
    return this.rows;
  }

  /** @internal The typed paths and their columns, sorted by path. */
  get typedColumns(): readonly (readonly [string, Column<unknown>])[] {
    return this.typedPaths.map((p, i) => [p, this.typed[i] as Column<unknown>] as const);
  }

  /** @internal The dynamic paths and their columns. */
  get dynamicColumns(): ReadonlyMap<string, DynamicColumn> {
    return this.dynamic;
  }

  /** @internal The bytes of a dynamic path: as the server sent them, where it did. */
  dynamicPathBytes(path: string): Uint8Array {
    return this.pathBytes.get(path) ?? pathEncoder.encode(path);
  }

  /** @internal Shared data: Map(String, String) of each row's paths and binary values. */
  get sharedData(): MapColumn<string, string> {
    return this.shared;
  }

  at(i: number): Record<string, unknown> {
    if (i < 0 || i >= this.rows) {
      throw new RangeError(`index ${i} out of range [0, ${this.rows})`);
    }
    const leaves: [string, unknown][] = [];
    this.typed.forEach((c, k) => {
      const v = c instanceof VariantColumn || c instanceof DynamicColumn ? c.valueAt(i) : c.at(i);
      if (v !== null) leaves.push([this.typedPaths[k] as string, v]);
    });
    for (const [path, c] of this.dynamic) {
      const v = c.valueAt(i);
      if (v !== null) leaves.push([path, v]);
    }
    const offsets = this.shared.offsets;
    const keys = this.shared.keyColumn as StringColumn;
    const values = this.shared.valueColumn as StringColumn;
    for (let j = i === 0 ? 0 : Number(offsets[i - 1]); j < Number(offsets[i]); j++) {
      const v = decodeSharedValue(values.bytesAt(j));
      if (v !== null && v.value !== null)
        leaves.push([pathDecoder.decode(keys.bytesAt(j)), v.value]);
    }
    return objectFromPaths(leaves);
  }

  append(value: Record<string, unknown>): void {
    const row = this.length;
    try {
      this.add(value);
    } catch (e) {
      throw atRow(e, row);
    }
  }

  private add(value: Record<string, unknown>): void {
    if (!isPlainObject(value)) throw new RangeError("JSON expects a plain object");
    const typedValues = new Map<number, unknown>();
    const dynamicValues = new Map<string, VariantValue>();
    // The server also asks whether the whole object, the path "", is skipped.
    if (this.skipRegexp.length === 0 || !this.skipped(""))
      this.flatten(value, undefined, typedValues, dynamicValues);
    const rows = this.rows;
    const { dynamic, pathBytes } = this;
    // A block's paths start over: a reset column keeps the last block's for decoding only.
    if (rows === 0) {
      this.dynamic = new Map();
      this.pathBytes = new Map();
      this.addedAt.clear();
    }
    let shared: [path: string, value: Uint8Array][] | undefined;
    try {
      this.typed.forEach((c, k) => {
        if (typedValues.has(k)) {
          try {
            c.append(typedValues.get(k));
          } catch (e) {
            throw atRow(e, rows, undefined, this.typedPaths[k]);
          }
        } else if (c instanceof NullableColumn) c.append(null);
        else c.appendDefault();
      });
      for (const [path, v] of dynamicValues) {
        if (!this.dynamic.has(path)) {
          checkText(path, "JSON path");
          // The rows the column has may hold the path in their shared data.
          if (this.dynamic.size >= this.maxDynamicPaths || this.shared.keyColumn.length > 0) {
            shared ??= [];
            try {
              shared.push([path, encodeSharedValue(v)]);
            } catch (e) {
              throw atRow(e, rows, undefined, path);
            }
            continue;
          }
          const d = new DynamicColumn();
          for (let i = 0; i < rows; i++) d.appendDefault();
          this.dynamic.set(path, d);
          this.addedAt.set(path, rows);
        } else if (this.pathBytes.has(path)) {
          throw new RangeError(`JSON path ${path} is one of this block's that is not valid UTF-8`);
        }
        try {
          this.dynamic.get(path)?.append(v);
        } catch (e) {
          throw atRow(e, rows, undefined, path);
        }
      }
      for (const [path, d] of this.dynamic) if (!dynamicValues.has(path)) d.appendDefault();
      if (shared !== undefined) {
        // The server looks a path up by binary search.
        shared.sort((a, b) => byName(a[0], b[0]));
        for (const [path, v] of shared) {
          this.shared.keyColumn.append(path);
          (this.shared.valueColumn as StringColumn).appendBytes(v);
        }
      }
      this.shared.appendDefault(); // ends the row
      this.rows++;
    } catch (e) {
      this.truncate(rows);
      if (rows === 0) {
        this.dynamic = dynamic;
        this.pathBytes = pathBytes;
      }
      throw e;
    }
  }

  private flatten(
    obj: Record<string, unknown>,
    prefix: string | undefined,
    typedValues: Map<number, unknown>,
    dynamicValues: Map<string, VariantValue>,
  ): void {
    for (const [k, v] of Object.entries(obj)) {
      // An empty key is an empty path segment: {"": {x: 1}} is the path `.x`.
      const path = prefix === undefined ? k : `${prefix}.${k}`;
      if (v === null || v === undefined) continue;
      const t = this.typedIndex.get(path);
      if (t !== undefined) {
        if (typedValues.has(t)) throw new RangeError(`JSON path ${path} is given twice`);
        typedValues.set(t, v);
        continue;
      }
      if (this.skipped(path)) continue;
      if (isPlainObject(v)) this.flatten(v, path, typedValues, dynamicValues);
      else {
        if (dynamicValues.has(path)) throw new RangeError(`JSON path ${path} is given twice`);
        if (this.typedPaths.some((p) => p.startsWith(`${path}.`))) {
          throw new RangeError(`JSON path ${path} is a value where a typed path continues`);
        }
        try {
          dynamicValues.set(path, inferJsonValue(v));
        } catch (e) {
          throw atRow(e, this.rows, undefined, path);
        }
      }
    }
  }

  private skipped(path: string): boolean {
    if (this.skip.some((s) => path === s || path.startsWith(`${s}.`))) return true;
    this.skipRe ??= this.skipRegexp.map((re) => {
      try {
        return re2(re);
      } catch (e) {
        throw new RangeError(
          `${this.type}: SKIP REGEXP ${quote(re)} cannot be matched as the server does: ${(e as Error).message}`,
          { cause: e },
        );
      }
    });
    return this.skipRe.some((re) => re.test(path));
  }

  /** @internal An empty object. */
  appendDefault(): void {
    this.append({});
  }

  /** @internal Also drops the dynamic paths and types that the dropped rows added. */
  truncate(length: number): void {
    if (length < 0 || length > this.rows) {
      throw new RangeError(`cannot truncate to ${length}: length is ${this.rows}`);
    }
    for (const [p, row] of this.addedAt) {
      if (row < length) continue;
      this.dynamic.delete(p);
      this.addedAt.delete(p);
    }
    for (const c of this.typed) if (c.length > length) c.truncate(length);
    for (const c of this.dynamic.values()) if (c.length > length) c.truncate(length);
    this.shared.truncate(length);
    this.rows = length;
  }

  /** Keeps the dynamic paths (a block lists them before its data), NULL until appended to. */
  reset(): void {
    for (const c of this.typed) c.reset();
    for (const c of this.dynamic.values()) c.reset();
    this.shared.reset();
    this.addedAt.clear();
    this.rows = 0;
  }

  /** @internal Reads the dynamic paths and the prefixes of every path. */
  readPrefix(r: ByteReader): void {
    const begin = r.offset;
    try {
      const version = r.u64();
      if (version === STRING) {
        throw new DecodeError(
          "the JSON string serialization is not supported (output_format_native_write_json_as_string)",
        );
      }
      if (version === FLATTENED) {
        throw new DecodeError(
          "the flattened JSON serialization is not supported (output_format_native_use_flattened_dynamic_and_json_serialization)",
        );
      }
      if (version !== V1 && version !== V2) {
        throw new DecodeError(`unsupported JSON serialization version ${version}`);
      }
      if (version === V1) r.uvarint(); // max dynamic paths
      const paths = new Set<string>();
      const pathBytes = new Map<string, Uint8Array>();
      for (let n = r.uvarint(); n > 0; n--) {
        const b = r.stringBytes();
        const p = pathDecoder.decode(b);
        if (paths.has(p)) {
          throw new DecodeError(`JSON paths that are not valid UTF-8 read as the same path ${p}`);
        }
        paths.add(p);
        if (p.includes("\uFFFD") && byBytes(pathEncoder.encode(p), b) !== 0)
          pathBytes.set(p, b.slice());
      }
      for (const c of this.typed) c.readPrefix(r);
      const dynamic = new Map<string, DynamicColumn>();
      for (const p of paths) {
        const d = new DynamicColumn();
        d.readPrefix(r);
        dynamic.set(p, d);
      }
      this.shared.readPrefix(r);
      this.dynamic = dynamic;
      this.pathBytes = pathBytes;
      this.addedAt.clear();
    } catch (e) {
      r.offset = begin;
      throw e;
    }
  }

  /** @internal Writes the V1 prefix, as the server sends it to this client. */
  writePrefix(w: ByteWriter): void {
    if (this.dynamic.size > this.maxDynamicPaths) this.limitPaths();
    const paths = this.dynamicPaths();
    w.u64(V1);
    w.uvarint(paths.length);
    w.uvarint(paths.length);
    for (const p of paths) {
      const b = this.pathBytes.get(p);
      if (b === undefined) w.string(p);
      else {
        w.uvarint(b.length);
        w.bytes(b);
      }
    }
    for (const c of this.typed) c.writePrefix(w);
    for (const p of paths) this.dynamic.get(p)?.writePrefix(w);
    this.shared.writePrefix(w);
  }

  /** @internal Atomic: on error the reader is rewound and the column is empty. */
  decode(r: ByteReader, rows: number): void {
    const begin = r.offset;
    try {
      for (const c of this.typed) c.decode(r, rows);
      for (const c of this.dynamic.values()) c.decode(r, rows);
      this.shared.decode(r, rows);
      this.rows = rows;
    } catch (e) {
      r.offset = begin;
      this.reset();
      throw e;
    }
  }

  /** @internal */
  encode(w: ByteWriter): void {
    for (const c of this.typed) c.encode(w);
    for (const p of this.dynamicPaths()) this.dynamic.get(p)?.encode(w);
    this.shared.encode(w);
  }

  /**
   * Moves the dynamic paths past max_dynamic_paths, which only a block that was read has, to shared
   * data: a server before 26.8 can stop on an insert of blocks with more. The first ones stay.
   */
  private limitPaths(): void {
    const named = <T>(path: string, f: () => T): T => {
      try {
        return f();
      } catch (e) {
        if (!(e instanceof TooDeepError)) throw e;
        throw new RangeError(
          `path ${JSON.stringify(path)} does not fit max_dynamic_paths, and in shared data its value would be nested deeper than ${MAX_TYPE_DEPTH} levels`,
        );
      }
    };
    const dynamic = new Map([...this.dynamic].slice(0, this.maxDynamicPaths));
    const moved = [...this.dynamic]
      .slice(this.maxDynamicPaths)
      .map(([p, d]) => ({
        path: this.dynamicPathBytes(p),
        discriminators: d.variant.discriminators,
        write: named(p, () => sharedValueWriter(d)),
        name: p,
      }))
      .sort((a, b) => byBytes(a.path, b.path));
    const keys = new StringColumn();
    const values = new StringColumn();
    const shared = new MapColumn(keys, values);
    const oldKeys = this.shared.keyColumn as StringColumn;
    const oldValues = this.shared.valueColumn as StringColumn;
    const offsets = this.shared.offsets;
    const w = new ByteWriter();
    let j = 0;
    for (let i = 0; i < this.rows; i++) {
      const end = Number(offsets[i]);
      // Both are sorted by path.
      const copyUntil = (path?: Uint8Array): void => {
        for (; j < end; j++) {
          const key = oldKeys.bytesAt(j);
          if (path !== undefined && byBytes(key, path) > 0) return;
          keys.appendBytes(key);
          values.appendBytes(oldValues.bytesAt(j));
        }
      };
      for (const m of moved) {
        if (m.discriminators[i] === 255) continue; // NULL: the row lacks the path
        copyUntil(m.path);
        w.reset();
        named(m.name, () => m.write(w, i));
        keys.appendBytes(m.path);
        values.appendBytes(w.finish());
      }
      copyUntil();
      shared.appendDefault(); // ends the row
    }
    this.dynamic = dynamic;
    this.shared = shared;
  }

  /** Dynamic paths in the order they are written: sorted, as the server writes them. */
  private dynamicPaths(): string[] {
    const paths = [...this.dynamic.keys()];
    if (this.pathBytes.size === 0) return paths.sort(byName);
    return paths.sort((a, b) => byBytes(this.dynamicPathBytes(a), this.dynamicPathBytes(b)));
  }
}
