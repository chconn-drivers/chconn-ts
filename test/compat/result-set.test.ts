import { Readable } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { ResultSet as OfficialResultSet } from "@clickhouse/client";
import { describe, expect, it, vi } from "vitest";
import { ResultSet, type Row } from "../../src/compat/index.js";
import type { NativeBody } from "../../src/compat/result-set.js";
import { Block } from "../../src/format/block.js";
import { ArrayColumn, StringColumn, UInt8Column } from "../../src/index.js";

const enc = new TextEncoder();

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** A byte stream (not objectMode) of `parts`, as a response body. */
function body(...parts: (string | Uint8Array)[]): Readable {
  return Readable.from(
    parts.map((p) => (typeof p === "string" ? enc.encode(p) : p)),
    { objectMode: false },
  );
}

/** Both result sets over the same parts. */
function pair(format: string, parts: (string | Uint8Array)[], log_error = () => {}) {
  return {
    ours: new ResultSet(body(...parts), format as "JSON", "qid", log_error, {}),
    theirs: new OfficialResultSet(body(...parts), format as "JSON", "qid", log_error, {}),
  };
}

async function rowsOf(s: AsyncIterable<Row[]>): Promise<{ batches: number; texts: string[] }> {
  let batches = 0;
  const texts: string[] = [];
  for await (const rows of s) {
    batches++;
    for (const r of rows) texts.push(r.text);
  }
  return { batches, texts };
}

async function caught(p: Promise<unknown> | (() => unknown)): Promise<Error> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected an error");
}

const LINES = '{"a":1}\n{"b":"x\\ny"}\n{"c":"é漢"}\n\n{"d":[1,2]}\n';

/** A TCP ResultSet of one block, `x UInt8` 1 and 2 and `a Array(String)` ['p'] and []. */
function tcpResult(format: "JSONEachRow" | "JSONCompactEachRow"): ResultSet<typeof format> {
  const x = new UInt8Column();
  x.append(1);
  x.append(2);
  const a = new ArrayColumn(new StringColumn());
  a.append(["p"]);
  a.append([]);
  const columns = [
    { name: "x", type: x.type },
    { name: "a", type: a.type },
  ];
  const native: NativeBody = {
    format,
    columns,
    defaults: {
      escapeDotsInKeys: false,
      quote64bit: true,
      quoteDecimals: false,
      quote64bitFloats: false,
      quoteDenormals: false,
      namedTuplesAsObjects: true,
      dateTimeOutputFormat: "simple",
      timezone: "UTC",
    },
    end: () => ({ statistics: { elapsed: 0, rowsRead: 0n, bytesRead: 0n } }),
  };
  const block = Block.create(2, ["x", "a"], [x, a]);
  return new ResultSet(Readable.from([block]), format, "q", undefined, {}, undefined, native);
}

describe("ResultSet.stream() over TCP (rows built from blocks)", () => {
  it("rows render text when read, and json() builds a new value each call, needing no this", async () => {
    const [[first, second]] = (await rowsOf2(tcpResult("JSONEachRow").stream())) as [[Row, Row]];
    expect(first.text).toBe('{"x":1,"a":["p"]}');
    expect(second.text).toBe('{"x":2,"a":[]}');
    const { json } = first;
    expect(json.name).toBe("json");
    const v = json() as { a: string[] };
    v.a.push("changed");
    expect(json()).toEqual({ x: 1, a: ["p"] });
    expect(first.json()).not.toBe(first.json());
  });

  it("text is assignable, to any value; only json is an own property (README difference 6)", async () => {
    const [[row]] = (await rowsOf2(tcpResult("JSONCompactEachRow").stream())) as [[Row]];
    expect(row.text).toBe('[1, ["p"]]');
    expect(Object.keys(row)).toEqual(["json"]);
    expect(JSON.stringify(row)).toBe("{}");
    row.text = "replaced";
    expect(row.text).toBe("replaced");
    for (const value of [undefined, null, ""]) {
      row.text = value as unknown as string;
      expect(row.text).toBe(value);
    }
    expect(row.json()).toEqual([1, ["p"]]);
  });
});

