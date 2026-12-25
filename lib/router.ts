import { joinPath, parseScope, type Scope } from './scope.js';
import type { Handler, Middleware, RouteParams, RouteSchemas, ValidatedHandler, WebSocketOptions } from './types.js';
import { checkSchemas } from './validation.js';
import type { WebSocketHandlers, WebSocketHandlersFor } from './websocket.js';

export interface RouteEntry {
  kind: 'route';
  method: string;
  path: string;
  schemas: RouteSchemas | undefined;
  middleware: readonly Middleware[];
  handler: Handler<any, any, any, any>;
  /** Set when the route is already known to the server. */
  id: number | undefined;
}

export interface SocketEntry {
  kind: 'ws';
  path: string;
  handlers: WebSocketHandlers<any>;
  options: WebSocketOptions;
  id: number | undefined;
}

export type Entry =
  | { kind: 'use'; path: string; run: Middleware }
  | { kind: 'mount'; path: string; router: GuitarRouter }
  | RouteEntry
  | SocketEntry;

/** A route or socket with its full path and the middleware registered before it. */
export interface Placed<E extends RouteEntry | SocketEntry> {
  entry: E;
  path: string;
  middleware: readonly ScopedMiddleware[];
}

export interface ScopedMiddleware {
  scope: Scope;
  run: Middleware;
}

/** `HEAD` is left out because it falls back to `GET`. */
const ALL_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

function checkMiddleware(middleware: unknown): asserts middleware is Middleware {
  if (typeof middleware !== 'function') throw new TypeError('Middleware must be a function or a router');
  if (middleware.length > 3) {
    throw new TypeError('Middleware takes (req, res, next); use app.onError() for error handlers');
  }
}

/** The routing methods shared by apps and routers. */
export class GuitarRouter {
  readonly #entries: Entry[] = [];

  /**
   * Adds middleware or routers for the routes registered after it. With a path, they apply to
   * that path and everything below it.
   */
  use(...middleware: (Middleware | GuitarRouter)[]): this;
  use(path: string, ...middleware: (Middleware | GuitarRouter)[]): this;
  use(first: string | Middleware | GuitarRouter, ...rest: (Middleware | GuitarRouter)[]): this {
    const path = typeof first === 'string' ? first : '/';
    const items = typeof first === 'string' ? rest : [first, ...rest];
    if (items.length === 0) throw new TypeError('use() needs middleware or a router');
    parseScope(path);
    for (const item of items) {
      if (!(item instanceof GuitarRouter)) checkMiddleware(item);
      else if (!item._mountable) throw new TypeError('An app cannot be mounted; use createRouter() or app.register()');
    }
    for (const item of items) {
      this._add(item instanceof GuitarRouter ? { kind: 'mount', path, router: item } : { kind: 'use', path, run: item });
    }
    return this;
  }

