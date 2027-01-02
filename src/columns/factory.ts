import { DecodeError, UnsupportedTypeError } from "../errors.js";
import { AggregateFunctionColumn } from "./aggregate-function.js";
import { ArrayColumn } from "./array.js";
import { BFloat16Column } from "./bfloat16.js";
import type { Column } from "./column.js";
import { Date32Column, DateColumn, DateTime64Column, DateTimeColumn } from "./datetime.js";
import { DecimalColumn } from "./decimal.js";
import { DynamicColumn } from "./dynamic.js";
import { EnumColumn } from "./enum.js";
import { INTERVAL_UNITS, IntervalColumn, type IntervalUnit } from "./interval.js";
import { IPv4Column, IPv6Column } from "./ip.js";
import { JsonColumn, type JsonParams } from "./json.js";
import { LowCardinalityColumn } from "./low-cardinality.js";
import { MapColumn } from "./map.js";
import { NothingColumn } from "./nothing.js";
import { NullableColumn } from "./nullable.js";
import {
  BoolColumn,
  Float32Column,
  Float64Column,
  Int8Column,
  Int16Column,
  Int32Column,
  Int64Column,
  UInt8Column,
  UInt16Column,
  UInt32Column,
  UInt64Column,
} from "./numeric.js";
import { SimpleAggregateFunctionColumn } from "./simple-aggregate.js";
import { FixedStringColumn, StringColumn } from "./string.js";
import { Time64Column, TimeColumn } from "./time.js";
import { TupleColumn } from "./tuple.js";
import {
  formatType,
  MAX_TYPE_DEPTH,
  parseSentType,
  parseType,
  type TypeArg,
  type TypeNode,
} from "./type-parser.js";
import { UUIDColumn } from "./uuid.js";
import { VariantColumn } from "./variant.js";
import { Int128Column, Int256Column, UInt128Column, UInt256Column } from "./wide.js";

type Make = () => Column<unknown>;

/** The server's limits on Dynamic's max_types and JSON's max_dynamic_types and max_dynamic_paths. */
const MAX_DYNAMIC_TYPES = 254;
const DEFAULT_DYNAMIC_TYPES = 32;
const MAX_DYNAMIC_PATHS = 10000;

const simple = new Map<string, Make>([
  ["Int8", () => new Int8Column()],
  ["Int16", () => new Int16Column()],
  ["Int32", () => new Int32Column()],
  ["Int64", () => new Int64Column()],
  ["Int128", () => new Int128Column()],
  ["Int256", () => new Int256Column()],
  ["UInt8", () => new UInt8Column()],
  ["UInt16", () => new UInt16Column()],
  ["UInt32", () => new UInt32Column()],
  ["UInt64", () => new UInt64Column()],
  ["UInt128", () => new UInt128Column()],
  ["UInt256", () => new UInt256Column()],
  ["Float32", () => new Float32Column()],
  ["Float64", () => new Float64Column()],
  ["BFloat16", () => new BFloat16Column()],
  ["Bool", () => new BoolColumn()],
  ["String", () => new StringColumn()],
  ["UUID", () => new UUIDColumn()],
  ["IPv4", () => new IPv4Column()],
  ["IPv6", () => new IPv6Column()],
  ["Date", () => new DateColumn()],
  ["Date32", () => new Date32Column()],
  ["Time", () => new TimeColumn()],
  ["Nothing", () => new NothingColumn()],
] as [string, Make][]);

const decimalPrecision = new Map([
  ["Decimal32", 9],
  ["Decimal64", 18],
  ["Decimal128", 38],
  ["Decimal256", 76],
]);

/** The geo types that are Arrays, each of the one before it (Point is a Tuple). */
const GEO_ARRAYS = new Map([
  ["Ring", "Point"],
  ["LineString", "Point"],
  ["MultiLineString", "LineString"],
  ["Polygon", "Ring"],
  ["MultiPolygon", "Polygon"],
]);

const COMPOSITE = new Set([
  "AggregateFunction",
  "Nullable",
  "Array",
  "Map",
  "Tuple",
  "Nested",
  "LowCardinality",
  "Point",
  "Variant",
  "Dynamic",
  "JSON",
  ...GEO_ARRAYS.keys(),
]);

class Factory {
  constructor(
    private readonly full: string,
    private readonly sent: boolean,
  ) {}

  private bad(node: TypeNode, why: string): never {
    throw new DecodeError(`invalid type ${node.name} in "${this.full}": ${why}`);
  }

  private arity(node: TypeNode, n: number): void {
    if (node.args.length !== n)
      this.bad(node, `expected ${n} argument(s), got ${node.args.length}`);
  }

  /** The inner type node of a single type argument. */
  private inner(node: TypeNode, arg: TypeArg | undefined): TypeNode {
    if (arg?.kind !== "type") this.bad(node, "expected a type argument");
    return arg.node;
  }

