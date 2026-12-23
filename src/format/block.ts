import type { Column } from "../columns/column.js";
import { createSentColumn } from "../columns/factory.js";
import { formatType, parseSentType, sortEnums } from "../columns/type-parser.js";
import { ChconnError, DecodeError, NeedMoreData } from "../errors.js";
import type { ByteReader, ByteWriter, ServerVersion } from "../internal/bytes.js";

/**
 * One decoded Native block. Produced by `NativeReader`; not constructible by callers.
 * When the reader was given `into`, `columns` are those same objects and are overwritten by
 * the next block, so consume a block before pulling the next one.
 */
export class Block {
  readonly rows: number;
  readonly names: readonly string[];
  readonly columns: readonly Column<unknown>[];
  /** @internal The columns' types as they were sent: a server's version tells which names it quotes. */
  readonly types: readonly string[];

  private constructor(
    rows: number,
    names: readonly string[],
    columns: readonly Column<unknown>[],
    types: readonly string[],
  ) {
    this.rows = rows;
    this.names = names;
    this.columns = columns;
    this.types = types;
  }

  /** @internal */
  static create(
    rows: number,
    names: readonly string[],
    columns: readonly Column<unknown>[],
    types: readonly string[] = columns.map((c) => c.type),
  ): Block {
    return new Block(rows, names, columns, types);
  }

  column(name: string): Column<unknown>;
  column<C extends Column<unknown>>(name: string, ctor: abstract new (...args: never[]) => C): C;
  column(name: string, ctor?: abstract new (...args: never[]) => Column<unknown>): Column<unknown> {
    const i = this.names.indexOf(name);
    const col = this.columns[i];
    if (col === undefined) throw new RangeError(`no column named ${JSON.stringify(name)}`);
    if (ctor !== undefined && !(col instanceof ctor)) {
      const actual: string = (col as Column<unknown>).type;
      throw new TypeError(
        `column ${JSON.stringify(name)} (${actual}) is not a ${ctor.name || "requested class"}`,
      );
    }
    return col;
  }
}

/** Wire input is untrusted: any non-library failure parsing a type string is a DecodeError. */
function wire<V>(fn: () => V): V {
  try {
    return fn();
  } catch (e) {
    if (e instanceof ChconnError || e instanceof NeedMoreData) throw e;
    throw new DecodeError(`invalid type string: ${String(e)}`, { cause: e });
  }
}

/** @internal How a block is framed on the wire beyond the Native file format. */
export interface BlockDecodeOptions {
  /** A BlockInfo field list precedes the column count (TCP Data packets). */
  blockInfo?: boolean;
  /** Each column header carries a has_custom serialization byte after its type (rev >= 54454). */
  customSerialization?: boolean;
}

/** Skips the BlockInfo field list. */
function readBlockInfo(r: ByteReader): void {
  for (;;) {
    const field = r.uvarint();
    switch (field) {
      case 0:
        return;
      case 1:
        r.u8(); // is_overflows
        break;
      case 2:
        r.i32(); // bucket_num
        break;
      case 3:
        r.skip(r.uvarint() * 4); // out_of_order_buckets: n x Int32
        break;
      default:
        throw new DecodeError(`unknown BlockInfo field ${field}`);
    }
  }
}

/** @internal Decodes one block. On any thrown error the reader offset is restored. */
export function decodeBlock(
  r: ByteReader,
  into?: readonly Column<unknown>[],
  opts: BlockDecodeOptions = {},
): Block {
  const start = r.offset;
  try {
    if (opts.blockInfo) readBlockInfo(r);
    const numColumns = r.uvarint();
    const rows = r.uvarint();
    // An empty block with no columns (ClickHouse ends a TCP result with one) carries no data.
    const empty = numColumns === 0 && rows === 0;
    if (into !== undefined && numColumns !== into.length && !empty) {
      throw new DecodeError(`block has ${numColumns} columns, expected ${into.length}`);
    }
    // Every v1 type takes at least one byte per row, so a larger count cannot be satisfied yet.
    if (numColumns > 0 && rows > r.remaining()) throw new NeedMoreData(r.offset + rows);
    const names: string[] = [];
    const columns: Column<unknown>[] = [];
    const types: string[] = [];
    for (let i = 0; i < numColumns; i++) {
      const name = r.string();
      const type = r.string();
      if (opts.customSerialization && r.u8() !== 0) {
        throw new DecodeError("custom serialization is not supported");
      }
      let col: Column<unknown>;
      if (into === undefined) {
        col = wire(() => createSentColumn(type));
      } else {
        col = into[i] as Column<unknown>;
        if (type !== col.type) {
          const canonical = wire(() => formatType(sortEnums(parseSentType(type))));
          // Also one that names an Enum so that its Variant has another order.
          if (canonical !== col.type) {
            throw new DecodeError(
              `column ${JSON.stringify(name)} has type ${canonical}, expected ${col.type}`,
            );
          }
        }
      }
      // ClickHouse writes no data, not even serialization prefixes, for a 0-row block.
      if (rows === 0) col.reset();
      else {
        col.readPrefix(r);
        col.decode(r, rows);
      }
      names.push(name);
      columns.push(col);
      types.push(type);
    }
    return Block.create(rows, names, columns, types);
  } catch (e) {
    r.offset = start;
    throw e;
  }
}

/** @internal How a block is written: `server` is the one it is for, if known. */
export interface BlockEncodeOptions extends BlockDecodeOptions {
  server?: ServerVersion | undefined;
}

/** @internal Encodes a block; checks every length first so nothing is written for an invalid block. */
export function encodeBlock(
  w: ByteWriter,
  columns: Record<string, Column<unknown>>,
  opts: BlockEncodeOptions = {},
): void {
  const entries = Object.entries(columns);
  const rows = entries[0]?.[1].length ?? 0;
  for (const [name, col] of entries) {
    if (col.length !== rows) {
      throw new RangeError(
        `column ${JSON.stringify(name)} has ${col.length} rows, expected ${rows}`,
      );
    }
  }
  if (opts.blockInfo) {
    w.uvarint(1);
    w.u8(0); // is_overflows
    w.uvarint(2);
    w.i32(-1); // bucket_num
    w.uvarint(0);
  }
  w.server = opts.server;
  w.uvarint(entries.length);
  w.uvarint(rows);
  for (const [name, col] of entries) {
    w.string(name);
    w.string(col.type);
    if (opts.customSerialization) w.u8(0); // has_custom: never sent
    if (rows === 0) continue; // no data section, as ClickHouse (see decodeBlock)
    try {
      col.writePrefix(w);
      col.encode(w);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      throw new RangeError(`column ${JSON.stringify(name)}: ${e.message}`, { cause: e });
    }
  }
}
