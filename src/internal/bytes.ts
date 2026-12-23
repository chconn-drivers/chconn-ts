import { DecodeError, NeedMoreData } from "../errors.js";

export { NeedMoreData };

const encoder = new TextEncoder();
// ignoreBOM: a leading byte order mark is part of the string.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export class ByteReader {
  offset: number;
  private readonly buf: Uint8Array;
  private readonly view: DataView;

  constructor(buf: Uint8Array, offset = 0) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.offset = offset;
  }

  /** @internal The underlying buffer, for allocation-free scans. */
  get buffer(): Uint8Array {
    return this.buf;
  }

  /** Advances over `n` bytes and returns the start position. Atomic on underflow. */
  skip(n: number): number {
    this.need(n);
    const start = this.offset;
    this.offset += n;
    return start;
  }

  remaining(): number {
    return this.buf.length - this.offset;
  }

  private need(n: number): void {
    if (!Number.isInteger(n) || n < 0) throw new DecodeError(`invalid byte count: ${n}`);
    if (this.buf.length - this.offset < n) throw new NeedMoreData(this.offset + n);
  }

  u8(): number {
    this.need(1);
    return this.view.getUint8(this.offset++);
  }

  uvarint(): number {
    let value = 0;
    let scale = 1;
    let pos = this.offset;
    for (let i = 0; ; i++) {
      if (pos >= this.buf.length) throw new NeedMoreData(pos + 1);
      const b = this.buf[pos++] as number;
      value += (b & 0x7f) * scale;
      if (b < 0x80) break;
      if (i === 9) throw new DecodeError("varint longer than 10 bytes");
      scale *= 128;
    }
    if (value > Number.MAX_SAFE_INTEGER) throw new DecodeError("varint exceeds MAX_SAFE_INTEGER");
    this.offset = pos;
    return value;
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  u64(): bigint {
    this.need(8);
    const v = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return v;
  }

  i64(): bigint {
    this.need(8);
    const v = this.view.getBigInt64(this.offset, true);
    this.offset += 8;
    return v;
  }

  /** Returns a subarray of the underlying buffer (no copy). */
  bytes(n: number): Uint8Array {
    this.need(n);
    const out = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  string(): string {
    return decoder.decode(this.stringBytes());
  }

  stringBytes(): Uint8Array {
    const start = this.offset;
    try {
      return this.bytes(this.uvarint());
    } catch (e) {
      this.offset = start;
      throw e;
    }
  }
}

/** The version of a server, as its hello has it. */
export interface ServerVersion {
  major: number;
  minor: number;
}

export class ByteWriter {
  length = 0;
  /** The server that a block is written for, if known: a Variant checks its order for it. */
  server: ServerVersion | undefined;
  private buf: Uint8Array;
  private view: DataView;

  constructor(initialSize = 64) {
    this.buf = new Uint8Array(Math.max(initialSize, 1));
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(n: number): void {
    const need = this.length + n;
    if (need <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.view.setUint8(this.length++, v);
  }

  uvarint(v: number): void {
    this.ensure(10);
    while (v >= 0x80) {
      this.buf[this.length++] = (v % 128) | 0x80;
      v = Math.floor(v / 128);
    }
    this.buf[this.length++] = v;
  }

  u16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.length, v, true);
    this.length += 2;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.length, v, true);
    this.length += 4;
  }

  i32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.length, v, true);
    this.length += 4;
  }

  u64(v: bigint): void {
    this.ensure(8);
    this.view.setBigUint64(this.length, v, true);
    this.length += 8;
  }

  i64(v: bigint): void {
    this.ensure(8);
    this.view.setBigInt64(this.length, v, true);
    this.length += 8;
  }

  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
  }

  /** Writes `src[start, end)`: short ranges byte by byte, cheaper than a subarray and a set. */
  range(src: Uint8Array, start: number, end: number): void {
    const n = end - start;
    this.ensure(n);
    if (n <= 32) {
      const buf = this.buf;
      let at = this.length;
      for (let j = start; j < end; j++) buf[at++] = src[j] as number;
    } else {
      this.buf.set(src.subarray(start, end), this.length);
    }
    this.length += n;
  }

  string(s: string): void {
    const b = encoder.encode(s);
    this.uvarint(b.length);
    this.bytes(b);
  }

  /** Writable view of the next n bytes; advances length. Invalidated by later growth. */
  reserve(n: number): Uint8Array {
    this.ensure(n);
    const out = this.buf.subarray(this.length, this.length + n);
    this.length += n;
    return out;
  }

  /** Returns a view of the written bytes (no copy); valid until the next write or reset. */
  finish(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }

  reset(): void {
    this.length = 0;
  }
}
