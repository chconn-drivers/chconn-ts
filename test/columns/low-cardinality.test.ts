import { runInNewContext } from "node:vm";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createColumn } from "../../src/columns/factory.js";
import { LowCardinalityColumn } from "../../src/columns/low-cardinality.js";
import { UInt32Column } from "../../src/columns/numeric.js";
import { FixedStringColumn, StringColumn } from "../../src/columns/string.js";
import { DecodeError } from "../../src/errors.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

const lcString = () => new LowCardinalityColumn(new StringColumn());
const lcNullable = () => new LowCardinalityColumn(new StringColumn(), true);

function enc(col: LowCardinalityColumn<unknown, boolean>): Uint8Array {
  const w = new ByteWriter();
  col.encode(w);
  return w.finish().slice();
}

function u64(v: number): number[] {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
  return [...b];
}

// flags(8) keyCount(8) keys rows(8) indices
function parseHead(b: Uint8Array) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { flags: Number(dv.getBigUint64(0, true)), keys: Number(dv.getBigUint64(8, true)) };
}

describe("LowCardinalityColumn", () => {
  it("types rows as T, or T | null when nullable", () => {
    const plain = new LowCardinalityColumn(new StringColumn());
    expectTypeOf(plain.at).returns.toEqualTypeOf<string>();
    // @ts-expect-error a non-nullable column does not accept null
    expect(() => plain.append(null)).toThrow();
    const nullable = new LowCardinalityColumn(new StringColumn(), true);
    expectTypeOf(nullable.at).returns.toEqualTypeOf<string | null>();
    nullable.append(null);
    nullable.append("a");
    expect([nullable.at(0), nullable.at(1)]).toEqual([null, "a"]);
    expectTypeOf(
      new LowCardinalityColumn(new StringColumn(), false).at,
    ).returns.toEqualTypeOf<string>();
  });

  it("has canonical types", () => {
    expect(lcString().type).toBe("LowCardinality(String)");
    expect(lcNullable().type).toBe("LowCardinality(Nullable(String))");
  });

  it("encodes dictionary in first-appearance order with UInt8 indices", () => {
    const c = lcString();
    for (const v of ["a", "b", "a"]) c.append(v);
    const b = enc(c);
    expect(parseHead(b)).toEqual({ flags: 0x600, keys: 2 });
    expect([...b]).toEqual([...u64(0x600), ...u64(2), 1, 0x61, 1, 0x62, ...u64(3), 0, 1, 0]);
    expect([...c.indices]).toEqual([0, 1, 0]);
    expect(c.dictionary.length).toBe(2);
  });

  it("nullable reserves key 0 for null", () => {
    const c = lcNullable();
    for (const v of [null, "x", null]) c.append(v);
    const b = enc(c);
    expect([...b]).toEqual([...u64(0x600), ...u64(2), 0, 1, 0x78, ...u64(3), 0, 1, 0]);
    expect([0, 1, 2].map((i) => c.at(i))).toEqual([null, "x", null]);
  });

  it("all-null block still writes the placeholder key", () => {
    const c = lcNullable();
    c.append(null);
    c.append(null);
    expect([...enc(c)]).toEqual([...u64(0x600), ...u64(1), 0, ...u64(2), 0, 0]);
  });

  it("empty block writes nothing and decodes to length 0", () => {
    for (const make of [lcString, lcNullable]) {
      const c = make() as LowCardinalityColumn<string, boolean>;
      expect(enc(c).length).toBe(0);
      c.append("z" as never);
      c.decode(new ByteReader(new Uint8Array(0)), 0);
      expect(c.length).toBe(0);
      expect(enc(c).length).toBe(0);
    }
  });

  it("switches to UInt16 indices past 255 keys (Go chconn width rule)", () => {
    const c = lcString();
    for (let i = 0; i < 300; i++) c.append(`k${i}`);
    const b = enc(c);
    expect(parseHead(b).flags).toBe(0x601);
    const d = lcString();
    d.decode(new ByteReader(b), 300);
    expect(d.at(299)).toBe("k299");
    expect(d.at(0)).toBe("k0");
  });

  it("uses UInt16 already at 256 keys, like Go chconn", () => {
    const c = lcString();
    for (let i = 0; i < 256; i++) c.append(`k${i}`);
    expect(parseHead(enc(c)).flags).toBe(0x601);
  });

  it("prefix is UInt64 1; other versions are rejected atomically", () => {
    const w = new ByteWriter();
    lcString().writePrefix(w);
    expect([...w.finish()]).toEqual(u64(1));
    const r = new ByteReader(Uint8Array.from(u64(2)));
    expect(() => lcString().readPrefix(r)).toThrow(DecodeError);
    expect(r.offset).toBe(0);
    const ok = new ByteReader(Uint8Array.from(u64(1)));
    lcString().readPrefix(ok);
    expect(ok.offset).toBe(8);
  });

  it("decodes any dictionary order, UInt32 indices, ignores bit 10", () => {
    const buf = Uint8Array.from([
      ...u64(0x600 | 2),
      ...u64(2),
      1,
      0x62,
      1,
      0x61,
      ...u64(3),
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
    ]);
    const c = lcString();
    const r = new ByteReader(buf);
    c.decode(r, 3);
    expect([0, 1, 2].map((i) => c.at(i))).toEqual(["a", "b", "a"]);
    expect(r.remaining()).toBe(0);
    // append after decode dedupes against the decoded dictionary
    c.append("b");
    c.append("c");
    expect([...c.indices]).toEqual([1, 0, 1, 0, 2]);
    expect(c.dictionary.length).toBe(3);
  });

  it("decodes UInt64 indices", () => {
    const buf = Uint8Array.from([
      ...u64(0x200 | 3),
      ...u64(1),
      1,
      0x61,
      ...u64(2),
      ...u64(0),
      ...u64(0),
    ]);
    const c = lcString();
    c.decode(new ByteReader(buf), 2);
    expect(c.at(1)).toBe("a");
  });

  it("rejects bad flags and out-of-range indices, restoring state", () => {
    const base = (flags: number, idx: number[]) =>
      Uint8Array.from([...u64(flags), ...u64(1), 1, 0x61, ...u64(idx.length), ...idx]);
    const cases: [Uint8Array, RegExp][] = [
      [base(0x100 | 0x200, [0]), /global dictionaries are not supported/],
      [base(0x000, [0]), /additional keys/i],
      [base(0x204, [0]), /index type/i],
      [base(0x200, [1]), /index 1/],
    ];
    for (const [buf, re] of cases) {
      const c = lcString();
      c.append("keep");
      const r = new ByteReader(buf);
      expect(() => c.decode(r, 1)).toThrow(re);
      expect(r.offset).toBe(0);
      expect(c.length).toBe(0);
    }
  });

  it("truncated data is atomic", () => {
    const c = lcString();
    for (const v of ["a", "b", "a"]) c.append(v);
    const b = enc(c);
    const d = lcString();
    d.append("q");
    const r = new ByteReader(b.subarray(0, b.length - 1));
    expect(() => d.decode(r, 3)).toThrow();
    expect(r.offset).toBe(0);
    expect(d.length).toBe(0);
  });

  it("row count mismatch is a DecodeError", () => {
    const buf = Uint8Array.from([...u64(0x200), ...u64(1), 1, 0x61, ...u64(5), 0]);
    expect(() => lcString().decode(new ByteReader(buf), 1)).toThrow(DecodeError);
  });

  it("dedupes numbers, bigint-free primitives and Date/Uint8Array via helper", () => {
    const n = new LowCardinalityColumn<number>(new UInt32Column(), false);
    for (const v of [5, 7, 5, 5]) n.append(v);
    expect(n.dictionary.length).toBe(2);
    expect([...n.indices]).toEqual([0, 1, 0, 0]);
  });

  it("append failure leaves the column unchanged", () => {
    const n = new LowCardinalityColumn<number>(new UInt32Column(), false);
    n.append(1);
    // an unsupported dedupe key must throw without mutating
    const before = n.length;
    expect(() => n.append({} as never)).toThrow(RangeError);
    expect(n.length).toBe(before);
  });

  it("appendDefault: null for nullable, type default otherwise, reusing keys", () => {
    const s = lcString();
    s.append("a");
    s.appendDefault();
    s.appendDefault();
    expect([0, 1, 2].map((i) => s.at(i))).toEqual(["a", "", ""]);
    expect(s.dictionary.length).toBe(2);
    const n = lcNullable();
    n.append("a");
    n.appendDefault();
    expect([n.at(0), n.at(1)]).toEqual(["a", null]);
  });

  it("truncate and reset", () => {
    const c = lcNullable();
    for (const v of ["a", null, "b"]) c.append(v);
    c.truncate(2);
    expect(c.length).toBe(2);
    expect([...c.indices]).toEqual([1, 0]);
    expect(() => c.truncate(3)).toThrow(RangeError);
    c.append("b"); // reuses the retained key
    expect(c.at(2)).toBe("b");
    c.reset();
    expect(c.length).toBe(0);
    c.append("z");
    expect([...c.indices]).toEqual([1]);
    expect(c.dictionary.length).toBe(2);
  });

  it("at throws RangeError out of range", () => {
    const c = lcString();
    c.append("a");
    expect(() => c.at(1)).toThrow(RangeError);
    expect(() => c.at(-1)).toThrow(RangeError);
  });

  it("round-trips through decode", () => {
    const c = lcNullable();
    const vals = ["a", null, "b", "a", null, "é"];
    for (const v of vals) c.append(v);
    const d = lcNullable();
    d.decode(new ByteReader(enc(c)), vals.length);
    expect(vals.map((_, i) => d.at(i))).toEqual(vals);
    expect(enc(d)).toEqual(enc(c));
  });
});

