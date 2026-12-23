import { runInNewContext, runInThisContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import {
  FixedStringColumn,
  SHORT_READ,
  SHORT_WRITE,
  SHORT_WRITE_NON_ASCII,
  StringColumn,
} from "../../src/columns/string.js";
import { DecodeError, NeedMoreData } from "../../src/errors.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";
import { roundTrip } from "./helpers.js";

const enc = new TextEncoder();

function uvarint(n: number): number[] {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n % 128) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

describe("StringColumn", () => {
  test("round-trips and matches uvarint(len)+utf8 per row", () => {
    const values = ["", "a", "héllo", "x".repeat(70_000)];
    const { bytes, decoded } = roundTrip(() => new StringColumn(), values);
    const expected: number[] = [];
    for (const v of values) {
      const b = enc.encode(v);
      expected.push(...uvarint(b.length));
      for (const x of b) expected.push(x);
    }
    expect(Array.from(bytes)).toEqual(expected);
    expect(uvarint(70_000).length).toBe(3);
    expect(decoded.length).toBe(4);
    for (let i = 0; i < values.length; i++) expect(decoded.at(i)).toBe(values[i]);
  });

  test("invalid UTF-8 survives bytes, decodes to U+FFFD, re-encodes identically", () => {
    const col = new StringColumn();
    col.appendBytes(Uint8Array.of(0xff, 0xfe));
    const w = new ByteWriter();
    col.encode(w);
    const bytes = w.finish().slice();
    const dec = new StringColumn();
    dec.decode(new ByteReader(bytes), 1);
    expect(Array.from(dec.bytesAt(0))).toEqual([0xff, 0xfe]);
    expect(dec.at(0)).toBe("��");
    const w2 = new ByteWriter();
    dec.encode(w2);
    expect(Array.from(w2.finish())).toEqual(Array.from(bytes));
  });

  test("decode copies the column's bytes, and only those, out of the source", () => {
    const { bytes } = roundTrip(() => new StringColumn(), ["abc", "de"]);
    // Other bytes around the column, as in a receive buffer that holds a whole block.
    const buf = new Uint8Array(bytes.length + 100).fill(0x7a);
    buf.set(bytes, 40);
    const col = new StringColumn();
    col.decode(new ByteReader(buf, 40), 2);
    expect(col.bytesAt(1).buffer).not.toBe(buf.buffer);
    // One copy of the column's wire bytes (varints included), not of the whole source.
    expect(col.bytesAt(1).buffer.byteLength).toBe(bytes.length);
    buf.fill(0);
    expect([col.at(0), col.at(1)]).toEqual(["abc", "de"]);
    expect(Array.from(col.bytesAt(1))).toEqual([0x64, 0x65]);
  });

  test("decode replaces previous contents", () => {
    const col = new StringColumn();
    col.append("old");
    col.append("older");
    const { bytes } = roundTrip(() => new StringColumn(), ["new"]);
    col.decode(new ByteReader(bytes), 1);
    expect(col.length).toBe(1);
    expect(col.at(0)).toBe("new");
  });

  test("append after decode, reset keeps working", () => {
    const col = new StringColumn();
    for (let i = 0; i < 100; i++) col.append(`row${i}`);
    expect(col.at(99)).toBe("row99");
    col.reset();
    expect(col.length).toBe(0);
    col.append("again");
    expect(col.at(0)).toBe("again");
  });

  test("bounds checks throw RangeError", () => {
    const col = new StringColumn();
    col.append("a");
    expect(() => col.at(1)).toThrow(RangeError);
    expect(() => col.at(-1)).toThrow(RangeError);
    expect(() => col.bytesAt(1)).toThrow(RangeError);
  });

  test("short buffer throws NeedMoreData", () => {
    const { bytes } = roundTrip(() => new StringColumn(), ["hello", "world"]);
    expect(() => new StringColumn().decode(new ByteReader(bytes.subarray(0, 8)), 2)).toThrow(
      NeedMoreData,
    );
  });

  test("type", () => {
    expect(new StringColumn().type).toBe("String");
  });
});

describe("FixedStringColumn", () => {
  test("appendString pads with zeros", () => {
    const col = new FixedStringColumn(4);
    col.appendString("ab");
    const w = new ByteWriter();
    col.encode(w);
    expect(Array.from(w.finish())).toEqual([0x61, 0x62, 0, 0]);
  });

  test("appendString longer than N throws RangeError", () => {
    const col = new FixedStringColumn(4);
    expect(() => col.appendString("abcde")).toThrow(RangeError);
    expect(col.length).toBe(0);
  });

  test("append requires exactly N bytes", () => {
    const col = new FixedStringColumn(2);
    expect(() => col.append(Uint8Array.of(1))).toThrow(RangeError);
    expect(() => col.append(Uint8Array.of(1, 2, 3))).toThrow(RangeError);
  });

  test("append takes a Uint8Array of another realm, and no other typed array", () => {
    const col = new FixedStringColumn(2);
    col.append(runInNewContext("Uint8Array.of(3, 4)"));
    col.append(Buffer.from([5, 6]));
    expect([col.at(0), col.at(1)]).toEqual([Uint8Array.of(3, 4), Uint8Array.of(5, 6)]);
    for (const other of ["Uint8ClampedArray", "Int8Array", "Uint16Array", "Array"]) {
      for (const v of [runInNewContext(`${other}.of(3, 4)`), runInThisContext(`${other}.of(3, 4)`)])
        expect(() => col.append(v), other).toThrow(RangeError);
    }
    expect(() => col.append({ length: 2, [Symbol.toStringTag]: "Uint8Array" } as never)).toThrow(
      RangeError,
    );
    expect(col.length).toBe(2);
  });

  test("constructor rejects non-positive or non-integer N", () => {
    expect(() => new FixedStringColumn(0)).toThrow(RangeError);
    expect(() => new FixedStringColumn(-1)).toThrow(RangeError);
    expect(() => new FixedStringColumn(1.5)).toThrow(RangeError);
  });

  test("type and round-trip", () => {
    const rows = [Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5, 6), Uint8Array.of(0, 0, 255)];
    const { bytes, decoded } = roundTrip(() => new FixedStringColumn(3), rows);
    expect(decoded.type).toBe("FixedString(3)");
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5, 6, 0, 0, 255]);
    expect(decoded.length).toBe(3);
    expect(Array.from(decoded.at(1))).toEqual([4, 5, 6]);
    expect(Array.from((decoded as FixedStringColumn).bytesAt(2))).toEqual([0, 0, 255]);
  });

  test("at bounds-checks and short buffer throws NeedMoreData", () => {
    const col = new FixedStringColumn(2);
    col.appendString("ab");
    expect(() => col.at(1)).toThrow(RangeError);
    expect(() => new FixedStringColumn(4).decode(new ByteReader(new Uint8Array(7)), 2)).toThrow(
      NeedMoreData,
    );
  });

  test("append after zero-copy decode does not mutate the source", () => {
    const src = Uint8Array.of(1, 2, 3, 4);
    const col = new FixedStringColumn(2);
    col.decode(new ByteReader(src), 2);
    col.append(Uint8Array.of(9, 9));
    expect(Array.from(src)).toEqual([1, 2, 3, 4]);
    expect(Array.from(col.at(2))).toEqual([9, 9]);
  });
});

