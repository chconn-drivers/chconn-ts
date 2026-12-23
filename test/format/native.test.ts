import { describe, expect, it, vi } from "vitest";
import { MaxPendingBytesError, NeedMoreData } from "../../src/errors.js";
import { type Block, decodeBlock, encodeBlock } from "../../src/format/block.js";
import { NativeReader, NativeWriter } from "../../src/format/index.js";
import { StreamDecoder } from "../../src/format/stream-decoder.js";
import {
  type Column,
  createColumn,
  DecodeError,
  StringColumn,
  TupleColumn,
  UInt64Column,
} from "../../src/index.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

function col(type: string, values: unknown[]): Column<unknown> {
  const c = createColumn(type);
  for (const v of values) c.append(v);
  return c;
}

function sample(n: number, base = 0): Record<string, Column<unknown>> {
  const ids: bigint[] = [];
  const names: string[] = [];
  const tags: (string | null)[][] = [];
  for (let i = 0; i < n; i++) {
    ids.push(BigInt(base + i));
    names.push(`n${base + i}`);
    tags.push(i % 2 ? [null, `t${i}`] : []);
  }
  return {
    id: col("UInt64", ids),
    name: col("String", names),
    tags: col("Array(Nullable(String))", tags),
  };
}

function encode(blocks: Record<string, Column<unknown>>[]): Uint8Array {
  const w = new ByteWriter();
  for (const b of blocks) encodeBlock(w, b);
  return w.finish().slice();
}

function dump(b: Block): unknown {
  return {
    rows: b.rows,
    names: b.names,
    data: b.columns.map((c) => Array.from({ length: c.length }, (_, i) => c.at(i))),
  };
}

async function readAll(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  options?: ConstructorParameters<typeof NativeReader>[1],
): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const b of new NativeReader(source, options)) out.push(dump(b));
  return out;
}

describe("NativeWriter/NativeReader", () => {
  it("round-trips a three-column block", async () => {
    const chunks: Uint8Array[] = [];
    const writer = new NativeWriter({ write: (c) => void chunks.push(c.slice()) });
    await writer.writeBlock(sample(5));
    expect(chunks).toHaveLength(1);
    const [block] = await readAll(chunks);
    expect(block).toEqual({
      rows: 5,
      names: ["id", "name", "tags"],
      data: [
        [0n, 1n, 2n, 3n, 4n],
        ["n0", "n1", "n2", "n3", "n4"],
        [[], [null, "t1"], [], [null, "t3"], []],
      ],
    });
  });

  it("awaits each sink write and writes once per block", async () => {
    const log: string[] = [];
    const writer = new NativeWriter({
      write: async () => {
        log.push("start");
        await new Promise((r) => setTimeout(r, 5));
        log.push("end");
      },
    });
    await writer.writeBlock(sample(1));
    await writer.writeBlock(sample(1));
    expect(log).toEqual(["start", "end", "start", "end"]);
  });

  it("an empty record writes a 0-column, 0-row block", async () => {
    const chunks: Uint8Array[] = [];
    await new NativeWriter({ write: (c) => void chunks.push(c.slice()) }).writeBlock({});
    expect([...(chunks[0] as Uint8Array)]).toEqual([0, 0]);
  });

  it("rejects unequal column lengths with RangeError naming column and lengths", async () => {
    const writer = new NativeWriter({ write: () => {} });
    const err = await writer
      .writeBlock({ a: col("UInt8", [1, 2]), b: col("UInt8", [1]) })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RangeError);
    expect((err as Error).message).toMatch(/b.*1.*2|b.*2.*1/);
  });

  it("does not write anything when the lengths are unequal", async () => {
    let writes = 0;
    const writer = new NativeWriter({ write: () => void writes++ });
    await writer.writeBlock({ a: col("UInt8", [1, 2]), b: col("UInt8", [1]) }).catch(() => {});
    expect(writes).toBe(0);
  });

  it("reads from sync and async iterables", async () => {
    const bytes = encode([sample(3)]);
    const expected = await readAll([bytes]);
    async function* gen() {
      yield bytes;
    }
    expect(await readAll(gen())).toEqual(expected);
  });
});