  get<Path extends string>(path: Path, ...handlers: Handlers<RouteParams<Path>>): this;
  get<Path extends string, const Schemas extends RouteSchemas>(path: Path, schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  get(path: string, ...args: RouteArguments): this {
    return this.#route(['GET'], path, args);
  }

  /** Overrides how `HEAD` is answered; without it, `HEAD` uses the matching `GET` route. */
  head<Path extends string>(path: Path, ...handlers: Handlers<RouteParams<Path>>): this;
  head<Path extends string, const Schemas extends RouteSchemas>(path: Path, schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  head(path: string, ...args: RouteArguments): this {
    return this.#route(['HEAD'], path, args);
  }

  post<Path extends string>(path: Path, ...handlers: Handlers<RouteParams<Path>>): this;
  post<Path extends string, const Schemas extends RouteSchemas>(path: Path, schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  post(path: string, ...args: RouteArguments): this {
    return this.#route(['POST'], path, args);
  }

  put<Path extends string>(path: Path, ...handlers: Handlers<RouteParams<Path>>): this;
  put<Path extends string, const Schemas extends RouteSchemas>(path: Path, schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  put(path: string, ...args: RouteArguments): this {
    return this.#route(['PUT'], path, args);
  }

  patch<Path extends string>(path: Path, ...handlers: Handlers<RouteParams<Path>>): this;
  patch<Path extends string, const Schemas extends RouteSchemas>(path: Path, schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  patch(path: string, ...args: RouteArguments): this {
    return this.#route(['PATCH'], path, args);
  }

  delete<Path extends string>(path: Path, ...handlers: Handlers<RouteParams<Path>>): this;
  delete<Path extends string, const Schemas extends RouteSchemas>(path: Path, schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  delete(path: string, ...args: RouteArguments): this {
    return this.#route(['DELETE'], path, args);
  }

  options<Path extends string>(path: Path, ...handlers: Handlers<RouteParams<Path>>): this;
  options<Path extends string, const Schemas extends RouteSchemas>(path: Path, schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  options(path: string, ...args: RouteArguments): this {
    return this.#route(['OPTIONS'], path, args);
  }

  /** Handles GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS. */
  all<Path extends string>(path: Path, ...handlers: Handlers<RouteParams<Path>>): this;
  all<Path extends string, const Schemas extends RouteSchemas>(path: Path, schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  all(path: string, ...args: RouteArguments): this {
    return this.#route(ALL_METHODS, path, args);
  }

  /** Registers several methods for one path: `app.route('/x').get(...).post(...)`. */
  route<Path extends string>(path: Path): RouteBuilder<Path> {
    return new RouteBuilder(this, path);
  }

  /** Accepts WebSocket connections on a path. Middleware covering it runs before `open`. */
  ws<Path extends string>(path: Path, handlers: WebSocketHandlersFor<Path>, options: WebSocketOptions = {}): this {
    checkPath(path);
    for (const name of ['open', 'message', 'close'] as const) {
      if (handlers[name] !== undefined && typeof handlers[name] !== 'function') {
        throw new TypeError(`WebSocket handler "${name}" must be a function`);
      }
    }
    for (const guard of [handlers.upgrade ?? []].flat()) checkMiddleware(guard);
    this._add({ kind: 'ws', path, handlers, options, id: undefined });
    return this;
  }

  #route(methods: string[], path: string, args: RouteArguments): this {
    checkPath(path);
    let schemas: RouteSchemas | undefined;
    if (typeof args[0] === 'object' && args[0] !== null) {
      schemas = args.shift() as RouteSchemas;
      checkSchemas(schemas);
    }
    const handler = args.pop();
    if (typeof handler !== 'function') {
      throw new TypeError(`Handler for ${methods.join(', ')} ${path} must be a function`);
    }
    for (const middleware of args) checkMiddleware(middleware);
    for (const method of methods) {
      this._add({ kind: 'route', method, path, schemas, middleware: args as Middleware[], handler, id: undefined });
    }
    return this;
  }

  /** @internal Whether `use()` accepts it. */
  get _mountable(): boolean {
    return true;
  }

  /** @internal */
  _add(entry: Entry): void {
    this.#entries.push(entry);
  }

  /**
   * @internal Lists all routes with full paths. As in Express, middleware of a mounted router also
   * applies to what is registered after the mount, within the mount path.
   */
  _place(): { routes: Placed<RouteEntry>[]; sockets: Placed<SocketEntry>[]; middleware: ScopedMiddleware[] } {
    const routes: Placed<RouteEntry>[] = [];
    const sockets: Placed<SocketEntry>[] = [];
    const active: ScopedMiddleware[] = [];
    const parents = new Set<GuitarRouter>();
    const visit = (router: GuitarRouter, prefix: string): void => {
      if (parents.has(router)) throw new Error(`A router is mounted inside itself at "${prefix}"`);
      parents.add(router);
      for (const entry of router.#entries) {
        const path = joinPath(prefix, entry.path);
        if (entry.kind === 'use') active.push({ scope: parseScope(path), run: entry.run });
        else if (entry.kind === 'mount') visit(entry.router, path === '/' ? '' : path);
        else if (entry.kind === 'ws') sockets.push({ entry, path, middleware: [...active] });
        else routes.push({ entry, path, middleware: [...active] });
      }
      parents.delete(router);
    };
    visit(this, '');
    return { routes, sockets, middleware: active };
  }
}

type Handlers<Params> = [Handler<Params>, ...Handler<Params>[]];
type ValidatedHandlers<Path extends string, Schemas extends RouteSchemas> = [
  ValidatedHandler<Path, Schemas>,
  ...ValidatedHandler<Path, Schemas>[],
];
type RouteArguments = (RouteSchemas | Handler<any, any, any, any>)[];

function checkPath(path: unknown): void {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new TypeError(`Route path ${JSON.stringify(path)} must start with "/"`);
  }
}

/** Adds handlers for one path; see {@link GuitarRouter.route}. */
export class RouteBuilder<Path extends string> {
  readonly #router: GuitarRouter;
  readonly #path: Path;

  /** @internal */
  constructor(router: GuitarRouter, path: Path) {
    checkPath(path);
    this.#router = router;
    this.#path = path;
  }

  get(...handlers: Handlers<RouteParams<Path>>): this;
  get<const Schemas extends RouteSchemas>(schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  get(...args: RouteArguments): this {
    return this.#add('get', args);
  }

  head(...handlers: Handlers<RouteParams<Path>>): this;
  head<const Schemas extends RouteSchemas>(schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  head(...args: RouteArguments): this {
    return this.#add('head', args);
  }

  post(...handlers: Handlers<RouteParams<Path>>): this;
  post<const Schemas extends RouteSchemas>(schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  post(...args: RouteArguments): this {
    return this.#add('post', args);
  }

  put(...handlers: Handlers<RouteParams<Path>>): this;
  put<const Schemas extends RouteSchemas>(schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  put(...args: RouteArguments): this {
    return this.#add('put', args);
  }

  patch(...handlers: Handlers<RouteParams<Path>>): this;
  patch<const Schemas extends RouteSchemas>(schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  patch(...args: RouteArguments): this {
    return this.#add('patch', args);
  }

  delete(...handlers: Handlers<RouteParams<Path>>): this;
  delete<const Schemas extends RouteSchemas>(schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  delete(...args: RouteArguments): this {
    return this.#add('delete', args);
  }

  options(...handlers: Handlers<RouteParams<Path>>): this;
  options<const Schemas extends RouteSchemas>(schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  options(...args: RouteArguments): this {
    return this.#add('options', args);
  }

  all(...handlers: Handlers<RouteParams<Path>>): this;
  all<const Schemas extends RouteSchemas>(schemas: Schemas, ...handlers: ValidatedHandlers<Path, Schemas>): this;
  all(...args: RouteArguments): this {
    return this.#add('all', args);
  }

  #add(method: 'get' | 'head' | 'post' | 'put' | 'patch' | 'delete' | 'options' | 'all', args: RouteArguments): this {
    const add = this.#router[method] as (path: string, ...args: RouteArguments) => unknown;
    add.call(this.#router, this.#path, ...args);
    return this;
  }
}

/** Creates a router: a group of routes and middleware to mount with `app.use('/prefix', router)`. */
export function createRouter(): GuitarRouter {
  return new GuitarRouter();
}
