import { STATUS_CODES } from 'node:http';
import { parse as parseUrlEncoded } from 'node:querystring';
import {
  NativeServer,
  type CorsOptions as NativeCorsOptions,
  type NativeRequest,
  type RateLimitOptions,
  type ServerOptions,
} from '../index.js';

export type { RateLimitOptions, ServerOptions };

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

type SegmentParam<S extends string> = S extends `:${infer Name}` | `*${infer Name}` ? Name : never;

type ParamNames<Path extends string> = Path extends `${infer Head}/${infer Tail}`
  ? SegmentParam<Head> | ParamNames<Tail>
  : SegmentParam<Path>;

/** Parameter object for a route literal: `'/users/:id'` gives `{ id: string }`. */
export type RouteParams<Path extends string> = string extends Path
  ? Record<string, string>
  : { [Name in ParamNames<Path>]: string };

export type Query = Record<string, string | string[] | undefined>;
export type RequestHeaders = Record<string, string | undefined>;
export type HeaderValue = string | number | readonly string[];

/**
 * Route handler. A returned (or resolved) value other than `undefined` is sent with
 * `res.send(value)` when the handler has not already responded.
 */
export type Handler<Params = Record<string, string>> = (
  req: GuitarRequest<Params>,
  res: GuitarResponse,
) => unknown;

/**
 * Error handler. It receives a clean response whose status is already set to the error's 4xx
 * status or 500. If it finishes without responding, the default JSON error is sent.
 */
export type ErrorHandler = (err: unknown, req: GuitarRequest, res: GuitarResponse) => unknown;

export interface CorsOptions extends Omit<NativeCorsOptions, 'origin'> {
  /** Allowed origin or origins. Default `*`; an explicit list is required with `credentials`. */
  origin?: string | string[];
}

export interface AppOptions extends ServerOptions {
  /** Close gracefully and exit on SIGINT/SIGTERM. Default `true`. */
  handleSignals?: boolean;
  /** Default time allowed for in-flight requests to finish on close. Default 10000. */
  shutdownGraceMs?: number;
}

export interface ListenAddress {
  port: number;
  host: string;
}

export type ListenCallback = (address: ListenAddress) => void;

