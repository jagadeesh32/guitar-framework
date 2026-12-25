import { NativeServer } from '../index.js';

/**
 * The only file that talks to the Rust addon. Everything above it uses {@link Bridge}, so the
 * N-API encoding can change without touching the rest of the library.
 */

export interface CorsOptions {
  origin?: string[];
  methods?: string[];
  allowedHeaders?: string[];
  exposedHeaders?: string[];
  credentials?: boolean;
  maxAge?: number;
}

export interface RateLimitOptions {
  max: number;
  windowMs: number;
  /** Count clients by the right-most X-Forwarded-For entry. Default: the server's `trustProxy`. */
  trustProxy?: boolean;
}

export interface CompressionOptions {
  /** Smallest body in bytes that is compressed. Default 1024. */
  threshold?: number;
  gzip?: boolean;
  brotli?: boolean;
}

export interface SecurityHeadersOptions {
  contentSecurityPolicy?: string | false;
  hsts?: string | false;
  frameOptions?: string | false;
  referrerPolicy?: string | false;
  permissionsPolicy?: string | false;
  crossOriginOpenerPolicy?: string | false;
  crossOriginResourcePolicy?: string | false;
  noSniff?: boolean;
}

export interface WebSocketOptions {
  /** Largest accepted message in bytes. Default 1 MiB. */
  maxPayload?: number;
  /** Default 120000. */
  idleTimeoutMs?: number;
  /** Allowed `Origin` values; absent means same origin only, `['*']` disables the check. */
  origins?: string[];
}

export interface BridgeOptions {
  /** Largest accepted request body in bytes. Default 1 MiB. */
  bodyLimit?: number;
  /** Time a handler has to respond before the client gets a 504. Default 30000; 0 disables it. */
  handlerTimeoutMs?: number;
  /** Network threads. Default 1, which is enough to saturate one JavaScript thread. */
  ioThreads?: number;
  /** Open connections beyond this are closed at once. Default 0: unlimited. */
  maxConnections?: number;
  /** How long an idle keep-alive connection stays open. Default 30000. */
  keepAliveTimeoutMs?: number;
  /** Believe X-Forwarded-For and X-Forwarded-Proto. Default false. */
  trustProxy?: boolean;
  /** `ignore` lets `/a/` match the route `/a` and the reverse. Default `strict`. */
  trailingSlash?: 'strict' | 'ignore';
  /** PEM certificate chain and private key. */
  tls?: { cert: string | Buffer; key: string | Buffer };
}

export interface RawRequest {
  readonly id: number;
  readonly handlerId: number;
  readonly method: string;
  /** Raw path without the query string. */
  readonly path: string;
  /** Peer address, or the right-most X-Forwarded-For entry with `trustProxy`. */
  readonly ip: string;
  /** Whether the client used TLS, as far as `trustProxy` allows to tell. */
  readonly secure: boolean;
  readonly paramsJson: string | undefined;
  readonly queryJson: string | undefined;
  readonly headersJson: string;
  readonly body: Buffer | undefined;
}

export interface BridgeHandlers {
  onRequest(raw: RawRequest): void;
  onSocketOpen(socketId: number, raw: RawRequest): void;
  onSocketMessage(socketId: number, data: string | Buffer): void;
  onSocketClose(socketId: number, code: number, reason: string): void;
}

// ---------------------------------------------------------------------------
// Decoding. The layout is defined in src/exchange.rs.
// ---------------------------------------------------------------------------

const MAX_RECORDS = 64;
const RECORD_WORDS = 10;

