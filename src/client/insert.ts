import { atRow } from "../columns/append-error.js";
import type { Column } from "../columns/column.js";
import { ProtocolError, StatementClosedError } from "../errors.js";
import type { ServerMessage } from "../protocol/server-packets.js";
import type { StatementChannel } from "./channel.js";
import type { StatementOptions } from "./connection.js";

export interface InsertStreamOptions extends StatementOptions {
  /**
   * Columns that `append` fills, in the insert header's order (`into[i]` takes column `i`). Their
   * types must match the header's canonically, or `insertStream()` rejects with RangeError. Rows
   * already in them are sent with the first block. The stream owns them until it ends: each time
   * a block is sent from them they are `reset()`.
   */
  into?: readonly Column<unknown>[];
  /** `append` sends a block once this many rows are buffered. Default 65536. */
  blockRows?: number;
}

const STOP = Symbol("stop");

/**
 * A streaming INSERT from `Connection.insertStream`. Send blocks with `write`, or rows with
 * `append`, then call `end()`: it sends the end of the data and waits for the server, so a server
 * rejection (a constraint, a parse error) rejects `end()` with ClickHouseError.
 *
 * `append` is synchronous: a full block (`blockRows`) is encoded at once and its write queued;
 * `flush()` and `end()` wait for the queued writes and report their errors. To bound memory when
 * appending many rows, `await flush()` whenever `append` returns false.
 *
 * The connection stays busy until the stream ends: callers MUST call `end()` or dispose the stream
 * (`await using`). Disposing without `end()` (or aborting `signal`) cancels the insert: buffered
 * rows are dropped and the connection is idle again (or closed, if the server did not answer the
 * cancel within `cancelTimeoutMs`). Against ClickHouse 26.8 a cancelled insert commits none of
 * the rows the server is still gathering into a block, even into a MergeTree table, but blocks
 * it has already formed (`min_insert_block_size_rows`) stay committed, as over HTTP below; this
 * is the server's behavior, not a guarantee of this library.
 *
 * Columns given to `write` (and `insert`) are never reset by the library.
 *
 * Over HTTP there is no insert header (the request body is the data): `columns` is empty, `write`
 * sends the columns as given and the server matches them by name, so a wrong type or an unknown
 * name rejects with ClickHouseError (from `write`, `flush` or `end`). `append` needs `into`,
 * named by the statement's column list (`INSERT INTO t (a, b)`). Disposing or aborting drops the
 * request. Against ClickHouse 26.8 that commits none of the rows while the server is still
 * gathering them into a block (fewer than `min_insert_block_size_rows` and
 * `min_insert_block_size_bytes`); but each block the server has gathered is written before the
 * request ends, so a large aborted insert can leave the rows of its first blocks committed.
 */
export class InsertStream implements AsyncDisposable {
  private cols: readonly { name: string; type: string }[] = [];
  /** What `append` fills: the caller's `into`, or columns created from the header. */
  private buffer: readonly Column<unknown>[] = [];
  /** The names `buffer`'s columns are sent under. */
  private names: readonly string[] = [];
  /** Rows of `append` in the blocks already sent, less those `into` had before the first. */
  private sentRows = 0;
  /** No insert header (HTTP): `write` sends the columns as given; the server checks them. */
  private headerless = false;
  private readonly blockRows: number;
  /** The queued writes, in order; never rejects (the first error is kept in `error`). */
  private pending: Promise<void> = Promise.resolve();
  private error: { e: unknown } | undefined;
  /** A block was queued since the last wait for the queued writes (`append` returns false). */
  private queuedSinceFlush = false;
  /** The statement is over (ended, failed or cancelling): no more reads or writes of ours. */
  private done = false;
  private ending: Promise<void> | undefined;
  private finishing: Promise<void> | undefined;
  /** Wakes the read in progress with STOP (fresh per read). */
  private wake: (() => void) | undefined;
  private readonly onAbort = (): void => {
    void this.cancel();
  };
  /** @internal Data packets queued (encoded and handed to the connection), for tests. */
  dataPackets = 0;
  private settleFinished!: () => void;
  /** The channel's token for this statement (see StatementChannel.endStatement). */
  private readonly statement: number | undefined;
  /**
   * @internal Settles (never rejects) once the statement has ended by any path: the connection is
   * idle or closed again.
   */
  readonly finished: Promise<void>;