describe("LowCardinalityColumn.at after the dictionary changes", () => {
  /** A block of `values` as the server sends it (what `encode` writes). */
  function block(values: string[]): Uint8Array {
    const c = lcString();
    for (const v of values) c.append(v);
    return enc(c);
  }

  it("a decoded block replaces the values read from the previous one, same dictionary size", () => {
    const c = lcString();
    c.decode(new ByteReader(block(["a", "bé", "a"])), 3);
    expect([0, 1, 2].map((i) => c.at(i))).toEqual(["a", "bé", "a"]);
    c.decode(new ByteReader(block(["x", "y", "y"])), 3);
    expect([0, 1, 2].map((i) => c.at(i))).toEqual(["x", "y", "y"]);
  });

  it("an empty block, a failed decode and reset clear the values read before", () => {
    const c = lcString();
    c.decode(new ByteReader(block(["a", "b"])), 2);
    expect(c.at(1)).toBe("b");
    c.decode(new ByteReader(new Uint8Array(0)), 0);
    c.append("p");
    c.append("q");
    expect([c.at(0), c.at(1)]).toEqual(["p", "q"]);
    const bytes = block(["m", "n"]);
    expect(() => c.decode(new ByteReader(bytes.subarray(0, bytes.length - 1)), 2)).toThrow();
    c.append("s");
    c.append("t");
    expect([c.at(0), c.at(1)]).toEqual(["s", "t"]);
    c.reset();
    c.append("u");
    c.append("v");
    expect([c.at(0), c.at(1)]).toEqual(["u", "v"]);
  });

  it("values appended after reading are read back, nullable too", () => {
    const c = lcNullable();
    c.append("a");
    expect(c.at(0)).toBe("a");
    c.append(null);
    c.append("b");
    c.append("a");
    expect([0, 1, 2, 3].map((i) => c.at(i))).toEqual(["a", null, "b", "a"]);
  });

  it("object values are not shared between rows", () => {
    const c = new LowCardinalityColumn(new FixedStringColumn(2));
    c.append(Uint8Array.of(1, 2));
    c.append(Uint8Array.of(1, 2));
    expect(c.at(0)).toEqual(Uint8Array.of(1, 2));
    expect(c.at(0)).not.toBe(c.at(1));
  });
});