describe("StringColumn decode atomicity and growth", () => {
  test("truncated decode leaves column and reader unchanged", () => {
    const { bytes } = roundTrip(() => new StringColumn(), ["hello", "world"]);
    const col = new StringColumn();
    col.append("keep1");
    col.append("keep2");
    const r = new ByteReader(bytes.subarray(0, bytes.length - 1));
    expect(() => col.decode(r, 2)).toThrow(NeedMoreData);
    expect(r.offset).toBe(0);
    expect(col.length).toBe(2);
    expect(col.at(0)).toBe("keep1");
    expect(col.at(1)).toBe("keep2");
  });

  test("append crossing growth boundaries with multi-byte characters", () => {
    const col = new StringColumn();
    const vals: string[] = [];
    for (let i = 0; i < 200; i++) vals.push(`${"é€😀".repeat((i % 7) + 1)}${i}`);
    for (const v of vals) col.append(v);
    for (let i = 0; i < vals.length; i++) expect(col.at(i)).toBe(vals[i]);
  });

  test("decode mixes short and long payloads", () => {
    const vals = ["a", "x".repeat(31), "y".repeat(32), "z".repeat(300), ""];
    const { decoded } = roundTrip(() => new StringColumn(), vals);
    for (let i = 0; i < vals.length; i++) expect(decoded.at(i)).toBe(vals[i]);
  });

  test("fill reads ranges of rows as at does: ASCII, non-ASCII and long rows, appended or decoded", () => {
    const sets = [
      Array.from({ length: 50 }, (_, i) => String(i)),
      Array.from({ length: 50 }, (_, i) =>
        i % 10 === 3 ? `${i}é` : `${i}😀`.slice(0, i % 3 === 0 ? 1 : undefined),
      ),
      ["a", "x".repeat(31), "é".repeat(13), "", "\uFEFFb", "z"],
    ];
    for (const vals of sets) {
      const appended = new StringColumn();
      for (const v of vals) appended.append(v);
      for (const col of [
        roundTrip(() => new StringColumn(), vals).decoded as StringColumn,
        appended,
      ]) {
        for (const [from, to] of [
          [0, vals.length],
          [1, 4],
          [vals.length - 1, vals.length],
          [2, 2],
        ] as const) {
          const out: unknown[] = [];
          col.fill(out, from, to);
          const want: string[] = [];
          for (let i = from; i < to; i++) want.push(col.at(i));
          expect(out).toEqual(want);
        }
        expect(() => col.fill([], 0, vals.length + 1)).toThrow(RangeError);
        expect(col.at(1)).toBe(vals[1]);
      }
    }
  });
});