  private int(node: TypeNode, arg: TypeArg | undefined): number {
    if (arg?.kind !== "number") this.bad(node, "expected an integer argument");
    return arg.value;
  }

  private str(node: TypeNode, arg: TypeArg | undefined): string {
    if (arg?.kind !== "string") this.bad(node, "expected a string argument");
    return arg.value;
  }

  build(node: TypeNode, depth: number): Column<unknown> {
    if (depth > MAX_TYPE_DEPTH) {
      throw new DecodeError(`invalid type "${this.full}": nesting deeper than ${MAX_TYPE_DEPTH}`);
    }
    const { name, args } = node;
    const make = simple.get(name);
    if (make) {
      this.arity(node, 0);
      return make();
    }
    if (name.startsWith("Interval") && INTERVAL_UNITS.has(name.slice("Interval".length))) {
      this.arity(node, 0);
      return new IntervalColumn(name.slice("Interval".length) as IntervalUnit);
    }
    const geoInner = GEO_ARRAYS.get(name);
    if (geoInner !== undefined) {
      this.arity(node, 0);
      return new ArrayColumn(this.build({ name: geoInner, args: [] }, depth + 1), name);
    }
    const precision = decimalPrecision.get(name);
    if (precision !== undefined) {
      this.arity(node, 1);
      return new DecimalColumn(precision, this.int(node, args[0]));
    }
    switch (name) {
      case "FixedString":
        this.arity(node, 1);
        return new FixedStringColumn(this.int(node, args[0]));
      case "DateTime":
        if (args.length > 1) this.bad(node, "expected at most 1 argument");
        return new DateTimeColumn(args.length ? this.str(node, args[0]) : undefined);
      case "DateTime64":
        if (args.length < 1 || args.length > 2) this.bad(node, "expected 1 or 2 arguments");
        return new DateTime64Column(
          this.int(node, args[0]),
          args.length > 1 ? this.str(node, args[1]) : undefined,
        );
      case "Time64":
        this.arity(node, 1);
        return new Time64Column(this.int(node, args[0]));
      case "Point":
        this.arity(node, 0);
        return new TupleColumn([new Float64Column(), new Float64Column()], undefined, "Point");
      case "SimpleAggregateFunction": {
        this.arity(node, 2);
        // The function, with any parameters, as a type node: sum, groupUniqArrayArray(10).
        const fn = this.inner(node, args[0]);
        const rounded = (a: TypeArg) => a.kind === "number" && !Number.isSafeInteger(a.value);
        if (!this.sent && fn.args.some(rounded)) this.bad(node, "a parameter is over 2^53 - 1");
        return new SimpleAggregateFunctionColumn(
          formatType(fn),
          this.build(this.inner(node, args[1]), depth + 1),
        );
      }
      case "AggregateFunction": {
        const at = args[0]?.kind === "number" ? 1 : 0; // after the version
        const fn = args[at];
        if (fn?.kind !== "function") this.bad(node, "expected a function");
        const types = args.slice(at + 1).map((a) => this.inner(node, a));
        const named = types.map((t) => ({ kind: "type" as const, node: this.named(t, depth + 1) }));
        const type = formatType({ name, args: [...args.slice(0, at + 1), ...named] });
        return new AggregateFunctionColumn(type, fn.name, types);
      }
      case "Decimal":
        this.arity(node, 2);
        return new DecimalColumn(this.int(node, args[0]), this.int(node, args[1]));
      case "Enum8":
      case "Enum16": {
        if (args.length === 0) this.bad(node, "expected at least 1 entry");
        const entries = args.map((a): [string, number] => {
          if (a.kind !== "enum") this.bad(node, "expected 'name' = value entries");
          return [a.name, a.value];
        });
        return new EnumColumn(name === "Enum8" ? 8 : 16, entries);
      }
      case "Nullable": {
        this.arity(node, 1);
        const inner = this.inner(node, args[0]);
        // Tuple and Point only with the server's enable_nullable_tuple_type.
        if (COMPOSITE.has(inner.name) && inner.name !== "Tuple" && inner.name !== "Point") {
          this.bad(node, "cannot wrap a composite type");
        }
        return new NullableColumn(this.build(inner, depth + 1));
      }
      case "LowCardinality": {
        this.arity(node, 1);
        let inner = this.inner(node, args[0]);
        let nullable = false;
        if (inner.name === "Nullable") {
          this.arity(inner, 1);
          inner = this.inner(inner, inner.args[0]);
          nullable = true;
        }
        let stored = inner;
        while (stored.name === "SimpleAggregateFunction") {
          stored = this.inner(stored, stored.args[1]);
        }
        if (COMPOSITE.has(stored.name)) this.bad(node, "can only wrap a non-composite type");
        return new LowCardinalityColumn(this.build(inner, depth + (nullable ? 2 : 1)), nullable);
      }
      case "Array":
        this.arity(node, 1);
        return new ArrayColumn(this.build(this.inner(node, args[0]), depth + 1));
      case "Map":
        this.arity(node, 2);
        return new MapColumn(
          this.build(this.inner(node, args[0]), depth + 1),
          this.build(this.inner(node, args[1]), depth + 1),
        );
      case "Tuple": {
        const named = args.filter((a) => a.kind === "named").length;
        if (named !== 0 && named !== args.length)
          this.bad(node, "mixed named and unnamed elements");
        return this.tuple(node, depth);
      }
      case "Nested": {
        if (args.length === 0 || args.some((a) => a.kind !== "named")) {
          this.bad(node, "expected named elements");
        }
        const tuple = this.tuple(node, depth + 1);
        // Keep ClickHouse's canonical Nested(...) string rather than Array(Tuple(...)).
        return new ArrayColumn(tuple, `Nested${tuple.type.slice("Tuple".length)}`);
      }
      case "Variant":
        if (args.length === 0) this.bad(node, "expected at least 1 type");
        return new VariantColumn(
          args.map((a) => this.build(this.inner(node, a), depth + 1)),
          this.sent ? args.map((a) => formatType(this.inner(node, a))) : undefined,
        );
      case "Dynamic":
        if (args.length > 1 || (args[0] && this.setting(node, args[0]) !== "max_types")) {
          this.bad(node, "expected no argument or max_types=N");
        }
        // The server leaves the default max_types out of the name.
        if (args[0] && this.limit(node, args[0], MAX_DYNAMIC_TYPES) !== DEFAULT_DYNAMIC_TYPES) {
          return new DynamicColumn(formatType(node));
        }
        return new DynamicColumn();
      case "JSON":
        return this.json(node, depth);
      default:
        throw new UnsupportedTypeError(this.full, name);
    }
  }

