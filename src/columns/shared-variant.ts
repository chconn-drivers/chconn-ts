import { DecodeError, NeedMoreData, UnsupportedTypeError } from "../errors.js";
import { ByteReader, ByteWriter } from "../internal/bytes.js";
import type { Column } from "./column.js";
import { createColumn, createSentColumn } from "./factory.js";
import { StringColumn } from "./string.js";
import { formatType, MAX_TYPE_DEPTH, type TypeArg, type TypeNode } from "./type-parser.js";
import { byName, type VariantValue } from "./variant.js";

// ClickHouse's binary encoding of data types: one tag byte, then the type's parameters.
const SIMPLE = new Map<number, string>([
  [0x00, "Nothing"],
  [0x01, "UInt8"],
  [0x02, "UInt16"],
  [0x03, "UInt32"],
  [0x04, "UInt64"],
  [0x05, "UInt128"],
  [0x06, "UInt256"],
  [0x07, "Int8"],
  [0x08, "Int16"],
  [0x09, "Int32"],
  [0x0a, "Int64"],
  [0x0b, "Int128"],
  [0x0c, "Int256"],
  [0x0d, "Float32"],
  [0x0e, "Float64"],
  [0x0f, "Date"],
  [0x10, "Date32"],
  [0x11, "DateTime"],
  [0x15, "String"],
  [0x1d, "UUID"],
  [0x28, "IPv4"],
  [0x29, "IPv6"],
  [0x2d, "Bool"],
  [0x31, "BFloat16"],
  [0x32, "Time"],
]);
export const SIMPLE_TAGS = new Map([...SIMPLE].map(([tag, name]) => [name, tag]));
export const DECIMAL_BITS = [0x19, 0x1a, 0x1b, 0x1c];
export const INTERVAL_KINDS = [
  "Nanosecond",
  "Microsecond",
  "Millisecond",
  "Second",
  "Minute",
  "Hour",
  "Day",
  "Week",
  "Month",
  "Quarter",
  "Year",
];
/** Tags of the types a shared value cannot be read as. */
const UNSUPPORTED = new Map<number, string>([
  [0x21, "Set"],
  [0x24, "Function"],
  [0x25, "AggregateFunction"],
]);
/** The tag of a UInt64 parameter of a function. */
export const UINT64_FIELD = 0x01;
/** The geo types that are Arrays, each of the one before it. */
export const GEO_ARRAYS: Record<string, string> = {
  Ring: "Point",
  LineString: "Point",
  MultiLineString: "LineString",
  Polygon: "Ring",
  MultiPolygon: "Polygon",
};

const node = (name: string, args: TypeArg[] = []): TypeNode => ({ name, args });
const typeArg = (n: TypeNode): TypeArg => ({ kind: "type", node: n });

const setting = (name: string, value: number): TypeArg => ({ kind: "setting", name, value });

/** The parameters of a binary-encoded JSON type, written as the server names the type. */
function readJsonType(r: ByteReader, depth: number): TypeNode {
  r.u8(); // serialization version
  const maxPaths = r.uvarint();
  const maxTypes = r.u8();
  const args: TypeArg[] = [];
  // The server's defaults (1024 paths, 32 types) are left out of the name.
  if (maxTypes !== 32) args.push(setting("max_dynamic_types", maxTypes));
  if (maxPaths !== 1024) args.push(setting("max_dynamic_paths", maxPaths));
  // As the server names it: typed paths, SKIPs and SKIP REGEXPs each sorted, without repeats.
  const typed: [string, TypeNode][] = [];
  for (let n = r.uvarint(); n > 0; n--) typed.push([r.string(), readType(r, depth + 1)]);
  typed.sort((a, b) => byName(a[0], b[0]));
  for (const [name, t] of typed) args.push({ kind: "named", name, node: t });
  for (const regexp of [false, true]) {
    const values = new Set<string>();
    for (let n = r.uvarint(); n > 0; n--) values.add(r.string());
    for (const value of [...values].sort(byName)) args.push({ kind: "skip", regexp, value });
  }
  return node("JSON", args);
}