describe("chunking", () => {
  const bytes = encode([sample(4), sample(3, 10)]);

  it("every single cut point gives the one-chunk result", async () => {
    const whole = await readAll([bytes]);
    expect(whole).toHaveLength(2);
    for (let cut = 0; cut <= bytes.length; cut++) {
      expect(await readAll([bytes.subarray(0, cut), bytes.subarray(cut)])).toEqual(whole);
    }
  });

  it("1-byte chunks give the one-chunk result", async () => {
    const whole = await readAll([bytes]);
    const ones = Array.from(bytes, (_, i) => bytes.subarray(i, i + 1));
    expect(await readAll(ones)).toEqual(whole);
  });

  it("does not corrupt earlier blocks when later chunks arrive (zero-copy safety)", async () => {
    const big = encode([sample(50), sample(50, 100), sample(50, 200)]);
    const whole = await readAll([big]);
    const got: Block[] = [];
    const chunks = Array.from({ length: Math.ceil(big.length / 7) }, (_, i) =>
      big.slice(i * 7, i * 7 + 7),
    );
    for await (const b of new NativeReader(chunks)) got.push(b);
    expect(got.map(dump)).toEqual(whole);
  });

  it("does not alias the caller's chunk buffers", async () => {
    const one = encode([sample(3)]);
    const buf = one.slice();
    const [block] = await (async () => {
      const out: Block[] = [];
      for await (const b of new NativeReader([buf])) out.push(b);
      return out;
    })();
    const before = dump(block as Block);
    buf.fill(0xff);
    expect(dump(block as Block)).toEqual(before);
  });
});

describe("edge blocks", () => {
  it("0 rows with 2 columns keeps names", async () => {
    const bytes = encode([{ a: col("UInt8", []), b: col("String", []) }]);
    const [b] = await readAll([bytes]);
    expect(b).toEqual({ rows: 0, names: ["a", "b"], data: [[], []] });
  });

  it("0 columns and 0 rows", async () => {
    expect(await readAll([encode([{}])])).toEqual([{ rows: 0, names: [], data: [] }]);
  });

  // ClickHouse skips the whole data section, serialization prefixes included, when rows == 0.
  const zeroRowLC = Uint8Array.from([
    0x01, // columns
    0x00, // rows
    0x01,
    0x78, // "x"
    0x16,
    ...new TextEncoder().encode("LowCardinality(String)"),
  ]);

  it("0 rows: no LowCardinality prefix is written", () => {
    expect(encode([{ x: col("LowCardinality(String)", []) }])).toEqual(zeroRowLC);
  });

  it("0 rows: no LowCardinality prefix is read; the next block follows", async () => {
    const next = encode([{ x: col("LowCardinality(String)", ["a", "b"]) }]);
    const bytes = new Uint8Array(zeroRowLC.length + next.length);
    bytes.set(zeroRowLC);
    bytes.set(next, zeroRowLC.length);
    expect(await readAll([bytes])).toEqual([
      { rows: 0, names: ["x"], data: [[]] },
      { rows: 2, names: ["x"], data: [["a", "b"]] },
    ]);
  });

  it("0 rows into reused columns empties them", async () => {
    const into = [createColumn("LowCardinality(String)")];
    const bytes = encode([
      { x: col("LowCardinality(String)", ["a", "b"]) },
      { x: col("LowCardinality(String)", []) },
    ]);
    const seen: number[] = [];
    for await (const b of new NativeReader([bytes], { into }))
      seen.push(b.columns[0]?.length ?? -1);
    expect(seen).toEqual([2, 0]);
  });
});

describe("named Tuple with a non-identifier element name", () => {
  it("round-trips through NativeWriter and NativeReader", async () => {
    const s = new StringColumn();
    const tuple = new TupleColumn([s], ["a b"]);
    tuple.append({ "a b": "x" });
    const chunks: Uint8Array[] = [];
    await new NativeWriter({ write: (c) => void chunks.push(c.slice()) }).writeBlock({ t: tuple });
    const [b] = await readAll(chunks);
    expect(b).toEqual({ rows: 1, names: ["t"], data: [[{ "a b": "x" }]] });
    const into = [new TupleColumn([new StringColumn()], ["a b"])];
    for await (const blk of new NativeReader(chunks, { into }))
      expect(blk.columns[0]).toBe(into[0]);
  });
});

