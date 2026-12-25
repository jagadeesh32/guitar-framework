import { serializeCookie, signCookie, type CookieOptions } from './cookies.js';
import { logError } from './errors.js';
import { contentDisposition, openFile, parseRange, type OpenFile, type SendFileOptions } from './files.js';
import { noop, toBuffer, type AppContext } from './internal.js';
import type { GuitarRequest } from './request.js';
import { SseStream, type SseOptions } from './sse.js';
import { openSource, toChunk, type ChunkReader, type StreamChunk, type StreamSource } from './stream.js';
import type { HeaderValue, ResponseDecorations } from './types.js';

const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT_TYPE = 'text/plain; charset=utf-8';
const HTML_TYPE = 'text/html; charset=utf-8';
const BINARY_TYPE = 'application/octet-stream';

const TYPE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['json', JSON_TYPE],
  ['text', TEXT_TYPE],
  ['txt', TEXT_TYPE],
  ['html', HTML_TYPE],
  ['css', 'text/css; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['xml', 'application/xml; charset=utf-8'],
  ['svg', 'image/svg+xml'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['pdf', 'application/pdf'],
  ['bin', BINARY_TYPE],
]);

/** Files up to this size are sent whole, with a Content-Length; larger ones are streamed. */
const WHOLE_FILE_LIMIT = 256 * 1024;
/** A stream that has produced nothing after this time is started anyway, to notice disconnects. */
const STREAM_START_MS = 250;

interface StreamState {
  /** The client left, or the stream never started. */
  gone: boolean;
  /** The server finished it. */
  ended: boolean;
  /** Fed by `stream()` or `sse()`, so `write()` and `end()` must keep out. */
  owned: boolean;
  onClose: (() => void)[];
  /** Ends an open-ended stream when the app shuts down. */
  shutdown?: () => void;
}

/** Rarely used parts of a response, created on first use. */
interface ResponseExtra {
  start?: number;
  finished?: boolean;
  onFinish?: (() => void)[];
  check?: (value: unknown) => unknown;
  /** Flat list of headers that survive an error. */
  kept?: string[];
  errorHeaders?: string[];
  stream?: StreamState;
}

export interface GuitarResponse extends ResponseDecorations {}

export class GuitarResponse {
  readonly #app: AppContext;
  readonly #req: GuitarRequest;
  readonly #id: number;
  #status = 200;
  #headers: string[] = [];
  #hasType = false;
  #sent = false;
  #failing = false;
  #extra: ResponseExtra | undefined;

  /** @internal */
  constructor(app: AppContext, req: GuitarRequest, id: number) {
    this.#app = app;
    this.#req = req;
    this.#id = id;
  }

  /** `true` once a response has been handed to the server, or its stream was started. */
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

  // -------------------------------------------------------------------------
  // Headers
  // -------------------------------------------------------------------------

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

  /** The value set for a header; an array when it was set more than once. */
  get(name: string): string | string[] | undefined {
    const lower = name.toLowerCase();
    const values = this.#headers.filter((_, i, all) => i % 2 === 1 && all[i - 1] === lower);
    return values.length > 1 ? values : values[0];
  }

  removeHeader(name: string): this {
    const lower = name.toLowerCase();
    this.#remove(lower);
    if (lower === 'content-type') this.#hasType = false;
    return this;
  }