/** SimpleAggregateFunction: the function's name and parameters, then the types of its arguments. */
function readSimpleAggregateType(r: ByteReader, depth: number): TypeNode {
  const fn = node(r.string());
  for (let n = r.uvarint(); n > 0; n--) {
    // The functions it can have take only counts.
    if (r.u8() !== UINT64_FIELD) throw new UnsupportedTypeError("SimpleAggregateFunction");
    fn.args.push({ kind: "number", value: r.uvarint() });
  }
  if (r.uvarint() !== 1) throw new UnsupportedTypeError("SimpleAggregateFunction");
  return node("SimpleAggregateFunction", [typeArg(fn), typeArg(readType(r, depth + 1))]);
}

/** Reads one binary-encoded data type. */
function readType(r: ByteReader, depth: number): TypeNode {
  if (depth > MAX_TYPE_DEPTH) throw new DecodeError(`type nesting deeper than ${MAX_TYPE_DEPTH}`);
  const tag = r.u8();
  const simple = SIMPLE.get(tag);
  if (simple !== undefined) return node(simple);
  const unsupported = UNSUPPORTED.get(tag);
  if (unsupported !== undefined) throw new UnsupportedTypeError(unsupported);
  const inner = (): TypeArg => typeArg(readType(r, depth + 1));
  const decimal = DECIMAL_BITS.indexOf(tag);
  if (decimal >= 0) {
    const precision = r.u8();
    const scale = r.u8();
    return node("Decimal", [
      { kind: "number", value: precision },
      { kind: "number", value: scale },
    ]);
  }
  switch (tag) {
    case 0x12:
      return node("DateTime", [{ kind: "string", value: r.string() }]);
    case 0x13:
      return node("DateTime64", [{ kind: "number", value: r.u8() }]);
    case 0x14: {
      const precision = r.u8();
      return node("DateTime64", [
        { kind: "number", value: precision },
        { kind: "string", value: r.string() },
      ]);
    }
    case 0x16:
      return node("FixedString", [{ kind: "number", value: r.uvarint() }]);
    case 0x17:
    case 0x18: {
      const n = r.uvarint();
      const args: TypeArg[] = [];
      for (let i = 0; i < n; i++) {
        const name = r.string();
        const value = tag === 0x17 ? (r.u8() << 24) >> 24 : (r.u16() << 16) >> 16;
        args.push({ kind: "enum", name, value });
      }
      return node(tag === 0x17 ? "Enum8" : "Enum16", args);
    }
    case 0x1e:
      return node("Array", [inner()]);
    case 0x1f:
    case 0x2a: {
      const args: TypeArg[] = [];
      for (let i = r.uvarint(); i > 0; i--) args.push(inner());
      return node(tag === 0x1f ? "Tuple" : "Variant", args);
    }
    case 0x20:
    case 0x2f: {
      const args: TypeArg[] = [];
      for (let i = r.uvarint(); i > 0; i--) {
        const name = r.string();
        args.push({ kind: "named", name, node: readType(r, depth + 1) });
      }
      return node(tag === 0x20 ? "Tuple" : "Nested", args);
    }
    case 0x22: {
      const kind = INTERVAL_KINDS[r.u8()];
      if (kind === undefined) throw new DecodeError("invalid binary Interval kind");
      return node(`Interval${kind}`);
    }
    case 0x23:
      return node("Nullable", [inner()]);
    case 0x26:
      return node("LowCardinality", [inner()]);
    case 0x27:
      return node("Map", [inner(), inner()]);
    case 0x2c:
      return node(r.string());
    case 0x34:
      return node("Time64", [{ kind: "number", value: r.u8() }]);
    case 0x2b: {
      const maxTypes = r.u8();
      return node("Dynamic", maxTypes === 32 ? [] : [setting("max_types", maxTypes)]);
    }
    case 0x2e:
      return readSimpleAggregateType(r, depth);
    case 0x30:
      return readJsonType(r, depth);
  }
  throw new UnsupportedTypeError(`binary type 0x${tag.toString(16).padStart(2, "0")}`);
}

/** Columns that read one scalar value, by type; emptied once it holds SCRATCH_MAX types. */
const scratch = new Map<string, Column<unknown>>();
const SCRATCH_MAX = 64;

/** @internal The number of cached scratch columns, for tests. */
export const sharedScratchSize = (): number => scratch.size;

const setOwn = (obj: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
};

/**
 * @internal The nested object of a JSON row, from its paths and values in any order. A JSON can hold
 * a value at a path and paths below it, which a nested object cannot: the value then keeps its key,
 * and the paths below it are dotted keys next to it, `{ a: 1, "a.b": 2 }`, which `append` takes as
 * the same paths. An object that is itself a value is not told apart when it is appended again.
 */
