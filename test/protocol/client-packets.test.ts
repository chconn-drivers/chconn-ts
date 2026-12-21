import { describe, expect, it } from "vitest";
import { createColumn } from "../../src/columns/index.js";
import { ProtocolError } from "../../src/errors.js";
import { decodeBlock } from "../../src/format/block.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";
import {
  encodeCancel,
  encodeData,
  encodeEmptyData,
  encodePing,
  encodeQuery,
  type QueryPacket,
} from "../../src/protocol/client-packets.js";
import { readCompressed } from "../../src/protocol/compressed.js";

const CAP = 256 * 1024 * 1024;

const utf8 = new TextEncoder();
const str = (s: string): number[] => {
  const b = utf8.encode(s);
  return [b.length, ...b];
};

const clientInfo = { osUser: "me", hostname: "box", clientName: "chconn-ts", quotaKey: "" };
const query = (over: Partial<QueryPacket> = {}): QueryPacket => ({
  queryId: "",
  clientInfo,
  settings: {},
  compression: false,
  sql: "SELECT 1",
  params: {},
  ...over,
});
const bytes = (f: (w: ByteWriter) => void): number[] => {
  const w = new ByteWriter();
  f(w);
  return [...w.finish()];
};

describe("encodeQuery + encodeEmptyData", () => {
  it("SELECT 1 at revision 54464 matches notes 4.1/4.2/5.1 byte for byte", () => {
    const expected = [
      1, // Query
      ...str(""), // query id
      // ClientInfo
      1,
      ...str(""),
      ...str(""),
      ...str("[::ffff:127.0.0.1]:0"),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0, // start time
      1, // TCP
      ...str("me"),
      ...str("box"),
      ...str("chconn-ts"),
      0,
      1,
      0xc0,
      0xa9,
      0x03,
      ...str(""), // quota key
      0, // distributed depth
      0, // patch
      0, // no OpenTelemetry
      0,
      0,
      0, // parallel replicas
      ...str(""), // settings terminator
      ...str(""), // interserver secret
      2, // stage Complete
      0, // no compression
      ...str("SELECT 1"),
      ...str(""), // params terminator
      // empty Data block
      2,
      0,
      1,
      0,
      2,
      0xff,
      0xff,
      0xff,
      0xff,
      0,
      0,
      0,
    ];
    const got = bytes((w) => {
      encodeQuery(w, 54464, query());
      encodeEmptyData(w, 54464, "none");
    });
    expect(got).toEqual(expected);
  });

  it("writes settings, params and the compression flag", () => {
    const got = bytes((w) =>
      encodeQuery(
        w,
        54464,
        query({
          queryId: "q1",
          settings: { max_threads: 2 },
          params: { a: "x" },
          compression: true,
        }),
      ),
    );
    expect(got.slice(0, 4)).toEqual([1, ...str("q1")]);
    const tail = [
      ...str("max_threads"),
      0x03, // flags: IMPORTANT | CUSTOM
      ...str("'2'"),
      ...str(""), // settings terminator
      ...str(""), // interserver secret
      2, // stage
      1, // compression
      ...str("SELECT 1"),
      ...str("a"),
      2, // custom flag
      ...str("'x'"),
      ...str(""), // params terminator
    ];
    expect(got.slice(got.length - tail.length)).toEqual(tail);
  });

  it("counts sqlDataLength in the query text and returns where the rest goes", () => {
    const w = new ByteWriter();
    const at = encodeQuery(w, 54464, query({ sqlDataLength: 3, params: { a: "x" } }));
    const got = [...w.finish()];
    expect(got.slice(at - 9, at)).toEqual([8 + 3, ...str("SELECT 1").slice(1)]);
    expect(got.slice(at)).toEqual([...str("a"), 2, ...str("'x'"), ...str("")]);
  });

  it("omits the secret and settings below their revisions", () => {
    const got = bytes((w) => encodeQuery(w, 54428, query({ settings: { a: 1 } })));
    const tail = [...str(""), 2, 0, ...str("SELECT 1")]; // terminator, stage, flag, sql: no settings
    expect(got.slice(got.length - tail.length)).toEqual(tail);
    expect(got).not.toContain("a".charCodeAt(0)); // the "a" setting is dropped
  });

  it("rejects params below revision 54459", () => {
    const w = new ByteWriter();
    expect(() => encodeQuery(w, 54458, query({ params: { a: 1 } }))).toThrow(ProtocolError);
    expect(w.length).toBe(0);
    expect(() => encodeQuery(w, 54458, query())).not.toThrow();
  });
});

describe("encodeData", () => {
  it("an empty data block with compression off", () => {
    expect(bytes((w) => encodeEmptyData(w, 54464, "none"))).toEqual([
      2, 0, 1, 0, 2, 0xff, 0xff, 0xff, 0xff, 0, 0, 0,
    ]);
  });

  it("an empty data block with compression on is one LZ4 frame after the raw prefix", () => {
    const got = new ByteWriter();
    encodeEmptyData(got, 54464, "lz4");
    const r = new ByteReader(got.finish());
    expect([r.u8(), r.u8()]).toEqual([2, 0]);
    const body = readCompressed(r, (inner) => [...inner.bytes(inner.remaining())], CAP);
    expect(body).toEqual([1, 0, 2, 0xff, 0xff, 0xff, 0xff, 0, 0, 0]);
  });

  it("omits the has_custom byte below 54454", () => {
    const col = createColumn("UInt8");
    col.append(7);
    const got = bytes((w) => encodeData(w, 54453, { x: col }, "none"));
    expect(got).toEqual([
      2,
      0,
      1,
      0,
      2,
      0xff,
      0xff,
      0xff,
      0xff,
      0,
      1,
      1,
      ...str("x"),
      ...str("UInt8"),
      7,
    ]);
  });

  it("a 3 MiB string column with compression splits into frames of at most 1 MiB and round-trips", () => {
    const col = createColumn("String");
    const value = "a".repeat(1024);
    const rows = 3 * 1024;
    for (let i = 0; i < rows; i++) col.append(`${i}:${value}`);
    const w = new ByteWriter();
    encodeData(w, 54464, { s: col }, "lz4");
    const buf = w.finish();
    const r = new ByteReader(buf);
    expect([r.u8(), r.u8()]).toEqual([2, 0]);

    // Count frames and check each frame's uncompressed size.
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let off = 2;
    let frames = 0;
    while (off < buf.length) {
      const compressedSize = dv.getUint32(off + 17, true);
      expect(dv.getUint32(off + 21, true)).toBeLessThanOrEqual(1 << 20);
      off += 16 + compressedSize;
      frames++;
    }
    expect(frames).toBeGreaterThanOrEqual(3);

    const block = readCompressed(
      r,
      (inner) => decodeBlock(inner, undefined, { blockInfo: true, customSerialization: true }),
      CAP,
    );
    expect(r.remaining()).toBe(0);
    expect(block.rows).toBe(rows);
    const out = block.columns[0];
    expect(out?.at(5)).toBe(`5:${value}`);
    expect(out?.at(rows - 1)).toBe(`${rows - 1}:${value}`);
  });
});

describe("encodePing / encodeCancel", () => {
  it("are single bytes", () => {
    expect(bytes(encodePing)).toEqual([4]);
    expect(bytes(encodeCancel)).toEqual([3]);
  });
});