const KIND_REQUEST = 0;
const KIND_STREAM_DRAINED = 1;
const KIND_STREAM_CLOSED = 2;
const KIND_SOCKET_OPEN = 3;
const KIND_SOCKET_MESSAGE = 4;
const KIND_SOCKET_CLOSE = 5;
/** A request whose client left before JavaScript got to it. */
const KIND_SKIPPED = 6;
const FLAG_SECURE = 1 << 8;
const FLAG_BODY = 1 << 9;
const FLAG_BINARY = 1 << 10;
const METHOD_SHIFT = 16;
const METHODS = ['', 'GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

/** Batches handled before other events get their turn. */
const MAX_BATCHES = 8;

/** A request whose rarely used parts stay slices of the batch text until they are asked for. */
class BatchedRequest implements RawRequest {
  readonly id: number;
  readonly handlerId: number;
  readonly method: string;
  readonly path: string;
  readonly secure: boolean;
  readonly body: Buffer | undefined;
  readonly #text: string;
  readonly #ip: number;
  readonly #params: number;
  readonly #query: number;
  readonly #headers: number;
  readonly #end: number;

  constructor(text: string, start: number, meta: Uint32Array, at: number, body: Buffer | undefined) {
    const flags = meta[at]!;
    const method = METHODS[flags >>> METHOD_SHIFT]!;
    const path = start + meta[at + 4]!;
    this.id = recordId(meta, at);
    this.handlerId = meta[at + 1]!;
    this.method = method === '' ? text.slice(start, path) : method;
    this.#text = text;
    this.#ip = path + meta[at + 5]!;
    this.#params = this.#ip + meta[at + 6]!;
    this.#query = this.#params + meta[at + 7]!;
    this.#headers = this.#query + meta[at + 8]!;
    this.#end = this.#headers + meta[at + 9]!;
    this.path = text.slice(path, this.#ip);
    this.secure = (flags & FLAG_SECURE) !== 0;
    this.body = body;
  }

  get ip(): string {
    return this.#text.slice(this.#ip, this.#params);
  }

  get paramsJson(): string | undefined {
    return this.#params === this.#query ? undefined : this.#text.slice(this.#params, this.#query);
  }

  get queryJson(): string | undefined {
    return this.#query === this.#headers ? undefined : this.#text.slice(this.#query, this.#headers);
  }

  get headersJson(): string {
    return this.#text.slice(this.#headers, this.#end);
  }
}

function recordId(meta: Uint32Array, at: number): number {
  return meta[at + 2]! + meta[at + 3]! * 0x1_0000_0000;
}

function joinHeaders(headers: string[]): string {
  if (headers.length === 2) return `${headers[0]}\0${headers[1]}`;
  return headers.join('\0');
}

function pemText(name: string, value: string | Uint8Array): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString();
  throw new TypeError(`tls.${name} must be a string or a Buffer with PEM data`);
}

interface PausedWriter {
  promise: Promise<boolean>;
  resolve: (open: boolean) => void;
}

export class Bridge {
  readonly #server: NativeServer;
  readonly #meta = new Uint32Array(1 + MAX_RECORDS * RECORD_WORDS);
  readonly #metaBytes = Buffer.from(this.#meta.buffer);
  readonly #pausedWriters = new Map<number, PausedWriter>();
  #handlers: BridgeHandlers | undefined;
  #closing: Promise<void> | undefined;
  /** Requests handed out and answers given, to tell whether some answers are still to come. */
  #received = 0;
  #answered = 0;
  /** Batches since the last pause. */
  #batches = 0;

  /** Called when a client leaves while its response is being streamed. */
  onStreamClosed: ((id: number) => void) | undefined;

  constructor(options: BridgeOptions = {}) {
    const { tls, trailingSlash = 'strict', ...rest } = options;
    if (trailingSlash !== 'strict' && trailingSlash !== 'ignore') {
      throw new TypeError(`trailingSlash must be 'strict' or 'ignore', got ${String(trailingSlash)}`);
    }
    this.#server = new NativeServer({
      ...rest,
      ignoreTrailingSlash: trailingSlash === 'ignore',
      ...(tls && { tlsCert: pemText('cert', tls.cert), tlsKey: pemText('key', tls.key) }),
    });
  }

  addRoute(method: string, path: string, handlerId: number): void {
    this.#server.addRoute(method, path, handlerId);
  }

  /** Requests that would be answered with the native 404 go to this handler instead. */
  setFallback(handlerId: number): void {
    this.#server.setFallback(handlerId);
  }

  useCors(options?: CorsOptions): void {
    this.#server.useCors(options);
  }

  serveStatic(prefix: string, dir: string): void {
    this.#server.serveStatic(prefix, dir);
  }

  rateLimit(options: RateLimitOptions): void {
    this.#server.rateLimit(options);
  }

  /** Compresses complete responses of handlers; streams and static files are sent as they are. */
  useCompression(options?: CompressionOptions): void {
    this.#server.useCompression(options);
  }

  /** Adds the headers to every response that does not carry them yet. */
  useSecurityHeaders(options?: SecurityHeadersOptions): void {
    this.#server.useSecurityHeaders(options);
  }

  addWebSocket(path: string, handlerId: number, options: WebSocketOptions = {}): void {
    this.#server.addWebSocket(path, handlerId, options);
  }

  /** Resolves with the bound port. */
  listen(port: number, host: string, handlers: BridgeHandlers): Promise<number> {
    const listening = this.#server.listen(port, host, this.#drain);
    this.#handlers = handlers;
    return listening;
  }

  /**
   * Answers a request. `headers` is a flat list of names and values. Returns false when the client
   * is gone or the handler timed out; throws on an invalid status or header, in which case the
   * request is still waiting for an answer.
   */
  respond(id: number, status: number, headers: string[], body?: string | Buffer): boolean {
    const sent = this.#server.respond(id, status, headers.length, joinHeaders(headers), body);
    this.#answered++;
    return sent;
  }

  /**
   * Like {@link respond}, but the body follows through {@link writeStream}. A Content-Length header
   * declares its size: a body of any other size then fails the response.
   */
  startStream(id: number, status: number, headers: string[]): boolean {
    const started = this.#server.startStream(id, status, headers.length, joinHeaders(headers));
    this.#answered++;
    return started;
  }

  /**
   * Returns true when more data can be written at once. Otherwise the promise resolves with true
   * when the client has caught up, or with false when it is gone.
   */
  writeStream(id: number, chunk: string | Buffer): true | Promise<boolean> {
    const outcome = this.#server.writeStream(id, chunk);
    if (outcome === 1) return true;
    if (outcome === 0) return Promise.resolve(false);
    let writer = this.#pausedWriters.get(id);
    if (writer === undefined) {
      let resolve!: (open: boolean) => void;
      const promise = new Promise<boolean>((r) => (resolve = r));
      writer = { promise, resolve };
      this.#pausedWriters.set(id, writer);
    }
    return writer.promise;
  }

  /** Completes the stream; `abort` cuts the connection so that the client notices the failure. */
  endStream(id: number, abort = false): void {
    this.#server.endStream(id, abort);
    this.#resumeWriter(id, !abort);
  }

  /** Returns false when the socket is closed or was closed because the client reads too slowly. */
  socketSend(socketId: number, data: string | Buffer): boolean {
    return this.#server.socketSend(socketId, data);
  }

  /** Closes the socket once its queued messages are sent. Throws on an invalid code or reason. */
  socketClose(socketId: number, code = 1000, reason = ''): void {
    this.#server.socketClose(socketId, code, reason);
  }

  /**
   * Stops accepting, waits up to `graceMs` for requests in progress, then drops the rest. Repeated
   * calls return the first call's promise.
   */
  close(graceMs: number): Promise<void> {
    return (this.#closing ??= this.#server.close(graceMs).then(() => this.#server.release()));
  }

  #resumeWriter(id: number, open: boolean): void {
    const writer = this.#pausedWriters.get(id);
    if (writer === undefined) return;
    this.#pausedWriters.delete(id);
    writer.resolve(open);
  }

  /** Called by Rust when batches are waiting. Rust does not call again until it saw null. */
  readonly #drain = (): void => {
    // Counted across calls: Node runs many of them in a row without looking at other events.
    while (this.#batches < MAX_BATCHES) {
      this.#batches++;
      let text: string | null;
      try {
        text = this.#server.take(this.#metaBytes);
      } catch (err) {
        // Rust has already refused the requests of this batch. The next one may well be fine.
        process.emitWarning(`A batch of requests could not be read: ${String(err)}`);
        continue;
      }
      if (text === null) {
        // Async handlers often answer from a microtask. Their answers are announced together.
        if (this.#received === this.#answered) this.#server.endDrain();
        else queueMicrotask(this.#afterMicrotasks);
        return;
      }
      this.#deliver(text);
    }
    this.#server.pauseDrain();
    setImmediate(this.#resume);
  };

  readonly #resume = (): void => {
    this.#batches = 0;
    this.#drain();
  };

  // Ticks queued by a microtask run once there are no microtasks left.
  readonly #afterMicrotasks = (): void => process.nextTick(this.#endDrain);
  readonly #endDrain = (): void => this.#server.endDrain();

  #deliver(text: string): void {
    const meta = this.#meta;
    const end = 1 + meta[0]! * RECORD_WORDS;
    let next = 0;
    for (let at = 1; at < end; at += RECORD_WORDS) {
      const start = next;
      // Settled first: whatever happens to this record, the next one is read from its own place.
      for (let i = 4; i < RECORD_WORDS; i++) next += meta[at + i]!;
      const kind = meta[at]! & 0xff;
      try {
        if (kind === KIND_REQUEST) {
          const request = this.#decodeRequest(text, start, at);
          if (request !== undefined) this.#handlers!.onRequest(request);
        } else if (kind !== KIND_SKIPPED) {
          this.#deliverEvent(kind, text, start, at);
        }
      } catch (err) {
        // The other records must still be handled, so this surfaces as an uncaught exception later.
        process.nextTick(() => {
          throw err;
        });
      }
    }
  }

  /** Answers the request itself when its body cannot be read, which happens when memory runs out. */
  #decodeRequest(text: string, start: number, at: number): RawRequest | undefined {
    const meta = this.#meta;
    this.#received++;
    try {
      const body = (meta[at]! & FLAG_BODY) === 0 ? undefined : this.#server.takeBody();
      return new BatchedRequest(text, start, meta, at, body);
    } catch (err) {
      process.emitWarning(`A request could not be read: ${String(err)}`);
      this.respond(recordId(meta, at), 500, ['content-type', 'application/json'], '{"error":"Internal Server Error"}');
      return undefined;
    }
  }

  #deliverEvent(kind: number, text: string, start: number, at: number): void {
    const meta = this.#meta;
    const id = recordId(meta, at);
    const handlers = this.#handlers!;
    switch (kind) {
      case KIND_SOCKET_MESSAGE: {
        const data = this.#decodeMessage(id, text, start, at);
        if (data !== undefined) handlers.onSocketMessage(id, data);
        break;
      }
      case KIND_SOCKET_OPEN:
        handlers.onSocketOpen(id, new BatchedRequest(text, start, meta, at, undefined));
        break;
      case KIND_SOCKET_CLOSE:
        handlers.onSocketClose(id, meta[at + 1]!, text.slice(start, start + meta[at + 4]!));
        break;
      case KIND_STREAM_DRAINED:
        this.#resumeWriter(id, true);
        break;
      case KIND_STREAM_CLOSED:
        this.#resumeWriter(id, false);
        this.onStreamClosed?.(id);
        break;
    }
  }

  #decodeMessage(id: number, text: string, start: number, at: number): string | Buffer | undefined {
    const flags = this.#meta[at]!;
    if ((flags & FLAG_BODY) === 0) return text.slice(start, start + this.#meta[at + 4]!);
    try {
      return (flags & FLAG_BINARY) === 0 ? this.#server.takeText() : this.#server.takeBody();
    } catch (err) {
      process.emitWarning(`A WebSocket message could not be read: ${String(err)}`);
      // Going on without it would leave the application with a gap it does not know about.
      this.socketClose(id, 1011, 'Internal error');
      return undefined;
    }
  }
}