  private constructor(
    private readonly conn: StatementChannel,
    private readonly opts: InsertStreamOptions,
  ) {
    this.finished = new Promise<void>((resolve) => {
      this.settleFinished = resolve;
    });
    this.statement = conn.statement;
    this.blockRows = opts.blockRows ?? 65536;
    const signal = opts.signal;
    if (signal === undefined) return;
    signal.addEventListener("abort", this.onAbort, { once: true });
    if (signal.aborted) this.onAbort();
  }

  /** The table's columns that the insert takes, from the server's insert header ([] over HTTP). */
  get columns(): readonly { name: string; type: string }[] {
    return this.cols;
  }

  /** @internal Reads up to the insert header; the Query packet is already sent. */
  static async open(conn: StatementChannel, opts: InsertStreamOptions): Promise<InsertStream> {
    const s = new InsertStream(conn, opts);
    const header = await s.readUntil("data");
    if (header === undefined) {
      throw new RangeError("statement does not accept data; use exec()");
    }
    if (header.block.rows !== 0) {
      s.finish(false);
      throw new ProtocolError("expected the insert header block, got a block with rows");
    }
    s.cols = header.block.names.map((name, i) => ({
      name,
      type: (header.block.columns[i] as Column<unknown>).type,
    }));
    const err = opts.into === undefined ? undefined : s.mismatch(opts.into);
    if (err !== undefined) {
      await s.cancel();
      throw err;
    }
    s.buffer = opts.into ?? header.block.columns;
    s.names = s.cols.map((c) => c.name);
    s.sentRows = -(s.buffer[0]?.length ?? 0);
    return s;
  }

  /**
   * @internal A stream with no insert header (HTTP); nothing is sent yet. `names` names the
   * `into` columns. Unequal `into` lengths throw RangeError.
   */
  static headerless(
    conn: StatementChannel,
    opts: InsertStreamOptions,
    names: readonly string[],
  ): InsertStream {
    const into = opts.into ?? [];
    const err = equalLengths(into.map((c, i) => [names[i] ?? "", c]));
    if (err !== undefined) throw err;
    const s = new InsertStream(conn, opts);
    s.headerless = true;
    s.buffer = into;
    s.names = names;
    s.sentRows = -(into[0]?.length ?? 0);
    return s;
  }

  private mismatch(into: readonly Column<unknown>[]): RangeError | undefined {
    if (into.length !== this.cols.length) {
      return new RangeError(
        `insert takes ${this.cols.length} columns (${this.cols.map((c) => c.name).join(", ")}), into has ${into.length}`,
      );
    }
    for (const [i, c] of this.cols.entries()) {
      const want = (into[i] as Column<unknown>).type;
      if (c.type !== want) {
        return new RangeError(
          `column ${i} ${JSON.stringify(c.name)} has type ${c.type}, into[${i}] has type ${want}`,
        );
      }
    }
    return equalLengths(into.map((c, i) => [this.cols[i]?.name ?? "", c]));
  }

  /**
   * Sends `columns` as one block. Names may come in any order; they must be exactly the header's,
   * with the header's types and equal lengths, or this throws RangeError and sends nothing. A
   * 0-row block sends nothing. Rows buffered by `append` are sent first. Over HTTP only equal
   * lengths are checked here (see the class notes).
   */
  async write(columns: Record<string, Column<unknown>>): Promise<void> {
    await this.ready();
    if (this.headerless) {
      const err = equalLengths(Object.entries(columns));
      if (err !== undefined) throw err;
      this.sendBuffered();
      if ((Object.values(columns)[0]?.length ?? 0) > 0) this.queue(columns);
      await this.settle();
      return;
    }
    const names = new Set(this.cols.map((c) => c.name));
    const missing = this.cols.filter((c) => !Object.hasOwn(columns, c.name)).map((c) => c.name);
    if (missing.length > 0) {
      throw new RangeError(`missing columns: ${missing.map((n) => JSON.stringify(n)).join(", ")}`);
    }
    const extra = Object.keys(columns).filter((n) => !names.has(n));
    if (extra.length > 0) {
      throw new RangeError(
        `extra columns not in the insert: ${extra.map((n) => JSON.stringify(n)).join(", ")}`,
      );
    }
    const ordered: [string, Column<unknown>][] = [];
    for (const { name, type } of this.cols) {
      const c = columns[name] as Column<unknown>;
      if (c.type !== type) {
        throw new RangeError(
          `column ${JSON.stringify(name)} has type ${type} in the table, the given column has type ${c.type}`,
        );
      }
      ordered.push([name, c]);
    }
    const err = equalLengths(ordered);
    if (err !== undefined) throw err;
    this.sendBuffered();
    if ((ordered[0]?.[1].length ?? 0) > 0) this.queue(Object.fromEntries(ordered));
    await this.settle();
  }

