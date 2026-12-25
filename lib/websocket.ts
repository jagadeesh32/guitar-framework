import { STATUS_CODES } from 'node:http';
import type { Terminal } from './chain.js';
import { logError } from './errors.js';
import { isThenable, noop, toBuffer, type AppContext } from './internal.js';
import type { RawRequest } from './native.js';
import type { GuitarRequest } from './request.js';
import type { GuitarResponse } from './response.js';
import type { Middleware, RouteParams, WebSocketOptions } from './types.js';

export interface WebSocketHandlers<Params = Record<string, string>> {
  /**
   * Guards that run before `open`, after the middleware covering the path. Answering the request,
   * or failing it, closes the socket with code 1008.
   */
  upgrade?: Middleware | readonly Middleware[];
  /** When it returns a promise, messages wait until that settles. */
  open?(socket: GuitarSocket<Params>, req: GuitarRequest<Params>): unknown;
  /** Text messages arrive as strings, binary ones as Buffers. */
  message?(socket: GuitarSocket<Params>, data: string | Buffer): unknown;
  close?(socket: GuitarSocket<Params>, code: number, reason: string): unknown;
}

export type WebSocketHandlersFor<Path extends string> = WebSocketHandlers<RouteParams<Path>>;

/** Messages kept while guards or an async `open` are still working. */
const MAX_WAITING_MESSAGES = 256;
const DEFAULT_MAX_PAYLOAD = 1024 * 1024;

const POLICY_VIOLATION = 1008;
const TOO_BIG = 1009;
const INTERNAL_ERROR = 1011;

/** An open WebSocket connection. */
export class GuitarSocket<Params = Record<string, string>> {
  readonly id: number;
  /** The request that opened the socket. `req.state` carries what the guards stored. */
  readonly req: GuitarRequest<Params>;
  readonly #app: AppContext;
  #open = true;

  /** @internal */
  constructor(app: AppContext, id: number, req: GuitarRequest<Params>) {
    this.#app = app;
    this.id = id;
    this.req = req;
  }

  get isOpen(): boolean {
    return this.#open;
  }

  /**
   * Sends a text or binary message. Returns `false` when the socket is closed, or was closed now
   * because the client reads too slowly.
   */
  send(data: string | Uint8Array): boolean {
    if (typeof data !== 'string' && !(data instanceof Uint8Array)) {
      throw new TypeError('A WebSocket message must be a string or binary data');
    }
    return this.#open && this.#app.bridge.socketSend(this.id, typeof data === 'string' ? data : toBuffer(data));
  }

  json(value: unknown): boolean {
    const text = this.#app.stringify(value);
    if (text === undefined) throw new TypeError('The value cannot be sent as JSON');
    return this.send(text);
  }

  /** Closes the socket, with a code of 1000 to 1014 or 3000 to 4999 and a reason of up to 123 bytes. */
  close(code = 1000, reason = ''): void {
    const allowed = (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);
    if (!Number.isInteger(code) || !allowed) throw new RangeError(`Invalid WebSocket close code: ${code}`);
    if (Buffer.byteLength(reason) > 123) throw new RangeError('A WebSocket close reason has at most 123 bytes');
    if (!this.#open) return;
    this.#open = false;
    this.#app.bridge.socketClose(this.id, code, reason);
  }

  /** @internal */
  _markClosed(): void {
    this.#open = false;
  }
}

export interface SocketRoute {
  handlers: WebSocketHandlers<any>;
  options: WebSocketOptions;
  /** Runs hooks, middleware and guards, and then `opened`. */
  admit: (opened: Terminal) => Terminal;
}

interface Connection {
  route: SocketRoute;
  /** Present once the guards have let the socket in. */
  socket: GuitarSocket | undefined;
  /** An async `open` is still running. */
  opening: boolean;
  refused: boolean;
  waiting: (string | Buffer)[];
  waitingBytes: number;
  timer: NodeJS.Timeout | undefined;
}

type RequestClass = new (raw: RawRequest, app: AppContext) => GuitarRequest;
type ResponseClass = new (app: AppContext, req: GuitarRequest, id: number) => GuitarResponse;

/** A response for upgrade requests. The handshake is done, so any answer means refusing the socket. */
function refusingResponse(Base: ResponseClass) {
  return class extends Base {
    refuse: (status: number) => void = noop;

    override _respond(status: number): void {
      this.refuse(status);
    }

    override _startStream(status: number): boolean {
      this.refuse(status);
      return false;
    }
  };
}

/** Connects native socket events to the handlers of `app.ws()`. */
export class SocketHub {
  readonly #app: AppContext;
  readonly #timeoutMs: number;
  readonly #Request: RequestClass;
  readonly #Response: ReturnType<typeof refusingResponse>;
  readonly #connections = new Map<number, Connection>();