test("FixedStringColumn.bytesAt out of range throws RangeError", () => {
  const col = new FixedStringColumn(2);
  col.appendString("ab");
  expect(() => col.bytesAt(1)).toThrow(RangeError);
  expect(() => col.bytesAt(-1)).toThrow(RangeError);
});

test("StringColumn.decode does not allocate from a row count the data cannot hold", () => {
  const r = new ByteReader(new Uint8Array(3));
  expect(() => new StringColumn().decode(r, 2 ** 40)).toThrow(NeedMoreData);
  expect(r.offset).toBe(0);
});

describe("StringColumn.at decodes as TextDecoder does", () => {
  const ascii = (n: number): number[] => Array.from({ length: n }, (_, i) => 0x61 + (i % 26));
  const cases: [string, number[]][] = [
    ["empty", []],
    ["one ASCII byte", [0x41]],
    ["NUL and DEL", [0x00, 0x7f]],
    ["ASCII, one byte under the threshold", ascii(SHORT_READ - 1)],
    ["ASCII at the threshold", ascii(SHORT_READ)],
    ["ASCII, one byte over the threshold", ascii(SHORT_READ + 1)],
    ["non-ASCII first", [0xc3, 0xa9, 0x31, 0x32]],
    ["non-ASCII last", [0x31, 0x32, 0xc3, 0xa9]],
    ["non-ASCII last at the threshold", [...ascii(SHORT_READ - 2), 0xc3, 0xa9]],
    ["non-ASCII last one byte over the threshold", [...ascii(SHORT_READ - 1), 0xc3, 0xa9]],
    ["3-byte character", [0xe2, 0x82, 0xac]],
    ["4-byte character", [0xf0, 0x9f, 0x98, 0x80]],
    ["invalid: lone 0xFF", [0xff]],
    ["invalid: lone continuation byte", [0x80]],
    ["invalid: truncated sequence at the end", [0x61, 0xc3]],
    ["invalid: truncated sequence before ASCII", [0xe2, 0x82, 0x61]],
    ["invalid: overlong encoding", [0xc0, 0xaf]],
    ["invalid: encoded surrogate", [0xed, 0xa0, 0x80]],
    ["invalid: above U+10FFFF", [0xf4, 0x90, 0x80, 0x80]],
    ["invalid byte at the threshold", [...ascii(SHORT_READ - 1), 0xff]],
    ["invalid byte one byte over the threshold", [...ascii(SHORT_READ), 0xff]],
    ["byte order mark", [0xef, 0xbb, 0xbf, 0x61]],
    ["byte order mark alone", [0xef, 0xbb, 0xbf]],
  ];

  test.each(cases)("%s", (_name, bytes) => {
    const b = Uint8Array.from(bytes);
    const expected = new TextDecoder("utf-8", { ignoreBOM: true }).decode(b);
    // As the first row, and after another row, so the row does not start at offset 0.
    const col = new StringColumn();
    col.appendBytes(b);
    col.appendBytes(Uint8Array.of(0x78, 0x79));
    col.appendBytes(b);
    expect(col.at(0)).toBe(expected);
    expect(col.at(1)).toBe("xy");
    expect(col.at(2)).toBe(expected);
    // The same rows as decode leaves them.
    const w = new ByteWriter();
    col.encode(w);
    const decoded = new StringColumn();
    decoded.decode(new ByteReader(w.finish().slice()), 3);
    expect(decoded.at(0)).toBe(expected);
    expect(decoded.at(2)).toBe(expected);
  });

  test("every row of a column of mixed values", () => {
    const vals = Array.from({ length: 300 }, (_, i) =>
      i % 10 === 3 ? `${i}é` : i % 7 === 0 ? "x".repeat(i % (SHORT_READ * 2)) : String(i),
    );
    const { decoded } = roundTrip(() => new StringColumn(), vals);
    for (let i = 0; i < vals.length; i++) expect(decoded.at(i)).toBe(vals[i]);
  });
});