describe("ResultSet.stream()", () => {
  it("splits rows on newlines with the partial line carried over, at every split point", async () => {
    const bytes = enc.encode(LINES);
    const want = ['{"a":1}', '{"b":"x\\ny"}', '{"c":"é漢"}', "", '{"d":[1,2]}'];
    for (let i = 0; i <= bytes.length; i++) {
      const parts = [bytes.slice(0, i), bytes.slice(i)];
      const { ours, theirs } = pair("JSONEachRow", parts);
      const got = await rowsOf(ours.stream());
      expect(got.texts).toEqual(want);
      expect(got).toEqual(await rowsOf(theirs.stream() as AsyncIterable<Row[]>));
    }
  });

  it("with every byte in a chunk of its own: one batch per chunk that ends a row", async () => {
    const bytes = enc.encode(LINES);
    const parts = [...bytes].map((b) => new Uint8Array([b]));
    const { ours, theirs } = pair("JSONEachRow", parts);
    const got = await rowsOf(ours.stream());
    expect(got.batches).toBe(5);
    expect(got).toEqual(await rowsOf(theirs.stream() as AsyncIterable<Row[]>));
  });

  it("drops a last line with no newline, as the official client", async () => {
    const { ours, theirs } = pair("CSV", ["1,2\n3,", "4"]);
    const got = await rowsOf(ours.stream());
    expect(got.texts).toEqual(["1,2"]);
    expect(got).toEqual(await rowsOf(theirs.stream() as AsyncIterable<Row[]>));
  });

  it("Row.json() parses with the json hook, each call", async () => {
    const parse = vi.fn((s: string) => ({ parsed: s }));
    const rs = new ResultSet(
      body('{"a":1}\n'),
      "JSONEachRow",
      "q",
      undefined,
      {},
      {
        parse: parse as never,
        stringify: JSON.stringify,
      },
    );
    const [rows] = await rowsOf2(rs.stream());
    expect(rows?.[0]?.json()).toEqual({ parsed: '{"a":1}' });
    expect(rows?.[0]?.json()).toEqual({ parsed: '{"a":1}' });
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it("decodes invalid UTF-8 in lines as the official client, at every split point", async () => {
    const bytes = Uint8Array.of(
      ...[0xff, 0x63, 0xc3, 0x0a], // invalid byte, truncated sequence at the end of a line
      ...[0xe2, 0x82, 0x0a], // a line that is only a truncated sequence
      ...[0xc3, 0xa9, 0x31, 0x0a], // é1
      ...[0xed, 0xa0, 0x80, 0x0a], // an encoded surrogate
      ...[0x61, 0x0a],
    );
    for (let i = 0; i <= bytes.length; i++) {
      const { ours, theirs } = pair("CSV", [bytes.slice(0, i), bytes.slice(i)]);
      const got = await rowsOf(ours.stream());
      expect(got.texts).toEqual(["�c�", "�", "é1", "���", "a"]);
      expect(got).toEqual(await rowsOf(theirs.stream() as AsyncIterable<Row[]>));
    }
  });

  it("keeps a BOM at the start of a line, as the official client, at every split point", async () => {
    const bom = [0xef, 0xbb, 0xbf];
    const bytes = Uint8Array.of(
      ...bom,
      0x61,
      0x0a,
      ...bom,
      ...bom,
      0x62,
      0x0a,
      0x63,
      ...bom,
      0x0a,
      ...bom,
      0x0a,
    );
    for (let i = 0; i <= bytes.length; i++) {
      const { ours, theirs } = pair("CSV", [bytes.slice(0, i), bytes.slice(i)]);
      const got = await rowsOf(ours.stream());
      expect(got.texts).toEqual(["\uFEFFa", "\uFEFF\uFEFFb", "c\uFEFF", "\uFEFF"]);
      expect(got).toEqual(await rowsOf(theirs.stream() as AsyncIterable<Row[]>));
    }
  });

  it("a kept row does not keep its body chunk alive", async () => {
    // 200 chunks of 1,000 rows (~70 KB each), one row kept per chunk. A row whose text is a slice
    // of its chunk's string keeps ~14 MB; rows of their own keep ~100 B each.
    const line = (i: number) => `{"id":${i},"s":"${"x".repeat(50)}"}\n`;
    const chunks = Array.from({ length: 200 }, (_, c) =>
      enc.encode(Array.from({ length: 1000 }, (_, i) => line(c * 1000 + i)).join("")),
    );
    gc();
    const base = process.memoryUsage().heapUsed;
    const kept: Row[] = [];
    for await (const rows of new ResultSet(body(...chunks), "JSONEachRow", "q").stream()) {
      kept.push((rows as Row[])[500] as Row);
    }
    gc();
    const grown = process.memoryUsage().heapUsed - base;
    expect(kept.length).toBeGreaterThanOrEqual(200);
    expect(grown).toBeLessThan(4 * 1024 * 1024);
  });

  it("rows own text and json, and json needs no this, as the official client's", async () => {
    const { ours, theirs } = pair("JSONEachRow", ['{"a":1}\n{"b":2}\n']);
    const [[row]] = (await rowsOf2(ours.stream())) as [[Row]];
    const [[official]] = (await rowsOf2(theirs.stream() as AsyncIterable<Row[]>)) as [[Row]];
    expect(Object.keys(row)).toEqual(Object.keys(official));
    expect(row.json.name).toBe(official.json.name);
    expect(row.json.name).toBe("json");
    const { json } = row;
    expect(json()).toEqual({ a: 1 });
  });

  it("is an objectMode Readable", () => {
    const s = new ResultSet(body(""), "CSV", "q").stream();
    expect(s).toBeInstanceOf(Readable);
    expect(s.readableObjectMode).toBe(true);
  });

  it("throws the official message for a format that cannot be streamed, consuming nothing", async () => {
    for (const format of ["JSON", "JSONObjectEachRow", "RowBinary"]) {
      const { ours, theirs } = pair(format, ["x"]);
      const want = await caught(() => theirs.stream());
      const got = await caught(() => ours.stream());
      expect(got.message).toBe(want.message);
      expect(got.message).toMatch(
        new RegExp(`^${format} format is not streamable. Streamable formats: JSONEachRow,`),
      );
      expect(await ours.text()).toBe("x");
    }
  });

  it("an error of the body errors the stream and is logged", async () => {
    const log = vi.fn();
    const src = new Readable({ read() {} });
    const rs = new ResultSet(src, "JSONEachRow", "q", log, {});
    const s = rs.stream();
    src.push(enc.encode('{"a":1}\n'));
    const boom = new Error("boom");
    setTimeout(() => src.destroy(boom), 10);
    const texts: string[] = [];
    const e = await caught(async () => {
      for await (const rows of s) for (const r of rows as Row[]) texts.push(r.text);
    });
    expect(e).toBe(boom);
    expect(texts).toEqual(['{"a":1}']);
    expect(log).toHaveBeenCalledWith(boom);
  });
});

/** Batches of rows. */
async function rowsOf2(s: AsyncIterable<Row[]>): Promise<Row[][]> {
  const out: Row[][] = [];
  for await (const rows of s) out.push(rows);
  return out;
}

describe("ResultSet.json()", () => {
  const cases: [string, string, unknown][] = [
    ["JSON", '{"meta":[],"data":[{"a":1}],"rows":1}\n', { meta: [], data: [{ a: 1 }], rows: 1 }],
    ["JSONCompact", '{"data":[[1]]}', { data: [[1]] }],
    ["JSONColumnsWithMetadata", '{"data":{"a":[1]}}', { data: { a: [1] } }],
    [
      "JSONObjectEachRow",
      '{"row_1":{"a":1},"row_2":{"a":2}}\n',
      { row_1: { a: 1 }, row_2: { a: 2 } },
    ],
    ["JSONEachRow", '{"a":1}\n{"a":2}\n', [{ a: 1 }, { a: 2 }]],
    ["JSONCompactEachRowWithNames", '["a"]\n[1]\n', [["a"], [1]]],
    ["JSONCompactEachRowWithNamesAndTypes", '["a"]\n["UInt8"]\n[1]\n', [["a"], ["UInt8"], [1]]],
    [
      "JSONEachRowWithProgress",
      '{"meta":[{"name":"a","type":"UInt8"}]}\n{"row":{"a":1}}\n{"progress":{"read_rows":"1"}}\n',
      [
        { meta: [{ name: "a", type: "UInt8" }] },
        { row: { a: 1 } },
        { progress: { read_rows: "1" } },
      ],
    ],
  ];
  for (const [format, text, want] of cases) {
    it(`${format}: the official shape`, async () => {
      const { ours, theirs } = pair(format, [text.slice(0, 5), text.slice(5)]);
      const got = await ours.json();
      expect(got).toEqual(want);
      expect(got).toEqual(await theirs.json());
    });
  }

  it("line formats: the rows stream() parses, with invalid UTF-8, at every split point", async () => {
    const q = 0x22;
    const bytes = Uint8Array.of(
      ...[q, 0xff, 0x63, 0xc3, q, 0x0a], // invalid byte, truncated sequence
      ...[q, 0xe2, 0x82, q, 0x0a], // a truncated sequence
      ...[q, 0xc3, 0xa9, 0x31, q, 0x0a], // é1
      ...[q, 0xed, 0xa0, 0x80, q, 0x0a], // an encoded surrogate
      ...[q, 0x61, q, 0x0a],
    );
    for (let i = 0; i <= bytes.length; i++) {
      const parts = [bytes.slice(0, i), bytes.slice(i)];
      const { ours, theirs } = pair("JSONEachRow", parts);
      const got = await ours.json();
      expect(got).toEqual(["�c�", "�", "é1", "���", "a"]);
      expect(got).toEqual(await theirs.json());
      const rows = await rowsOf2(new ResultSet(body(...parts), "JSONEachRow", "q").stream());
      expect(got).toEqual(rows.flat().map((r) => r.json()));
    }
  });

  it("line formats: a BOM at the start of a line fails json() as the official client's", async () => {
    const bytes = Uint8Array.of(0x31, 0x0a, 0xef, 0xbb, 0xbf, 0x32, 0x0a);
    for (let i = 0; i <= bytes.length; i++) {
      const { ours, theirs } = pair("JSONEachRow", [bytes.slice(0, i), bytes.slice(i)]);
      const got = await caught(ours.json());
      expect(got).toBeInstanceOf(SyntaxError);
      expect(got.message).toBe((await caught(theirs.json())).message);
    }
  });

  it("raw and unknown formats: Cannot decode <format> as JSON, consuming nothing", async () => {
    for (const format of ["CSV", "TabSeparated", "Parquet", "RowBinary"]) {
      const { ours, theirs } = pair(format, ["x"]);
      const got = await caught(ours.json());
      expect(got.message).toBe(`Cannot decode ${format} as JSON`);
      expect(got.message).toBe((await caught(theirs.json())).message);
      expect(await ours.text()).toBe("x");
    }
  });

  it("uses the json hook for documents", async () => {
    const rs = new ResultSet(
      body('{"a":1}'),
      "JSON",
      "q",
      undefined,
      {},
      {
        parse: (() => "hooked") as never,
        stringify: JSON.stringify,
      },
    );
    expect(await rs.json()).toBe("hooked");
  });
});

describe("ResultSet.text()", () => {
  it("decodes UTF-8 split anywhere", async () => {
    const bytes = enc.encode("aé漢😀b");
    for (let i = 0; i <= bytes.length; i++) {
      const rs = new ResultSet(body(bytes.slice(0, i), bytes.slice(i)), "CSV", "q");
      expect(await rs.text()).toBe("aé漢😀b");
    }
  });
});

describe("ResultSet consumption and close()", () => {
  const consumers = {
    text: (rs: ResultSet<unknown>) => rs.text(),
    json: (rs: ResultSet<unknown>) => rs.json(),
    stream: async (rs: ResultSet<unknown>) => rowsOf(rs.stream() as AsyncIterable<Row[]>),
  };
  for (const [first, a] of Object.entries(consumers)) {
    for (const [second, b] of Object.entries(consumers)) {
      it(`${first}() then ${second}(): Stream has been already consumed`, async () => {
        const rs: ResultSet<unknown> = new ResultSet(body('{"a":1}\n'), "JSONEachRow", "q");
        await a(rs);
        const e = await caught(() => b(rs));
        expect(e.message).toBe("Stream has been already consumed");
      });
    }
  }

  it("close() mid-stream errors the stream with ResultSet has been closed, unlogged", async () => {
    const log = vi.fn();
    const src = new Readable({ read() {} });
    const rs = new ResultSet(src, "JSONEachRow", "q", log, {});
    const s = rs.stream();
    src.push(enc.encode('{"a":1}\n'));
    let n = 0;
    const e = await caught(async () => {
      for await (const rows of s) {
        n += (rows as Row[]).length;
        rs.close();
      }
    });
    expect(n).toBe(1);
    expect(e.message).toBe("ResultSet has been closed");
    expect(src.destroyed).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it("close() before reading: text() rejects as the official client", async () => {
    const { ours, theirs } = pair("CSV", ["1\n"]);
    ours.close();
    theirs.close();
    ours.close();
    const want = await caught(theirs.text());
    const got = await caught(ours.text());
    expect(got.message).toBe(want.message);
    expect(got.message).toBe("ResultSet has been closed");
  });

  it("[Symbol.dispose] closes", () => {
    const src = body("1\n");
    {
      using rs = new ResultSet(src, "CSV", "q");
      expect(rs.query_id).toBe("q");
    }
    expect(src.destroyed).toBe(true);
  });

  it("keeps query_id and freezes the given response headers object (not a copy, as the official client)", () => {
    const headers = { "x-clickhouse-format": "CSV" };
    const rs = new ResultSet(body(""), "CSV", "q-1", undefined, headers);
    expect(rs.query_id).toBe("q-1");
    expect(rs.response_headers).toBe(headers);
    expect(Object.isFrozen(rs.response_headers)).toBe(true);
  });
});
