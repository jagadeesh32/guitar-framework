import type { BridgeOptions, CorsOptions as NativeCorsOptions } from './native.js';
import type { GuitarRequest } from './request.js';
import type { GuitarResponse } from './response.js';

export type {
  CompressionOptions,
  RateLimitOptions,
  SecurityHeadersOptions,
  WebSocketOptions,
} from './native.js';

// ---------------------------------------------------------------------------
// Extension points. Plugins add to these through declaration merging:
//   declare module 'guitar-framework' { interface RequestDecorations { user: User } }
// ---------------------------------------------------------------------------

/** Members added to every request with `app.decorateRequest()`. */
export interface RequestDecorations {}

/** Members added to every response with `app.decorateResponse()`. */
export interface ResponseDecorations {}

/** Type of `req.state`. */
export interface RequestState {
  [key: string]: any;
}

// ---------------------------------------------------------------------------
// Requests and handlers
// ---------------------------------------------------------------------------

type ParamName<S extends string> = S extends `${infer Name}.${string}` | `${infer Name}-${string}` ? ParamName<Name> : S;

type SegmentParam<S extends string> = S extends `${string}:${infer Name}` | `*${infer Name}` ? ParamName<Name> : never;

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
 * Continues with the next middleware, or fails the request when given an error. The promise
 * resolves when everything after this middleware has run. It never rejects: errors go to
 * `app.onError()`.
 */
export type Next = (err?: unknown) => Promise<void>;

/**
 * Route handler. A returned (or resolved) value other than `undefined` is sent with
 * `res.send(value)` when the handler has not already responded.
 */
export type Handler<Params = Record<string, string>, Body = any, Q = Query, Headers = RequestHeaders> = (
  req: GuitarRequest<Params, Body, Q, Headers>,
  res: GuitarResponse,
  next: Next,
) => unknown;

/**
 * Responds, or calls `next()`. Its return value is ignored, except that promises are awaited. The
 * request is loosely typed because one middleware serves routes with different schemas.
 */
export type Middleware = Handler<any, any, any>;

/**
 * Error handler. It receives a clean response whose status is already set to the error's 4xx
 * status or 500. If it finishes without responding, the default JSON error is sent.
 */
export type ErrorHandler = (err: unknown, req: GuitarRequest, res: GuitarResponse) => unknown;

/** Runs before all middleware. The request goes no further if the hook sends a response. */
export type RequestHook = (req: GuitarRequest, res: GuitarResponse) => unknown;

/** Runs after the response was handed to the server, or when its stream ended. */
export type ResponseHook = (req: GuitarRequest, res: GuitarResponse, ms: number) => unknown;

/** Must be synchronous, because `req.body` is. */
export type BodyParser = (raw: Buffer, req: GuitarRequest) => unknown;

/** A shared value or method, or `{ get }` for a value computed once per request on first use. */
export type Decoration<Target> =
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | ((this: Target, ...args: any[]) => unknown)
  | { get: (target: Target) => unknown };

// ---------------------------------------------------------------------------
// Validation (Standard Schema v1, https://standardschema.dev)
// ---------------------------------------------------------------------------

export interface StandardIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

export type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardIssue> };

/** Implemented by zod, valibot, arktype and others. */
export interface StandardSchema<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

export interface RouteSchemas {
  body?: StandardSchema<any, any>;
  query?: StandardSchema<any, any>;
  params?: StandardSchema<any, any>;
  headers?: StandardSchema<any, any>;
  /** Checks JSON sent with a 2xx status, and sends the schema's output. Must validate synchronously. */
  response?: StandardSchema<any, any>;
}

type OutputOf<Schema, Fallback> =
  Schema extends StandardSchema<any, any>
    ? NonNullable<Schema['~standard']['types']>['output']
    : Fallback;

/** Handler whose request is typed by the route path and the schemas' outputs. */
export type ValidatedHandler<Path extends string, Schemas extends RouteSchemas> = Handler<
  OutputOf<Schemas['params'], RouteParams<Path>>,
  OutputOf<Schemas['body'], any>,
  OutputOf<Schemas['query'], Query>,
  Schemas['headers'] extends StandardSchema<any, any>
    ? RequestHeaders & OutputOf<Schemas['headers'], unknown>
    : RequestHeaders
>;

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export interface CorsOptions extends Omit<NativeCorsOptions, 'origin'> {
  /** Allowed origin or origins. Default `*`; an explicit list is required with `credentials`. */
  origin?: string | string[];
}

export type ServerOptions = BridgeOptions;

export interface AppOptions extends ServerOptions {
  /** Close gracefully and exit on SIGINT/SIGTERM. Default `true`. */
  handleSignals?: boolean;
  /** Default time allowed for in-flight requests to finish on close. Default 10000. */
  shutdownGraceMs?: number;
  /**
   * Keys for signed cookies, each at least 16 characters. The first one signs; all of them
   * verify, so a key is rotated by adding the new one in front.
   */
  secrets?: string[];
  /**
   * What to do with JSON bodies that contain a `__proto__` or `constructor.prototype` key.
   * Default `error`, which answers 400.
   */
  protoPoisoning?: 'error' | 'allow';
}

export interface StaticOptions {
  /**
   * Confirms that these files are meant to be served even though the app has middleware or
   * `onRequest` hooks that would cover them. Static files are served in Rust and never pass through middleware.
   */
  public?: boolean;
}

export interface ListenAddress {
  port: number;
  host: string;
}

export type ListenCallback = (address: ListenAddress) => void;
