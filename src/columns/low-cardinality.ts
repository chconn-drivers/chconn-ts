import { DecodeError } from "../errors.js";
import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";
import { SimpleAggregateFunctionColumn } from "./simple-aggregate.js";
import { StringColumn } from "./string.js";

const KEYS_SERIALIZATION_VERSION = 1n;
const NEED_GLOBAL_DICTIONARY = 1 << 8;
const HAS_ADDITIONAL_KEYS = 1 << 9;
// chconn always sets both of these when writing; matched for byte-identical output.
const WRITE_FLAGS = HAS_ADDITIONAL_KEYS | (1 << 10);
const INDEX_BYTES = [1, 2, 4, 8] as const;
const encoder = new TextEncoder();

/** The key of -0 in a column of floats: a Map takes it for 0. The server makes both 0; `at` does not. */
const NEGATIVE_ZERO = Symbol("-0");

/** Map key for deduplicating dictionary values. */
function dedupeKey(v: unknown, type: string): string | number | bigint | boolean {
  switch (typeof v) {
    case "string":
    case "number":
    case "bigint":
    case "boolean":
      return v;
  }
  if (v instanceof Date) return v.getTime();
  if (v instanceof Uint8Array) {
    let s = "";
    for (let i = 0; i < v.length; i += 8192) {
      s += String.fromCharCode(...v.subarray(i, i + 8192));
    }
    return s;
  }
  throw new RangeError(`${String(v)} is not a valid ${type}`);
}

/** A row of a LowCardinality column: `T`, or `T | null` when nullable. */
type LCRow<T, N extends boolean> = N extends true ? T | null : T;

/**
 * LowCardinality(T) / LowCardinality(Nullable(T)): a dictionary of distinct values
 * plus per-row indices. When nullable, dictionary key 0 is the null placeholder.
 * Writes the same bytes as chconn (flags, index width and key order).
 */
export class LowCardinalityColumn<T, N extends boolean = false> implements Column<LCRow<T, N>> {
  readonly type: string;
  readonly dictionary: Column<T>;
  private readonly nullable: boolean;
  private readonly floats: boolean;
  /** The dictionary, if it holds strings. */
  private readonly strings: StringColumn | undefined;
  private idx = new Uint32Array(0);
  private len = 0;
  private keys = new Map<unknown, number>();
  /**
   * `keys` of the values that are objects, a Date or bytes: their keys are numbers and strings too,
   * which a value of the wrong kind could match.
   */
  private objectKeys = new Map<unknown, number>();
  /** False after decode: `keys` must be rebuilt from the dictionary before use. */
  private keysValid = true;
  /** The row that added each key, from key `firstAdded` on: the ones before were read. */
  private addedAt = new Uint32Array(0);
  /**
   * What `keys` or `objectKeys` has for each of these: made of the value as given, where the
   * dictionary can hold another one (1.1 as a Float32).
   */
  private addedKeys: unknown[] = [];
  private firstAdded = 0;
  /**
   * Dictionary values already read by `at`, by key: decoding a string once per key, not per row.
   * Only primitives, so rows never share an object. Cleared whenever the dictionary is replaced;
   * appends keep it valid.
   */
  private decoded: unknown[] = [];

  /** `nullable` (default false) makes this LowCardinality(Nullable(T)). */
  constructor(dictionary: Column<T>, nullable?: N) {
    this.dictionary = dictionary;
    this.nullable = nullable === true;
    let stored: Column<unknown> = dictionary;
    while (stored instanceof SimpleAggregateFunctionColumn) stored = stored.inner;
    this.floats = /^B?Float/.test(stored.type);
    this.strings = stored instanceof StringColumn ? stored : undefined;
    this.type = this.nullable
      ? `LowCardinality(Nullable(${dictionary.type}))`
      : `LowCardinality(${dictionary.type})`;
    this.resetDictionary();
  }

  get length(): number {
    return this.len;
  }

  /** Index typed array view of exactly `length` rows (dictionary keys; 0 is null when nullable). */
  get indices(): Uint32Array {
    return this.idx.subarray(0, this.len);
  }

  at(i: number): LCRow<T, N> {
    if (i < 0 || i >= this.len) {
      throw new RangeError(`index ${i} out of range [0, ${this.len})`);
    }
    const k = this.idx[i] as number;
    if (this.nullable && k === 0) return null as LCRow<T, N>;
    let v = this.decoded[k] as T | undefined;
    if (v === undefined) {
      v = this.dictionary.at(k);
      if (typeof v !== "object") this.decoded[k] = v;
    }
    return v;
  }