export function objectFromPaths(leaves: [path: string, value: unknown][]): Record<string, unknown> {
  // A path sorts before the paths below it.
  leaves.sort((a, b) => byName(a[0], b[0]));
  const out: Record<string, unknown> = {};
  /** Objects made here of paths, unlike an object that is the value of a path. */
  const made = new Set<unknown>();
  let before: string | undefined;
  for (const [path, value] of leaves) {
    if (path === before) {
      throw new DecodeError(`JSON paths that are not valid UTF-8 read as the same path ${path}`);
    }
    before = path;
    const parts = path.split(".");
    let cur = out;
    let i = 0;
    for (; i < parts.length - 1; i++) {
      const k = parts[i] as string;
      let next = Object.hasOwn(cur, k) ? cur[k] : undefined;
      if (next === undefined) {
        next = {};
        made.add(next);
        setOwn(cur, k, next);
      } else if (!made.has(next)) break;
      cur = next as Record<string, unknown>;
    }
    setOwn(cur, parts.slice(i).join("."), value);
  }
  return out;
}

/** A Variant or Dynamic value without its type: JSON objects hold bare values. */
const bare = (v: unknown): unknown => (v === null ? null : (v as VariantValue).value);

const argNode = (a: TypeArg | undefined): TypeNode => {
  if (a?.kind === "type" || a?.kind === "named") return a.node;
  throw new DecodeError("invalid binary type");
};

/** Elements of a binary value of no bytes (Nothing, Tuple()) beyond this many are refused. */
const MAX_EMPTY_ELEMENTS = 1 << 20;

/**
 * What one value may still add: every Array and Map element and every cell of a default spends
 * from one budget for the whole value, so nested arrays of empty elements and NULLs of wide types
 * cannot multiply. Values of bytes still pay with their input.
 */
interface Budget {
  left: number;
}

/** The bytes of a default that cost one cell, about what one element of a JS array takes. */
const CELL_BYTES = 8;

const budgetOf = (b: Uint8Array): Budget => ({ left: MAX_EMPTY_ELEMENTS + b.length });

function spend(b: Budget, n: number): void {
  if (n > b.left) throw new DecodeError("binary value has more elements than its bytes allow");
  b.left -= n;
}

/**
 * Memoizes `f` per type node: a value's type is read once, but Array and Map counts ask about
 * their element type once per array, and a Tuple's fields can be many.
 */
function perType<T>(f: (t: TypeNode) => T): (t: TypeNode) => T {
  const known = new WeakMap<TypeNode, T>();
  return (t) => {
    let v = known.get(t);
    if (v === undefined) {
      v = f(t);
      known.set(t, v);
    }
    return v;
  };
}

/** Whether a binary value of type `t` has no bytes. */
const noBytes: (t: TypeNode) => boolean = perType(
  (t) =>
    t.name === "Nothing" ||
    (t.name === "SimpleAggregateFunction" && noBytes(argNode(t.args[1]))) ||
    (t.name === "Tuple" && t.args.every((a) => noBytes(argNode(a)))),
);

/** The slots one value of `t` fills: one, or one per field of a Tuple, however deep. */
const slots: (t: TypeNode) => number = perType((t) => {
  if (t.name === "SimpleAggregateFunction") return slots(argNode(t.args[1]));
  return t.name === "Tuple"
    ? Math.max(
        1,
        t.args.reduce((n, a) => n + slots(argNode(a)), 0),
      )
    : 1;
});

/**
 * Reads an Array or Map element count. Each element of `types` takes at least a byte, so a count
 * past the bytes left cannot be real, unless they all take none; every element spends from `b`
 * the slots it fills, so a Tuple of many empty fields counts each one.
 */
function count(r: ByteReader, b: Budget, types: TypeNode[]): number {
  const n = r.uvarint();
  if (n > r.remaining() && !types.every(noBytes)) {
    throw new DecodeError(
      `binary value has ${n} elements, more than its ${r.remaining()} bytes hold`,
    );
  }
  spend(b, n * types.reduce((m, t) => m + slots(t), 0));
  return n;
}