describe("StringColumn.append encodes as TextEncoder does", () => {
  const ascii = (n: number): string => "abcdefghijklmnopqrstuvwxyz".repeat(4).slice(0, n);
  const cases: [string, string][] = [
    ["empty", ""],
    ["one ASCII character", "A"],
    ["NUL and DEL", "\u0000\u007f"],
    ["U+0080", "\u0080"],
    ["ASCII, one character under the threshold", ascii(SHORT_WRITE - 1)],
    ["ASCII at the threshold", ascii(SHORT_WRITE)],
    ["ASCII, one character over the threshold", ascii(SHORT_WRITE + 1)],
    ["non-ASCII first", "é12"],
    ["non-ASCII last", "12é"],
    ["non-ASCII last at the threshold", `${ascii(SHORT_WRITE - 1)}é`],
    ["non-ASCII last one character over the threshold", `${ascii(SHORT_WRITE)}é`],
    ["3-byte character", "€"],
    ["surrogate pair", "😀"],
    ["the longest one written with the loop", "東".repeat(SHORT_WRITE_NON_ASCII)],
    ["one character more", `${"東".repeat(SHORT_WRITE_NON_ASCII - 1)}😀`],
    ["surrogate pairs of every size", "\u{10000}\u{10ffff}\u{3ffff}"],
    ["last 1, 2 and 3-byte characters", "\x7f\u07ff\uffff\u0800\ud7ff\ue000"],
    ["byte order mark", "﻿a"],
  ];

  test.each(cases)("%s", (_name, value) => {
    const expected = new TextEncoder().encode(value);
    // As the first row, and after another row, so the row does not start at offset 0.
    const col = new StringColumn();
    col.append(value);
    col.append("xy");
    col.append(value);
    expect(Array.from(col.bytesAt(0))).toEqual(Array.from(expected));
    expect(col.at(1)).toBe("xy");
    expect(Array.from(col.bytesAt(2))).toEqual(Array.from(expected));
    // encode writes uvarint(len) + bytes per row.
    const w = new ByteWriter();
    col.encode(w);
    const want = [
      ...uvarint(expected.length),
      ...expected,
      2,
      0x78,
      0x79,
      ...uvarint(expected.length),
      ...expected,
    ];
    expect(Array.from(w.finish())).toEqual(want);
  });

  test("append grows storage from a fast-path row to a fallback row", () => {
    const col = new StringColumn();
    const vals: string[] = [];
    for (let i = 0; i < 500; i++)
      vals.push(i % 3 === 0 ? `${"é".repeat(i % 40)}${i}` : ascii(i % (SHORT_WRITE + 3)));
    for (const v of vals) col.append(v);
    const w = new ByteWriter();
    col.encode(w);
    const decoded = new StringColumn();
    decoded.decode(new ByteReader(w.finish().slice()), vals.length);
    for (let i = 0; i < vals.length; i++) expect(decoded.at(i)).toBe(vals[i]);
  });
});