describe("into", () => {
  it("reuses the caller's columns", async () => {
    const into = [new UInt64Column(), new StringColumn(), createColumn("Array(Nullable(String))")];
    const bytes = encode([sample(2)]);
    const blocks: Block[] = [];
    for await (const b of new NativeReader([bytes], { into })) blocks.push(b);
    expect(blocks[0]?.columns[0]).toBe(into[0]);
    expect(blocks[0]?.columns[1]).toBe(into[1]);
    expect(into[0]?.length).toBe(2);
  });

  it("each block is visible before the next is decoded", async () => {
    const into = [new UInt64Column(), new StringColumn(), createColumn("Array(Nullable(String))")];
    const bytes = encode([sample(2), sample(3, 10)]);
    const seen: number[] = [];
    for await (const b of new NativeReader([bytes], { into }))
      seen.push(b.columns[0]?.length ?? -1);
    expect(seen).toEqual([2, 3]);
  });

  it("mismatched type throws DecodeError with both types", async () => {
    const bytes = encode([{ id: col("UInt64", [1n]) }]);
    const err = await readAll([bytes], { into: [new StringColumn()] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DecodeError);
    expect((err as Error).message).toContain("id");
    expect((err as Error).message).toContain("UInt64");
    expect((err as Error).message).toContain("String");
  });

  it("compares canonical type strings", async () => {
    const w = new ByteWriter();
    w.uvarint(1);
    w.uvarint(1);
    w.string("x");
    w.string("Array( Nullable(String) )");
    w.u64(1n);
    w.u8(0); // null mask
    w.string("a");
    const into = [createColumn("Array(Nullable(String))")];
    const [b] = await readAll([w.finish().slice()], { into });
    expect(b).toEqual({ rows: 1, names: ["x"], data: [[["a"]]] });
  });

  it("column count mismatch throws DecodeError", async () => {
    const bytes = encode([sample(1)]);
    await expect(readAll([bytes], { into: [new UInt64Column()] })).rejects.toThrow(DecodeError);
    const one = encode([{ id: col("UInt64", [1n]) }]);
    await expect(
      readAll([one], { into: [new UInt64Column(), new StringColumn()] }),
    ).rejects.toThrow(DecodeError);
  });

  // chconn 0.1.0 named an Enum's values in the order it was given.
  it.each([
    "E",
    "Array(E)",
    "Nullable(E)",
    "Map(String, E)",
    "Tuple(e E, n UInt8)",
    "Array(Tuple(E, Array(E)))",
  ])("takes an Enum that lists its values in another order: %s", (t) => {
    const type = t.replaceAll("E", "Enum8('b' = -2, 'a' = 0)");
    const c = createColumn(type);
    c.appendDefault();
    const sent = t.replaceAll("E", "Enum8('a' = 0, 'b' = -2)");
    const bytes = Buffer.from(encode([{ c }]))
      .toString("latin1")
      .replace(type, sent);
    const into = [createColumn(type)];
    const read = decodeBlock(new ByteReader(Buffer.from(bytes, "latin1")), into);
    expect(read.columns[0]?.at(0)).toEqual(c.at(0));
    const other = [createColumn(type.replace("-2", "-3"))];
    expect(() => decodeBlock(new ByteReader(Buffer.from(bytes, "latin1")), other)).toThrow(
      `has type ${type}, expected`,
    );
  });

  it("decodeBlock accepts an empty block with no columns under `into` (end of a TCP result)", () => {
    const into = [new UInt64Column()];
    const b = decodeBlock(new ByteReader(new Uint8Array([0, 0])), into);
    expect(b.rows).toBe(0);
    expect(b.columns).toEqual([]);
    expect(() => decodeBlock(new ByteReader(new Uint8Array([0, 5])), into)).toThrow(DecodeError);
  });

  it("decodeBlock restores the reader offset on error", () => {
    const bytes = encode([{ id: col("UInt64", [1n]) }]);
    const r = new ByteReader(bytes);
    expect(() => decodeBlock(r, [new StringColumn()])).toThrow(DecodeError);
    expect(r.offset).toBe(0);
    const r2 = new ByteReader(bytes.subarray(0, bytes.length - 1));
    expect(() => decodeBlock(r2)).toThrow();
    expect(r2.offset).toBe(0);
  });
});

describe("truncation and limits", () => {
  it("stream ending mid-block throws DecodeError", async () => {
    const bytes = encode([sample(3)]);
    await expect(readAll([bytes.subarray(0, bytes.length - 1)])).rejects.toThrow(DecodeError);
    await expect(readAll([bytes.subarray(0, 1)])).rejects.toThrow(DecodeError);
  });

  it("a whole block arriving after skipped retries is still decoded at the end", async () => {
    const bytes = encode([{ a: col("UInt8", [1]) }]);
    const ones = Array.from(bytes, (_, i) => bytes.subarray(i, i + 1));
    expect(await readAll(ones)).toHaveLength(1);
  });

  it("maxPendingBytes stops a hostile huge length prefix", async () => {
    const w = new ByteWriter();
    w.uvarint(1);
    w.uvarint(1);
    w.uvarint(2 ** 40); // name length
    const hostile = w.finish().slice();
    const chunks = [hostile, new Uint8Array(100), new Uint8Array(100)];
    await expect(readAll(chunks, { maxPendingBytes: 128 })).rejects.toThrow(
      /exceeds maxPendingBytes/,
    );
    await expect(readAll(chunks, { maxPendingBytes: 128 })).rejects.toBeInstanceOf(
      MaxPendingBytesError,
    );
  });

  it("buffers at most maxPendingBytes plus the last chunk, then throws MaxPendingBytesError", () => {
    const cap = 1000;
    const limited = new StreamDecoder<never>(
      () => {
        throw new NeedMoreData();
      },
      { maxPendingBytes: cap },
    );
    let pushed = 0;
    let err: unknown;
    try {
      for (;;) {
        limited.push(new Uint8Array(100));
        pushed += 100;
      }
    } catch (e) {
      err = e;
      pushed += 100;
    }
    expect(err).toBeInstanceOf(MaxPendingBytesError);
    expect(pushed).toBeGreaterThan(cap);
    expect(pushed).toBeLessThanOrEqual(cap + 100);
  });

  it("a long run of complete blocks is not limited by maxPendingBytes", async () => {
    const bytes = encode([sample(2), sample(2), sample(2), sample(2)]);
    expect(await readAll([bytes], { maxPendingBytes: 4096 })).toHaveLength(4);
    const ones = Array.from(bytes, (_, i) => bytes.subarray(i, i + 1));
    expect(await readAll(ones, { maxPendingBytes: bytes.length })).toHaveLength(4);
  });
});

function header(rows: number, type = "String"): Uint8Array {
  const w = new ByteWriter();
  w.uvarint(1);
  w.uvarint(rows);
  w.string("c");
  w.string(type);
  return w.finish().slice();
}

describe("hostile row counts", () => {
  it.each([2 ** 40, 1e9])("rows=%d ends in DecodeError via maxPendingBytes", async (rows) => {
    const chunks = [header(rows), new Uint8Array(100), new Uint8Array(100)];
    await expect(readAll(chunks, { maxPendingBytes: 128 })).rejects.toThrow(DecodeError);
  });

  it("decodeBlock asks for more data instead of allocating from rows", () => {
    const r = new ByteReader(header(2 ** 40));
    expect(() => decodeBlock(r)).toThrow(NeedMoreData);
    expect(r.offset).toBe(0);
  });
});

describe("malformed type strings", () => {
  it.each([undefined, "into"])("surface as DecodeError (%s)", (mode) => {
    const r = new ByteReader(header(0, "Array(Nullable(String"));
    const into = mode === undefined ? undefined : [new StringColumn()];
    expect(() => decodeBlock(r, into)).toThrow(DecodeError);
    expect(r.offset).toBe(0);
  });
});

describe("NativeReader liveness", () => {
  it("yields a complete block even if the source then never produces another chunk", async () => {
    const bytes = encode([sample(40)]);
    const chunks: Uint8Array[] = [];
    // Chunks sized so the last one lands inside the x2 throttle window.
    for (let i = 0; i < bytes.length; i += 3) chunks.push(bytes.subarray(i, i + 3));
    const source: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        let i = 0;
        return {
          next: () =>
            i < chunks.length
              ? Promise.resolve({ done: false, value: chunks[i++] as Uint8Array })
              : new Promise<IteratorResult<Uint8Array>>(() => {}),
        };
      },
    };
    for await (const b of new NativeReader(source)) {
      expect(b.rows).toBe(40);
      return;
    }
    throw new Error("no block");
  });
});

