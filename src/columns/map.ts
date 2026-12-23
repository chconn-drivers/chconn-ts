import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import { Offsets } from "./array.js";
import type { Column } from "./column.js";

/** The [key, value] pairs of `v`, an array of them or another iterable; undefined if it has none. */
function pairsOf(v: unknown): [unknown, unknown][] | undefined {
  if (
    typeof v === "string" ||
    typeof (v as Iterable<unknown> | null)?.[Symbol.iterator] !== "function"
  )
    return undefined;
  const pairs = Array.isArray(v) ? v : [...(v as Iterable<unknown>)];
  return pairs.every((e) => Array.isArray(e) && e.length === 2) ? pairs : undefined;
}

/**
 * Key types of which two keys of a Map stay two: they store each as given, or are read as objects
 * (a Date), which a Map keeps apart.
 */
const EXACT_KEYS = /^(?:LowCardinality\()?(?:String|FixedString|U?Int\d+|Bool|Date)/;

/** Map(K, V): offsets, then the keys column, then the values column. */
export class MapColumn<K, V> implements Column<Map<K, V>> {
  readonly type: string;
  readonly keyColumn: Column<K>;
  readonly valueColumn: Column<V>;
  private readonly offs = new Offsets();
  private readonly exactKeys: boolean;

  constructor(keys: Column<K>, values: Column<V>) {
    this.keyColumn = keys;
    this.valueColumn = values;
    this.exactKeys = EXACT_KEYS.test(keys.type);
    this.type = `Map(${keys.type}, ${values.type})`;
  }

  get length(): number {
    return this.offs.length;
  }

  /** Cumulative end offsets: view of exactly `length` rows. */
  get offsets(): BigUint64Array {
    return this.offs.view;
  }

  at(i: number): Map<K, V> {
    this.offs.checkIndex(i);
    const end = this.offs.end(i);
    const out = new Map<K, V>();
    for (let j = this.offs.start(i); j < end; j++)
      out.set(this.keyColumn.at(j), this.valueColumn.at(j));
    return out;
  }

  append(value: Map<K, V>): void {
    const pairs = value instanceof Map ? value : (pairsOf(value) as [K, V][] | undefined);
    if (pairs === undefined) {
      throw atRow(new RangeError(`${this.type} expects a Map`), this.length);
    }
    const before = this.keyColumn.length;
    try {
      for (const [k, v] of pairs) {
        this.keyColumn.append(k);
        this.valueColumn.append(v);
      }
      if (!this.exactKeys || !(value instanceof Map)) this.checkKeys(before);
    } catch (e) {
      this.keyColumn.truncate(before);
      this.valueColumn.truncate(before);
      throw atRow(e, this.length);
    }
    this.offs.push(this.keyColumn.length);
  }

  /** RangeError when two keys from row `from` of the key column on are the same: a Map has one. */
  private checkKeys(from: number): void {
    const seen = new Set<K>();
    for (let i = from; i < this.keyColumn.length; i++) {
      const k = this.keyColumn.at(i);
      if (seen.has(k)) {
        const text = typeof k === "string" ? JSON.stringify(k) : String(k);
        throw new RangeError(`${this.type} has the key ${text} twice`);
      }
      seen.add(k);
    }
  }

  /** @internal An empty map. */
  appendDefault(): void {
    this.offs.push(this.keyColumn.length);
  }

  /** @internal */
  truncate(length: number): void {
    this.offs.truncate(length);
    const n = length === 0 ? 0 : this.offs.end(length - 1);
    this.keyColumn.truncate(n);
    this.valueColumn.truncate(n);
  }

  reset(): void {
    this.offs.reset();
    this.keyColumn.reset();
    this.valueColumn.reset();
  }

  /** @internal */
  readPrefix(r: ByteReader): void {
    this.keyColumn.readPrefix(r);
    this.valueColumn.readPrefix(r);
  }

  /** @internal */
  writePrefix(w: ByteWriter): void {
    this.keyColumn.writePrefix(w);
    this.valueColumn.writePrefix(w);
  }

  /** @internal Atomic: on error the reader is rewound and the column is empty. */
  decode(r: ByteReader, rows: number): void {
    const begin = r.offset;
    try {
      this.keyColumn.reset();
      this.valueColumn.reset();
      const n = this.offs.decode(r, rows);
      this.keyColumn.decode(r, n);
      this.valueColumn.decode(r, n);
    } catch (e) {
      r.offset = begin;
      this.reset();
      throw e;
    }
  }

  /** @internal */
  encode(w: ByteWriter): void {
    this.offs.encode(w);
    this.keyColumn.encode(w);
    this.valueColumn.encode(w);
  }
}