it.each(["LowCardinality(String)", "LowCardinality(SimpleAggregateFunction(any, String))"])(
  "%s takes U+FFFD for itself, not for bytes it read that are not UTF-8",
  (type) => {
    const c = createColumn(type) as LowCardinalityColumn<string>;
    for (const v of ["x", "\ufffd", "a"]) c.append(v);
    const w = new ByteWriter();
    c.writePrefix(w);
    c.encode(w);
    const bytes = w.finish().slice();
    bytes[bytes.indexOf(0x78)] = 0xff;
    const r = new ByteReader(bytes);
    c.readPrefix(r);
    c.decode(r, 3);
    expect(c.at(0)).toBe("\ufffd");
    for (const v of ["\ufffd", "a"]) c.append(v);
    expect([...c.indices]).toEqual([0, 1, 2, 1, 2]);
  },
);

/** A LowCardinality column that was read with the dictionary `keys`, one row for each. */
function readKeys(inner: string, keys: readonly number[][]): LowCardinalityColumn<unknown> {
  const c = createColumn(`LowCardinality(${inner})`) as LowCardinalityColumn<unknown>;
  const n = keys.length;
  const bytes = [...u64(0x600), ...u64(n), ...keys.flat(), ...u64(n), ...keys.keys()];
  c.decode(new ByteReader(new Uint8Array(bytes)), n);
  return c;
}

