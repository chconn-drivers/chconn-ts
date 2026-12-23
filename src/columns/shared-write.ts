import { UnsupportedTypeError } from "../errors.js";
import { ByteWriter } from "../internal/bytes.js";
import { ArrayColumn } from "./array.js";
import type { Column } from "./column.js";
import { DynamicColumn } from "./dynamic.js";
import { JsonColumn } from "./json.js";
import { LowCardinalityColumn } from "./low-cardinality.js";
import { MapColumn } from "./map.js";
import { NothingColumn } from "./nothing.js";
import { NullableColumn } from "./nullable.js";
import {
  DECIMAL_BITS,
  GEO_ARRAYS,
  INTERVAL_KINDS,
  SharedVariantColumn,
  SIMPLE_TAGS,
} from "./shared-variant.js";
import { StringColumn } from "./string.js";
import { TupleColumn } from "./tuple.js";
import { formatType, parseType, type TypeArg, type TypeNode } from "./type-parser.js";
import { VariantColumn } from "./variant.js";

// The writing side of shared-variant.ts, for a column of any type: a row's binary value is made of
// the column's own storage, not of JS values, which hold less than some types (DateTime64(9)).

type WriteRow = (w: ByteWriter, row: number) => void;

const NULL_DISCRIMINATOR = 255;

function writeType(w: ByteWriter, t: TypeNode): void {
  const { name, args } = t;
  const num = (i: number): number => {
    const a = args[i];
    return a?.kind === "number" ? a.value : 0;
  };
  const inner = (a: TypeArg | undefined): void => {
    if (a?.kind !== "type" && a?.kind !== "named") throw new UnsupportedTypeError(formatType(t));
    writeType(w, a.node);
  };
  const timezone = args.find((a) => a.kind === "string");
  const simple = SIMPLE_TAGS.get(name);
  if (simple !== undefined && timezone === undefined) {
    w.u8(simple);
    return;
  }
  if (name === "Point" || GEO_ARRAYS[name] !== undefined) {
    w.u8(0x2c);
    w.string(name);
    return;
  }
  if (name.startsWith("Interval")) {
    w.u8(0x22);
    w.u8(INTERVAL_KINDS.indexOf(name.slice("Interval".length)));
    return;
  }
  switch (name) {
    case "DateTime":
      w.u8(0x12);
      w.string(timezone?.value ?? "");
      return;
    case "DateTime64":
      w.u8(timezone === undefined ? 0x13 : 0x14);
      w.u8(num(0));
      if (timezone !== undefined) w.string(timezone.value);
      return;
    case "Time64":
      w.u8(0x34);
      w.u8(num(0));
      return;
    case "FixedString":
      w.u8(0x16);
      w.uvarint(num(0));
      return;
    case "Decimal": {
      const p = num(0);
      w.u8(DECIMAL_BITS[p <= 9 ? 0 : p <= 18 ? 1 : p <= 38 ? 2 : 3] as number);
      w.u8(p);
      w.u8(num(1));
      return;
    }
    case "Enum8":
    case "Enum16":
      w.u8(name === "Enum8" ? 0x17 : 0x18);
      w.uvarint(args.length);
      for (const a of args) {
        if (a.kind !== "enum") continue;
        w.string(a.name);
        if (name === "Enum8") w.u8(a.value & 0xff);
        else w.u16(a.value & 0xffff);
      }
      return;
    case "Nullable":
      w.u8(0x23);
      inner(args[0]);
      return;
    case "LowCardinality":
      w.u8(0x26);
      inner(args[0]);
      return;
    case "Array":
      w.u8(0x1e);
      inner(args[0]);
      return;
    case "Map":
      w.u8(0x27);
      inner(args[0]);
      inner(args[1]);
      return;
    case "Variant":
      w.u8(0x2a);
      w.uvarint(args.length);
      for (const a of args) inner(a);
      return;
    case "Tuple":
    case "Nested": {
      const named = args[0]?.kind === "named";
      w.u8(name === "Nested" ? 0x2f : named ? 0x20 : 0x1f);
      w.uvarint(args.length);
      for (const a of args) {
        if (a.kind === "named") w.string(a.name);
        inner(a);
      }
      return;
    }
    case "Dynamic":
      w.u8(0x2b);
      w.u8(settingOf(args, "max_types", 32));
      return;
    case "JSON": {
      w.u8(0x30);
      w.u8(0); // serialization version
      w.uvarint(settingOf(args, "max_dynamic_paths", 1024));
      w.u8(settingOf(args, "max_dynamic_types", 32));
      const typed = args.filter((a) => a.kind === "named");
      w.uvarint(typed.length);
      for (const a of typed) {
        w.string(a.name);
        writeType(w, a.node);
      }
      for (const regexp of [false, true]) {
        const skips = args.filter((a) => a.kind === "skip" && a.regexp === regexp);
        w.uvarint(skips.length);
        for (const a of skips) if (a.kind === "skip") w.string(a.value);
      }
      return;
    }
  }
  throw new UnsupportedTypeError(formatType(t));
}