  append(value: LCRow<T, N>): void {
    if (this.nullable && value === null) {
      this.push(0);
      return;
    }
    let key: number;
    try {
      key = this.keyFor(value as T);
    } catch (e) {
      throw atRow(e, this.len); // not the dictionary's row
    }
    this.push(key);
  }

  /** @internal Nullable: null; otherwise the dictionary type's default. */
  appendDefault(): void {
    if (this.nullable) {
      this.push(0);
      return;
    }
    this.ensureKeys();
    const n = this.dictionary.length;
    this.dictionary.appendDefault();
    const v = this.dictionary.at(n);
    const key = this.keyOf(v);
    const keys = this.keysOf(v);
    const existing = keys.get(key);
    if (existing === undefined) {
      keys.set(key, n);
      this.added(n, key);
      this.push(n);
    } else {
      this.dictionary.truncate(n);
      this.push(existing);
    }
  }

  /** @internal Also drops the dictionary keys that the dropped rows added. */
  truncate(length: number): void {
    if (length < 0 || length > this.len) {
      throw new RangeError(`cannot truncate to ${length}: length is ${this.len}`);
    }
    this.len = length;
    let keep = this.dictionary.length;
    while (keep > this.firstAdded && (this.addedAt[keep - 1] as number) >= length) keep--;
    if (keep === this.dictionary.length) return;
    for (let k = keep; k < this.dictionary.length; k++) {
      const key = this.addedKeys[k - this.firstAdded];
      for (const keys of [this.keys, this.objectKeys]) if (keys.get(key) === k) keys.delete(key);
    }
    this.addedKeys.length = keep - this.firstAdded;
    this.dictionary.truncate(keep);
    this.decoded.length = Math.min(this.decoded.length, keep);
  }

  reset(): void {
    this.len = 0;
    this.resetDictionary();
  }

  /** @internal */
  readPrefix(r: ByteReader): void {
    const begin = r.offset;
    try {
      const version = r.u64();
      if (version !== KEYS_SERIALIZATION_VERSION) {
        throw new DecodeError(`unsupported LowCardinality keys serialization version ${version}`);
      }
      this.dictionary.readPrefix(r);
    } catch (e) {
      r.offset = begin;
      throw e;
    }
  }

  /** @internal */
  writePrefix(w: ByteWriter): void {
    w.u64(KEYS_SERIALIZATION_VERSION);
    this.dictionary.writePrefix(w);
  }

  /** @internal Atomic: on error the reader is rewound and the column is empty. */
  decode(r: ByteReader, rows: number): void {
    const begin = r.offset;
    try {
      if (rows === 0) {
        this.len = 0;
        this.resetDictionary();
        return;
      }
      this.decodeBlock(r, rows);
    } catch (e) {
      r.offset = begin;
      this.reset();
      throw e;
    }
  }

  /** @internal */
  encode(w: ByteWriter): void {
    if (this.len === 0) return;
    const n = this.dictionary.length;
    // chconn: floor(log2(keys) / 8), capped at UInt32 (it cannot write wider indices).
    const width = Math.min(2, (31 - Math.clz32(n)) >> 3);
    w.u64(BigInt(WRITE_FLAGS | width));
    w.u64(BigInt(n));
    this.dictionary.encode(w);
    w.u64(BigInt(this.len));
    const idx = this.indices;
    if (width === 0) for (let i = 0; i < idx.length; i++) w.u8(idx[i] as number);
    else if (width === 1) for (let i = 0; i < idx.length; i++) w.u16(idx[i] as number);
    else for (let i = 0; i < idx.length; i++) w.u32(idx[i] as number);
  }