/** Reads one value of type `t` in ClickHouse's binary (RowBinary) encoding. */
function readValue(t: TypeNode, r: ByteReader, b: Budget, depth: number): unknown {
  const { name, args } = t;
  const geo = GEO_ARRAYS[name];
  if (geo !== undefined) return readArray(node(geo), r, b, depth + 1);
  switch (name) {
    case "Nothing":
      return null;
    case "Nullable":
      return r.u8() !== 0 ? null : readValue(argNode(args[0]), r, b, depth + 1);
    case "LowCardinality":
      return readValue(argNode(args[0]), r, b, depth + 1);
    case "SimpleAggregateFunction":
      return readValue(argNode(args[1]), r, b, depth + 1);
    case "Array":
      return readArray(argNode(args[0]), r, b, depth + 1);
    case "Nested":
      return readArray(node("Tuple", args), r, b, depth + 1);
    case "Point":
      return [
        readValue(node("Float64"), r, b, depth + 1),
        readValue(node("Float64"), r, b, depth + 1),
      ];
    case "Tuple": {
      if (args.length === 0 || args[0]?.kind !== "named")
        return args.map((a) => readValue(argNode(a), r, b, depth + 1));
      const out: Record<string, unknown> = {};
      for (const a of args) {
        Object.defineProperty(out, (a as { name: string }).name, {
          value: readValue(argNode(a), r, b, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    case "Map": {
      const out = new Map<unknown, unknown>();
      for (let i = count(r, b, [argNode(args[0]), argNode(args[1])]); i > 0; i--) {
        const k = readValue(argNode(args[0]), r, b, depth + 1);
        out.set(k, readValue(argNode(args[1]), r, b, depth + 1));
      }
      return out;
    }
    case "Dynamic":
      return readShared(r, b, depth + 1);
    case "JSON": {
      const typed = jsonTyped(t);
      const leaves: [string, unknown][] = [];
      for (let n = r.uvarint(); n > 0; n--) {
        const path = r.string();
        const tn = typed.get(path);
        const v =
          tn === undefined
            ? readShared(r, b, depth + 1)?.value
            : tn.name === "Variant" || tn.name === "Dynamic"
              ? bare(readValue(tn, r, b, depth + 1))
              : readValue(tn, r, b, depth + 1);
        if (v !== null && v !== undefined) leaves.push([path, v]);
      }
      return objectFromPaths(leaves);
    }
    case "Variant": {
      const d = r.u8();
      if (d === 255) return null;
      const v = argNode(args[d]);
      return { type: formatType(v), value: readValue(v, r, b, depth + 1) } satisfies VariantValue;
    }
  }
  const col = scratchOf(formatType(t));
  col.decode(r, 1);
  let value = col.at(0);
  if (value instanceof Uint8Array) value = value.slice();
  col.reset();
  return value;
}

/** A JSON type's typed paths. */
function jsonTyped(t: TypeNode): Map<string, TypeNode> {
  const typed = new Map<string, TypeNode>();
  for (const a of t.args) if (a.kind === "named") typed.set(a.name, a.node);
  return typed;
}

/** The scratch column of a type whose one binary value is laid out as one row of its Native column. */
function scratchOf(type: string): Column<unknown> {
  let col = scratch.get(type);
  if (col === undefined) {
    if (scratch.size >= SCRATCH_MAX) scratch.clear();
    col = createColumn(type);
    scratch.set(type, col);
  }
  return col;
}

function readArray(inner: TypeNode, r: ByteReader, b: Budget, depth: number): unknown[] {
  const out: unknown[] = [];
  for (let i = count(r, b, [inner]); i > 0; i--) out.push(readValue(inner, r, b, depth));
  return out;
}

/**
 * Binary values of one type, gathered into the Native layout of a column of that type: the
 * shared values a renderer prints are rebuilt this way, byte for byte, not through JS values.
 */
interface Gather {
  /** Reads one binary value, spending its elements and defaults from `b`. */
  add(r: ByteReader, b: Budget): void;
  /** Adds the type's default (what a NULL row of a Nullable holds); the caller spends its width. */
  addDefault(): void;
  /** The cells addDefault adds, at least 1: a scalar's Native bytes in CELL_BYTES cells. */
  width(): number;
  prefix(w: ByteWriter): void;
  data(w: ByteWriter): void;
}

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The text of `b`, or undefined when it is not UTF-8. */
function utf8(b: Uint8Array): string | undefined {
  try {
    return strict.decode(b);
  } catch {
    return undefined;
  }
}

const u64 = (w: ByteWriter, n: number): void => w.u64(BigInt(n));

/** A type whose binary value is one Native row: the value's own bytes. */
function scalar(t: TypeNode): Gather {
  const rows: Uint8Array[] = [];
  const col = scratchOf(formatType(t));
  let width: number | undefined;
  return {
    width() {
      if (width === undefined) {
        // A FixedString's default is as wide as the type says; measure any other one.
        const n = t.args[0];
        let bytes: number;
        if (t.name === "FixedString" && n?.kind === "number") bytes = n.value;
        else {
          col.appendDefault();
          const w = new ByteWriter();
          col.encode(w);
          col.reset();
          bytes = w.finish().length;
        }
        width = Math.max(1, Math.ceil(bytes / CELL_BYTES));
      }
      return width;
    },
    add(r) {
      const start = r.offset;
      col.decode(r, 1);
      col.reset();
      rows.push(r.buffer.slice(start, r.offset));
    },
    addDefault() {
      col.appendDefault();
      const w = new ByteWriter();
      col.encode(w);
      col.reset();
      rows.push(w.finish().slice());
    },
    prefix() {},
    data(w) {
      for (const b of rows) w.bytes(b);
    },
  };
}

/** Cumulative UInt64 offsets of Array and Map rows. */
function offsetsOf(): { ends: number[]; data(w: ByteWriter): void } {
  const ends: number[] = [];
  return {
    ends,
    data(w) {
      for (const e of ends) u64(w, e);
    },
  };
}

function gatherOf(t: TypeNode, depth: number, b: Budget): Gather {
  const { name, args } = t;
  const geo = GEO_ARRAYS[name];
  if (geo !== undefined) return gatherOf(node("Array", [typeArg(node(geo))]), depth, b);
  const of = (a: TypeArg | undefined): Gather => gatherOf(argNode(a), depth + 1, b);
  switch (name) {
    case "Nothing": {
      // No bytes in binary; one placeholder byte per row in Native.
      let rows = 0;
      return {
        add: () => rows++,
        addDefault: () => rows++,
        width: () => 1,
        prefix() {},
        data: (w) => w.bytes(new Uint8Array(rows).fill(0x30)),
      };
    }
    case "Point":
      // A Tuple in Native: all x, then all y.
      return gatherOf(
        node("Tuple", [typeArg(node("Float64")), typeArg(node("Float64"))]),
        depth,
        b,
      );
    case "Nullable": {
      const inner = of(args[0]);
      const nulls: number[] = [];
      return {
        add(r, b) {
          const isNull = r.u8() !== 0;
          nulls.push(isNull ? 1 : 0);
          if (isNull) {
            spend(b, inner.width());
            inner.addDefault();
          } else inner.add(r, b);
        },
        width: () => 1 + inner.width(),
        addDefault() {
          nulls.push(1);
          inner.addDefault();
        },
        prefix: (w) => inner.prefix(w),
        data(w) {
          w.bytes(Uint8Array.from(nulls));
          inner.data(w);
        },
      };
    }
    case "Array":
    case "Nested": {
      const el = name === "Array" ? argNode(args[0]) : node("Tuple", args);
      const inner = gatherOf(el, depth + 1, b);
      const offs = offsetsOf();
      let n = 0;
      return {
        add(r, b) {
          for (let i = count(r, b, [el]); i > 0; i--, n++) inner.add(r, b);
          offs.ends.push(n);
        },
        addDefault: () => offs.ends.push(n),
        width: () => 1,
        prefix: (w) => inner.prefix(w),
        data(w) {
          offs.data(w);
          inner.data(w);
        },
      };
    }
    case "Map": {
      const types = [argNode(args[0]), argNode(args[1])];
      const keys = of(args[0]);
      const values = of(args[1]);
      const offs = offsetsOf();
      let n = 0;
      return {
        add(r, b) {
          for (let i = count(r, b, types); i > 0; i--, n++) {
            keys.add(r, b);
            values.add(r, b);
          }
          offs.ends.push(n);
        },
        addDefault: () => offs.ends.push(n),
        width: () => 1,
        prefix(w) {
          keys.prefix(w);
          values.prefix(w);
        },
        data(w) {
          offs.data(w);
          keys.data(w);
          values.data(w);
        },
      };
    }
    case "Tuple": {
      if (args.length === 0) {
        // No bytes in binary; one byte per row in Native, which the server writes as '0'.
        let rows = 0;
        return {
          add: () => rows++,
          addDefault: () => rows++,
          width: () => 1,
          prefix() {},
          data: (w) => w.bytes(new Uint8Array(rows).fill(0x30)),
        };
      }
      const elements = args.map(of);
      return {
        add(r, b) {
          for (const e of elements) e.add(r, b);
        },
        addDefault() {
          for (const e of elements) e.addDefault();
        },
        width: () =>
          Math.max(
            1,
            elements.reduce((n, e) => n + e.width(), 0),
          ),
        prefix(w) {
          for (const e of elements) e.prefix(w);
        },
        data(w) {
          for (const e of elements) e.data(w);
        },
      };
    }
    case "SimpleAggregateFunction":
      return of(args[1]);
    case "LowCardinality":
      return lowCardinality(argNode(args[0]), b);
    case "Variant":
      return variant(args.map(of));
    case "Dynamic":
      return dynamic(depth);
    case "JSON":
      return json(t, depth, b);
  }
  return scalar(t);
}

/** Every row its own dictionary key (index type UInt32); key 0 is NULL when nullable. */
function lowCardinality(t: TypeNode, b: Budget): Gather {
  const nullable = t.name === "Nullable";
  const dict = scalar(nullable ? argNode(t.args[0]) : t);
  const index: number[] = [];
  let keys = 0;
  if (nullable) {
    spend(b, dict.width());
    dict.addDefault();
    keys++;
  }
  return {
    width: () => 1 + (nullable ? 0 : dict.width()),
    add(r, b) {
      if (nullable && r.u8() !== 0) {
        index.push(0);
        return;
      }
      dict.add(r, b);
      index.push(keys++);
    },
    addDefault() {
      if (nullable) {
        index.push(0);
        return;
      }
      dict.addDefault();
      index.push(keys++);
    },
    prefix: (w) => u64(w, 1),
    data(w) {
      if (index.length === 0) return;
      u64(w, (1 << 9) | 2); // has additional keys, UInt32 indices
      u64(w, keys);
      dict.data(w);
      u64(w, index.length);
      for (const k of index) w.u32(k);
    },
  };
}

function variant(variants: Gather[]): Gather {
  const disc: number[] = [];
  return {
    width: () => 1,
    add(r, b) {
      const d = r.u8();
      disc.push(d);
      if (d !== 255) {
        const g = variants[d];
        if (g === undefined) throw new DecodeError(`Variant discriminator ${d} out of range`);
        g.add(r, b);
      }
    },
    addDefault: () => disc.push(255),
    prefix(w) {
      u64(w, 0);
      for (const g of variants) g.prefix(w);
    },
    data(w) {
      w.bytes(Uint8Array.from(disc));
      for (const g of variants) g.data(w);
    },
  };
}

/** Dynamic: a variant per type its values have, in the V1 serialization; no shared variant rows. */
/** Most types a Dynamic gives a variant of their own; the rest go to its shared variant. */
const MAX_DYNAMIC_VARIANTS = 254;
const SHARED = "SharedVariant";

/**
 * Dynamic: a variant per type its values have, in the V1 serialization; past
 * MAX_DYNAMIC_VARIANTS types, values keep their binary form in the shared variant.
 */
function dynamic(depth: number): Gather {
  const byType = new Map<string, Gather>();
  const shared: Uint8Array[] = [];
  const rows: (string | null)[] = [];
  const sorted = (): string[] => [...byType.keys(), SHARED].sort(byName);
  return {
    width: () => 1,
    add(r, b) {
      const start = r.offset;
      const t = readType(r, depth + 1);
      if (t.name === "Nothing") {
        rows.push(null);
        return;
      }
      const type = formatType(t);
      let g = byType.get(type);
      if (g === undefined && byType.size >= MAX_DYNAMIC_VARIANTS) {
        readValue(t, r, b, depth + 1);
        shared.push(r.buffer.slice(start, r.offset));
        rows.push(SHARED);
        return;
      }
      if (g === undefined) {
        g = gatherOf(t, depth + 1, b);
        byType.set(type, g);
      }
      g.add(r, b);
      rows.push(type);
    },
    addDefault: () => rows.push(null),
    prefix(w) {
      const types = sorted().filter((t) => t !== SHARED);
      u64(w, 1);
      w.uvarint(types.length);
      w.uvarint(types.length);
      for (const t of types) w.string(t);
      u64(w, 0);
      for (const t of types) byType.get(t)?.prefix(w);
    },
    data(w) {
      const order = sorted();
      const index = new Map(order.map((t, i) => [t, i]));
      w.bytes(Uint8Array.from(rows.map((t) => (t === null ? 255 : (index.get(t) as number)))));
      for (const t of order) {
        if (t !== SHARED) byType.get(t)?.data(w);
        else
          for (const b of shared) {
            w.uvarint(b.length);
            w.bytes(b);
          }
      }
    },
  };
}

/**
 * JSON in the V1 serialization: typed paths, a Dynamic per other path, and in shared data the paths
 * that are not UTF-8, whose text another path can have.
 */
function json(t: TypeNode, depth: number, b: Budget): Gather {
  const typedNodes = jsonTyped(t);
  const typed = new Map([...typedNodes].map(([p, n]) => [p, gatherOf(n, depth + 1, b)]));
  const dynamicPaths = new Map<string, Gather>();
  const shared = { ends: offsetsOf(), keys: [] as Uint8Array[], values: [] as Uint8Array[] };
  let rows = 0;
  /** Ends a row: a default for each path it lacks, spent from `b` unless the caller spent them. */
  const end = (seen: Set<string>, b?: Budget): void => {
    for (const [p, g] of [...typed, ...dynamicPaths]) {
      if (seen.has(p)) continue;
      if (b !== undefined) spend(b, g.width());
      g.addDefault();
    }
    shared.ends.ends.push(shared.keys.length);
    rows++;
  };
  const sortedTyped = () => [...typed.keys()].sort(byName);
  const sortedDynamic = () => [...dynamicPaths.keys()].sort(byName);
  return {
    width() {
      let n = 1 + dynamicPaths.size;
      for (const g of typed.values()) n += g.width();
      return n;
    },
    add(r, b) {
      const seen = new Set<string>();
      for (let n = r.uvarint(); n > 0; n--) {
        const bytes = r.stringBytes();
        const path = utf8(bytes);
        if (path === undefined) {
          shared.keys.push(bytes);
          const start = r.offset;
          dynamic(depth).add(r, b);
          shared.values.push(r.buffer.slice(start, r.offset));
          continue;
        }
        seen.add(path);
        let g = typed.get(path) ?? dynamicPaths.get(path);
        if (g === undefined) {
          g = dynamic(depth);
          spend(b, rows);
          for (let i = 0; i < rows; i++) g.addDefault();
          dynamicPaths.set(path, g);
        }
        g.add(r, b);
      }
      end(seen, b);
    },
    addDefault: () => end(new Set()),
    prefix(w) {
      const paths = sortedDynamic();
      u64(w, 0);
      w.uvarint(paths.length);
      w.uvarint(paths.length);
      for (const p of paths) w.string(p);
      for (const p of sortedTyped()) typed.get(p)?.prefix(w);
      for (const p of paths) dynamicPaths.get(p)?.prefix(w);
    },
    data(w) {
      for (const p of sortedTyped()) typed.get(p)?.data(w);
      for (const p of sortedDynamic()) dynamicPaths.get(p)?.data(w);
      shared.ends.data(w);
      for (const strings of [shared.keys, shared.values]) {
        for (const s of strings) {
          w.uvarint(s.length);
          w.bytes(s);
        }
      }
    },
  };
}

/**
 * @internal A value as Dynamic and JSON store it outside their columns (the shared variant, JSON
 * shared data): the binary-encoded type, then the value in binary encoding. Null for NULL.
 * UnsupportedTypeError for a type this driver cannot read.
 */
export function decodeSharedValue(b: Uint8Array): VariantValue | null {
  if (b.length === 0) return null;
  return truncated(() => readShared(new ByteReader(b), budgetOf(b), 1));
}

/** Whether values of type `t` hold types of their own. */
const holdsTypes = (t: TypeNode): boolean =>
  t.name === "Dynamic" ||
  t.name === "JSON" ||
  t.args.some((a) => (a.kind === "type" || a.kind === "named") && holdsTypes(a.node));

/** @internal Whether `b`, which decodeSharedValue reads, is nested too deep to be read at `depth`. */
export function isTooDeepAt(b: Uint8Array, depth: number): boolean {
  // A level takes a byte at least.
  if (depth === 1 || depth + b.length <= MAX_TYPE_DEPTH) return false;
  const reads = (at: number): boolean => {
    try {
      readShared(new ByteReader(b), budgetOf(b), at);
      return true;
    } catch {
      return false;
    }
  };
  try {
    // Only types are refused for their depth: most values need not be read.
    if (!holdsTypes(readType(new ByteReader(b), depth))) return false;
  } catch {
    // Too deep, or not to be read at any depth.
  }
  return !reads(depth) && reads(1);
}

/**
 * @internal A shared value (see decodeSharedValue) as a one-row column of its type, or null for
 * NULL: its binary value laid out as Native and decoded, so the column holds exactly its bytes.
 */
export function sharedValueColumn(b: Uint8Array): Column<unknown> | null {
  if (b.length === 0) return null;
  return truncated(() => {
    const r = new ByteReader(b);
    const budget = budgetOf(b);
    const t = readType(r, 1);
    if (t.name === "Nothing") return null;
    const g = gatherOf(t, 1, budget);
    g.add(r, budget);
    if (r.remaining() !== 0) throw new DecodeError("bytes after a shared variant value");
    const w = new ByteWriter();
    g.prefix(w);
    g.data(w);
    const col = createSentColumn(formatType(t));
    const native = new ByteReader(w.finish().slice());
    col.readPrefix(native);
    col.decode(native, 1);
    return col;
  });
}

/**
 * @internal The bytes decodeSharedValue reads. Only for the types `inferJsonValue` gives; any other
 * is an UnsupportedTypeError.
 */
export function encodeSharedValue({ type, value }: VariantValue): Uint8Array {
  const w = new ByteWriter();
  writeType(w, type, 1);
  writeValue(w, type, value);
  return w.finish();
}

function writeType(w: ByteWriter, type: string, depth: number): void {
  if (depth > MAX_TYPE_DEPTH) throw new RangeError(`type nesting deeper than ${MAX_TYPE_DEPTH}`);
  if (type.startsWith("Array(")) {
    w.u8(0x1e);
    writeType(w, type.slice(6, -1), depth + 1);
  } else if (type === "DateTime64(3)") {
    w.u8(0x13);
    w.u8(3);
  } else {
    const tag = SIMPLE_TAGS.get(type);
    if (tag === undefined) throw new UnsupportedTypeError(type);
    w.u8(tag);
  }
}

function writeValue(w: ByteWriter, type: string, value: unknown): void {
  if (type.startsWith("Array(")) {
    const inner = type.slice(6, -1);
    w.uvarint((value as unknown[]).length);
    for (const v of value as unknown[]) writeValue(w, inner, v);
    return;
  }
  const col = scratchOf(type);
  try {
    col.append(value);
    col.encode(w);
  } finally {
    col.reset();
  }
}

function truncated<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    if (e instanceof NeedMoreData) throw new DecodeError("truncated shared variant value");
    throw e;
  }
}

/** A binary-encoded type, then a value of it; null for Nothing (NULL). */
function readShared(r: ByteReader, b: Budget, depth: number): VariantValue | null {
  const t = readType(r, depth);
  if (t.name === "Nothing") return null;
  return { type: formatType(t), value: readValue(t, r, b, depth) };
}

/**
 * The SharedVariant of a Dynamic column: values of the types beyond its max_types, each a
 * String of `decodeSharedValue` bytes. Read only.
 */
export class SharedVariantColumn implements Column<VariantValue | null> {
  readonly type = "SharedVariant";
  readonly inner = new StringColumn();

  get length(): number {
    return this.inner.length;
  }

  at(i: number): VariantValue | null {
    return decodeSharedValue(this.inner.bytesAt(i));
  }

  append(_value: VariantValue | null): void {
    throw new RangeError("SharedVariant values cannot be appended");
  }

  /** @internal */
  appendDefault(): void {
    this.inner.appendDefault();
  }

  /** @internal */
  truncate(length: number): void {
    this.inner.truncate(length);
  }

  reset(): void {
    this.inner.reset();
  }

  /** @internal */
  readPrefix(_r: ByteReader): void {}

  /** @internal */
  writePrefix(_w: ByteWriter): void {}

  /** @internal */
  decode(r: ByteReader, rows: number): void {
    this.inner.decode(r, rows);
  }

  /** @internal */
  encode(w: ByteWriter): void {
    this.inner.encode(w);
  }
}
