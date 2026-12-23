import type { Column } from "../columns/column.js";
import { type CompressionMethod, encodeFrame, encodeFrameAsync } from "../compress/frame.js";
import { ProtocolError } from "../errors.js";
import { type BlockEncodeOptions, encodeBlock } from "../format/block.js";
import { ByteWriter, type ServerVersion } from "../internal/bytes.js";
import { type ClientInfoValues, encodeClientInfo } from "./client-info.js";
import {
  ClientPacket,
  REV_CLIENT_INFO,
  REV_CUSTOM_SERIALIZATION,
  REV_INTERSERVER_SECRET,
  REV_PARAMETERS,
  REV_SETTINGS_AS_STRINGS,
} from "./constants.js";
import { encodeParams, encodeParamTexts, type ParamValue } from "./params.js";
import { encodeSettings, type SettingValue } from "./settings.js";

/** Stage 2 = QueryProcessingStage::Complete. */
const STAGE_COMPLETE = 2;

/** Uncompressed bytes per compressed frame (ClickHouse accepts any split). */
const FRAME_CHUNK = 1 << 20;

const encoder = new TextEncoder();

export interface QueryPacket {
  queryId: string;
  clientInfo: ClientInfoValues;
  settings: Readonly<Record<string, SettingValue>>;
  compression: boolean;
  sql: string;
  params: Readonly<Record<string, ParamValue>>;
  /** Parameters in the HTTP `param_<name>` text form, sent as that text; over `params`. */
  paramTexts?: Readonly<Record<string, string>>;
  /** UTF-8 length of query text after `sql`: counted in the length here, written by the caller. */
  sqlDataLength?: number;
}

/**
 * Writes a Query packet (notes 4.1). `revision` is the negotiated revision (at most 54464, so
 * there is no externally-granted-roles field). The caller follows it with `encodeEmptyData`.
 * Returns the offset in `w` where the query text ends: the rest of the text goes there.
 */
export function encodeQuery(w: ByteWriter, revision: number, q: QueryPacket): number {
  const texts = q.paramTexts ?? {};
  if (revision < REV_PARAMETERS && Object.keys(q.params).length + Object.keys(texts).length > 0) {
    throw new ProtocolError("query parameters are not supported by this server");
  }
  w.uvarint(ClientPacket.Query);
  w.string(q.queryId);
  if (revision >= REV_CLIENT_INFO) encodeClientInfo(w, revision, q.clientInfo);
  if (revision >= REV_SETTINGS_AS_STRINGS) encodeSettings(w, q.settings);
  w.string(""); // settings terminator
  if (revision >= REV_INTERSERVER_SECRET) w.string("");
  w.uvarint(STAGE_COMPLETE);
  w.u8(q.compression ? 1 : 0);
  const sql = encoder.encode(q.sql);
  w.uvarint(sql.length + (q.sqlDataLength ?? 0));
  w.bytes(sql);
  const sqlEnd = w.length;
  if (revision >= REV_PARAMETERS) {
    const params = Object.fromEntries(
      Object.entries(q.params).filter(([name]) => !Object.hasOwn(texts, name)),
    );
    encodeParams(w, params);
    encodeParamTexts(w, texts);
    w.string(""); // parameters terminator
  }
  return sqlEnd;
}

/**
 * Writes a Data packet: code and an empty table name raw, then the block, as frames of at most
 * 1 MiB compressed with `compression` unless it is `none`. (Go chconn sends BlockInfo and the counts as a frame of their
 * own; the server accepts any frame split, so the whole block is chunked here.)
 */
export function encodeData(
  w: ByteWriter,
  revision: number,
  columns: Record<string, Column<unknown>>,
  compression: CompressionMethod,
  server?: ServerVersion,
): void {
  const opts = {
    blockInfo: true,
    customSerialization: revision >= REV_CUSTOM_SERIALIZATION,
    server,
  };
  w.uvarint(ClientPacket.Data);
  w.string("");
  encodeFramedBlock(w, columns, opts, compression);
}

/**
 * Writes a block as the body of an HTTP `INSERT … FORMAT Native` reads it: no BlockInfo and no
 * custom-serialization bytes (26.8 rejects them, with or without `client_protocol_version`), as
 * frames of at most 1 MiB compressed with `compression` unless it is `none` (`decompress=1`).
 */
export function encodeNativeBlock(
  w: ByteWriter,
  columns: Record<string, Column<unknown>>,
  compression: CompressionMethod,
  server?: ServerVersion,
): void {
  encodeFramedBlock(w, columns, { server }, compression);
}

function encodeFramedBlock(
  w: ByteWriter,
  columns: Record<string, Column<unknown>>,
  opts: BlockEncodeOptions,
  compression: CompressionMethod,
): void {
  if (compression === "none") {
    encodeBlock(w, columns, opts);
    return;
  }
  const block = new ByteWriter();
  encodeBlock(block, columns, opts);
  const body = block.finish();
  for (let off = 0; off < body.length; off += FRAME_CHUNK) {
    w.bytes(encodeFrame(body.subarray(off, off + FRAME_CHUNK), compression));
  }
}

/**
 * As `encodeData`, for a codec that compresses off the main thread (`zstd`): the block is encoded
 * before this returns (so its columns can be reused at once, and an encoding error throws here),
 * and its frames are compressed in parallel.
 */
export function encodeDataAsync(
  revision: number,
  columns: Record<string, Column<unknown>>,
  compression: CompressionMethod,
  server?: ServerVersion,
): Promise<Uint8Array> {
  const opts = {
    blockInfo: true,
    customSerialization: revision >= REV_CUSTOM_SERIALIZATION,
    server,
  };
  const w = new ByteWriter();
  w.uvarint(ClientPacket.Data);
  w.string("");
  return framedAsync(w.finish(), columns, opts, compression);
}

/** As `encodeNativeBlock`, compressing off the main thread, as `encodeDataAsync` does. */
export function encodeNativeBlockAsync(
  columns: Record<string, Column<unknown>>,
  compression: CompressionMethod,
  server?: ServerVersion,
): Promise<Uint8Array> {
  return framedAsync(new Uint8Array(0), columns, { server }, compression);
}

function framedAsync(
  head: Uint8Array,
  columns: Record<string, Column<unknown>>,
  opts: BlockEncodeOptions,
  compression: CompressionMethod,
): Promise<Uint8Array> {
  const block = new ByteWriter();
  encodeBlock(block, columns, opts);
  const body = block.finish();
  const frames: Promise<Uint8Array>[] = [];
  for (let off = 0; off < body.length; off += FRAME_CHUNK) {
    frames.push(encodeFrameAsync(body.subarray(off, off + FRAME_CHUNK), compression));
  }
  return Promise.all(frames).then((parts) => {
    const w = new ByteWriter();
    w.bytes(head);
    for (const p of parts) w.bytes(p);
    return w.finish();
  });
}

/** A 0-column, 0-row block: follows every Query and ends an INSERT. */
export function encodeEmptyData(
  w: ByteWriter,
  revision: number,
  compression: CompressionMethod,
): void {
  encodeData(w, revision, {}, compression);
}

export function encodePing(w: ByteWriter): void {
  w.uvarint(ClientPacket.Ping);
}

export function encodeCancel(w: ByteWriter): void {
  w.uvarint(ClientPacket.Cancel);
}