  /**
   * Buffers one row, one value per header column. A wrong number of values, or a value a column
   * rejects, throws RangeError and leaves the buffered rows unchanged; the error names the column
   * and the row, the number of rows that `append` took before it. Once `blockRows` rows are
   * buffered they are sent (see the class notes).
   *
   * Returns false once a block has been queued since the last `flush()` (or `write`), like
   * `Writable.write`: to bound memory, `if (!ins.append(...row)) await ins.flush()`.
   */
  append(...values: unknown[]): boolean {
    this.assertWritable();
    if (this.headerless && this.opts.into === undefined) {
      throw new RangeError("untyped append needs the TCP transport or `into` columns");
    }
    const buf = this.buffer;
    if (values.length !== buf.length) {
      throw new RangeError(`append takes ${buf.length} values, got ${values.length}`);
    }
    const rows = buf[0]?.length ?? 0;
    for (const [i, c] of buf.entries()) {
      try {
        c.append(values[i]);
      } catch (e) {
        for (const d of buf.slice(0, i + 1)) if (d.length > rows) d.truncate(rows);
        throw atRow(e, this.sentRows + rows, this.names[i]);
      }
    }
    if (rows + 1 >= this.blockRows) this.sendBuffered();
    return !this.queuedSinceFlush;
  }

  /** Sends the rows buffered by `append` and waits for every queued write. */
  async flush(): Promise<void> {
    await this.ready();
    this.sendBuffered();
    await this.settle();
  }

  /**
   * Flushes, sends the end of the data and reads the server's answer to the end. A server
   * exception rejects with ClickHouseError (the connection stays usable). Calling it again
   * returns the same promise.
   */
  end(): Promise<void> {
    if (this.finishing === undefined) {
      // Checked before `finishing` is set, which would make it fail.
      const ready = this.ready();
      this.finishing = (async () => {
        await ready;
        this.sendBuffered();
        this.queueEnd();
        await this.settle();
        await this.readUntil("end");
      })();
    }
    return this.finishing;
  }

  private queueEnd(): void {
    this.track(this.conn.sendEndOfData());
  }

  /** Cancels the insert unless it has ended; see the class notes. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.cancel();
  }

  /**
   * Sends Cancel and drains, after the queued writes, all within `cancelTimeoutMs` (else the
   * connection closes). A no-op once the statement is over. A
   * pending `end()` stops reading and rejects (with the abort reason on an abort).
   */
  private cancel(): Promise<void> {
    if (this.ending === undefined) {
      if (this.done) return Promise.resolve();
      this.done = true;
      this.opts.signal?.removeEventListener("abort", this.onAbort);
      this.wake?.();
      this.ending = this.conn.cancelAndDrain(this.pending).finally(this.settleFinished);
    }
    return this.ending;
  }

  /** The read that ended the statement has resolved (or a write failed): release the connection. */
  private finish(ok: boolean): void {
    this.done = true;
    this.opts.signal?.removeEventListener("abort", this.onAbort);
    this.conn.endStatement(ok, this.statement);
    // Under a cancel in progress, the drain's end settles `finished`.
    if (this.ending === undefined) this.settleFinished();
  }

  /** `assertWritable`, after waiting for a cancel in progress (which rejects with its reason). */
  private async ready(): Promise<void> {
    if (this.ending !== undefined) await this.stopping();
    this.assertWritable();
  }

  private assertWritable(): void {
    if (this.opts.signal?.aborted) throw this.opts.signal.reason;
    if (this.error !== undefined) throw this.error.e;
    if (this.done || this.finishing !== undefined)
      throw new StatementClosedError("the insert stream has ended");
  }

