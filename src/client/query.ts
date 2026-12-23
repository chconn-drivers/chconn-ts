import type { Column } from "../columns/column.js";
import { ProtocolError } from "../errors.js";
import type { Block } from "../format/block.js";
import type { ProfileInfo, ServerMessage } from "../protocol/server-packets.js";
import type { StatementChannel } from "./channel.js";
import type { StatementOptions } from "./connection.js";

export interface QueryOptions extends StatementOptions {
  /**
   * Columns to decode every data block into, in the result's column order (`into[i]` takes
   * column `i`), instead of fresh columns per block. Their types must match the result's
   * canonically, or `query()` rejects with RangeError. A yielded block then shares these columns,
   * which the next block overwrites: consume a block before pulling the next.
   */
  into?: readonly Column<unknown>[];
}

const STOP = Symbol("stop");

/**
 * The streaming result of `Connection.query`. Iterate it once with `for await` to get the data
 * blocks (each with rows > 0); leaving the loop early (break, throw) cancels the statement.
 *
 * The connection stays busy until the result ends: callers MUST iterate it to the end, `cancel()`
 * it, or dispose it (`await using`), or the connection can run no other statement.
 *
 * `totals`, `extremes` and `profileInfo` are set as their packets arrive, so they are only
 * complete once iteration has ended.
 */
export class QueryResult implements AsyncIterable<Block>, AsyncDisposable {
  private cols: readonly { name: string; type: string }[] = [];
  private totalsBlock: Block | undefined;
  private extremesBlock: Block | undefined;
  private profile: ProfileInfo | undefined;
  /** A TableColumns packet arrived: only an INSERT that waits for data sends one. */
  private tableColumns = false;