function paced(chunks: Uint8Array[], gapMs: number): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        next: () =>
          new Promise<IteratorResult<Uint8Array>>((resolve) =>
            setTimeout(
              () =>
                resolve(
                  i < chunks.length
                    ? { done: false, value: chunks[i++] as Uint8Array }
                    : { done: true, value: undefined },
                ),
              gapMs,
            ),
          ),
      };
    },
  };
}

class CountingString extends StringColumn {
  attempts = 0;
  parsed = 0;
  override decode(r: ByteReader, rows: number): void {
    this.attempts++;
    this.parsed += r.remaining();
    super.decode(r, rows);
  }
}

describe("NativeReader paced source", () => {
  it("idle flush backs off: attempts are logarithmic, not linear, in chunk count", async () => {
    const bytes = encode([
      {
        s: col(
          "String",
          Array.from({ length: 2000 }, () => "ab"),
        ),
      },
    ]);
    const chunks = Array.from({ length: Math.ceil(bytes.length / 64) }, (_, i) =>
      bytes.slice(i * 64, i * 64 + 64),
    );
    const into = new CountingString();
    let n = 0;
    for await (const b of new NativeReader(paced(chunks, 5), { into: [into] })) {
      expect(b.rows).toBe(2000);
      n++;
    }
    expect(n).toBe(1);
    expect(into.attempts).toBeLessThanOrEqual(30);
    expect(into.parsed).toBeLessThanOrEqual(8 * bytes.length);
  });

  it("arms an idle timer only when a flush could succeed (UInt64: needed is exact)", async () => {
    const bytes = encode([
      {
        a: col(
          "UInt64",
          Array.from({ length: 2000 }, (_, i) => BigInt(i)),
        ),
      },
    ]);
    const chunks = Array.from({ length: Math.ceil(bytes.length / 64) }, (_, i) =>
      bytes.slice(i * 64, i * 64 + 64),
    );
    // paced() never clears timers, so every clearTimeout call is a cancelled idle race timer.
    const clears = vi.spyOn(globalThis, "clearTimeout");
    let n = 0;
    try {
      for await (const b of new NativeReader(paced(chunks, 1))) {
        expect(b.rows).toBe(2000);
        n++;
      }
      expect(n).toBe(1);
      expect(chunks.length).toBeGreaterThan(200);
      expect(clears.mock.calls.length).toBeLessThanOrEqual(5);
    } finally {
      clears.mockRestore();
    }
  });

  it("with into, each yielded block shows its own rows and values", async () => {
    const big = encode([
      {
        s: col(
          "String",
          Array.from({ length: 200 }, () => "x"),
        ),
      },
    ]);
    const second = encode([{ s: col("String", ["SECOND"]) }]);
    const all = new Uint8Array(big.length + second.length);
    all.set(big);
    all.set(second, big.length);
    const cut = big.length - 5;
    const into = [new StringColumn()];
    const seen: string[] = [];
    for await (const b of new NativeReader(paced([all.slice(0, cut), all.slice(cut)], 5), {
      into,
    })) {
      const c = b.columns[0] as Column<string>;
      seen.push(`${b.rows}/${c.length}/${c.at(0)}`);
    }
    expect(seen).toEqual(["200/200/x", "1/1/SECOND"]);
  });
});

