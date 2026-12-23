import { DecodeError } from "../errors.js";
import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import { atRow } from "./append-error.js";
import type { Column } from "./column.js";
import { createColumn, createSentColumn } from "./factory.js";
import { SharedVariantColumn } from "./shared-variant.js";
import { byName, canonicalType, VariantColumn, type VariantValue } from "./variant.js";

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
   * (any type `createColumn` accepts). RangeError when the type cannot be created.
   */
  append(value: VariantValue | null): void {
    const row = this.length;
    try {
      this.add(value);
    } catch (e) {
      throw atRow(e, row);
    }
  }

  private add(value: VariantValue | null): void {
    // A block's types start over: a reset column keeps the last block's for decoding only.
    if (this.v.length === 0) this.v.dropEmpty(this.shared);
    if (value === null) {
      this.v.append(null);
      return;
    }
    let d = this.v.indexOf(value.type);
    if (d < 0 || this.v.variants[d] === this.shared) {
      let col: Column<unknown>;
      try {
        col = createColumn(canonicalType(value.type) ?? value.type);
      } catch (e) {
        throw new RangeError(`Dynamic cannot hold type ${value.type}: ${(e as Error).message}`, {
          cause: e,
        });
      }
      d = this.v.addVariant(col);
    }
    try {
      this.v.append({ type: (this.v.variants[d] as Column<unknown>).type, value: value.value });
    } catch (e) {
      this.v.dropEmpty(this.shared);
      throw e;
    }
  }

  /** @internal The default of Dynamic is NULL. */
  appendDefault(): void {
    if (this.v.length === 0) this.v.dropEmpty(this.shared);
    this.v.appendDefault();
  }

  /** @internal Also drops the types left with no rows. */
  truncate(length: number): void {
    this.v.truncate(length);
    this.v.dropEmpty(this.shared);
  }

  reset(): void {
    this.v.reset();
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
      names.sort(byName);
      const cols: Column<unknown>[] = names.map((t) => createSentColumn(t));
      const at = names.filter((t) => byName(t, shared.type) < 0).length;
      const v = new VariantColumn(
        cols.toSpliced(at, 0, shared),
        names.toSpliced(at, 0, shared.type),
      );
      v.readPrefix(r);
      this.shared = shared;
      this.v = v;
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
  }

  /** @internal */
  encode(w: ByteWriter): void {
    this.v.encode(w);
  }
}