  /** `node` with the name its column has, such as Decimal(18, 3) for Decimal64(3). */
  private named(node: TypeNode, depth: number): TypeNode {
    try {
      return { name: this.build(node, depth).type, args: [] };
    } catch (e) {
      if (e instanceof UnsupportedTypeError) return node; // the states can still be inserted
      throw e;
    }
  }

  /** The value of a `name=value` argument, which must be in [0, max]. */
  private limit(node: TypeNode, arg: TypeArg, max: number): number {
    if (arg.kind !== "setting" || arg.value < 0 || arg.value > max) {
      this.bad(
        node,
        `expected ${arg.kind === "setting" ? arg.name : "a setting"} between 0 and ${max}`,
      );
    }
    return arg.value;
  }

  /** The name of a `name=value` argument. */
  private setting(node: TypeNode, arg: TypeArg): string {
    if (arg.kind !== "setting") this.bad(node, "expected a name=value argument");
    return arg.name;
  }

  private json(node: TypeNode, depth: number): JsonColumn {
    const typed: [string, Column<unknown>][] = [];
    const params: JsonParams = { skip: [], skipRegexp: [] };
    for (const a of node.args) {
      if (a.kind === "named") typed.push([a.name, this.build(a.node, depth + 1)]);
      else if (a.kind === "skip") (a.regexp ? params.skipRegexp : params.skip)?.push(a.value);
      else if (a.kind !== "setting") this.bad(node, "expected typed paths, settings and SKIPs");
      else if (a.name === "max_dynamic_paths") {
        params.maxDynamicPaths = this.limit(node, a, MAX_DYNAMIC_PATHS);
      } else if (a.name === "max_dynamic_types") {
        params.maxDynamicTypes = this.limit(node, a, MAX_DYNAMIC_TYPES);
      } else this.bad(node, `unknown parameter ${a.name}`);
    }
    return new JsonColumn(typed, params);
  }

  private tuple(node: TypeNode, depth: number): TupleColumn {
    const names: string[] = [];
    const elements = node.args.map((a) => {
      if (a.kind === "named") {
        names.push(a.name);
        return this.build(a.node, depth + 1);
      }
      return this.build(this.inner(node, a), depth + 1);
    });
    return new TupleColumn(elements, names.length ? names : undefined);
  }
}

/**
 * Creates an empty column for a ClickHouse type string as sent by the server.
 * Type strings are treated as wire input: a malformed one throws DecodeError, and a
 * well-formed type outside the supported set throws UnsupportedTypeError.
 */
export function createColumn(type: string): Column<unknown> {
  return create(type, false);
}

/** @internal `createColumn` for the type of data to be read: keeps a Variant's order of types. */
export function createSentColumn(type: string): Column<unknown> {
  return create(type, true);
}

function create(type: string, sent: boolean): Column<unknown> {
  const node = sent ? parseSentType(type) : parseType(type);
  try {
    return new Factory(type, sent).build(node, 1);
  } catch (e) {
    if (e instanceof RangeError) {
      throw new DecodeError(`invalid type "${type}": ${e.message}`, { cause: e });
    }
    throw e;
  }
}
