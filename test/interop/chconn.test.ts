import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { TypeArg, TypeNode } from "../../src/columns/type-parser.js";
import { encodeFrame, FrameDecoder } from "../../src/compress/frame.js";
import {
  type Block,
  type Column,
  createColumn,
  DateTime64Column,
  DecodeError,
  NativeReader,
  NativeWriter,
  parseType,
} from "../../src/index.js";

// Fixtures written by Go chconn v3.2.0 (tools/fixtures). Text rules: tools/fixtures/README.md.

const testdata = new URL("../../testdata/", import.meta.url);
const readBytes = (path: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(path, testdata)));
const readJSON = <T>(path: string): T => JSON.parse(new TextDecoder().decode(readBytes(path))) as T;

interface Fixture {
  blockRows: number[];
  columns: { name: string; type: string; values: string[] }[];
}

const NULL = "\\N";

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function fromHex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const argNode = (a: TypeArg | undefined): TypeNode => {
  if (a?.kind !== "type" && a?.kind !== "named") throw new TypeError("expected a type argument");
  return a.node;
};

const isoSeconds = (ms: number): string =>
  new Date(ms).toISOString().slice(0, 19).replace("T", " ");

/** Leaf value in its text form. */
function leaf(node: TypeNode, v: unknown): string {
  switch (node.name) {
    case "Date":
    case "Date32":
      return (v as Date).toISOString().slice(0, 10);
    case "DateTime":
      return isoSeconds((v as Date).getTime());
    case "FixedString":
      return hex(v as Uint8Array);
    case "DateTime64":
      throw new TypeError("DateTime64 is formatted from raw ticks (top-level only)");
    default:
      return String(v); // numbers (ECMAScript toString), bigint, boolean, and string-valued types
  }
}

/** Composite value as the JSON structure the fixtures use; leaves are text strings, null is null. */
function json(node: TypeNode, v: unknown): unknown {
  if (v === null) return null;
  switch (node.name) {
    case "Nullable":
    case "LowCardinality":
      return json(argNode(node.args[0]), v);
    case "Array":
      return (v as unknown[]).map((x) => json(argNode(node.args[0]), x));
    case "Map":
      return [...(v as Map<unknown, unknown>)].map(([k, x]) => [
        json(argNode(node.args[0]), k),
        json(argNode(node.args[1]), x),
      ]);
    case "Tuple": {
      const items = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
      return node.args.map((a, k) => json(argNode(a), items[k]));
    }
    default:
      return leaf(node, v);
  }
}

function dateTime64Text(ticks: bigint, precision: number): string {
  const scale = 10n ** BigInt(precision);
  let sec = ticks / scale;
  if (ticks % scale < 0n) sec -= 1n;
  const base = isoSeconds(Number(sec) * 1000);
  if (precision === 0) return base;
  return `${base}.${(ticks - sec * scale).toString().padStart(precision, "0")}`;
}

/** Row `i` of `column` in the fixtures' ClickHouse text form. */
function toClickHouseText(column: Column<unknown>, i: number): string {
  const node = parseType(column.type);
  if (column instanceof DateTime64Column) {
    const p = node.args[0];
    if (p?.kind !== "number") throw new TypeError("DateTime64 without precision");
    return dateTime64Text(column.values[i] as bigint, p.value);
  }
  const v = column.at(i);
  if (v === null) return NULL;
  let n = node;
  while (n.name === "Nullable" || n.name === "LowCardinality") n = argNode(n.args[0]);
  if (n.name === "Array" || n.name === "Map" || n.name === "Tuple")
    return JSON.stringify(json(n, v));
  return leaf(n, v);
}

async function readBlocks(bytes: Uint8Array): Promise<Block[]> {
  const blocks: Block[] = [];
  for await (const b of new NativeReader([bytes])) blocks.push(b);
  return blocks;
}

async function writeBlocks(blocks: Record<string, Column<unknown>>[]): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const writer = new NativeWriter({ write: (c) => void chunks.push(c.slice()) });
  for (const b of blocks) await writer.writeBlock(b);
  return concat(chunks);
}

const record = (b: Block): Record<string, Column<unknown>> =>
  Object.fromEntries(b.names.map((n, k) => [n, b.columns[k] as Column<unknown>]));

const NATIVE = [
  "numeric",
  "wide_decimal",
  "string_fixedstring",
  "datetime",
  "uuid_ip_enum",
  "composite",
  "low_cardinality",
  "multi_block",
];

// Go chconn v3.2.0 writes the LowCardinality version prefix even in a 0-row block; ClickHouse and
// chconn-ts write no data at all for 0 rows (tools/fixtures/README.md). multi_block's 0-row block
// has one such column, `kind`; these are its bytes there, with and without the 8-byte prefix.
const ascii = (s: string): string => hex(new TextEncoder().encode(s));
const zeroRowKind = `${ascii("\x04kind\x16LowCardinality(String)")}${ascii("\x02ts")}`;
const goZeroRowKind = `${ascii("\x04kind\x16LowCardinality(String)")}0100000000000000${ascii("\x02ts")}`;

/** multi_block as ClickHouse writes it: Go's bytes without the 0-row LowCardinality prefix. */
function withoutGoZeroRowPrefix(go: Uint8Array): Uint8Array {
  const parts = hex(go).split(goZeroRowKind);
  if (parts.length !== 2) throw new Error("expected one 0-row LowCardinality prefix");
  return fromHex(parts.join(zeroRowKind));
}

