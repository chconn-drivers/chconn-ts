import { DecodeError } from "../errors.js";
import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";
import { createColumn, createSentColumn } from "./factory.js";
import { nameVaries } from "./server-names.js";
import { SharedVariantColumn } from "./shared-variant.js";
import { sharedValueOf } from "./shared-write.js";
import {
  byName,
  canonicalType,
  notAVariantMember,
  VariantColumn,
  type VariantValue,
} from "./variant.js";

// Dynamic serialization versions: V1 also writes a max types count, V2 does not; the flattened
// one (output_format_native_use_flattened_dynamic_and_json_serialization) is not read.
const V1 = 1n;
const V2 = 2n;
const FLATTENED = 3n;

/**
 * Dynamic / Dynamic(max_types=N): a Variant of the types its rows hold plus the SharedVariant,
 * which holds values of the types beyond max_types. The types are listed in the column's
 * serialization prefix, so they can change from block to block.
 */
export class DynamicColumn implements Column<VariantValue | null> {
  readonly type: string;
  private shared = new SharedVariantColumn();
  private v = new VariantColumn([this.shared]);
  /** The types that rows of this block added, each with the first of these rows. */
  private addedAt = new Map<Column<unknown>, number>();
  /**
   * The types, by the name given, that server versions name and so may order differently: their
   * values go to the shared variant, which has no order. Each column holds one value at a time.
   */
  private unordered = new Map<string, Column<unknown>>();

  /** `type` is the column's type string (`Dynamic` by default). */
  constructor(type = "Dynamic") {
    this.type = type;
  }

  get length(): number {
    return this.v.length;
  }

  /** The Variant holding the rows; its variants include the SharedVariant. */
  get variant(): VariantColumn {
    return this.v;
  }

  /** `{ type, value }`, or null for NULL. A shared variant value carries its own type. */
  at(i: number): VariantValue | null {
    const v = this.v.at(i);
    if (v === null || v.type !== this.shared.type) return v;
    return v.value as VariantValue | null;
  }

  /** The row's value without its type, or null for NULL. */
  valueAt(i: number): unknown {
    return this.at(i)?.value ?? null;
  }

  /**
   * Appends `value.value` as type `value.type`; a type not seen yet gets a column of its own
   * (any type `createColumn` accepts), or goes to the shared variant if server versions name the
   * type differently (the names `from`, `select` and `values`, the JSON path `skip`). RangeError
   * when the type cannot be created, or has a Variant whose types those versions order differently.
   */
  append(value: VariantValue | null): void {
    const row = this.length;
    const before = row === 0 ? this.startOver() : undefined;
    try {
      this.add(value);
    } catch (e) {
      this.dropAdded(row);
      if (before !== undefined) this.v = before;
      throw atRow(e, row);
    }
  }

  private add(value: VariantValue | null): void {
    if (value === null) {
      this.v.append(null);
      return;
    }
    let d = this.v.indexOf(value.type);
    if (d < 0 || this.v.variants[d] === this.shared) {
      let col = this.unordered.get(value.type);
      if (col !== undefined) {
        this.addShared(col, value.value);
        return;
      }
      try {
        col = createColumn(canonicalType(value.type) ?? value.type);
      } catch (e) {
        throw new RangeError(`Dynamic cannot hold type ${value.type}: ${(e as Error).message}`, {
          cause: e,
        });
      }
      const why = notAVariantMember(col.type);
      if (why !== undefined) throw new RangeError(`${why}: ${col.type}`);
      if (nameVaries(col.type)) {
        this.addShared(col, value.value);
        this.unordered.set(value.type, col);
        return;
      }
      d = this.v.addVariant(col);
      this.addedAt.set(col, this.length);
    }
    this.v.append({ type: (this.v.variants[d] as Column<unknown>).type, value: value.value });
  }

  private addShared(col: Column<unknown>, value: unknown): void {
    try {
      col.append(value);
      this.shared.inner.appendBytes(sharedValueOf(col));
    } finally {
      col.reset();
    }
    this.v.addRowOf(this.shared);
  }

  /** @internal The default of Dynamic is NULL. */
  appendDefault(): void {
    if (this.v.length === 0) this.startOver();
    this.v.appendDefault();
  }

  /** @internal Also drops the types that the dropped rows added. */
  truncate(length: number): void {
    this.v.truncate(length);
    this.dropAdded(length);
  }

  /**
   * A block's types start over: a reset column keeps the last block's for decoding only. Returns the
   * variant with those.
   */
  private startOver(): VariantColumn {
    const before = this.v;
    if (before.variants.length > 1) this.v = new VariantColumn([this.shared]);
    this.addedAt.clear();
    this.unordered.clear();
    return before;
  }

  private dropAdded(length: number): void {
    if (this.addedAt.size === 0) return;
    const gone = new Set<Column<unknown>>();
    for (const [c, row] of this.addedAt) if (row >= length) gone.add(c);
    for (const c of gone) this.addedAt.delete(c);
    this.v.drop(gone);
  }

  reset(): void {
    this.v.reset();
    this.addedAt.clear();
  }

  /** @internal Reads the types list and makes a column for each. */
  readPrefix(r: ByteReader): void {
    const begin = r.offset;
    try {
      const version = r.u64();
      if (version === FLATTENED) {
        throw new DecodeError(
          "the flattened Dynamic serialization is not supported (output_format_native_use_flattened_dynamic_and_json_serialization)",
        );
      }
      if (version !== V1 && version !== V2) {
        throw new DecodeError(`unsupported Dynamic serialization version ${version}`);
      }
      if (version === V1) r.uvarint(); // max types
      const shared = new SharedVariantColumn();
      const names: string[] = [];
      for (let n = r.uvarint(); n > 0; n--) names.push(r.string());
      const cols: Column<unknown>[] = names.map((t) => createSentColumn(t));
      const at = names.filter((t) => byName(t, shared.type) < 0).length;
      const v = new VariantColumn(
        cols.toSpliced(at, 0, shared),
        names.toSpliced(at, 0, shared.type),
      );
      v.readPrefix(r);
      this.shared = shared;
      this.v = v;
      this.addedAt.clear();
    } catch (e) {
      r.offset = begin;
      throw e;
    }
  }

  /** @internal Writes the V1 prefix, as the server sends it to this client. */
  writePrefix(w: ByteWriter): void {
    const types = this.v.variants.filter((c) => c !== this.shared).map((c) => c.type);
    w.u64(V1);
    w.uvarint(types.length);
    w.uvarint(types.length);
    for (const t of types) w.string(t);
    this.v.writePrefix(w);
  }

  /** @internal */
  decode(r: ByteReader, rows: number): void {
    this.v.decode(r, rows);
    this.addedAt.clear();
  }

  /** @internal */
  encode(w: ByteWriter): void {
    this.v.encode(w);
  }
}
