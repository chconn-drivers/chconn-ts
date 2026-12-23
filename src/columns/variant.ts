import { DecodeError } from "../errors.js";
import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";
import { createColumn } from "./factory.js";
import { ordersAs } from "./server-names.js";
import { hasUnsortedEnum, parseType, type TypeNode } from "./type-parser.js";

/** A Variant or Dynamic row: the type of the value's variant, and the value as that column reads it. */
export interface VariantValue {
  type: string;
  value: unknown;
}

const NULL_DISCRIMINATOR = 255;
/** Discriminators serialization mode; the server writes the basic mode (0) in Native. */
const BASIC_MODE = 0n;

/**
 * UTF-8 byte order (code point order), as ClickHouse sorts variant type names and JSON paths.
 * JavaScript's `<` compares UTF-16 code units, which differs from 0xE000 up.
 */
export function byName(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.codePointAt(i) as number;
    const y = b.codePointAt(i) as number;
    if (x !== y) return x - y;
    if (x > 0xffff) i++;
  }
  return a.length - b.length;
}

/** Type names by spelling: what createColumn names each, or null where it has no column. */
const canonical = new Map<string, string | null>();

/** The name of the column `createColumn(type)` makes, or undefined when it makes none. */
export function canonicalType(type: string): string | undefined {
  let name = canonical.get(type);
  if (name === undefined) {
    try {
      // The column's own name resolves aliases too: Decimal32(2) is Decimal(9, 2).
      name = createColumn(type).type;
    } catch {
      name = null;
    }
    if (canonical.size >= 1024) canonical.clear();
    canonical.set(type, name);
  }
  return name ?? undefined;
}

/** @internal Why the server does not allow `type` inside a Variant (or Dynamic), or undefined. */
export function notAVariantMember(type: string): string | undefined {
  let node: TypeNode;
  try {
    node = parseType(type);
  } catch {
    return undefined;
  }
  const inner = node.args[0];
  const lcNullable =
    node.name === "LowCardinality" && inner?.kind === "type" && inner.node.name === "Nullable";
  if (node.name === "Nullable" || lcNullable) return "Nullable types are not allowed in a Variant";
  if (node.name === "Variant") return "nested Variant types are not allowed";
  if (node.name === "Dynamic") return "Dynamic is not allowed in a Variant";
  if (node.name === "Nothing") return "Nothing is not allowed in a Variant";
  return undefined;
}

/**
 * Variant(T1, ..., Tn): one discriminator byte per row (255 is NULL) naming the variant that
 * holds the row, then each variant's rows as a column. The variants are kept sorted by type
 * name, the server's order.
 */
export class VariantColumn implements Column<VariantValue | null> {
  private typeName: string;
  private cols: Column<unknown>[];
  private names: string[];
  private disc = new Uint8Array(0);
  /** Row of each row in its variant column. */
  private pos = new Uint32Array(0);
  private len = 0;
  /**
   * The index in `cols` of each variant as the block that the column was made for numbers them, if
   * it does otherwise. Its prefix takes it: any other block has the column's order.
   */
  private sent: number[] | undefined;
  /** `sent` for the data after the prefix read last; `reset` comes between the two in an Array. */
  private reading: number[] | undefined;

  /**
   * `sent` (internal) are the type names of the variants as data to be read has them: its order is
   * kept, as server versions differ in some names and so in the order.
   */
  constructor(variants: Column<unknown>[], sent?: string[]) {
    if (variants.length === 0 || variants.length > NULL_DISCRIMINATOR) {
      throw new RangeError(`Variant needs 1 to ${NULL_DISCRIMINATOR} variants`);
    }
    // No server names an Enum so: the name this driver writes back has its values sorted, and the
    // server then sorts the variants by it.
    const renamed = sent?.some(hasUnsortedEnum) ?? false;
    const order = variants.map((c, i) => ({ c, i, name: (!renamed && sent?.[i]) || c.type }));
    if (sent === undefined || renamed) order.sort((a, b) => byName(a.name, b.name));
    const types = new Set<string>();
    for (const { c } of order) {
      const why = notAVariantMember(c.type);
      if (why !== undefined) throw new RangeError(`${why}: ${c.type}`);
      if (types.has(c.type)) throw new RangeError(`Variant has ${c.type} twice`);
      types.add(c.type);
    }
    if (renamed) {
      this.sent = [];
      for (const [d, o] of order.entries()) this.sent[o.i] = d;
    }
    this.cols = order.map((o) => o.c);
    this.names = order.map((o) => o.name);
    this.typeName = `Variant(${this.cols.map((c) => c.type).join(", ")})`;
  }

