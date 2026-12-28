/// <reference types="node" />
import net from "node:net";
import tls from "node:tls";
import { ConnectionError } from "../errors.js";

export interface Transport {
  /**
   * Incoming bytes, in order. Chunks may be views into pooled Node Buffers: the transport does not
   * copy, so a consumer must copy what it keeps (StreamDecoder does). Ends when the socket ends;
   * rejects with ConnectionError on a socket error (after the chunks received before it).
   * Calling `return()` on the iterator destroys the socket.
   */
  readonly chunks: AsyncIterable<Uint8Array>;
  /** Resolves once `data` is flushed to the kernel. Rejects with ConnectionError if closed. */
  write(data: Uint8Array): Promise<void>;
  /** Destroys the socket. Idempotent. */
  close(): void;
  readonly closed: boolean;
  /** `address:port` of the peer. */
  readonly remoteAddress: string;
  /**
   * Fails the socket with ConnectionError `ETIMEDOUT` after `ms` with no bytes read or written;
   * 0 turns that off. Optional: a transport without it never times out.
   */
  setIdleTimeout?(ms: number): void;
  /** Waits for one turn of the event loop, in which the socket reads what has arrived. */
  turn?(): Promise<void>;
}

export interface TcpOptions {
  host: string;
  port: number;
  tls?: boolean | tls.ConnectionOptions;
  /** Covers the TCP connect and, with `tls`, the TLS handshake. Infinity: no timer. */
  connectTimeoutMs: number;
  /** Aborting rejects with the signal's reason. */
  signal?: AbortSignal;
}

const HIGH_WATER = 8 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;

const codeOf = (e: unknown, fallback: string): string => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : fallback;
};

/** Opens a TCP (optionally TLS) connection. Internal to the client; not part of the public API. */
export async function openTcp(o: TcpOptions): Promise<Transport> {
  const label = `${o.host}:${o.port}`;
  o.signal?.throwIfAborted();

  const socket = connectSocket(o);
  const secure = o.tls !== undefined && o.tls !== false;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      socket.off(secure ? "secureConnect" : "connect", onConnect);
      socket.off("error", onError);
    };
    const fail = (err: unknown) => {
      cleanup();
      socket.on("error", () => {});
      socket.destroy();
      reject(err);
    };
    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (e: Error) =>
      fail(
        new ConnectionError(
          `connection to ${label} failed: ${e.message}`,
          codeOf(e, "ECONNERROR"),
          {
            cause: e,
          },
        ),
      );
    const onAbort = () => fail(o.signal?.reason);
    const timer =
      o.connectTimeoutMs === Number.POSITIVE_INFINITY
        ? undefined
        : setTimeout(
            () =>
              fail(
                new ConnectionError(
                  `connection to ${label} timed out after ${o.connectTimeoutMs}ms`,
                  "ETIMEDOUT",
                ),
              ),
            o.connectTimeoutMs,
          );
    socket.once(secure ? "secureConnect" : "connect", onConnect);
    socket.once("error", onError);
    o.signal?.addEventListener("abort", onAbort, { once: true });
  });

  socket.setNoDelay(true);
  socket.setKeepAlive(true, 30_000);
  return new TcpTransport(socket, label, `${socket.remoteAddress}:${socket.remotePort}`);
}

function connectSocket(o: TcpOptions): net.Socket {
  if (o.tls === undefined || o.tls === false) return net.connect({ host: o.host, port: o.port });
  const base: tls.ConnectionOptions = { host: o.host, port: o.port };
  if (!net.isIP(o.host)) base.servername = o.host;
  return tls.connect({ ...base, ...(o.tls === true ? {} : o.tls) });
}

interface Waiter {
  resolve(r: IteratorResult<Uint8Array>): void;
  reject(e: unknown): void;
}

class TcpTransport implements Transport, AsyncIterableIterator<Uint8Array> {
  readonly chunks: AsyncIterable<Uint8Array> = this;
  readonly remoteAddress: string;
  private readonly queue: Uint8Array[] = [];
  private queued = 0;
  private waiters: Waiter[] = [];
  private paused = false;
  private ended = false;
  private error: ConnectionError | undefined;

  constructor(
    private readonly socket: net.Socket,
    private readonly label: string,
    remoteAddress: string,
  ) {
    this.remoteAddress = remoteAddress;
    socket.on("data", (c: Uint8Array) => {
      const w = this.waiters.shift();
      if (w) return w.resolve({ done: false, value: c });
      this.queue.push(c);
      this.queued += c.length;
      if (!this.paused && this.queued > HIGH_WATER) {
        this.paused = true;
        socket.pause();
      }
    });
    socket.on("error", (e: Error) => {
      this.error ??= new ConnectionError(
        `connection to ${label} failed: ${e.message}`,
        codeOf(e, "ECONNERROR"),
        { cause: e },
      );
      this.settleWaiters();
    });
    socket.on("close", () => {
      this.ended = true;
      this.settleWaiters();
    });
    socket.on("timeout", () => {
      this.error ??= new ConnectionError(
        `connection to ${label} timed out after ${socket.timeout}ms of inactivity`,
        "ETIMEDOUT",
      );
      socket.destroy();
      this.settleWaiters();
    });
  }

  setIdleTimeout(ms: number): void {
    this.socket.setTimeout(ms);
  }

  turn(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  /** @internal Bytes received but not yet consumed (for tests). */
  get queuedBytes(): number {
    return this.queued;
  }

  get closed(): boolean {
    return this.socket.destroyed;
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this;
  }

  next(): Promise<IteratorResult<Uint8Array>> {
    const c = this.queue.shift();
    if (c) {
      this.queued -= c.length;
      if (this.paused && this.queued < LOW_WATER) {
        this.paused = false;
        this.socket.resume();
      }
      return Promise.resolve({ done: false, value: c });
    }
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  return(): Promise<IteratorResult<Uint8Array>> {
    this.close();
    return Promise.resolve({ done: true, value: undefined });
  }

  write(data: Uint8Array): Promise<void> {
    if (this.socket.destroyed) {
      return Promise.reject(
        this.error ?? new ConnectionError(`write to ${this.label} after close`, "EPIPE"),
      );
    }
    return new Promise((resolve, reject) => {
      this.socket.write(data, (e?: Error | null) => {
        if (!e) return resolve();
        reject(
          new ConnectionError(`write to ${this.label} failed: ${e.message}`, codeOf(e, "EPIPE"), {
            cause: e,
          }),
        );
      });
    });
  }

  close(): void {
    this.queue.length = 0;
    this.queued = 0;
    this.socket.destroy();
    this.ended = true;
    this.settleWaiters();
  }

  /** Called when no more data can arrive: wake every waiting next() with the end or the error. */
  private settleWaiters(): void {
    for (const w of this.waiters.splice(0)) {
      if (this.error) w.reject(this.error);
      else w.resolve({ done: true, value: undefined });
    }
  }
}