describe("StringColumn.decode in one pass", () => {
  const encoded = (vals: string[]): Uint8Array => roundTrip(() => new StringColumn(), vals).bytes;
  // Lengths on both sides of each varint width (1 byte up to 127, 2 up to 16383, then 3).
  const mixed = [
    "",
    "a",
    "x".repeat(126),
    "é",
    "y".repeat(127),
    "z".repeat(128),
    "",
    "w".repeat(129),
    "v".repeat(16_383),
    "u".repeat(16_384),
    "12é",
    "",
  ];

  function expectRows(col: StringColumn, vals: string[]): void {
    expect(col.length).toBe(vals.length);
    for (let i = 0; i < vals.length; i++) {
      expect(col.at(i)).toBe(vals[i]);
      expect(Array.from(col.bytesAt(i))).toEqual(Array.from(enc.encode(vals[i])));
    }
  }

  test("lengths across the varint boundaries decode and re-encode identically", () => {
    const bytes = encoded(mixed);
    const col = new StringColumn();
    const r = new ByteReader(bytes);
    col.decode(r, mixed.length);
    expect(r.offset).toBe(bytes.length);
    expectRows(col, mixed);
    const w = new ByteWriter();
    col.encode(w);
    expect(Array.from(w.finish())).toEqual(Array.from(bytes));
  });

  test("a column of empty strings", () => {
    const vals = Array.from({ length: 50 }, () => "");
    const bytes = encoded(vals);
    expect(Array.from(bytes)).toEqual(new Array(50).fill(0));
    const col = new StringColumn();
    col.decode(new ByteReader(bytes), 50);
    expectRows(col, vals);
  });

  test("starts and stops mid-buffer: other bytes before and after the column", () => {
    const bytes = encoded(mixed);
    const buf = new Uint8Array(bytes.length + 7).fill(0xee);
    buf.set(bytes, 3);
    const col = new StringColumn();
    const r = new ByteReader(buf, 3);
    col.decode(r, mixed.length);
    expect(r.offset).toBe(3 + bytes.length);
    expectRows(col, mixed);
    const w = new ByteWriter();
    col.encode(w);
    expect(Array.from(w.finish())).toEqual(Array.from(bytes));
  });

  test("incomplete data at every byte offset rewinds, keeps the column, then succeeds", () => {
    const vals = ["", "a", "x".repeat(127), "y".repeat(128), "é", "", "z".repeat(300), "bc"];
    const bytes = encoded(vals);
    const buf = new Uint8Array(2 + bytes.length);
    buf.set(bytes, 2);
    for (let cut = 2; cut < buf.length; cut++) {
      const col = new StringColumn();
      col.append("keep");
      const r = new ByteReader(buf.subarray(0, cut), 2);
      let err: unknown;
      try {
        col.decode(r, vals.length);
      } catch (e) {
        err = e;
      }
      expect(err, `cut at ${cut}`).toBeInstanceOf(NeedMoreData);
      // A lower bound on the bytes needed: more than were given, never more than the column.
      const needed = (err as NeedMoreData).needed as number;
      expect(needed).toBeGreaterThan(cut);
      expect(needed).toBeLessThanOrEqual(buf.length);
      expect(r.offset).toBe(2);
      expect(col.length).toBe(1);
      expect(col.at(0)).toBe("keep");
      const full = new ByteReader(buf, 2);
      col.decode(full, vals.length);
      expect(full.offset).toBe(buf.length);
      expectRows(col, vals);
    }
  });

  test("a varint longer than 10 bytes or above MAX_SAFE_INTEGER is a DecodeError", () => {
    const tooLong = Uint8Array.of(...new Array(10).fill(0x80), 0x01, 0x61);
    const tooBig = Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f, 0x61);
    for (const bad of [tooLong, tooBig]) {
      // After one good row, so the error comes from inside the loop.
      const buf = Uint8Array.of(1, 0x61, ...bad);
      const col = new StringColumn();
      col.append("keep");
      const r = new ByteReader(buf);
      expect(() => col.decode(r, 2)).toThrow(DecodeError);
      expect(r.offset).toBe(0);
      expect(col.at(0)).toBe("keep");
    }
  });

  test("a length past the end of the data is NeedMoreData", () => {
    const buf = Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x01, 0x61, 0x62);
    const r = new ByteReader(buf);
    expect(() => new StringColumn().decode(r, 1)).toThrow(NeedMoreData);
    expect(r.offset).toBe(0);
  });

  test("append after decode leaves the source alone", () => {
    const vals = ["abc", "z".repeat(200), "é"];
    const bytes = encoded(vals);
    const copy = bytes.slice();
    const col = new StringColumn();
    col.decode(new ByteReader(bytes), 3);
    col.append("new");
    col.appendBytes(Uint8Array.of(0x78));
    col.appendDefault();
    expect(Array.from(bytes)).toEqual(Array.from(copy));
    expectRows(col, [...vals, "new", "x", ""]);
    const w = new ByteWriter();
    col.encode(w);
    expect(Array.from(w.finish())).toEqual(Array.from(encoded([...vals, "new", "x", ""])));
  });

  test("reset or truncate after decode, then append, leaves the source alone", () => {
    const vals = ["abc", "de", "z".repeat(130)];
    const bytes = encoded(vals);
    const copy = bytes.slice();
    const col = new StringColumn();
    col.decode(new ByteReader(bytes), 3);
    col.reset();
    col.append("q");
    expect(Array.from(bytes)).toEqual(Array.from(copy));
    expectRows(col, ["q"]);
    col.decode(new ByteReader(bytes), 3);
    col.truncate(2);
    const w = new ByteWriter();
    col.encode(w);
    expect(Array.from(w.finish())).toEqual(Array.from(encoded(["abc", "de"])));
    col.append("r");
    expect(Array.from(bytes)).toEqual(Array.from(copy));
    expectRows(col, ["abc", "de", "r"]);
  });

  test("reset and truncate(0) drop a decoded column's bytes and text", () => {
    type Inner = { data: Uint8Array; ends: Uint32Array; text: unknown; textEnds: Uint32Array };
    const bytes = encoded(Array.from({ length: 100 }, (_, i) => `${i}é`));
    for (const empty of [(c: StringColumn) => c.reset(), (c: StringColumn) => c.truncate(0)]) {
      const col = new StringColumn();
      col.decode(new ByteReader(bytes), 100);
      expect(col.at(1)).toBe("1é");
      empty(col);
      const inner = col as unknown as Inner;
      expect(inner.data.length).toBe(0);
      expect(inner.ends.length).toBe(0);
      expect(inner.text).toBeUndefined();
      expect(inner.textEnds.length).toBe(0);
      col.append("a");
      expectRows(col, ["a"]);
      col.decode(new ByteReader(bytes), 100);
      expect(col.at(99)).toBe("99é");
    }
  });

  test("decode again after appends replaces the contents", () => {
    const col = new StringColumn();
    for (let i = 0; i < 100; i++) col.append(`row${i}`);
    const a = encoded(mixed);
    col.decode(new ByteReader(a), mixed.length);
    expectRows(col, mixed);
    const b = encoded(["p", "q"]);
    col.decode(new ByteReader(b), 2);
    expectRows(col, ["p", "q"]);
    col.decode(new ByteReader(a), mixed.length);
    expectRows(col, mixed);
  });
});