  get type(): string {
    return this.typeName;
  }

  get length(): number {
    return this.len;
  }

  /** The variant columns, sorted by type name as the server sorts them. */
  get variants(): readonly Column<unknown>[] {
    return this.cols;
  }

  /** Discriminators: view of exactly `length` rows, the index into `variants` or 255 for NULL. */
  get discriminators(): Uint8Array {
    return this.disc.subarray(0, this.len);
  }

  /** @internal Each row's row in its variant column: view of exactly `length` rows. */
  get positions(): Uint32Array {
    return this.pos.subarray(0, this.len);
  }

  at(i: number): VariantValue | null {
    this.checkIndex(i);
    const d = this.disc[i] as number;
    if (d === NULL_DISCRIMINATOR) return null;
    const col = this.cols[d] as Column<unknown>;
    return { type: col.type, value: col.at(this.pos[i] as number) };
  }

  /** The row's value without its type, or null for NULL. */
  valueAt(i: number): unknown {
    this.checkIndex(i);
    const d = this.disc[i] as number;
    if (d === NULL_DISCRIMINATOR) return null;
    return (this.cols[d] as Column<unknown>).at(this.pos[i] as number);
  }

  /** Appends to the variant whose type is `value.type` (any spelling the type parser reads). */
  append(value: VariantValue | null): void {
    const row = this.length;
    try {
      this.add(value);
    } catch (e) {
      throw atRow(e, row);
    }
  }

  private add(value: VariantValue | null): void {
    if (value === null) {
      this.push(NULL_DISCRIMINATOR, 0);
      return;
    }
    const d = this.indexOf(value.type);
    if (d < 0) throw new RangeError(`${this.type} has no variant ${value.type}`);
    const col = this.cols[d] as Column<unknown>;
    col.append(value.value);
    this.push(d, col.length - 1);
  }

  /** @internal Adds the row whose value was appended to `col`, one of the variants. */
  addRowOf(col: Column<unknown>): void {
    this.push(this.cols.indexOf(col), col.length - 1);
  }

  /** @internal The index of the variant of type `type`, or -1. */
  indexOf(type: string): number {
    let d = this.names.indexOf(type);
    // A name as an old server wrote it can be another type here: JSON(skip UInt8).
    if (d >= 0 && this.cols[d]?.type === type) return d;
    // A type that was read may have another order than createColumn gives it.
    d = this.cols.findIndex((c) => c.type === type);
    if (d >= 0) return d;
    const canonical = canonicalType(type);
    if (canonical === undefined) return -1;
    d = this.cols.findIndex((c) => c.type === canonical);
    return d >= 0 ? d : this.cols.findIndex((c) => canonicalType(c.type) === canonical);
  }

  /**
   * @internal Adds an empty variant in its sorted place, renumbering the rows' discriminators;
   * returns its index.
   */
  addVariant(col: Column<unknown>, name = col.type): number {
    if (this.cols.length === NULL_DISCRIMINATOR) {
      throw new RangeError(`Variant cannot have more than ${NULL_DISCRIMINATOR} variants`);
    }
    const why = notAVariantMember(col.type);
    if (why !== undefined) throw new RangeError(`${why}: ${col.type}`);
    let d = 0;
    while (d < this.names.length && byName(this.names[d] as string, name) < 0) d++;
    this.cols.splice(d, 0, col);
    this.names.splice(d, 0, name);
    for (let i = 0; i < this.len; i++) {
      const v = this.disc[i] as number;
      if (v !== NULL_DISCRIMINATOR && v >= d) this.disc[i] = v + 1;
    }
    this.typeName = `Variant(${this.cols.map((c) => c.type).join(", ")})`;
    return d;
  }