describe("StreamDecoder", () => {
  it("flush() emits an item the x2 throttle deferred, only when bytes arrived and enough exist", () => {
    const dec = new StreamDecoder((r) => r.bytes(11).length);
    expect(dec.flush()).toEqual([]); // nothing pending
    expect(dec.push(new Uint8Array(6))).toEqual([]); // fails at 6; x2 alone would wait for 12
    expect(dec.flush()).toEqual([]); // no new bytes since the failed attempt
    expect(dec.push(new Uint8Array(5))).toEqual([]); // pending 11 < 12: deferred
    expect(dec.flush()).toEqual([11]);
    expect(dec.flush()).toEqual([]);
  });

  it("flush() does not retry while pending is below the known needed size", () => {
    let calls = 0;
    const dec = new StreamDecoder((r) => {
      calls++;
      return r.bytes(20).length;
    });
    dec.push(new Uint8Array(5));
    dec.push(new Uint8Array(5));
    expect(dec.flush()).toEqual([]);
    expect(calls).toBe(1);
  });

  it("re-parses a String-column block in O(size) with 64-byte chunks", () => {
    const rows = 20_000;
    const bytes = encode([
      {
        s: col(
          "String",
          Array.from({ length: rows }, () => "ab"),
        ),
      },
    ]);
    let parsed = 0;
    let calls = 0;
    const dec = new StreamDecoder((r) => {
      calls++;
      parsed += r.remaining();
      return decodeBlock(r);
    });
    let items = 0;
    for (let i = 0; i < bytes.length; i += 64) items += dec.push(bytes.subarray(i, i + 64)).length;
    items += dec.end().length;
    expect(items).toBe(1);
    expect(parsed).toBeLessThanOrEqual(4 * bytes.length);
    expect(calls).toBeLessThan(40);
  });

  it("re-parses at most O(n) bytes for 1-byte chunks", () => {
    let parsed = 0;
    const dec = new StreamDecoder((r) => {
      parsed += r.remaining();
      return r.bytes(1000).length;
    });
    for (let i = 0; i < 1000; i++) dec.push(new Uint8Array(1));
    dec.end();
    expect(parsed).toBeLessThan(4 * 1000);
  });

  it("end() throws DecodeError when bytes remain", () => {
    const dec = new StreamDecoder((r) => r.bytes(10));
    dec.push(new Uint8Array(3));
    expect(() => dec.end()).toThrow(DecodeError);
  });

  it("push returns every complete item in the chunk", () => {
    const dec = new StreamDecoder((r) => r.u8());
    expect(dec.push(new Uint8Array([1, 2, 3]))).toEqual([1, 2, 3]);
  });
});

describe("Block.column", () => {
  async function block(): Promise<Block> {
    const bytes = encode([{ id: col("UInt64", [1n]), name: col("String", ["a"]) }]);
    for await (const b of new NativeReader([bytes])) return b;
    throw new Error("no block");
  }

  it("returns a typed column", async () => {
    const b = await block();
    const c = b.column("id", UInt64Column);
    expect(c.values[0]).toBe(1n);
  });

  it("throws TypeError on the wrong class", async () => {
    const b = await block();
    expect(() => b.column("id", StringColumn)).toThrow(TypeError);
  });

  it("throws RangeError naming an unknown column", async () => {
    const b = await block();
    expect(() => b.column("nope")).toThrow(RangeError);
    expect(() => b.column("nope")).toThrow(/nope/);
  });

  it("duplicate names resolve to the first match", () => {
    const bytes = new ByteWriter();
    bytes.uvarint(2);
    bytes.uvarint(1);
    for (const v of [7, 9]) {
      bytes.string("x");
      bytes.string("UInt8");
      bytes.u8(v);
    }
    const b = decodeBlock(new ByteReader(bytes.finish().slice()));
    expect(b.column("x").at(0)).toBe(7);
  });
});