  private decodeBlock(r: ByteReader, rows: number): void {
    const flags = r.u64();
    if (flags & BigInt(NEED_GLOBAL_DICTIONARY)) {
      throw new DecodeError("LowCardinality global dictionaries are not supported");
    }
    if (!(flags & BigInt(HAS_ADDITIONAL_KEYS))) {
      throw new DecodeError("LowCardinality block without additional keys is not supported");
    }
    const indexType = Number(flags & 0xffn);
    if (indexType > 3) throw new DecodeError(`invalid LowCardinality index type ${indexType}`);
    const keyCount = r.u64();
    if (keyCount > 0xffffffffn)
      throw new DecodeError(`LowCardinality key count ${keyCount} too large`);
    this.decoded = [];
    this.dictionary.decode(r, Number(keyCount));
    const count = r.u64();
    if (count !== BigInt(rows)) {
      throw new DecodeError(`LowCardinality index count ${count} does not match ${rows} rows`);
    }
    const width = INDEX_BYTES[indexType] as number;
    const src = r.bytes(rows * width);
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    const idx = new Uint32Array(rows);
    const limit = Number(keyCount);
    for (let i = 0; i < rows; i++) {
      let k: number;
      if (width === 1) k = src[i] as number;
      else if (width === 2) k = dv.getUint16(i * 2, true);
      else if (width === 4) k = dv.getUint32(i * 4, true);
      else {
        const big = dv.getBigUint64(i * 8, true);
        k = big > 0xffffffffn ? Number.MAX_SAFE_INTEGER : Number(big);
      }
      if (k >= limit) {
        throw new DecodeError(`LowCardinality index ${k} out of range for ${limit} keys`);
      }
      idx[i] = k;
    }
    this.idx = idx;
    this.len = rows;
    this.clearKeys();
    this.keysValid = false;
    this.firstAdded = this.dictionary.length;
    this.addedKeys = [];
  }

  private resetDictionary(): void {
    this.decoded = [];
    this.dictionary.reset();
    this.clearKeys();
    this.keysValid = true;
    // Key 0 is the null placeholder: the dictionary's default value.
    if (this.nullable) this.dictionary.appendDefault(true);
    this.firstAdded = this.dictionary.length;
    this.addedKeys = [];
  }

  private keysOf(value: unknown): Map<unknown, number> {
    return typeof value === "object" ? this.objectKeys : this.keys;
  }

  private clearKeys(): void {
    this.keys.clear();
    this.objectKeys.clear();
  }

  private keyOf(value: unknown): unknown {
    if (value === 0 && this.floats && Object.is(value, -0)) return NEGATIVE_ZERO;
    return dedupeKey(value, this.type);
  }

  private ensureKeys(): void {
    if (this.keysValid) return;
    this.clearKeys();
    for (let k = this.nullable ? 1 : 0; k < this.dictionary.length; k++) {
      const v = this.dictionary.at(k);
      if (this.isNotUtf8(k, v)) continue;
      const key = this.keyOf(v);
      const keys = this.keysOf(v);
      if (!keys.has(key)) keys.set(key, k);
    }
    this.keysValid = true;
  }

  /** Whether `v` is only how the bytes of dictionary key `k` read: no string is stored as them. */
  private isNotUtf8(k: number, v: unknown): boolean {
    if (this.strings === undefined || !(v as string).includes("\ufffd")) return false;
    const bytes = this.strings.bytesAt(k);
    const own = encoder.encode(v as string);
    return own.length !== bytes.length || own.some((b, i) => b !== bytes[i]);
  }

  /** Dictionary key for `value`, adding it (in first-appearance order) if new. */
  private keyFor(value: T): number {
    this.ensureKeys();
    // The hot path: no test beyond the one of the type.
    switch (typeof value) {
      case "string":
      case "bigint":
      case "boolean": {
        const existing = this.keys.get(value);
        if (existing !== undefined) return existing;
        return this.addKey(this.keys, value, value);
      }
    }
    const key = this.keyOf(value);
    const keys = this.keysOf(value);
    const existing = keys.get(key);
    if (existing !== undefined) return existing;
    return this.addKey(keys, key, value);
  }

  private addKey(keys: Map<unknown, number>, key: unknown, value: T): number {
    const k = this.dictionary.length;
    this.dictionary.append(value);
    keys.set(key, k);
    this.added(k, key);
    return k;
  }

  /** Notes that the row being appended added key `k`, for `key`. */
  private added(k: number, key: unknown): void {
    if (k >= this.addedAt.length) {
      const next = new Uint32Array(Math.max(k * 2, 16));
      next.set(this.addedAt);
      this.addedAt = next;
    }
    this.addedAt[k] = this.len;
    this.addedKeys.push(key);
  }

  private push(k: number): void {
    if (this.len === this.idx.length) {
      const next = new Uint32Array(Math.max(this.len * 2, 16));
      next.set(this.idx.subarray(0, this.len));
      this.idx = next;
    }
    this.idx[this.len++] = k;
  }
}