  /** @internal Removes `gone`, variants with no rows, renumbering the rows. */
  drop(gone: ReadonlySet<Column<unknown>>): void {
    const to: number[] = [];
    const cols: Column<unknown>[] = [];
    const names: string[] = [];
    this.cols.forEach((c, d) => {
      if (gone.has(c)) return;
      to[d] = cols.length;
      cols.push(c);
      names.push(this.names[d] as string);
    });
    if (cols.length === this.cols.length) return;
    for (let i = 0; i < this.len; i++) {
      const d = this.disc[i] as number;
      if (d !== NULL_DISCRIMINATOR) this.disc[i] = to[d] as number;
    }
    this.cols = cols;
    this.names = names;
    this.typeName = `Variant(${cols.map((c) => c.type).join(", ")})`;
  }

  /** @internal The default of Variant is NULL. */
  appendDefault(): void {
    this.push(NULL_DISCRIMINATOR, 0);
  }

  /** @internal */
  truncate(length: number): void {
    if (length < 0 || length > this.len) {
      throw new RangeError(`cannot truncate to ${length}: length is ${this.len}`);
    }
    const drop = new Array<number>(this.cols.length).fill(0);
    for (let i = length; i < this.len; i++) {
      const d = this.disc[i] as number;
      if (d !== NULL_DISCRIMINATOR) drop[d] = (drop[d] as number) + 1;
    }
    this.cols.forEach((c, d) => {
      c.truncate(c.length - (drop[d] as number));
    });
    this.len = length;
  }

  reset(): void {
    this.len = 0;
    this.sent = undefined;
    for (const c of this.cols) c.reset();
  }

  /** @internal */
  readPrefix(r: ByteReader): void {
    const begin = r.offset;
    this.reading = this.sent;
    this.sent = undefined;
    try {
      const mode = r.u64();
      if (mode !== BASIC_MODE) {
        throw new DecodeError(`unsupported Variant discriminators serialization mode ${mode}`);
      }
      for (const c of this.sentCols()) c.readPrefix(r);
    } catch (e) {
      r.offset = begin;
      throw e;
    }
  }

  /** @internal */
  writePrefix(w: ByteWriter): void {
    // Types that were read have the order of the server they came from.
    const types = this.cols.map((c) => c.type);
    if (w.server !== undefined && !ordersAs(types, w.server)) {
      const { major, minor } = w.server;
      throw new RangeError(
        `server ${major}.${minor} orders these types differently: ${types.join(", ")}`,
      );
    }
    w.u64(BASIC_MODE);
    for (const c of this.cols) c.writePrefix(w);
  }

  /** @internal Atomic: on error the reader is rewound and the column is empty. */
  decode(r: ByteReader, rows: number): void {
    const begin = r.offset;
    try {
      const src = r.bytes(rows);
      const n = this.cols.length;
      const counts = new Array<number>(n).fill(0);
      const pos = new Uint32Array(rows);
      for (let i = 0; i < rows; i++) {
        const d = src[i] as number;
        if (d === NULL_DISCRIMINATOR) continue;
        if (d >= n)
          throw new DecodeError(`Variant discriminator ${d} out of range for ${n} variants`);
        pos[i] = counts[d] as number;
        counts[d] = (counts[d] as number) + 1;
      }
      this.sentCols().forEach((c, d) => {
        c.decode(r, counts[d] as number);
      });
      const sent = this.reading;
      // 255 (NULL) has no entry.
      this.disc = sent === undefined ? src.slice() : src.map((d) => sent[d] ?? d);
      this.pos = pos;
      this.len = rows;
    } catch (e) {
      r.offset = begin;
      this.reset();
      throw e;
    }
  }

  /** @internal */
  encode(w: ByteWriter): void {
    w.bytes(this.discriminators);
    for (const c of this.cols) c.encode(w);
  }

  private sentCols(): Column<unknown>[] {
    return this.reading?.map((d) => this.cols[d] as Column<unknown>) ?? this.cols;
  }

  private checkIndex(i: number): void {
    if (i < 0 || i >= this.len) {
      throw new RangeError(`index ${i} out of range [0, ${this.len})`);
    }
  }

  private push(d: number, row: number): void {
    if (this.len === this.disc.length) {
      const cap = Math.max(this.len * 2, 16);
      const disc = new Uint8Array(cap);
      disc.set(this.disc.subarray(0, this.len));
      const pos = new Uint32Array(cap);
      pos.set(this.pos.subarray(0, this.len));
      this.disc = disc;
      this.pos = pos;
    }
    this.disc[this.len] = d;
    this.pos[this.len++] = row;
  }
}