// uuid_ip_enum has an Enum written by hand; chconn-ts names it as ClickHouse does, by number.
const goEnum = "Enum8('a' = 1, 'b' = -2, 'c d' = 127)";
const serverEnum = "Enum8('b' = -2, 'a' = 1, 'c d' = 127)";

describe.each(NATIVE)("Go chconn fixture %s.native", (name) => {
  const goBytes = readBytes(`native/${name}.native`);
  const bytes = name === "multi_block" ? withoutGoZeroRowPrefix(goBytes) : goBytes;
  const fixture = readJSON<Fixture>(`native/${name}.json`);

  it("decodes to the values Go wrote", async () => {
    const blocks = await readBlocks(bytes);
    expect(blocks.map((b) => b.rows)).toEqual(fixture.blockRows);
    const decoded = fixture.columns.map((c, k) => ({
      name: c.name,
      type: c.type,
      values: blocks.flatMap((b) => {
        const col = b.columns[k] as Column<unknown>;
        expect(b.names[k]).toBe(c.name);
        expect(col.type).toBe(c.type === goEnum ? serverEnum : c.type);
        return Array.from({ length: col.length }, (_, i) => toClickHouseText(col, i));
      }),
    }));
    expect(decoded).toEqual(fixture.columns);
  });

  it("re-encodes to identical bytes", async () => {
    const again = await writeBlocks((await readBlocks(bytes)).map(record));
    expect(hex(again)).toBe(hex(bytes).replace(ascii(goEnum), ascii(serverEnum)));
  });
});

describe("Go chconn 0-row LowCardinality prefix (known difference)", () => {
  const goBytes = readBytes("native/multi_block.native");

  it("Go's 0-row block carries the prefix, so our reader rejects it as ClickHouse does", async () => {
    await expect(readBlocks(goBytes)).rejects.toBeInstanceOf(DecodeError);
  });

  it("we write Go's bytes minus those 8 bytes", async () => {
    const ours = await writeBlocks((await readBlocks(withoutGoZeroRowPrefix(goBytes))).map(record));
    expect(ours.length).toBe(goBytes.length - 8);
    expect(hex(ours)).toBe(hex(goBytes).replace(goZeroRowKind, zeroRowKind));
  });
});

describe("Go chconn all-null LowCardinality(Nullable) block (known difference)", () => {
  // chconn v3.2.0 lc.go writes no keys or indices when the dictionary holds only the null
  // placeholder, so its output stops after the LowCardinality version prefix. Go's own
  // NativeReader cannot read it back (recorded by the generator as `goReadBack`).
  const goBytes = readBytes("native/lc_all_null.go.native");
  const fixture = readJSON<Fixture & { goReadBack: string }>("native/lc_all_null.go.json");

  it("Go cannot read its own output", () => {
    expect(fixture.goReadBack).toMatch(/unexpected EOF/);
  });

  it("is truncated for our reader too: DecodeError", async () => {
    await expect(readBlocks(goBytes)).rejects.toBeInstanceOf(DecodeError);
  });

  it("we write the full encoding: Go's bytes, then flags, one null key and the indices", async () => {
    const col = createColumn("LowCardinality(Nullable(String))");
    for (let i = 0; i < 3; i++) col.append(null);
    const ours = await writeBlocks([{ lc: col }]);
    const tail = [
      ...[0x00, 0x06, 0, 0, 0, 0, 0, 0], // flags: HasAdditionalKeys | 1<<10, UInt8 indices
      ...[1, 0, 0, 0, 0, 0, 0, 0], // one dictionary key
      0x00, // key 0: the null placeholder ('')
      ...[3, 0, 0, 0, 0, 0, 0, 0], // three rows
      0,
      0,
      0, // indices → null
    ];
    expect(hex(ours)).toBe(hex(concat([goBytes, Uint8Array.from(tail)])));
    const [block] = await readBlocks(ours);
    const decoded = block?.columns[0] as Column<unknown>;
    expect(Array.from({ length: 3 }, (_, i) => toClickHouseText(decoded, i))).toEqual(
      fixture.columns[0]?.values,
    );
  });
});

describe("Go chconn LZ4 frame stream", () => {
  const stream = readBytes("frames/lz4.bin");
  const expected = readJSON<{ frameSizes: number[]; payloadHex: string }>("frames/lz4.json");

  it("decodes to the expected payload", () => {
    const d = new FrameDecoder();
    const frames = d.push(stream);
    d.end();
    expect(frames.map((f) => f.length)).toEqual(expected.frameSizes);
    expect(hex(concat(frames))).toBe(expected.payloadHex);
  });

  it("our LZ4 frames of the same payload decode back to it", () => {
    const payload = fromHex(expected.payloadHex);
    const frames: Uint8Array[] = [];
    let o = 0;
    for (const n of expected.frameSizes) {
      frames.push(encodeFrame(payload.subarray(o, o + n), "lz4"));
      o += n;
    }
    const d = new FrameDecoder();
    const out = d.push(concat(frames));
    d.end();
    expect(hex(concat(out))).toBe(expected.payloadHex);
  });
});
