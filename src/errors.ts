export class ChconnError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class UnsupportedTypeError extends ChconnError {
  readonly type: string;

  /** `part` names the innermost unsupported type inside `type`; `hint` says what to do instead. */
  constructor(type: string, part?: string, hint?: string) {
    const what = part === undefined || part === type ? type : `${part} (in ${type})`;
    super(`unsupported type: ${what}${hint === undefined ? "" : `: ${hint}`}`);
    this.type = type;
  }
}

export class DecodeError extends ChconnError {}

/**
 * A result block (or a compressed region) is larger than `maxPendingBytes`. A DecodeError, as the
 * TCP decoder threw before this class existed. The statement fails and its request (HTTP) or
 * connection (TCP) is dropped, so a pool's next statement runs.
 */
export class MaxPendingBytesError extends DecodeError {}

/** The server sent a packet that is unknown, unsupported, or unexpected at this point. */
export class ProtocolError extends ChconnError {}

/** Internal: thrown by ByteReader on underflow so callers can wait for more bytes. */
export class NeedMoreData extends Error {
  /** Absolute byte count (from the start of the parsed buffer) known to be needed, if known. */
  readonly needed: number | undefined;

  constructor(needed?: number) {
    super("need more data");
    this.name = "NeedMoreData";
    this.needed = needed;
  }
}

/**
 * The transport failed: connect, TLS handshake, timeout or socket error. `code` is the socket
 * error code (`ECONNREFUSED`, `ECONNRESET`, ...) or `ETIMEDOUT` / `EPIPE`.
 */
export class ConnectionError extends ChconnError {
  readonly code: string;

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/** A statement was started while another statement on the same connection was still running. */
export class ConnectionBusyError extends ChconnError {
  constructor() {
    super("connection is busy with another statement");
  }
}

/** The connection was used after it was closed. */
export class ConnectionClosedError extends ChconnError {
  constructor() {
    super("connection is closed");
  }
}

/** A statement's stream (such as an InsertStream) was used after it ended or was cancelled. */
export class StatementClosedError extends ChconnError {}

/** `Pool.acquire` waited `acquireTimeoutMs` without getting a connection. */
export class PoolTimeoutError extends ChconnError {
  constructor(ms: number) {
    super(`timed out after ${ms}ms waiting for a pooled connection`);
  }
}

/** The pool was used after `close()`, or closed while an acquire was waiting. */
export class PoolClosedError extends ChconnError {
  constructor() {
    super("pool is closed");
  }
}