/** Error whose message is sent to the client when `status` is 4xx. */
export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string = STATUS_CODES[status] ?? 'Error', options?: ErrorOptions) {
    super(message, options);
    this.name = 'HttpError';
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/**
 * Parses a flat JSON object from the native side. The prototype is removed so that names such as
 * `constructor` are only visible when the client really sent them.
 */
function parseMap(json: string | undefined): object {
  return json === undefined ? Object.create(null) : Object.setPrototypeOf(JSON.parse(json), null);
}

export class GuitarRequest<Params = Record<string, string>, Body = any> {
  readonly method: string;
  /** Raw request path, without the query string. */
  readonly path: string;
  readonly #native: NativeRequest;
  #params: Params | undefined;
  #query: Query | undefined;
  #headers: RequestHeaders | undefined;
  #body: Body | undefined;
  #bodyParsed = false;

  /** @internal */
  constructor(native: NativeRequest) {
    this.method = native.method;
    this.path = native.path;
    this.#native = native;
  }

  /** Percent-decoded route parameters. */
  get params(): Params {
    return (this.#params ??= parseMap(this.#native.paramsJson) as Params);
  }

  /** Decoded query string; repeated keys become arrays. */
  get query(): Query {
    return (this.#query ??= parseMap(this.#native.queryJson) as Query);
  }

  /** Request headers with lowercase names. */
  get headers(): RequestHeaders {
    return (this.#headers ??= parseMap(this.#native.headersJson) as RequestHeaders);
  }

  /** Unparsed body bytes, or `undefined` when the body is empty. */
  get rawBody(): Buffer | undefined {
    return this.#native.body;
  }

  /**
   * Body parsed according to Content-Type: JSON, URL-encoded form, text, or otherwise a Buffer.
   * `undefined` when empty. Reading malformed JSON throws a 400 `HttpError`.
   */
  get body(): Body {
    if (!this.#bodyParsed) {
      this.#body = this.#parseBody() as Body;
      this.#bodyParsed = true;
    }
    return this.#body as Body;
  }

  #parseBody(): unknown {
    const raw = this.#native.body;
    if (raw === undefined || raw.length === 0) return undefined;
    const type = (this.headers['content-type'] ?? '').split(';', 1)[0]!.trim().toLowerCase();
    if (type === 'application/json' || type.endsWith('+json')) {
      try {
        return JSON.parse(raw.toString('utf8'));
      } catch (cause) {
        throw new HttpError(400, 'Malformed JSON body', { cause });
      }
    }
    if (type === 'application/x-www-form-urlencoded') {
      // The body size limit already bounds the number of keys, so none are dropped here.
      return parseUrlEncoded(raw.toString('utf8'), '&', '=', { maxKeys: 0 });
    }
    return type.startsWith('text/') ? raw.toString('utf8') : raw;
  }
}

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT_TYPE = 'text/plain; charset=utf-8';

const TYPE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['json', JSON_TYPE],
  ['text', TEXT_TYPE],
  ['txt', TEXT_TYPE],
  ['html', 'text/html; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['xml', 'application/xml; charset=utf-8'],
  ['svg', 'image/svg+xml'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['pdf', 'application/pdf'],
  ['bin', 'application/octet-stream'],
]);

export class GuitarResponse {
  readonly #app: GuitarApp;
  readonly #server: NativeServer;
  readonly #id: number;
  readonly #req: GuitarRequest;
  #status = 200;
  #headers: string[] = [];
  #hasType = false;
  #sent = false;
  #failing = false;

  /** @internal */
  constructor(app: GuitarApp, server: NativeServer, id: number, req: GuitarRequest) {
    this.#app = app;
    this.#server = server;
    this.#id = id;
    this.#req = req;
  }

  /** `true` once a response has been handed to the server. */
  get headersSent(): boolean {
    return this.#sent;
  }

  get statusCode(): number {
    return this.#status;
  }

  status(code: number): this {
    if (!Number.isInteger(code) || code < 200 || code > 999) {
      throw new RangeError(`Invalid response status: ${code}`);
    }
    this.#status = code;
    return this;
  }

  /**
   * Sets a header, replacing an earlier value. `Set-Cookie` is added instead of replaced.
   * An array sends the header once per element.
   */
  header(name: string, value: HeaderValue): this {
    const lower = name.toLowerCase();
    if (value === undefined || value === null) {
      throw new TypeError(`Header "${name}" has no value`);
    }
    if (lower !== 'set-cookie') this.#remove(lower);
    if (lower === 'content-type') this.#hasType = true;
    if (typeof value === 'object') {
      for (const item of value) this.#headers.push(lower, String(item));
    } else {
      this.#headers.push(lower, String(value));
    }
    return this;
  }

  /** Alias of {@link header}. */
  set(name: string, value: HeaderValue): this {
    return this.header(name, value);
  }

  /** Sets Content-Type from a MIME type or a short name such as `html` or `json`. */
  type(type: string): this {
    const value = type.includes('/') ? type : TYPE_ALIASES.get(type.toLowerCase());
    if (value === undefined) throw new TypeError(`Unknown content type: ${type}`);
    return this.header('content-type', value);
  }

  json(value: unknown): void {
    this.#finish(JSON_TYPE, JSON.stringify(value));
  }

  /** Sends a string as text, binary data as is, and anything else as JSON. */
  send(value?: unknown): void {
    if (typeof value === 'string') {
      this.#finish(TEXT_TYPE, value);
    } else if (value instanceof Uint8Array) {
      this.#finish('application/octet-stream', toBuffer(value));
    } else {
      this.json(value);
    }
  }

  /** Redirects to `url`, with status 302 unless another 3xx status is given. */
  redirect(url: string, status = 302): void {
    if (!Number.isInteger(status) || status < 300 || status > 399) {
      throw new RangeError(`Invalid redirect status: ${status}`);
    }
    // Existing percent escapes are kept; anything not allowed in a header is escaped.
    this.header('location', url.replace(/[^\x21-\x7e]+/g, encodeURI));
    this.#status = status;
    this.#finish(undefined, undefined);
  }

  /** Finishes the response without choosing a Content-Type. */
  end(body?: string | Uint8Array): void {
    this.#finish(undefined, body instanceof Uint8Array ? toBuffer(body) : body);
  }

  #remove(lower: string): void {
    const headers = this.#headers;
    for (let i = headers.length - 2; i >= 0; i -= 2) {
      if (headers[i] === lower) headers.splice(i, 2);
    }
  }

  #finish(defaultType: string | undefined, body: string | Buffer | undefined): void {
    if (this.#sent) throw new Error('Response already sent');
    const status = this.#status;
    if (status === 204 || status === 205 || status === 304) {
      body = undefined;
    } else if (body !== undefined && defaultType !== undefined && !this.#hasType) {
      this.#headers.push('content-type', defaultType);
    }
    this.#sent = true;
    try {
      // `false` means the client left or the request timed out: nothing remains to be done.
      this.#server.respond(this.#id, status, this.#headers, body);
    } catch (err) {
      // Rejected status or header. The request is still pending, and the caller may be a timer
      // or another place where a throw would end the process, so answer through the error path.
      this.#sent = false;
      this.#app._fail(err, this.#req, this);
    }
  }

  /** @internal True once the error path has taken over this response. */
  get _failing(): boolean {
    return this.#failing;
  }

  /** @internal Clears what the handler prepared, so the error response starts clean. */
  _beginError(status: number): void {
    this.#failing = true;
    this.#status = status;
    this.#headers = [];
    this.#hasType = false;
  }

  /** @internal Sends the default JSON error unless a response was sent. Never throws. */
  _sendError(status: number, message: string): void {
    if (this.#sent) return;
    this.#sent = true;
    try {
      this.#server.respond(this.#id, status, ['content-type', JSON_TYPE], JSON.stringify({ error: message }));
    } catch (err) {
      console.error('[guitar-framework] could not send the error response:', err);
    }
  }
}

function toBuffer(data: Uint8Array): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

/** Listening apps that asked for signal handling. They share one listener per signal. */
const signalApps = new Set<GuitarApp>();
let shuttingDown = false;

function onSignal(): void {
  if (shuttingDown) process.exit(1);
  shuttingDown = true;
  Promise.all(Array.from(signalApps, (app) => app.close())).then(
    () => process.exit(0),
    (err) => {
      console.error('[guitar-framework] shutdown failed:', err);
      process.exit(1);
    },
  );
}

function watchSignals(app: GuitarApp): void {
  if (signalApps.size === 0) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }
  signalApps.add(app);
}

function unwatchSignals(app: GuitarApp): void {
  // During a signal shutdown the listeners stay, so that a second signal can force the exit.
  if (signalApps.delete(app) && signalApps.size === 0 && !shuttingDown) {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

function checkInteger(name: string, value: number, min: number, max = 0xffff_ffff): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}, got ${value}`);
  }
  return value;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/** The error's own `status` when it is 4xx, otherwise 500. */
function errorStatus(err: unknown): number {
  const status = typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500 ? status : 500;
}

function publicMessage(err: unknown, status: number): string {
  if (status < 500) {
    const { message } = err as { message?: unknown };
    if (typeof message === 'string' && message !== '') return message;
  }
  return STATUS_CODES[status] ?? 'Error';
}

export class GuitarApp {
  readonly #server: NativeServer;
  readonly #handlers: Handler<any>[] = [];
  readonly #handleSignals: boolean;
  readonly #graceMs: number;
  #onError: ErrorHandler | undefined;
  #listening: Promise<number> | undefined;
  #closing: Promise<void> | undefined;

  constructor(options: AppOptions = {}) {
    const { handleSignals = true, shutdownGraceMs = 10_000, ...serverOptions } = options;
    if (serverOptions.bodyLimit !== undefined) checkInteger('bodyLimit', serverOptions.bodyLimit, 0);
    if (serverOptions.handlerTimeoutMs !== undefined) {
      checkInteger('handlerTimeoutMs', serverOptions.handlerTimeoutMs, 0);
    }
    this.#handleSignals = handleSignals;
    this.#graceMs = checkInteger('shutdownGraceMs', shutdownGraceMs, 0);
    this.#server = new NativeServer(serverOptions);
  }

  get<Path extends string>(path: Path, handler: Handler<RouteParams<Path>>): this {
    return this.#route('GET', path, handler);
  }

  post<Path extends string>(path: Path, handler: Handler<RouteParams<Path>>): this {
    return this.#route('POST', path, handler);
  }

  put<Path extends string>(path: Path, handler: Handler<RouteParams<Path>>): this {
    return this.#route('PUT', path, handler);
  }

  patch<Path extends string>(path: Path, handler: Handler<RouteParams<Path>>): this {
    return this.#route('PATCH', path, handler);
  }

  delete<Path extends string>(path: Path, handler: Handler<RouteParams<Path>>): this {
    return this.#route('DELETE', path, handler);
  }

  /** Enables CORS, answered in Rust. */
  useCors(options: CorsOptions = {}): this {
    const { origin, ...rest } = options;
    this.#server.useCors({ ...rest, origin: typeof origin === 'string' ? [origin] : origin });
    return this;
  }

  /** Serves the files of `dir` under `prefix`, entirely in Rust. Routes take precedence. */
  serveStatic(prefix: string, dir: string): this {
    this.#server.serveStatic(prefix, dir);
    return this;
  }

  /** Limits each client to `max` requests per `windowMs`, enforced in Rust. */
  rateLimit(options: RateLimitOptions): this {
    checkInteger('max', options.max, 1);
    checkInteger('windowMs', options.windowMs, 1);
    this.#server.rateLimit(options);
    return this;
  }

  /** Replaces the default handling of errors thrown by route handlers. */
  onError(handler: ErrorHandler): this {
    if (typeof handler !== 'function') throw new TypeError('Error handler must be a function');
    this.#onError = handler;
    return this;
  }

  /** Starts the server. Port 0 picks a free port, which the result reports. */
  listen(port: number, callback?: ListenCallback): Promise<ListenAddress>;
  listen(port: number, host?: string, callback?: ListenCallback): Promise<ListenAddress>;
  async listen(
    port: number,
    hostOrCallback?: string | ListenCallback,
    callback?: ListenCallback,
  ): Promise<ListenAddress> {
    const host = typeof hostOrCallback === 'string' ? hostOrCallback : '0.0.0.0';
    const onListening = typeof hostOrCallback === 'function' ? hostOrCallback : callback;
    checkInteger('port', port, 0, 65_535);
    if (this.#closing) throw new Error('The app has been closed');
    if (this.#listening) throw new Error('The app is already listening');

    this.#listening = this.#server.listen(port, host, this.#dispatch);
    let actualPort: number;
    try {
      actualPort = await this.#listening;
    } catch (err) {
      this.#listening = undefined;
      throw err;
    }
    if (this.#handleSignals && !this.#closing) watchSignals(this);
    const address = { port: actualPort, host };
    onListening?.(address);
    return address;
  }

  /**
   * Stops accepting connections and waits up to `graceMs` for in-flight requests. Repeated calls
   * return the first call's promise.
   */
  close(graceMs: number = this.#graceMs): Promise<void> {
    return (this.#closing ??= this.#close(graceMs));
  }

  async #close(graceMs: number): Promise<void> {
    // An out-of-range grace period must not prevent the shutdown itself.
    const grace = Number.isNaN(graceMs) ? this.#graceMs : Math.min(Math.max(Math.trunc(graceMs), 0), 0xffff_ffff);
    try {
      // A failed listen() is reported to its own caller.
      await this.#listening?.catch(() => undefined);
      await this.#server.close(grace);
    } finally {
      unwatchSignals(this);
    }
  }

  #route(method: string, path: string, handler: Handler<any>): this {
    if (typeof handler !== 'function') {
      throw new TypeError(`Handler for ${method} ${path} must be a function`);
    }
    this.#server.addRoute(method, path, this.#handlers.length);
    this.#handlers.push(handler);
    return this;
  }

  /** Called by Rust once per matched request. Must never throw. */
  readonly #dispatch = (native: NativeRequest): void => {
    const req = new GuitarRequest(native);
    const res = new GuitarResponse(this, this.#server, native.id, req);
    try {
      const result = this.#handlers[native.handlerId]!(req, res);
      if (result === undefined) return;
      if (isThenable(result)) {
        void this.#settle(result, req, res);
      } else if (result !== res && !res.headersSent && !res._failing) {
        res.send(result);
      }
    } catch (err) {
      this._fail(err, req, res);
    }
  };

  async #settle(pending: PromiseLike<unknown>, req: GuitarRequest, res: GuitarResponse): Promise<void> {
    try {
      const value = await pending;
      if (res.headersSent || res._failing) return;
      if (value === undefined || value === res) {
        throw new Error(`Async handler for ${req.method} ${req.path} finished without sending a response`);
      }
      res.send(value);
    } catch (err) {
      this._fail(err, req, res);
    }
  }

  /** @internal Answers a request whose handling failed. Never throws. */
  _fail(err: unknown, req: GuitarRequest, res: GuitarResponse): void {
    let status = 500;
    let message = 'Internal Server Error';
    try {
      if (res.headersSent) {
        console.error(`[guitar-framework] error after the response to ${req.method} ${req.path} was sent:`, err);
        return;
      }
      status = errorStatus(err);
      message = publicMessage(err, status);
      const nested = res._failing;
      res._beginError(status);
      if (this.#onError && !nested) {
        const result = this.#onError(err, req, res);
        if (isThenable(result)) {
          void this.#settleError(result, res, status, message);
          return;
        }
        if (result !== undefined && result !== res && !res.headersSent) res.send(result);
      } else if (status === 500) {
        console.error(`[guitar-framework] ${req.method} ${req.path} failed:`, err);
      }
    } catch (failure) {
      console.error('[guitar-framework] error handler failed:', failure, '\nwhile handling:', err);
    }
    res._sendError(status, message);
  }

  async #settleError(
    pending: PromiseLike<unknown>,
    res: GuitarResponse,
    status: number,
    message: string,
  ): Promise<void> {
    try {
      const value = await pending;
      if (value !== undefined && value !== res && !res.headersSent) res.send(value);
    } catch (failure) {
      console.error('[guitar-framework] error handler failed:', failure);
    }
    res._sendError(status, message);
  }
}

export function createApp(options?: AppOptions): GuitarApp {
  return new GuitarApp(options);
}

export default createApp;