  /** Adds names to the Vary header. */
  vary(...fields: string[]): this {
    const current = this.get('vary') ?? [];
    const names = new Map<string, string>();
    for (const field of [current, fields].flat(2).flatMap((text) => text.split(','))) {
      const name = field.trim();
      if (name !== '' && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    if (names.size === 0) return this;
    return this.header('vary', names.has('*') ? '*' : [...names.values()].join(', '));
  }

  /** Sets Content-Type from a MIME type or a short name such as `html` or `json`. */
  type(type: string): this {
    const value = type.includes('/') ? type : TYPE_ALIASES.get(type.toLowerCase());
    if (value === undefined) throw new TypeError(`Unknown content type: ${type}`);
    return this.header('content-type', value);
  }

  /** Marks the response as a download, optionally with a file name. */
  attachment(filename?: string): this {
    return this.header('content-disposition', contentDisposition(filename));
  }

  /**
   * Sets a cookie. By default it is HttpOnly and SameSite=Lax, valid for the whole site, and
   * Secure when the request was.
   */
  cookie(name: string, value: string, options: CookieOptions = {}): this {
    if (typeof value !== 'string') throw new TypeError(`The value of cookie "${name}" must be a string`);
    const text = options.signed ? signCookie(name, value, this.#app.secrets) : value;
    return this.header('set-cookie', serializeCookie(name, text, options, this.#req.secure));
  }

  /** Deletes a cookie. `path` and `domain` must be the ones it was set with. */
  clearCookie(name: string, options: CookieOptions = {}): this {
    return this.cookie(name, '', { ...options, signed: false, maxAge: 0, expires: new Date(0) });
  }

  // -------------------------------------------------------------------------
  // Complete responses
  // -------------------------------------------------------------------------

  json(value: unknown): void {
    this.#sendValue(value, false);
  }

  /** Sends a string as text, binary data as is, and anything else as JSON. */
  send(value?: unknown): void {
    if (value instanceof Uint8Array) {
      this.#finish(BINARY_TYPE, toBuffer(value));
      return;
    }
    this.#sendValue(value, true);
  }

  #sendValue(value: unknown, plainText: boolean): void {
    if (this.#sent) throw new Error('Response already sent');
    let text: string | undefined;
    let type = JSON_TYPE;
    try {
      if (this.#extra !== undefined) value = this.#checked(value);
      if (plainText && typeof value === 'string') {
        type = TEXT_TYPE;
        text = value;
      } else {
        text = this.#app.stringify(value);
      }
    } catch (err) {
      // As in #finish(): a throw could end the process when the caller is a timer.
      void this.#app.fail(err, this.#req, this, true);
      return;
    }
    this.#finish(type, text);
  }

  /** Sends a string as HTML. It is not escaped. */
  html(markup: string): void {
    this.#finish(HTML_TYPE, String(markup));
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

  /** Finishes the response, or the stream begun with `write()`, without choosing a Content-Type. */
  end(body?: string | Uint8Array): void {
    const stream = this.#extra?.stream;
    if (this.#answeredByError(stream)) return;
    if (stream === undefined) {
      this.#finish(undefined, body instanceof Uint8Array ? toBuffer(body) : body);
      return;
    }
    if (stream.owned || (stream.ended && !stream.gone)) throw new Error('Response already sent');
    if (body !== undefined && body.length > 0 && !stream.gone) this.#app.bridge.writeStream(this.#id, toChunk(body));
    this.#endStream(false);
  }

  // -------------------------------------------------------------------------
  // Streams
  // -------------------------------------------------------------------------

  /**
   * Sends a piece of the body; the first call sends the headers. Finish with `end()`. Returns
   * `true` when more can be written at once, otherwise a promise for when the client caught up. It
   * resolves with `false` when the client is gone.
   */
  write(chunk: StreamChunk): true | Promise<boolean> {
    const data = toChunk(chunk);
    let stream = this.#extra?.stream;
    if (this.#answeredByError(stream)) return Promise.resolve(false);
    if (stream === undefined) {
      if (this.#sent) throw new Error('Response already sent');
      stream = this.#beginStream(undefined, false);
    } else if (stream.owned || (stream.ended && !stream.gone)) {
      throw new Error('Response already sent');
    }
    return this.#write(stream, data);
  }

  /**
   * Streams a Readable, a ReadableStream or an async iterable of strings and binary data. The
   * source is released when the client leaves. The promise resolves when the stream is over and
   * never rejects: errors are handled like those of the route handler.
   */
  stream(source: StreamSource): Promise<void> {
    if (this.#sent) throw new Error('Response already sent');
    const reader = openSource(source);
    this.#sent = true;
    return this.#pump(reader);
  }

  /** Starts a stream of server-sent events. */
  sse(options: SseOptions = {}): SseStream {
    if (this.#sent) throw new Error('Response already sent');
    this.header('content-type', 'text/event-stream; charset=utf-8')
      .header('cache-control', 'no-cache, no-transform')
      .header('x-accel-buffering', 'no');
    const stream = this.#beginStream(undefined, true);
    const events = new SseStream(
      {
        write: (text) => this.#write(stream, text),
        end: (abort) => this.#endStream(abort),
        onClose: (callback) => void stream.onClose.push(callback),
      },
      !stream.gone,
      options,
    );
    stream.shutdown = () => events.close();
    return events;
  }

  /**
   * Whether the request failed and has been answered. A handler may still be writing from a timer
   * then, where a throw would end the process.
   */
  #answeredByError(stream: StreamState | undefined): boolean {
    return this.#failing && this.#sent && (stream === undefined || stream.ended);
  }

  /** Sends the headers. The stream is `gone` if there is nobody, or no need, to send a body to. */
  #beginStream(defaultType: string | undefined, owned: boolean): StreamState {
    const stream: StreamState = { gone: true, ended: false, owned, onClose: [] };
    const status = this.#status;
    if (this.#req.method === 'HEAD' || status === 204 || status === 205 || status === 304) {
      if (defaultType !== undefined && !this.#hasType && this.#req.method === 'HEAD') this.header('content-type', defaultType);
      this.#sent = false;
      this.#finish(undefined, undefined);
      (this.#extra ??= {}).stream = stream;
      this.#releaseRequest();
      return stream;
    }
    if (defaultType !== undefined && !this.#hasType) this.#headers.push('content-type', defaultType);
    this.#sent = true;
    try {
      stream.gone = !this._startStream(status, this.#headers);
    } catch (err) {
      this.#sent = false;
      this.#releaseRequest();
      void this.#app.fail(err, this.#req, this, true);
      return stream;
    }
    (this.#extra ??= {}).stream = stream;
    if (stream.gone) {
      this.#releaseRequest();
      this.#finished();
    } else {
      this.#app.streams.set(this.#id, this);
    }
    return stream;
  }

  /** Aborts `req.signal` for a stream nobody reads, once the handler could add its listeners. */
  #releaseRequest(): void {
    queueMicrotask(() => this.#req._clientGone());
  }

  #write(stream: StreamState, data: string | Buffer): true | Promise<boolean> {
    if (stream.gone || stream.ended) return Promise.resolve(false);
    return data.length === 0 ? true : this.#app.bridge.writeStream(this.#id, data);
  }

  #endStream(abort: boolean): void {
    const stream = this.#extra?.stream;
    if (stream === undefined || stream.gone || stream.ended) return;
    stream.ended = true;
    this.#app.streams.delete(this.#id);
    this.#app.bridge.endStream(this.#id, abort);
    this.#closed(stream);
  }

  #closed(stream: StreamState): void {
    for (const callback of stream.onClose) {
      try {
        callback();
      } catch (err) {
        logError(`stream close callback of ${this.#req.method} ${this.#req.path} failed`, err);
      }
    }
    this.#finished();
  }

  async #pump(reader: ChunkReader): Promise<void> {
    let stream: StreamState | undefined;
    try {
      let item: IteratorResult<unknown> | undefined;
      if (this.#req.method !== 'HEAD') {
        // Waiting for the first chunk lets a source that fails at once still produce an error
        // response, for example a file that does not exist.
        const first = reader.next();
        let timer: NodeJS.Timeout | undefined;
        const patience = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, STREAM_START_MS, undefined)));
        item = await Promise.race([first, patience]).finally(() => clearTimeout(timer));
        // Also catches a source of the wrong kind before the headers are sent.
        if (item !== undefined && !item.done) toChunk(item.value);
        stream = this.#beginStream(BINARY_TYPE, true);
        stream.onClose.push(() => reader.cancel());
        if (stream.gone) {
          first.catch(noop);
          reader.cancel();
          return;
        }
        item ??= await first;
      } else {
        this.#beginStream(BINARY_TYPE, true);
        reader.cancel();
        return;
      }
      while (!item.done) {
        const written = this.#write(stream, toChunk(item.value));
        if (written !== true && !(await written)) {
          reader.cancel();
          return;
        }
        item = await reader.next();
      }
      this.#endStream(false);
    } catch (err) {
      if (stream === undefined) {
        reader.cancel();
        this.#sent = false;
        await this.#app.fail(err, this.#req, this, true);
      } else if (!stream.gone && !stream.ended) {
        logError(`stream of ${this.#req.method} ${this.#req.path} failed`, err);
        // Also cancels the reader. The broken connection tells the client that data is missing.
        this.#endStream(true);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Files
  // -------------------------------------------------------------------------

  /**
   * Sends a file, with support for conditional and range requests. With `root`, the path may come
   * from the client: it cannot leave that directory, not even through a symbolic link. A missing
   * file is a 404 error. The promise never rejects: errors are handled like those of the handler.
   */
  sendFile(file: string, options: SendFileOptions = {}): Promise<void> {
    if (this.#sent) throw new Error('Response already sent');
    if (typeof file !== 'string') throw new TypeError('sendFile() needs a path');
    this.#sent = true;
    return this.#sendFile(file, options);
  }

  /** Like {@link sendFile}, for saving under `filename` instead of displaying. */
  download(file: string, filename?: string, options: SendFileOptions = {}): Promise<void> {
    this.attachment(filename ?? file);
    return this.sendFile(file, options);
  }

  async #sendFile(file: string, options: SendFileOptions): Promise<void> {
    let opened: OpenFile | undefined;
    try {
      opened = await openFile(file, options);
      const { handle, size, modified, type } = opened;
      if (!this.#hasType) this.header('content-type', type);

      let start = 0;
      let end = size - 1;
      if (this.#status === 200) {
        const etag = `W/"${size.toString(16)}-${Math.floor(modified.getTime()).toString(16)}"`;
        if (this.get('etag') === undefined) this.header('etag', etag);
        if (this.get('last-modified') === undefined) this.header('last-modified', modified.toUTCString());
        this.header('accept-ranges', 'bytes');
        if (this.#isFresh(modified)) {
          this.#status = 304;
          this.removeHeader('content-type');
          this.#sent = false;
          this.#finish(undefined, undefined);
          return;
        }
        const range = this.#rangeAllowed(modified) ? parseRange(this.#req.get('range'), size) : undefined;
        if (range === false) {
          this.#status = 416;
          this.header('content-range', `bytes */${size}`).removeHeader('content-type').removeHeader('content-disposition');
          this.#sent = false;
          this.#finish(undefined, undefined);
          return;
        }
        if (range !== undefined) {
          ({ start, end } = range);
          this.#status = 206;
          this.header('content-range', `bytes ${start}-${end}/${size}`);
        }
      }

      const length = end - start + 1;
      if (length <= WHOLE_FILE_LIMIT) {
        const data = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(data, filled, length - filled, start + filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        this.#sent = false;
        this.#finish(undefined, data.subarray(0, filled));
        return;
      }
      opened = undefined;
      // Declares the size, so that a file that shrinks meanwhile fails the response visibly.
      this.header('content-length', length);
      await this.#pump(openSource(handle.createReadStream({ start, end })));
    } catch (err) {
      this.#sent = false;
      await this.#app.fail(err, this.#req, this, true);
    } finally {
      await opened?.handle.close().catch(noop);
    }
  }

  #isFresh(modified: Date): boolean {
    const { method } = this.#req;
    if (method !== 'GET' && method !== 'HEAD') return false;
    const noneMatch = this.#req.get('if-none-match');
    if (noneMatch !== undefined) {
      const weak = (tag: string) => tag.trim().replace(/^W\//, '');
      const current = weak(String(this.get('etag')));
      return noneMatch.split(',').some((tag) => tag.trim() === '*' || weak(tag) === current);
    }
    // HTTP dates have no milliseconds.
    return Math.floor(modified.getTime() / 1000) * 1000 <= Date.parse(this.#req.get('if-modified-since') ?? '');
  }

  #rangeAllowed(modified: Date): boolean {
    if (this.#req.method !== 'GET') return false;
    // The ETag is weak, so only a date can prove that the client's part is of the same file.
    const ifRange = this.#req.get('if-range');
    return ifRange === undefined || Date.parse(ifRange) === Math.floor(modified.getTime() / 1000) * 1000;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Calls back once the response was handed to the server, or its stream ended or was left. */
  onFinish(callback: () => void): this {
    ((this.#extra ??= {}).onFinish ??= []).push(callback);
    return this;
  }

  #checked(value: unknown): unknown {
    const check = this.#extra!.check;
    return check === undefined || this.#status >= 300 ? value : check(value);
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
      this._respond(status, this.#headers, body);
    } catch (err) {
      // Rejected status or header. The request is still pending, and the caller may be a timer
      // or another place where a throw would end the process, so answer through the error path.
      this.#sent = false;
      void this.#app.fail(err, this.#req, this, true);
      return;
    }
    if (this.#extra !== undefined) this.#finished();
  }

  #finished(): void {
    const extra = this.#extra;
    if (extra === undefined || extra.finished) return;
    extra.finished = true;
    if (extra.onFinish !== undefined) for (const callback of extra.onFinish) this.#runHook(callback);
    const { responseHooks } = this.#app;
    if (extra.start === undefined || responseHooks === undefined) return;
    const ms = performance.now() - extra.start;
    for (const hook of responseHooks) this.#runHook(() => hook(this.#req, this, ms));
  }

  #runHook(hook: () => unknown): void {
    const report = (err: unknown) => logError(`response hook for ${this.#req.method} ${this.#req.path} failed`, err);
    try {
      const result = hook();
      if (result instanceof Promise) result.catch(report);
    } catch (err) {
      report(err);
    }
  }

  /** @internal Where complete responses go. WebSocket upgrades replace it. */
  _respond(status: number, headers: string[], body: string | Buffer | undefined): void {
    this.#app.bridge.respond(this.#id, status, headers, body);
  }

  /** @internal Returns false when the client is gone. */
  _startStream(status: number, headers: string[]): boolean {
    return this.#app.bridge.startStream(this.#id, status, headers);
  }

  /** @internal The client left while the response was being streamed. */
  _clientGone(): void {
    const stream = this.#extra?.stream;
    if (stream === undefined || stream.gone || stream.ended) return;
    stream.gone = true;
    this.#app.streams.delete(this.#id);
    this.#req._clientGone();
    this.#closed(stream);
  }

  /** @internal Ends a stream that would otherwise hold up a graceful shutdown. */
  _shutdown(): void {
    this.#extra?.stream?.shutdown?.();
  }

  /** @internal Cuts off a stream whose handler failed. Streams fed by `stream()` go on by themselves. */
  _abortStream(): void {
    const stream = this.#extra?.stream;
    if (stream !== undefined && (!stream.owned || stream.shutdown !== undefined)) this.#endStream(true);
  }

  /** @internal Starts the clock for `onResponse` hooks. */
  _startTimer(): void {
    (this.#extra ??= {}).start = performance.now();
  }

  /** @internal Checks and converts JSON sent with a 2xx status. */
  _setCheck(check: (value: unknown) => unknown): void {
    (this.#extra ??= {}).check = check;
  }

  /** @internal Sets a header that error responses keep. */
  _keepHeader(name: string, value: string): void {
    this.header(name, value);
    ((this.#extra ??= {}).kept ??= []).push(name.toLowerCase(), value);
  }

  /** @internal True once the error path has taken over this response. */
  get _failing(): boolean {
    return this.#failing;
  }

  /** @internal Clears what the handler prepared, so the error response starts clean. */
  _beginError(status: number, headers: Readonly<Record<string, string>> | undefined): void {
    this.#failing = true;
    this.#status = status;
    this.#headers = [];
    this.#hasType = false;
    const extra = this.#extra;
    if (extra === undefined && headers === undefined) return;
    if (extra !== undefined) extra.check = undefined;
    this.#headers = [...(extra?.kept ?? [])];
    for (const [name, value] of Object.entries(headers ?? {})) this.header(name, value);
    (this.#extra ??= {}).errorHeaders = [...this.#headers];
  }

  /** @internal Sends the default JSON error unless a response was sent. Never throws. */
  _sendError(status: number, body: object): void {
    if (this.#sent) return;
    this.#sent = true;
    this.#status = status;
    const text = JSON.stringify(body);
    try {
      this._respond(status, ['content-type', JSON_TYPE, ...(this.#extra?.errorHeaders ?? [])], text);
    } catch {
      try {
        // One of the error's own headers is invalid.
        this._respond(status, ['content-type', JSON_TYPE], text);
      } catch (err) {
        logError('could not send the error response', err);
      }
    }
    this.#finished();
  }
}
