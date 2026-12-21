import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { encodeInsertValues, insertQuery, validateInsertValues } from "../../src/compat/insert.js";

const dec = new TextDecoder();

async function text(
  body: AsyncIterable<Uint8Array | string>,
): Promise<{ text: string; chunks: number }> {
  let out = "";
  let chunks = 0;
  for await (const c of body) {
    chunks++;
    out += typeof c === "string" ? c : dec.decode(c, { stream: true });
  }
  return { text: out + dec.decode(), chunks };
}

async function all<T>(body: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const c of body) out.push(c);
  return out;
}

const stringify = (v: unknown) => JSON.stringify(v);

describe("insertQuery (the official getInsertQuery)", () => {
  it("no columns, table trimmed, nothing quoted", () => {
    expect(insertQuery({ table: "  db.t \n" }, "JSONEachRow")).toBe(
      "INSERT INTO db.t FORMAT JSONEachRow",
    );
  });
  it("columns", () => {
    expect(insertQuery({ table: "t", columns: ["a", "`b c`"] }, "CSV")).toBe(
      "INSERT INTO t (a, `b c`) FORMAT CSV",
    );
  });
  it("except", () => {
    expect(insertQuery({ table: "t", columns: { except: ["a", "b"] } }, "JSONCompactEachRow")).toBe(
      "INSERT INTO t (* EXCEPT (a, b)) FORMAT JSONCompactEachRow",
    );
  });
  it("empty columns or except: all columns", () => {
    expect(insertQuery({ table: "t", columns: [] as never }, "CSV")).toBe(
      "INSERT INTO t FORMAT CSV",
    );
    expect(insertQuery({ table: "t", columns: { except: [] as never } }, "CSV")).toBe(
      "INSERT INTO t FORMAT CSV",
    );
  });
});

describe("validateInsertValues (the official messages)", () => {
  it("not an array, stream or object", () => {
    expect(() => validateInsertValues("a,b", "CSV")).toThrow(
      new Error(
        'Insert expected "values" to be an array, a stream of values or a JSON object, got: string',
      ),
    );
    expect(() => validateInsertValues(1, "JSONEachRow")).toThrow(/got: number$/);
    expect(() => validateInsertValues(undefined, "JSONEachRow")).toThrow(/got: undefined$/);
  });
  it("objectMode stream for a raw format", () => {
    expect(() => validateInsertValues(Readable.from([]), "CSV")).toThrow(
      new Error("Insert for CSV expected Readable Stream with disabled object mode."),
    );
  });
  it("byte stream for a JSON format", () => {
    expect(() =>
      validateInsertValues(Readable.from([], { objectMode: false }), "JSONEachRow"),
    ).toThrow(
      new Error("Insert for JSONEachRow expected Readable Stream with enabled object mode."),
    );
  });
  it("accepts arrays, objects, matching streams", () => {
    validateInsertValues([1], "CSV");
    validateInsertValues({ a: 1 }, "JSONObjectEachRow");
    validateInsertValues(Readable.from([], { objectMode: false }), "CSV");
    validateInsertValues(Readable.from([{}]), "JSONEachRow");
  });
});

describe("encodeInsertValues (the official encoder)", () => {
  it("array: one stringify + newline per element", async () => {
    const got = await text(
      encodeInsertValues([{ a: 1 }, [2, "x"]], "JSONEachRow", stringify, false),
    );
    expect(got.text).toBe('{"a":1}\n[2,"x"]\n');
  });
  it("uses the stringify hook", async () => {
    const got = await text(
      encodeInsertValues([1n], "JSONCompactEachRow", (v) => `<${String(v)}>`, false),
    );
    expect(got.text).toBe("<1>\n");
  });
  it("object input (JSON / JSONObjectEachRow): one line", async () => {
    const v = { meta: [{ name: "a", type: "UInt8" }], data: [{ a: 1 }] };
    expect((await text(encodeInsertValues(v, "JSON", stringify, false))).text).toBe(
      `${JSON.stringify(v)}\n`,
    );
  });
  it("array in a raw format: the official error, thrown at once", () => {
    expect(() => encodeInsertValues([1], "CSV", stringify, false)).toThrow(
      new Error("The client does not support JSON encoding in [CSV] format."),
    );
  });
  it("a stringify error throws at once for arrays", () => {
    expect(() => encodeInsertValues([1n], "JSONEachRow", stringify, false)).toThrow(TypeError);
  });
  it("arrays and objects: the text as string chunks of whole lines; as bytes, its UTF-8 in 64 KiB chunks", async () => {
    // Non-ASCII, astral and lone surrogates (a stringify hook may leave them unescaped).
    const odd = ["é漢😀", "\ud800", "x\udc00y", "\udbff"];
    const rows = Array.from({ length: 20000 }, (_, i) => ({ i, s: odd[i % odd.length] }));
    const raw = (v: unknown) =>
      JSON.stringify(v).replace(/\\u(d[89a-f][0-9a-f]{2})/g, (_, h) =>
        String.fromCharCode(Number.parseInt(h, 16)),
      );
    const want = rows.map((r) => `${raw(r)}\n`).join("");
    expect(want).toContain("\ud800");
    const asText = await all(encodeInsertValues(rows, "JSONEachRow", raw, false));
    expect(asText.length).toBeGreaterThan(1);
    for (const s of asText) expect(String(s).endsWith("\n")).toBe(true);
    expect(asText.join("")).toBe(want);
    const asBytes = await all(encodeInsertValues(rows, "JSONEachRow", raw, true));
    expect(asBytes.length).toBeGreaterThan(1);
    for (const c of asBytes) {
      expect(c).toBeInstanceOf(Uint8Array);
      expect(c.length).toBeLessThanOrEqual(64 * 1024);
    }
    // What Node sends for the string chunks is what the byte chunks hold.
    const bytes = Buffer.concat(asBytes as Uint8Array[]);
    expect(bytes.equals(Buffer.from(want, "utf8"))).toBe(true);
    expect(bytes.equals(new TextEncoder().encode(want))).toBe(true);
    const obj = { data: [{ s: "\ud800" }] };
    expect(await all(encodeInsertValues(obj, "JSON", raw, false))).toEqual([`${raw(obj)}\n`]);
  });
  it("objectMode stream: rows read lazily, as the body is pulled", async () => {
    let pulled = 0;
    const src = new Readable({
      objectMode: true,
      highWaterMark: 1,
      read() {
        pulled++;
        this.push(pulled <= 3 ? { n: pulled } : null);
      },
    });
    const body = encodeInsertValues(src, "JSONEachRow", stringify, false);
    expect(pulled).toBe(0);
    expect((await text(body)).text).toBe('{"n":1}\n{"n":2}\n{"n":3}\n');
  });
  it("objectMode stream: a stringify error fails the body", async () => {
    const body = encodeInsertValues(Readable.from([{ a: 1n }]), "JSONEachRow", stringify, false);
    await expect(text(body)).rejects.toThrow(TypeError);
  });
  it("byte stream: passed through", async () => {
    const src = Readable.from([Buffer.from("1,a\n"), "2,b\n"], { objectMode: false });
    expect((await text(encodeInsertValues(src, "CSV", stringify, false))).text).toBe("1,a\n2,b\n");
  });
});