  /** The statement is over (or cancelling): no more reads of ours. */
  private done = false;
  private iterated = false;
  private ending: Promise<void> | undefined;
  /** Wakes the read in progress with STOP (fresh per read, so nothing accumulates). */
  private wake: (() => void) | undefined;
  private readonly onAbort = (): void => {
    void this.cancel();
  };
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
    private readonly opts: QueryOptions,
  ) {
    this.finished = new Promise<void>((resolve) => {
      this.settleFinished = resolve;
    });
    this.statement = conn.statement;
    const signal = opts.signal;
    if (signal === undefined) return;
    signal.addEventListener("abort", this.onAbort, { once: true });
    if (signal.aborted) this.onAbort();
  }

  /** The result's columns, from the header block; empty for a statement that returns no block. */
  get columns(): readonly { name: string; type: string }[] {
    return this.cols;
  }

  /** The `WITH TOTALS` row; never yielded as a data block. */
  get totals(): Block | undefined {
    return this.totalsBlock;
  }

  /** The `extremes = 1` min/max rows; never yielded as a data block. */
  get extremes(): Block | undefined {
    return this.extremesBlock;
  }

  get profileInfo(): ProfileInfo | undefined {
    return this.profile;
  }

  /**
   * @internal Reads up to the header block; the Query packet is already sent. `insert`: the
   * statement starts with INSERT, so a header block means the server waits for insert data.
   */
  static async open(
    conn: StatementChannel,
    opts: QueryOptions,
    insert = false,
  ): Promise<QueryResult> {
    const res = new QueryResult(conn, opts);
    const header = await res.nextData(undefined);
    if (header === undefined) return res; // no block: DDL, SET, ...
    if (header.rows !== 0) {
      res.finish(false);
      throw new ProtocolError("expected the header block, got a block with rows");
    }
    if (insert || res.tableColumns) {
      await res.cancel();
      throw new RangeError("statement expects data; use insert() or insertStream()");
    }
    res.cols = header.names.map((name, i) => ({
      name,
      type: header.types[i] as string,
    }));
    const err = opts.into === undefined ? undefined : res.mismatch(opts.into, header.columns);
    if (err !== undefined) {
      await res.cancel();
      throw err;
    }
    return res;
  }

  private mismatch(
    into: readonly Column<unknown>[],
    header: readonly Column<unknown>[],
  ): RangeError | undefined {
    if (into.length !== this.cols.length) {
      return new RangeError(
        `query returns ${this.cols.length} columns (${this.cols.map((c) => c.name).join(", ")}), into has ${into.length}`,
      );
    }
    for (const [i, c] of this.cols.entries()) {
      const want = (into[i] as Column<unknown>).type;
      const { type } = header[i] as Column<unknown>;
      if (type !== want) {
        return new RangeError(
          `column ${i} ${JSON.stringify(c.name)} has type ${type}, into[${i}] has type ${want}`,
        );
      }
    }
    return undefined;
  }

  /**
   * Iterable once: a second call throws TypeError. `return()` cancels an unfinished statement,
   * even before the first `next()`.
   */
  [Symbol.asyncIterator](): AsyncIterator<Block> {
    if (this.iterated) throw new TypeError("a QueryResult can be iterated only once");
    this.iterated = true;
    const gen = this.blocks();
    return {
      next: () => gen.next(),
      // A generator that never started skips its `finally`, so cancel here too (a no-op once done).
      return: async () => {
        const r = await gen.return();
        await this.cancel();
        return r;
      },
    };
  }

  private async *blocks(): AsyncGenerator<Block, void> {
    try {
      for (;;) {
        const b = await this.nextData(this.opts.into);
        if (b === undefined) return;
        if (b.rows > 0) yield b;
      }
    } finally {
      if (!this.done) await this.cancel(); // left early
    }
  }

  /**
   * Cancels the statement: sends Cancel and drains the rest of the result, then the connection is
   * idle (or closed, if the server did not finish within `cancelTimeoutMs`). A no-op once the
   * result has ended. A pending iteration ends with no more blocks.
   */
  // Known race (deferred): if the read that returned EndOfStream (or an Exception) has resolved but
  // `nextData` has not yet run `finish(true)` (its continuation is a queued microtask), a
  // `cancel()` in between still sees `done === false` and starts `cancelAndDrain()`, which sends
  // Cancel for a statement the server already ended. `finish(true)` then calls
  // `endStatement(true)` under the drain: with the drain's read in flight that closes the
  // connection (a usable connection is lost); otherwise the connection turns idle while the drain
  // still owns the stream and later closes it after `cancelTimeoutMs`.
  cancel(): Promise<void> {
    if (this.ending === undefined) {
      if (this.done) return Promise.resolve();
      this.done = true;
      this.opts.signal?.removeEventListener("abort", this.onAbort);
      this.wake?.();
      this.ending = this.conn.cancelAndDrain().finally(this.settleFinished);
    }
    return this.ending;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.cancel();
  }

  /** The read that ended the statement has resolved: release the connection. */
  private finish(ok: boolean): void {
    this.done = true;
    this.opts.signal?.removeEventListener("abort", this.onAbort);
    this.conn.endStatement(ok, this.statement);
    // Under a cancel in progress (see the race on `cancel`), the drain's end settles `finished`.
    if (this.ending === undefined) this.settleFinished();
  }

  /**
   * The next `data` block, or undefined once the statement ended (or was cancelled). Side
   * packets go to the callbacks and fields; a server exception rejects with ClickHouseError. An
   * abort of `opts.signal` rejects with its reason once the cancel has finished.
   */
  private async nextData(into: readonly Column<unknown>[] | undefined): Promise<Block | undefined> {
    try {
      for (;;) {
        if (this.done) return this.ending === undefined ? undefined : await this.stopping();
        const m = await this.read(into);
        if (m === STOP) return await this.stopping();
        switch (m.kind) {
          case "data":
            return m.block;
          case "end":
            this.finish(true);
            return undefined;
          case "exception":
            this.finish(true);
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
          case "totals":
            this.totalsBlock = m.block;
            break;
          case "extremes":
            this.extremesBlock = m.block;
            break;
          case "profileInfo":
            this.profile = m.info;
            break;
          case "tableColumns":
            this.tableColumns = true;
            break;
          case "timezone":
            break;
          default:
            this.finish(false);
            throw new ProtocolError(`unexpected ${m.kind} packet during a query`);
        }
      }
    } catch (e) {
      // A throwing callback, or a read error (the connection is then already closed).
      if (!this.done) await this.cancel();
      throw e;
    }
  }

  /**
   * The next message, or STOP if `cancel()` runs first. The waiter is per read: a long-lived
   * promise raced on every read would keep one reaction per message until the result ends.
   */
  private read(into: readonly Column<unknown>[] | undefined): Promise<ServerMessage | typeof STOP> {
    return new Promise<ServerMessage | typeof STOP>((resolve, reject) => {
      this.wake = () => resolve(STOP);
      this.conn.next(into).then(resolve, reject);
    }).finally(() => {
      this.wake = undefined;
    });
  }

  /** Waits for the cancel; rejects with the abort reason if it was an abort. */
  private async stopping(): Promise<undefined> {
    await this.ending;
    const signal = this.opts.signal;
    if (signal?.aborted) throw signal.reason;
    return undefined;
  }
}
