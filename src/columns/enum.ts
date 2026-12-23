import { DecodeError } from "../errors.js";
import { atRow } from "./append-error.js";
import { FixedColumn, type TypedArrayCtor } from "./numeric.js";
import { quote } from "./type-parser.js";

type EnumArray = Int8Array | Int16Array;

/** Enum8 / Enum16; rows are the numeric values, `at` returns the name. */
export class EnumColumn extends FixedColumn<EnumArray, string> {
  private readonly byName = new Map<string, number>();
  private readonly byValue = new Map<number, string>();
  private readonly first: number;

  constructor(bits: 8 | 16, entries: ReadonlyArray<[string, number]>) {
    // In the server's order, which a Variant sorts its members by.
    const sorted = entries.toSorted((a, b) => a[1] - b[1]);
    const type = `Enum${bits}(${sorted.map(([n, v]) => `${quote(n)} = ${v}`).join(", ")})`;
    super((bits === 8 ? Int8Array : Int16Array) as TypedArrayCtor<EnumArray>, type);
    this.first = sorted[0]?.[1] ?? 0;
    const min = -(2 ** (bits - 1));
    const max = 2 ** (bits - 1) - 1;
    for (const [name, value] of entries) {
      if (!Number.isInteger(value) || value < min || value > max) {
        throw new RangeError(`enum value ${value} out of range for Enum${bits}`);
      }
      if (this.byName.has(name)) throw new RangeError(`duplicate enum name '${name}'`);
      if (this.byValue.has(value)) throw new RangeError(`duplicate enum value ${value}`);
      this.byName.set(name, value);
      this.byValue.set(value, name);
    }
  }

  /** Accepts an entry name, or a numeric value present in the entries. */
  override append(value: string | number): void {
    if (typeof value === "number") {
      const name = this.byValue.get(value);
      if (name === undefined)
        throw atRow(new RangeError(`unknown enum value ${value} for ${this.type}`), this.len);
      super.append(name);
    } else {
      super.append(value);
    }
  }

  /** @internal The entry of the lowest value, as on the server; 0 under a NULL. */
  override appendDefault(masked = false): void {
    super.appendDefault();
    if (!masked) this.data[this.len - 1] = this.first;
  }

  protected override get(i: number): string {
    const v = this.data[i] as number;
    const name = this.byValue.get(v);
    if (name === undefined) throw new DecodeError(`enum value ${v} not in ${this.type}`);
    return name;
  }

  protected override put(i: number, value: string): void {
    const v = this.byName.get(value);
    if (v === undefined) throw new RangeError(`unknown enum name '${value}' for ${this.type}`);
    this.data[i] = v;
  }
}
