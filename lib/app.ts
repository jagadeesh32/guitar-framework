import { compileChain, withNext, type Step, type Terminal } from './chain.js';
import { errorStatus, HttpError, logError, publicError } from './errors.js';
import { checkInteger, isThenable, noop, type AppContext } from './internal.js';
import { Bridge, type RawRequest } from './native.js';
import { GuitarRequest } from './request.js';
import { GuitarResponse } from './response.js';
import { GuitarRouter, type Entry, type ScopedMiddleware } from './router.js';
import { coverage, overlaps } from './scope.js';
import type {
  AppOptions,
  BodyParser,
  CompressionOptions,
  CorsOptions,
  Decoration,
  ErrorHandler,
  Handler,
  ListenAddress,
  ListenCallback,
  Middleware,
  RateLimitOptions,
  RequestHook,
  ResponseHook,
  SecurityHeadersOptions,
  StaticOptions,
} from './types.js';
import { validated } from './validation.js';
import { SocketHub, type SocketRoute } from './websocket.js';

/**
 * Extends an app. It receives an app of its own whose routes and middleware take effect at the
 * place where the plugin was registered, even if the plugin adds them after an `await`.
 */
export type Plugin<Options = void> = (app: GuitarApp, options: Options) => void | Promise<void>;

const MIN_SECRET_LENGTH = 16;
const DEFAULT_HANDLER_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

/** Listening apps that asked for signal handling. They share one listener per signal. */
const signalApps = new Set<AppCore>();
let shuttingDown = false;

function onSignal(): void {
  if (shuttingDown) process.exit(1);
  shuttingDown = true;
  Promise.all(Array.from(signalApps, (app) => app.close())).then(
    () => process.exit(0),
    (err) => {
      logError('shutdown failed', err);
      process.exit(1);
    },
  );
}

function watchSignals(app: AppCore): void {
  if (signalApps.size === 0) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }
  signalApps.add(app);
}

