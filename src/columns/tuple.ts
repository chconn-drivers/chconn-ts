import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";
import { quoteIdent } from "./type-parser.js";

type Row = unknown[] | Record<string, unknown>;

/**
 * Tuple(...): elements are encoded one column after another. Unnamed tuples
 * use arrays, named tuples use objects. The empty `Tuple()` has no elements and
 * is one byte per row on the wire, which the server writes as `'0'` and never reads.
 */
export class TupleColumn implements Column<Row> {
  readonly type: string;
  readonly elements: ReadonlyArray<Column<unknown>>;
  private readonly names: readonly string[] | undefined;
  /** Row count of the empty Tuple(), which has no element to hold it. */
  private rows = 0;

  /** `type` replaces the Tuple(...) string, for an alias such as Point. */
  constructor(elements: Column<unknown>[], names?: string[], type?: string) {
    if (names !== undefined && names.length !== elements.length) {
      throw new RangeError(`Tuple has ${elements.length} elements but ${names.length} names`);
    }
    this.elements = elements;
    // No names is the unnamed empty Tuple(), whose rows are [].
    this.names = names?.length === 0 ? undefined : names;
    const parts = elements.map((e, i) =>
      names ? `${quoteIdent(names[i] as string)} ${e.type}` : e.type,
    );
    this.type = type ?? `Tuple(${parts.join(", ")})`;
  }

  get length(): number {
    return this.elements[0]?.length ?? this.rows;
  }

  at(i: number): Row {
    if (i < 0 || i >= this.length) {
      throw new RangeError(`index ${i} out of range [0, ${this.length})`);
    }
    const names = this.names;
    if (names === undefined) return this.elements.map((e) => e.at(i));
    const out: Record<string, unknown> = {};
    for (let k = 0; k < names.length; k++) {
      const key = names[k] as string;
      const v = (this.elements[k] as Column<unknown>).at(i);
      if (key === "__proto__") {
        Object.defineProperty(out, key, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        out[key] = v;
      }
    }
    return out;
  }

  append(value: Row): void {
    const row = this.length;
    try {
      this.add(value);
    } catch (e) {
      throw atRow(e, row);
    }
  }

  private add(value: Row): void {
    const names = this.names;
    const n = this.elements.length;
    let parts: unknown[];
    if (names === undefined) {
      if (!Array.isArray(value) || value.length !== n) {
        throw new RangeError(`${this.type} expects an array of ${n} values`);
      }
      parts = value;
    } else {
      if (Array.isArray(value) || typeof value !== "object" || value === null) {
        throw new RangeError(`${this.type} expects an object`);
      }
      parts = names.map((k) => {
        if (!Object.hasOwn(value, k)) throw new RangeError(`${this.type} value is missing '${k}'`);
        return value[k];
      });
    }
    const before = this.length;
    try {
      for (let k = 0; k < n; k++) (this.elements[k] as Column<unknown>).append(parts[k]);
    } catch (e) {
      for (const el of this.elements) el.truncate(before);
      throw e;
    }
    this.rows++;
  }

  /** @internal Element defaults. */
  appendDefault(masked?: boolean): void {
    const before = this.length;
    try {
      for (const e of this.elements) e.appendDefault(masked);
    } catch (e) {
      for (const el of this.elements) el.truncate(before);
      throw e;
    }
    this.rows++;
  }

  /** @internal */
  truncate(length: number): void {
    if (length < 0 || length > this.length) {
      throw new RangeError(`cannot truncate to ${length}: length is ${this.length}`);
    }
    for (const e of this.elements) e.truncate(length);
    this.rows = length;
  }

  reset(): void {
    for (const e of this.elements) e.reset();
    this.rows = 0;
  }

  /** @internal */
  readPrefix(r: ByteReader): void {
    for (const e of this.elements) e.readPrefix(r);
  }

  /** @internal */
  writePrefix(w: ByteWriter): void {
    for (const e of this.elements) e.writePrefix(w);
  }

  /** @internal Atomic: on error the reader is rewound and the column is empty. */
  decode(r: ByteReader, rows: number): void {
    const begin = r.offset;
    try {
      this.rows = 0;
      if (this.elements.length === 0) r.skip(rows);
      for (const e of this.elements) e.decode(r, rows);
      this.rows = rows;
    } catch (e) {
      r.offset = begin;
      this.reset();
      throw e;
    }
  }

  /** @internal */
  encode(w: ByteWriter): void {
    if (this.elements.length === 0) w.bytes(new Uint8Array(this.rows).fill(0x30));
    for (const e of this.elements) e.encode(w);
  }
}