describe("StringColumn.at after decode matches TextDecoder per row", () => {
  const td = new TextDecoder("utf-8", { ignoreBOM: true });

  function decoded(rows: Uint8Array[]): StringColumn {
    const col = new StringColumn();
    for (const b of rows) col.appendBytes(b);
    const w = new ByteWriter();
    col.encode(w);
    const out = new StringColumn();
    out.decode(new ByteReader(w.finish().slice()), rows.length);
    return out;
  }

  function expectDecoded(rows: Uint8Array[]): void {
    const col = decoded(rows);
    for (let i = 0; i < rows.length; i++) expect(col.at(i), `row ${i}`).toBe(td.decode(rows[i]));
  }

  const b = (...xs: number[]): Uint8Array => Uint8Array.from(xs);
  const s = (v: string): Uint8Array => enc.encode(v);

  test("all ASCII, short and long rows", () => {
    expectDecoded(Array.from({ length: 300 }, (_, i) => s("q".repeat(i % 40) + String(i))));
  });

  test("ASCII with a row of 128 bytes or more (a 2-byte varint)", () => {
    expectDecoded([s("ab"), s("x".repeat(128)), s("cd"), s("y".repeat(200))]);
  });

  test("mixed: short rows, some non-ASCII", () => {
    expectDecoded(Array.from({ length: 300 }, (_, i) => s(i % 10 === 3 ? `${i}é` : String(i))));
  });

  test("mixed: 2-, 3- and 4-byte characters, short and long rows", () => {
    const words = [
      "é",
      "€",
      "😀",
      "ж",
      "日本",
      "a😀b",
      "é".repeat(7),
      "😀".repeat(7),
      "€".repeat(20),
    ];
    expectDecoded(Array.from({ length: 200 }, (_, i) => s(`${words[i % words.length]}${i}`)));
  });

  test("hundreds of rows: long, short, and long first then short", () => {
    const long = (i: number): string => `${"é".repeat(20)}${i}`;
    const short = (i: number): string => (i % 3 === 0 ? `${i}ж` : String(i));
    expectDecoded(Array.from({ length: 600 }, (_, i) => s(long(i))));
    expectDecoded(Array.from({ length: 600 }, (_, i) => s(short(i))));
    expectDecoded(Array.from({ length: 600 }, (_, i) => s(i < 300 ? long(i) : short(i))));
    expectDecoded(Array.from({ length: 600 }, (_, i) => s(i % 2 ? long(i) : short(i))));
    expectDecoded(Array.from({ length: 600 }, (_, i) => s(`${"q".repeat(i % 30)}${i}`)));
  });

  test("a byte order mark is kept, at the start of a row too", () => {
    expectDecoded([s("a"), b(0xef, 0xbb, 0xbf, 0x61), s("é"), b(0x61, 0xef, 0xbb, 0xbf), s("x")]);
    expectDecoded([b(0xef, 0xbb, 0xbf), s("é")]);
  });

  test("invalid UTF-8, also a sequence split across two rows", () => {
    expectDecoded([s("é"), b(0x61, 0xc3), b(0xa9, 0x62), s("ok")]);
    expectDecoded([b(0xff), s("é"), b(0xed, 0xa0, 0x80), b(0xc0, 0xaf), b(0xf4, 0x90, 0x80, 0x80)]);
    expectDecoded([s("ascii"), b(0x80)]);
    // 0xC3 at a row's end, then a row of 169 bytes: its varint A9 01 starts with a byte that
    // completes "é", so the whole column decodes without error but must not be used.
    expectDecoded([
      b(0x61, 0xc3),
      s("x".repeat(169)),
      ...Array.from({ length: 300 }, () => s("ab")),
    ]);
  });

  test("empty rows and an empty column", () => {
    expectDecoded([s(""), s("é"), s(""), s("")]);
    expectDecoded([s(""), s("")]);
    expect(decoded([]).length).toBe(0);
  });

  test("after reset, truncate, append and another decode", () => {
    const col = decoded([s("abc"), s("dé"), s("f")]);
    expect(col.at(1)).toBe("dé");
    col.truncate(2);
    expect(col.at(0)).toBe("abc");
    col.append("gh");
    col.append("ïj");
    expect([col.at(0), col.at(1), col.at(2), col.at(3)]).toEqual(["abc", "dé", "gh", "ïj"]);
    col.reset();
    col.append("k");
    expect(col.at(0)).toBe("k");
    const w = new ByteWriter();
    decoded([s("x1"), s("y2")]).encode(w);
    col.decode(new ByteReader(w.finish().slice()), 2);
    expect([col.at(0), col.at(1)]).toEqual(["x1", "y2"]);
    const w2 = new ByteWriter();
    decoded([s("€1"), s("z")]).encode(w2);
    col.decode(new ByteReader(w2.finish().slice()), 2);
    expect([col.at(1), col.at(0)]).toEqual(["z", "€1"]);
  });

  test("any column length and buffer alignment, with one non-ASCII row anywhere or none", () => {
    // A byte order mark and "é", which shift the later rows of a column misread as ASCII.
    const specials = [b(0xef, 0xbb, 0xbf), b(0xc3, 0xa9), b(0x61, 0xef, 0xbb, 0xbf)];
    for (let n = 0; n <= 9; n++) {
      // ASCII rows of 0 to 3 bytes, so the column ends at every offset modulo 4.
      const ascii = Array.from({ length: n }, (_, i) => s("abc".slice(0, (i * 7 + n) % 4)));
      for (let at = -1; at <= n; at++) {
        for (const special of at < 0 ? [null] : specials) {
          const rows = ascii.slice();
          if (special) rows.splice(at, 0, special);
          const col = new StringColumn();
          for (const row of rows) col.appendBytes(row);
          const w = new ByteWriter();
          col.encode(w);
          const wire = w.finish();
          for (let offset = 0; offset < 8; offset++) {
            const buf = new Uint8Array(offset + wire.length);
            buf.set(wire, offset);
            const out = new StringColumn();
            out.decode(new ByteReader(buf, offset), rows.length);
            for (let i = 0; i < rows.length; i++) {
              const msg = `${n} ASCII rows, special at ${at}, offset ${offset}, row ${i}`;
              expect(out.at(i), msg).toBe(td.decode(rows[i]));
            }
          }
        }
      }
    }
  });

  test("a row over SHORT_READ characters is never a substring of the column's text", () => {
    // V8 makes a substring of over 12 characters a slice that keeps the whole text alive, so a
    // kept row would hold the column's text. That retention is only measurable with --expose-gc
    // and heap totals, too noisy for a unit test; checking the calls checks its cause.
    const long = "q".repeat(SHORT_READ + 1);
    const columns = [
      Array.from({ length: 300 }, (_, i) => (i % 10 === 0 ? `${long}${i}` : String(i))),
      Array.from({ length: 300 }, (_, i) => (i % 10 === 0 ? `${long}é${i}` : `${i}é`)),
    ];
    for (const vals of columns) {
      const col = decoded(vals.map(s));
      const spy = vi.spyOn(String.prototype, "substring");
      try {
        for (let i = 0; i < vals.length; i++) expect(col.at(i)).toBe(vals[i]);
        // The text path ran: short rows are substrings.
        expect(spy).toHaveBeenCalled();
        for (const [start, end] of spy.mock.calls) {
          expect((end as number) - start).toBeLessThanOrEqual(SHORT_READ);
        }
      } finally {
        spy.mockRestore();
      }
    }
  });

  test("fuzz: random columns of ASCII, UTF-8 and random bytes", () => {
    let seed = 0x9e3779b9;
    const rand = (n: number): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % n;
    };
    const points = [0x41, 0x7a, 0x30, 0x20, 0x00, 0x7f, 0xe9, 0x80, 0x7ff, 0x800, 0x20ac, 0xfeff];
    const astral = [0x1f600, 0x10000, 0x10ffff];
    for (let c = 0; c < 3000; c++) {
      const kind = rand(4); // 0 ASCII, 1 mostly ASCII, 2 any UTF-8, 3 random bytes
      const rows: Uint8Array[] = [];
      const n = rand(40);
      for (let i = 0; i < n; i++) {
        const len = rand(8) === 0 ? rand(200) : rand(16);
        if (kind === 3) {
          rows.push(Uint8Array.from({ length: len }, () => rand(256)));
          continue;
        }
        let v = "";
        for (let j = 0; j < len; j++) {
          const r = rand(100);
          if (kind === 0 || (kind === 1 && r < 95)) v += String.fromCharCode(0x20 + rand(95));
          else if (r < 90) v += String.fromCodePoint(points[rand(points.length)] as number);
          else v += String.fromCodePoint(astral[rand(astral.length)] as number);
        }
        rows.push(s(v));
      }
      const col = decoded(rows);
      for (let i = 0; i < rows.length; i++) {
        const got = col.at(i);
        const want = td.decode(rows[i]);
        if (got !== want) expect(got, `column ${c} row ${i}`).toBe(want);
      }
    }
  });
});