  private sendBuffered(): void {
    const buf = this.buffer;
    const rows = buf[0]?.length ?? 0;
    if (rows === 0) return;
    this.sentRows += rows;
    this.queue(Object.fromEntries(buf.map((c, i) => [this.names[i] ?? "", c])));
    for (const c of buf) c.reset();
  }

  /** Encodes the block now (so its columns can be reused at once) and queues its write. */
  private queue(columns: Record<string, Column<unknown>>): void {
    this.dataPackets++;
    this.queuedSinceFlush = true;
    this.track(this.conn.sendData(columns));
  }

  private track(write: Promise<void>): void {
    // Handle the rejection now, not when the earlier writes settle (no unhandled rejection).
    const settled = write.catch((e: unknown) => {
      // A failed write closed the connection.
      this.error ??= { e };
      if (!this.done) this.finish(false);
    });
    this.pending = this.pending.then(() => settled);
  }

  /** Waits for the queued writes; rethrows a write error, or the abort reason once cancelled. */
  private async settle(): Promise<void> {
    await this.pending;
    this.queuedSinceFlush = false;
    if (this.error !== undefined) throw this.error.e;
    if (this.ending !== undefined) await this.stopping();
  }

  /**
   * Reads to the first `data` message (the header) or to EndOfStream. Side packets go to the
   * callbacks; an exception ends the statement and rejects with ClickHouseError. Returns undefined
   * at EndOfStream, which ends the statement.
   */
  private async readUntil(
    want: "data" | "end",
  ): Promise<Extract<ServerMessage, { kind: "data" }> | undefined> {
    try {
      for (;;) {
        if (this.done) return await this.stopping();
        const m = await this.read();
        if (m === STOP) return await this.stopping();
        switch (m.kind) {
          case "data":
            if (want === "data") return m;
            this.finish(false);
            throw new ProtocolError("unexpected data packet at the end of an insert");
          case "end":
            this.finish(true);
            return undefined;
          case "exception":
            if (this.dataPackets > 0 && this.conn.endAfterDataError !== undefined) {
              // The server may have closed the connection: check before it is reused.
              this.done = true;
              const signal = this.opts.signal;
              signal?.removeEventListener("abort", this.onAbort);
              // As a cancel does: disposing meanwhile waits for it.
              this.ending = this.conn.endAfterDataError(signal).finally(this.settleFinished);
              await this.ending;
              if (signal?.aborted) throw signal.reason;
            } else this.finish(true);
            throw m.error;
          case "progress":
            this.opts.onProgress?.(m.progress);
            break;
          case "log":
            this.opts.onLog?.(m.block);
            break;
          case "profileEvents":
            this.opts.onProfileEvents?.(m.block);
            break;
          case "tableColumns":
          case "timezone":
            break;
          default:
            this.finish(false);
            throw new ProtocolError(`unexpected ${m.kind} packet during an insert`);
        }
      }
    } catch (e) {
      // A throwing callback, or a read error (the connection is then already closed).
      if (!this.done) await this.cancel();
      throw e;
    }
  }

  /** The next message, or STOP if `cancel()` runs first. */
  private read(): Promise<ServerMessage | typeof STOP> {
    return new Promise<ServerMessage | typeof STOP>((resolve, reject) => {
      this.wake = () => resolve(STOP);
      this.conn.next().then(resolve, reject);
    }).finally(() => {
      this.wake = undefined;
    });
  }

  /** Waits for the cancel; rejects with the abort reason on an abort, else with StatementClosedError. */
  private async stopping(): Promise<undefined> {
    await this.ending;
    const signal = this.opts.signal;
    if (signal?.aborted) throw signal.reason;
    throw new StatementClosedError("the insert stream was cancelled");
  }
}

function equalLengths(cols: readonly [string, Column<unknown>][]): RangeError | undefined {
  const first = cols[0];
  if (first === undefined) return undefined;
  for (const [name, c] of cols) {
    if (c.length !== first[1].length) {
      return new RangeError(
        `column ${JSON.stringify(name)} has ${c.length} rows, column ${JSON.stringify(first[0])} has ${first[1].length}`,
      );
    }
  }
  return undefined;
}