function unwatchSignals(app: AppCore): void {
  // During a signal shutdown the listeners stay, so that a second signal can force the exit.
  if (signalApps.delete(app) && signalApps.size === 0 && !shuttingDown) {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

type RequestHandler = (req: any, res: any, next: any) => unknown;

/** State shared by an app and the apps its plugins receive. */
class AppCore implements AppContext {
  readonly bridge: Bridge;
  readonly secrets: readonly string[];
  readonly allowPoisonedJson: boolean;
  readonly streams = new Map<number, GuitarResponse>();
  bodyParsers: Map<string, BodyParser> | undefined;
  responseHooks: ResponseHook[] | undefined;
  stringify: (value: unknown) => string | undefined = JSON.stringify;

  readonly requestHooks: RequestHook[] = [];
  readonly closeHooks: (() => unknown)[] = [];
  readonly plugins: Promise<void>[] = [];
  readonly staticMounts: string[] = [];
  onError: ErrorHandler | undefined;
  notFoundHandler: Handler | undefined;
  /** Replaced by a subclass when an app decorates them, so undecorated apps pay nothing. */
  Request = GuitarRequest;
  Response = GuitarResponse;
  /** Set once the routes are compiled; nothing can be added afterwards. */
  locked = false;

  readonly #root: GuitarRouter;
  readonly #handleSignals: boolean;
  readonly #graceMs: number;
  readonly #handlerTimeoutMs: number;
  /** Compiled handlers by id, as the server knows them. */
  #handlers: RequestHandler[] = [];
  #nextId = 0;
  #listening: Promise<number> | undefined;
  #closing: Promise<void> | undefined;
  #sockets: Map<number, SocketRoute> | undefined;
  #pluginFailure: { err: unknown } | undefined;

  constructor(root: GuitarRouter, options: AppOptions) {
    const { handleSignals = true, shutdownGraceMs = 10_000, secrets = [], protoPoisoning = 'error', ...server } = options;
    for (const name of ['bodyLimit', 'handlerTimeoutMs', 'maxConnections'] as const) {
      if (server[name] !== undefined) checkInteger(name, server[name], 0);
    }
    for (const name of ['ioThreads', 'keepAliveTimeoutMs'] as const) {
      if (server[name] !== undefined) checkInteger(name, server[name], 1);
    }
    if (server.trailingSlash !== undefined && !['strict', 'ignore'].includes(server.trailingSlash)) {
      throw new TypeError('trailingSlash must be "strict" or "ignore"');
    }
    if (!['error', 'allow'].includes(protoPoisoning)) throw new TypeError('protoPoisoning must be "error" or "allow"');
    if (!Array.isArray(secrets) || secrets.some((s) => typeof s !== 'string' || s.length < MIN_SECRET_LENGTH)) {
      throw new TypeError(`secrets must be an array of strings with at least ${MIN_SECRET_LENGTH} characters`);
    }
    this.#root = root;
    this.#handleSignals = handleSignals;
    this.#graceMs = checkInteger('shutdownGraceMs', shutdownGraceMs, 0);
    this.#handlerTimeoutMs = server.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
    this.secrets = [...secrets];
    this.allowPoisonedJson = protoPoisoning === 'allow';
    this.bridge = new Bridge(server);
  }

  checkUnlocked(): void {
    if (this.locked) throw new Error('The app cannot be changed after listen()');
  }

  /** Announces a route to the server right away, so that mistakes surface where they are made. */
  addToServer(entry: Entry): void {
    this.checkUnlocked();
    if (entry.kind === 'route') {
      this.bridge.addRoute(entry.method, entry.path, this.#nextId);
      entry.id = this.#nextId++;
    } else if (entry.kind === 'ws') {
      this.bridge.addWebSocket(entry.path, this.#nextId, entry.options);
      entry.id = this.#nextId++;
    }
  }

  // -------------------------------------------------------------------------
  // Compilation
  // -------------------------------------------------------------------------

  /** Builds the function for every route. Routes that use no extras keep their plain handler. */
  #compile(): Map<number, SocketRoute> {
    this.locked = true;
    const { routes, sockets, middleware } = this.#root._place();
    this.#checkStaticMounts(middleware);

    const hooks = this.requestHooks.map((hook): Step => ({ run: runBefore(hook), scope: undefined }));
    const stepsFor = (path: string, covering: readonly ScopedMiddleware[], own: readonly Middleware[]): Step[] => [
      ...hooks,
      ...covering.flatMap(({ scope, run }): Step[] => {
        const covered = coverage(scope, path);
        if (covered === 'never') return [];
        return [{ run, scope: covered === 'always' ? undefined : scope, unusualOnly: covered === 'unusual' }];
      }),
      ...own.map((run): Step => ({ run, scope: undefined })),
    ];

    for (const { entry, path, middleware: covering } of routes) {
      const id = entry.id ?? this.#nextId++;
      if (entry.id === undefined) this.bridge.addRoute(entry.method, path, id);
      const steps = stepsFor(path, covering, entry.middleware);
      const handler = withNext(this, entry.handler);
      if (steps.length === 0 && entry.schemas === undefined) {
        this.#handlers[id] = handler;
        continue;
      }
      const terminal: Terminal =
        entry.schemas === undefined
          ? (req, res) => this.invoke(handler, req, res)
          : validated(this, entry.schemas, handler);
      this.#handlers[id] = detached(compileChain(this, steps, terminal));
    }

    const socketRoutes = new Map<number, SocketRoute>();
    for (const { entry, path, middleware: covering } of sockets) {
      const id = entry.id ?? this.#nextId++;
      if (entry.id === undefined) this.bridge.addWebSocket(path, id, entry.options);
      const steps = stepsFor(path, covering, [entry.handlers.upgrade ?? []].flat() as Middleware[]);
      socketRoutes.set(id, {
        handlers: entry.handlers,
        options: entry.options,
        admit: (opened) => compileChain(this, steps, opened),
      });
    }

    if (this.notFoundHandler || middleware.length > 0 || hooks.length > 0 || this.responseHooks) {
      const steps = middleware.map(({ scope, run }): Step => ({ run, scope: scope.segments.length === 0 ? undefined : scope }));
      const id = this.#nextId++;
      this.#handlers[id] = detached(compileChain(this, [...hooks, ...steps], (req, res) => this.notFound(req, res)));
      this.bridge.setFallback(id);
    }
    return socketRoutes;
  }

  #checkStaticMounts(middleware: readonly ScopedMiddleware[]): void {
    const everywhere = this.requestHooks.length > 0 ? 'An onRequest hook' : 'Middleware without a path';
    if (this.staticMounts.length > 0 && (this.requestHooks.length > 0 || middleware.some(({ scope }) => scope.segments.length === 0))) {
      throw new Error(
        `${everywhere} does not run for the static files under "${this.staticMounts[0]}", which are served without ` +
          'running JavaScript, so it cannot protect or log them. Pass { public: true } to serveStatic() if everyone ' +
          'may read them, or serve them from a route with res.sendFile().',
      );
    }
    for (const mount of this.staticMounts) {
      const conflict = middleware.find(({ scope }) => overlaps(scope, mount));
      if (conflict === undefined) continue;
      throw new Error(
        `Middleware on "${conflict.scope.path}" does not protect the static files under "${mount}", which are served ` +
          'without running JavaScript. Pass { public: true } to serveStatic() if everyone may read them, or serve ' +
          'them from a route with res.sendFile().',
      );
    }
  }

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------

  /** Creates the function Rust calls once per request. It must never throw. */
  #dispatcher(): (raw: RawRequest) => void {
    const { Request, Response } = this;
    const handlers = this.#handlers;
    const timed = this.responseHooks !== undefined;
    return (raw) => {
      const req = new Request(raw, this);
      const res = new Response(this, req, raw.id);
      if (timed) res._startTimer();
      try {
        const result = handlers[raw.handlerId]!(req, res, undefined);
        if (result === undefined) return;
        if (isThenable(result)) {
          void this.#settle(result, req, res);
        } else if (result !== res && !res.headersSent && !res._failing) {
          res.send(result);
        }
      } catch (err) {
        void this.fail(err, req, res);
      }
    };
  }

  invoke(handler: RequestHandler, req: GuitarRequest, res: GuitarResponse): Promise<void> | undefined {
    try {
      const result = handler(req, res, undefined);
      if (result === undefined) return undefined;
      if (isThenable(result)) return this.#settle(result, req, res);
      if (result !== res && !res.headersSent && !res._failing) res.send(result);
      return undefined;
    } catch (err) {
      return this.fail(err, req, res);
    }
  }

  async #settle(pending: PromiseLike<unknown>, req: GuitarRequest, res: GuitarResponse): Promise<void> {
    try {
      const value = await pending;
      if (res.headersSent || res._failing) return;
      if (value === undefined || value === res) {
        throw new Error(`Async handler for ${req.method} ${req.path} finished without sending a response`);
      }
      res.send(value);
    } catch (err) {
      await this.fail(err, req, res);
    }
  }

  notFound(req: GuitarRequest, res: GuitarResponse): Promise<void> | undefined {
    res.status(404);
    if (this.notFoundHandler !== undefined) return this.invoke(this.notFoundHandler, req, res);
    res._sendError(404, { error: 'Not Found' });
    return undefined;
  }

  fail(err: unknown, req: GuitarRequest, res: GuitarResponse, fromResponse = false): Promise<void> | undefined {
    let status = 500;
    let body: object = { error: 'Internal Server Error' };
    try {
      if (res.headersSent || (res._failing && !fromResponse)) {
        logError(`error after ${req.method} ${req.path} was answered`, err);
        res._abortStream();
        return undefined;
      }
      status = errorStatus(err);
      if (status < 500) body = publicError(err, status);
      const nested = res._failing;
      res._beginError(status, err instanceof HttpError ? err.headers : undefined);
      if (this.onError && !nested) {
        const result = this.onError(err, req, res);
        if (isThenable(result)) return this.#settleError(result, res, status, body);
        if (result !== undefined && result !== res && !res.headersSent) res.send(result);
      } else if (status === 500) {
        logError(`${req.method} ${req.path} failed`, err);
      }
    } catch (failure) {
      logError('error handler failed', failure);
      logError('it was handling', err);
      res._abortStream();
    }
    res._sendError(status, body);
    return undefined;
  }

  async #settleError(pending: PromiseLike<unknown>, res: GuitarResponse, status: number, body: object): Promise<void> {
    try {
      const value = await pending;
      if (value !== undefined && value !== res && !res.headersSent) res.send(value);
    } catch (failure) {
      logError('error handler failed', failure);
      res._abortStream();
    }
    res._sendError(status, body);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  addPlugin(pending: Promise<void>): void {
    // The failure is reported by listen(), which may come much later.
    this.plugins.push(
      pending.catch((err: unknown) => {
        this.#pluginFailure ??= { err };
      }),
    );
  }

  async listen(port: number, host: string, callback: ListenCallback | undefined): Promise<ListenAddress> {
    checkInteger('port', port, 0, 65_535);
    if (this.#closing) throw new Error('The app has been closed');
    if (this.#listening) throw new Error('The app is already listening');

    this.#listening = this.#start(port, host);
    let actualPort: number;
    try {
      actualPort = await this.#listening;
    } catch (err) {
      this.#listening = undefined;
      throw err;
    }
    if (this.#handleSignals && !this.#closing) watchSignals(this);
    const address = { port: actualPort, host };
    callback?.(address);
    return address;
  }

  async #start(port: number, host: string): Promise<number> {
    // A plugin may register further plugins while it is loading.
    for (let done = 0; done < this.plugins.length; done++) await this.plugins[done];
    // Starting without a plugin could mean starting without its access checks.
    if (this.#pluginFailure !== undefined) throw this.#pluginFailure.err;
    if (this.#closing) throw new Error('The app has been closed');
    if (this.locked && this.#sockets === undefined) throw new Error('The routes of this app are invalid');
    // Already compiled when an earlier listen() failed, for example because the port was taken.
    const sockets = (this.#sockets ??= this.#compile());

    this.bridge.onStreamClosed = (id) => this.streams.get(id)?._clientGone();
    const hub = new SocketHub(this, this.Request, this.Response, this.#handlerTimeoutMs);
    return this.bridge.listen(port, host, {
      onRequest: this.#dispatcher(),
      onSocketOpen: (id, raw) => hub.open(id, raw, sockets.get(raw.handlerId)!),
      onSocketMessage: (id, data) => hub.message(id, data),
      onSocketClose: (id, code, reason) => hub.close(id, code, reason),
    });
  }

  close(graceMs: number = this.#graceMs): Promise<void> {
    return (this.#closing ??= this.#close(graceMs));
  }

  async #close(graceMs: number): Promise<void> {
    // An out-of-range grace period must not prevent the shutdown itself.
    const grace = Number.isNaN(graceMs) ? this.#graceMs : Math.min(Math.max(Math.trunc(graceMs), 0), 0xffff_ffff);
    try {
      // A failed listen() is reported to its own caller.
      await this.#listening?.catch(noop);
      const closed = this.bridge.close(grace);
      for (const res of [...this.streams.values()]) res._shutdown();
      await closed;
    } finally {
      unwatchSignals(this);
      await this.#runCloseHooks();
    }
  }

  async #runCloseHooks(): Promise<void> {
    const failures: unknown[] = [];
    // In reverse, so that a plugin can still use what the plugins before it provide.
    for (const hook of this.closeHooks.toReversed()) {
      try {
        await hook();
      } catch (err) {
        logError('onClose hook failed', err);
        failures.push(err);
      }
    }
    if (failures.length > 0) throw failures[0];
  }
}

/** A chain answers by itself, so the dispatcher has nothing to do with its result. */
function detached(chain: Terminal): RequestHandler {
  return (req, res) => {
    void chain(req, res);
  };
}

/** Turns an `onRequest` hook into middleware that continues unless the hook sent a response. */
function runBefore(hook: RequestHook): Middleware {
  return (req, res, next) => {
    const result = hook(req, res);
    if (isThenable(result)) return result.then(() => (res.headersSent ? undefined : next()));
    return res.headersSent ? undefined : next();
  };
}

function checkFunction(name: string, value: unknown): void {
  if (typeof value !== 'function') throw new TypeError(`${name} must be a function`);
}

/** Defines a decoration on a prototype. */
function decorate(prototype: object, name: string, value: Decoration<any>): void {
  if (typeof name !== 'string' || name === '' || name in prototype) {
    throw new Error(`Cannot decorate with ${JSON.stringify(name)}: the name is taken or invalid`);
  }
  if (typeof value !== 'object' || value === null) {
    Object.defineProperty(prototype, name, { value, writable: true, configurable: true });
    return;
  }
  const get = Object.hasOwn(value, 'get') ? value.get : undefined;
  if (typeof get !== 'function') {
    throw new TypeError(
      `Decoration "${name}" is an object, which all requests would share. Pass { get: () => value } instead.`,
    );
  }
  const store = (target: object, result: unknown): void => {
    Object.defineProperty(target, name, { value: result, writable: true, configurable: true, enumerable: true });
  };
  Object.defineProperty(prototype, name, {
    configurable: true,
    get(this: object): unknown {
      const result = get(this);
      store(this, result);
      return result;
    },
    set(this: object, result: unknown): void {
      store(this, result);
    },
  });
}

// ---------------------------------------------------------------------------
// Public class
// ---------------------------------------------------------------------------

export class GuitarApp extends GuitarRouter {
  readonly #core: AppCore;

  constructor(options?: AppOptions);
  /** @internal */
  constructor(options: AppOptions | AppCore);
  constructor(options: AppOptions | AppCore = {}) {
    super();
    this.#core = options instanceof AppCore ? options : new AppCore(this, options);
  }

  /** Enables CORS, answered in Rust. */
  useCors(options: CorsOptions = {}): this {
    const { origin, ...rest } = options;
    this.#core.bridge.useCors({ ...rest, origin: typeof origin === 'string' ? [origin] : origin });
    return this;
  }

  /** Limits each client to `max` requests per `windowMs`, enforced in Rust. */
  rateLimit(options: RateLimitOptions): this {
    checkInteger('max', options.max, 1);
    checkInteger('windowMs', options.windowMs, 1);
    this.#core.bridge.rateLimit(options);
    return this;
  }

  /**
   * Serves the files of `dir` under `prefix`, entirely in Rust. Routes take precedence.
   * Middleware and hooks do not run for these files; `listen()` fails if any would seem to cover
   * them, unless `public` is set.
   */
  serveStatic(prefix: string, dir: string, options: StaticOptions = {}): this {
    this.#core.bridge.serveStatic(prefix, dir);
    if (options.public !== true) this.#core.staticMounts.push(prefix);
    return this;
  }

  /** Compresses responses from JavaScript with gzip or Brotli, in Rust. Streams are sent as they are. */
  useCompression(options: CompressionOptions = {}): this {
    this.#core.bridge.useCompression(options);
    return this;
  }

  /** Adds security headers, in Rust, unless the handler set them itself. */
  useSecurityHeaders(options: SecurityHeadersOptions = {}): this {
    this.#core.bridge.useSecurityHeaders(options);
    return this;
  }

  /**
   * Registers a plugin. A synchronous one runs at once; `listen()` waits for asynchronous ones and
   * rejects if one of them fails.
   */
  register(plugin: Plugin<void>): this;
  register<Options>(plugin: Plugin<Options>, options: Options): this;
  register<Options>(plugin: Plugin<Options>, options?: Options): this {
    checkFunction('A plugin', plugin);
    this.#core.checkUnlocked();
    const scope = new GuitarApp(this.#core);
    super._add({ kind: 'mount', path: '/', router: scope });
    const result = plugin(scope, options as Options);
    if (isThenable(result)) this.#core.addPlugin(Promise.resolve(result));
    return this;
  }

  /** Adds a member to every request: a primitive, a method, or `{ get }` computed on first use. */
  decorateRequest(name: string, value: Decoration<GuitarRequest>): this {
    const core = this.#core;
    core.checkUnlocked();
    if (core.Request === GuitarRequest) core.Request = class extends GuitarRequest {} as typeof GuitarRequest;
    decorate(core.Request.prototype, name, value);
    return this;
  }

  /** Adds a member to every response, like {@link decorateRequest}. */
  decorateResponse(name: string, value: Decoration<GuitarResponse>): this {
    const core = this.#core;
    core.checkUnlocked();
    if (core.Response === GuitarResponse) core.Response = class extends GuitarResponse {};
    decorate(core.Response.prototype, name, value);
    return this;
  }

  /** Runs `hook` before all middleware, also for unmatched paths and WebSocket upgrades. */
  onRequest(hook: RequestHook): this {
    checkFunction('An onRequest hook', hook);
    this.#core.checkUnlocked();
    this.#core.requestHooks.push(hook);
    return this;
  }

  /** Runs `hook` after each response from JavaScript, with the elapsed milliseconds. */
  onResponse(hook: ResponseHook): this {
    checkFunction('An onResponse hook', hook);
    this.#core.checkUnlocked();
    (this.#core.responseHooks ??= []).push(hook);
    return this;
  }

  /** Runs `hook` when the app has closed and no request is left. The last hook added runs first. */
  onClose(hook: () => unknown): this {
    checkFunction('An onClose hook', hook);
    this.#core.closeHooks.push(hook);
    return this;
  }

  /** Replaces the default handling of errors thrown by handlers and middleware. */
  onError(handler: ErrorHandler): this {
    checkFunction('Error handler', handler);
    this.#core.onError = handler;
    return this;
  }

  /** Answers requests that no route or static file matches. The status is already 404. */
  notFound(handler: Handler): this {
    checkFunction('The notFound handler', handler);
    this.#core.checkUnlocked();
    this.#core.notFoundHandler = handler;
    return this;
  }

  /**
   * Sets the parser that `req.body` uses for a content type, such as `application/xml`, `text/*`
   * or `+xml`. Later parsers do not replace earlier ones that match too, except for an equal type.
   */
  setBodyParser(type: string, parser: BodyParser): this {
    checkFunction('A body parser', parser);
    this.#core.checkUnlocked();
    (this.#core.bodyParsers ??= new Map()).set(type, parser);
    return this;
  }

  /** Replaces `JSON.stringify` for `res.json()` and everything that uses it. */
  setSerializer(serializer: (value: unknown) => string): this {
    checkFunction('The serializer', serializer);
    this.#core.checkUnlocked();
    this.#core.stringify = (value) => {
      const text = serializer(value);
      if (typeof text !== 'string') throw new TypeError('The serializer must return a string');
      return text;
    };
    return this;
  }

  /** Starts the server. Port 0 picks a free port, which the result reports. */
  listen(port: number, callback?: ListenCallback): Promise<ListenAddress>;
  listen(port: number, host?: string, callback?: ListenCallback): Promise<ListenAddress>;
  listen(port: number, hostOrCallback?: string | ListenCallback, callback?: ListenCallback): Promise<ListenAddress> {
    const host = typeof hostOrCallback === 'string' ? hostOrCallback : '0.0.0.0';
    return this.#core.listen(port, host, typeof hostOrCallback === 'function' ? hostOrCallback : callback);
  }

  /**
   * Stops accepting connections and waits up to `graceMs` for in-flight requests. Repeated calls
   * return the first call's promise.
   */
  close(graceMs?: number): Promise<void> {
    return this.#core.close(graceMs);
  }

  /** @internal */
  override get _mountable(): boolean {
    return false;
  }

  /** @internal */
  override _add(entry: Entry): void {
    this.#core.addToServer(entry);
    super._add(entry);
  }
}

export function createApp(options?: AppOptions): GuitarApp {
  return new GuitarApp(options);
}