const i64 = (v: bigint): number[] => [...new Uint8Array(new BigInt64Array([v]).buffer)];
const i32 = (v: number): number[] => [...new Uint8Array(new Int32Array([v]).buffer)];

it.each<[inner: string, read: number[], value: unknown, stored: number[]]>([
  ["DateTime64(6)", i64(1234n), new Date(1), i64(1000n)],
  ["DateTime64(4)", i64(-1n), new Date(-1), i64(-10n)],
  ["DateTime64(9, 'UTC')", i64(1_000_001n), new Date(1), i64(1_000_000n)],
  ["SimpleAggregateFunction(max, DateTime64(6))", i64(1234n), new Date(1), i64(1000n)],
  ["Bool", [2], true, [1]],
])(
  "LowCardinality(%s) stores a value whole, not as one it read that looks the same",
  (inner, read, value, stored) => {
    const c = readKeys(inner, [read]);
    expect(c.at(0)).toEqual(value);
    c.append(value);
    c.append(value);
    expect([...c.indices]).toEqual([0, 1, 1]);
    const w = new ByteWriter();
    c.dictionary.encode(w);
    expect([...w.finish()]).toEqual([...read, ...stored]);
    // An exact one is found.
    const exact = readKeys(inner, [read, stored]);
    exact.append(value);
    expect([...exact.indices]).toEqual([0, 1, 1]);
  },
);

it("LowCardinality refuses an invalid Date, also after it read a date that a Date cannot hold", () => {
  for (const [inner, read] of [
    ["DateTime64(0)", i64(1n << 62n)],
    ["Date32", i32(0x7fffffff)],
  ] as const) {
    const c = readKeys(inner, [read]);
    expect(() => c.append(new Date(Number.NaN)), inner).toThrow("invalid Date");
    expect([c.length, c.dictionary.length]).toEqual([1, 1]);
  }
});

it("LowCardinality takes the bytes and the Date of another realm, as its dictionary does", () => {
  for (const [inner, code, own] of [
    ["FixedString(2)", "Uint8Array.of(3, 4)", Uint8Array.of(3, 4)],
    ["DateTime", "new Date(5000)", new Date(5000)],
  ] as const) {
    const c = createColumn(`LowCardinality(${inner})`) as LowCardinalityColumn<unknown>;
    for (const v of [own, runInNewContext(code), own]) c.append(v);
    expect([...c.indices], inner).toEqual([0, 0, 0]);
    expect(c.at(1), inner).toEqual(own);
  }
});

it("LowCardinality refuses an object whose getTime() gives no number", () => {
  const c = createColumn("LowCardinality(FixedString(3))") as LowCardinalityColumn<unknown>;
  c.append(new TextEncoder().encode("abc"));
  expect(() => c.append({ getTime: () => "abc" })).toThrow(/is not a valid/);
  expect(c.length).toBe(1);
});