function settingOf(args: TypeArg[], name: string, byDefault: number): number {
  for (const a of args) if (a.kind === "setting" && a.name === name) return a.value;
  return byDefault;
}

/** Writes the elements [start, end) of a row with cumulative offsets. */
function elements(offsets: BigUint64Array, write: WriteRow): WriteRow {
  return (w, row) => {
    const end = Number(offsets[row]);
    let i = row === 0 ? 0 : Number(offsets[row - 1]);
    w.uvarint(end - i);
    for (; i < end; i++) write(w, i);
  };
}

/** Writes rows of `c`, as it is now, in ClickHouse's binary (RowBinary) encoding. */
function rowWriter(c: Column<unknown>): WriteRow {
  if (c instanceof StringColumn) {
    return (w, row) => {
      const b = c.bytesAt(row);
      w.uvarint(b.length);
      w.bytes(b);
    };
  }
  if (c instanceof NullableColumn) {
    const inner = rowWriter(c.inner);
    const nulls = c.nulls;
    return (w, row) => {
      const isNull = nulls[row] !== 0;
      w.u8(isNull ? 1 : 0);
      if (!isNull) inner(w, row);
    };
  }
  if (c instanceof LowCardinalityColumn) {
    const inner = rowWriter(c.dictionary);
    const indices = c.indices;
    // Dictionary key 0 is NULL.
    const nullable = c.type.startsWith("LowCardinality(Nullable(");
    return (w, row) => {
      const key = indices[row] as number;
      if (nullable) w.u8(key === 0 ? 1 : 0);
      if (!nullable || key !== 0) inner(w, key);
    };
  }
  if (c instanceof ArrayColumn) return elements(c.offsets, rowWriter(c.inner));
  if (c instanceof MapColumn) {
    const key = rowWriter(c.keyColumn);
    const value = rowWriter(c.valueColumn);
    return elements(c.offsets, (w, row) => {
      key(w, row);
      value(w, row);
    });
  }
  if (c instanceof TupleColumn) {
    const parts = c.elements.map(rowWriter);
    return (w, row) => {
      for (const write of parts) write(w, row);
    };
  }
  if (c instanceof VariantColumn) {
    const variants = c.variants.map(rowWriter);
    const [disc, pos] = [c.discriminators, c.positions];
    return (w, row) => {
      const d = disc[row] as number;
      w.u8(d);
      if (d !== NULL_DISCRIMINATOR) variants[d]?.(w, pos[row] as number);
    };
  }
  if (c instanceof DynamicColumn) return sharedValueWriter(c);
  if (c instanceof JsonColumn) return json(c);
  if (c instanceof NothingColumn) return () => {};
  // Fixed-width types: the binary value is the row's bytes in Native.
  const w = new ByteWriter();
  c.encode(w);
  const bytes = w.finish();
  const width = bytes.length / c.length;
  return (w, row) => w.range(bytes, row * width, (row + 1) * width);
}

function json(c: JsonColumn): WriteRow {
  const typed = c.typedColumns.map(([p, col]) => [p, rowWriter(col)] as const);
  const dynamic = [...c.dynamicColumns].map(([p, d]) => ({
    path: c.dynamicPathBytes(p),
    disc: d.variant.discriminators,
    write: sharedValueWriter(d),
  }));
  const offsets = c.sharedData.offsets;
  const keys = c.sharedData.keyColumn as StringColumn;
  const values = c.sharedData.valueColumn as StringColumn;
  const string = (w: ByteWriter, b: Uint8Array): void => {
    w.uvarint(b.length);
    w.bytes(b);
  };
  return (w, row) => {
    const own = dynamic.filter((d) => d.disc[row] !== NULL_DISCRIMINATOR);
    const end = Number(offsets[row]);
    let i = row === 0 ? 0 : Number(offsets[row - 1]);
    w.uvarint(typed.length + own.length + end - i);
    for (const [path, write] of typed) {
      w.string(path);
      write(w, row);
    }
    for (const d of own) {
      string(w, d.path);
      d.write(w, row);
    }
    for (; i < end; i++) {
      string(w, keys.bytesAt(i));
      w.bytes(values.bytesAt(i));
    }
  };
}

/**
 * @internal Writes a row of `d` as Dynamic and JSON store a value outside their columns: the bytes
 * `decodeSharedValue` reads. UnsupportedTypeError for a type they cannot be written in.
 */
export function sharedValueWriter(d: DynamicColumn): WriteRow {
  const { variants, discriminators: disc, positions: pos } = d.variant;
  const writers = variants.map((c): WriteRow => {
    // Already such bytes.
    if (c instanceof SharedVariantColumn) return (w, row) => w.bytes(c.inner.bytesAt(row));
    if (c.length === 0) return () => {};
    const t = new ByteWriter();
    writeType(t, parseType(c.type));
    const type = t.finish();
    const write = rowWriter(c);
    return (w, row) => {
      w.bytes(type);
      write(w, row);
    };
  });
  return (w, row) => {
    const k = disc[row] as number;
    if (k === NULL_DISCRIMINATOR)
      w.u8(0); // Nothing
    else writers[k]?.(w, pos[row] as number);
  };
}