  constructor(app: AppContext, Request: RequestClass, Response: ResponseClass, timeoutMs: number) {
    this.#app = app;
    this.#timeoutMs = timeoutMs;
    this.#Request = Request;
    this.#Response = refusingResponse(Response);
  }

  open(id: number, raw: RawRequest, route: SocketRoute): void {
    const connection: Connection = {
      route,
      socket: undefined,
      opening: false,
      refused: false,
      waiting: [],
      waitingBytes: 0,
      timer: undefined,
    };
    this.#connections.set(id, connection);
    const req = new this.#Request(raw, this.#app);
    const res = new this.#Response(this.#app, req, raw.id);
    res.refuse = (status) => {
      const server = status >= 500;
      this.#refuse(id, connection, server ? INTERNAL_ERROR : POLICY_VIOLATION, STATUS_CODES[status] ?? '');
    };
    route.admit(() => {
      this.#admitted(id, connection, req);
      return undefined;
    })(req, res);
    if (connection.socket === undefined && !connection.refused && this.#timeoutMs > 0) {
      connection.timer = setTimeout(
        () => this.#refuse(id, connection, POLICY_VIOLATION, 'Timed out'),
        Math.min(this.#timeoutMs, 0x7fff_ffff),
      );
      connection.timer.unref();
    }
  }

  message(id: number, data: string | Buffer): void {
    const connection = this.#connections.get(id);
    if (connection === undefined || connection.refused) return;
    const { socket } = connection;
    if (socket !== undefined && !connection.opening) {
      this.#deliver(socket, connection.route, data);
      return;
    }
    if (socket?.isOpen === false) return;
    connection.waiting.push(data);
    connection.waitingBytes += data.length;
    const limit = connection.route.options.maxPayload ?? DEFAULT_MAX_PAYLOAD;
    if (connection.waiting.length > MAX_WAITING_MESSAGES || connection.waitingBytes > limit) {
      connection.waiting = [];
      const reason = 'Too much data before the socket was ready';
      if (socket === undefined) this.#refuse(id, connection, TOO_BIG, reason);
      else socket.close(TOO_BIG, reason);
    }
  }

  close(id: number, code: number, reason: string): void {
    const connection = this.#connections.get(id);
    if (connection === undefined) return;
    this.#connections.delete(id);
    clearTimeout(connection.timer);
    connection.refused = true;
    connection.waiting = [];
    const { socket, route } = connection;
    if (socket === undefined) return;
    socket._markClosed();
    this.#run(socket, () => route.handlers.close?.(socket, code, reason));
  }

  #refuse(id: number, connection: Connection, code: number, reason: string): void {
    if (connection.refused || connection.socket !== undefined) return;
    connection.refused = true;
    connection.waiting = [];
    clearTimeout(connection.timer);
    this.#app.bridge.socketClose(id, code, reason);
  }

  #admitted(id: number, connection: Connection, req: GuitarRequest): void {
    // The client may have left, or the timeout struck, while a guard was working.
    if (connection.refused || connection.socket !== undefined) return;
    clearTimeout(connection.timer);
    const { route } = connection;
    const socket = new GuitarSocket(this.#app, id, req);
    connection.socket = socket;
    const opened = this.#run(socket, () => route.handlers.open?.(socket, req));
    if (opened === undefined) {
      this.#flush(connection, socket);
      return;
    }
    connection.opening = true;
    void opened.then(() => {
      connection.opening = false;
      this.#flush(connection, socket);
    });
  }

  /** Hands over what arrived early; nothing, if the socket has been closed meanwhile. */
  #flush(connection: Connection, socket: GuitarSocket): void {
    const { waiting } = connection;
    connection.waiting = [];
    connection.waitingBytes = 0;
    for (const data of waiting) this.#deliver(socket, connection.route, data);
  }

  #deliver(socket: GuitarSocket, route: SocketRoute, data: string | Buffer): void {
    // Messages still arriving after the server closed the socket are of no use to anyone.
    if (socket.isOpen) this.#run(socket, () => route.handlers.message?.(socket, data));
  }

  /**
   * Runs a handler. A failure is logged and closes the socket. The promise of an async handler
   * never rejects.
   */
  #run(socket: GuitarSocket, handler: () => unknown): Promise<void> | undefined {
    const failed = (err: unknown): void => {
      logError(`WebSocket handler for ${socket.req.path} failed`, err);
      try {
        socket.close(INTERNAL_ERROR, 'Internal error');
      } catch (closeError) {
        logError('could not close the WebSocket', closeError);
      }
    };
    try {
      const result = handler();
      if (isThenable(result)) return Promise.resolve(result).then(noop, failed);
    } catch (err) {
      failed(err);
    }
    return undefined;
  }
}
