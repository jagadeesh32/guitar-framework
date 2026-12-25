import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { HttpError } from './errors.js';
import type { GuitarRequest } from './request.js';
import type { Middleware } from './types.js';

type MaybePromise<T> = T | Promise<T>;

const compareKey = randomBytes(32);
const digest = (text: string): Buffer => createHmac('sha256', compareKey).update(text).digest();

/** Compares two strings in a time that tells nothing about either, not even their lengths. */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

function challenge(scheme: string, realm: string): string {
  if (!/^[\x20-\x21\x23-\x5b\x5d-\x7e]*$/.test(realm)) throw new TypeError('A realm cannot contain quotes, backslashes or control characters');
  return `${scheme} realm="${realm}"`;
}

function unauthorized(header: string): HttpError {
  return new HttpError(401, 'Unauthorized', { headers: { 'www-authenticate': header } });
}

export interface BearerAuthOptions {
  /** Accepted token or tokens. */
  token?: string | readonly string[];
  /** Checks a token, for example a JWT. A truthy result accepts it and becomes `req.state.user`. */
  verify?: (token: string, req: GuitarRequest) => MaybePromise<unknown>;
  realm?: string;
}

/** Requires an `Authorization: Bearer` header. */
export function bearerAuth(options: BearerAuthOptions): Middleware {
  const { verify, realm = 'api' } = options;
  const tokens = options.token === undefined ? [] : [options.token].flat();
  if ((tokens.length === 0) === (verify === undefined)) throw new TypeError('bearerAuth() needs either `token` or `verify`');
  if (tokens.some((token) => typeof token !== 'string' || token === '')) throw new TypeError('A bearer token cannot be empty');
  const header = challenge('Bearer', realm);

  return async (req, _res, next) => {
    const given = /^bearer +([\w.~+/=-]+) *$/i.exec(req.get('authorization') ?? '')?.[1];
    if (given === undefined) throw unauthorized(header);
    if (verify !== undefined) {
      const user = await verify(given, req);
      if (!user) throw unauthorized(header);
      req.state.user = user;
    } else {
      let valid = false;
      for (const token of tokens) if (safeEqual(given, token)) valid = true;
      if (!valid) throw unauthorized(header);
    }
    return next();
  };
}

export interface BasicAuthOptions {
  /** Passwords by user name. */
  users?: Readonly<Record<string, string>>;
  verify?: (user: string, password: string, req: GuitarRequest) => MaybePromise<boolean>;
  realm?: string;
}

/** Requires HTTP Basic credentials. The user name becomes `req.state.user`. Use it over TLS only. */
export function basicAuth(options: BasicAuthOptions): Middleware {
  const { verify, realm = 'Restricted' } = options;
  const users = options.users === undefined ? [] : Object.entries(options.users);
  if ((users.length === 0) === (verify === undefined)) throw new TypeError('basicAuth() needs either `users` or `verify`');
  if (users.some(([, password]) => typeof password !== 'string' || password === '')) throw new TypeError('A password cannot be empty');
  const header = `${challenge('Basic', realm)}, charset="UTF-8"`;

  return async (req, _res, next) => {
    const encoded = /^basic +([\w+/=-]+) *$/i.exec(req.get('authorization') ?? '')?.[1];
    if (encoded === undefined) throw unauthorized(header);
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon < 0) throw unauthorized(header);
    const user = decoded.slice(0, colon);
    const password = decoded.slice(colon + 1);
    let valid = false;
    if (verify !== undefined) {
      valid = (await verify(user, password, req)) === true;
    } else {
      // Every entry is compared in full, so timing does not reveal which users exist.
      for (const [name, expected] of users) {
        const sameUser = safeEqual(user, name);
        const samePassword = safeEqual(password, expected);
        if (sameUser && samePassword) valid = true;
      }
    }
    if (!valid) throw unauthorized(header);
    req.state.user = user;
    return next();
  };
}

export interface CsrfOptions {
  /** Other origins that may send unsafe requests, such as `https://admin.example.com`. */
  origins?: readonly string[];
}

/**
 * Rejects unsafe requests that a browser sends on behalf of another site, judged by the
 * Sec-Fetch-Site and Origin headers. Requests with neither do not come from a current browser and
 * pass. GET, HEAD and OPTIONS always pass, so they must not change anything.
 */
export function csrf(options: CsrfOptions = {}): Middleware {
  const allowed = new Set(options.origins);
  for (const origin of allowed) {
    if (!URL.canParse(origin) || new URL(origin).origin !== origin) throw new TypeError(`Invalid origin ${JSON.stringify(origin)}`);
  }
  return (req, _res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const origin = req.get('origin');
    if (origin !== undefined && allowed.has(origin)) return next();
    const site = req.get('sec-fetch-site');
    const sameOrigin = site === undefined ? origin === undefined || isSameHost(origin, req.get('host')) : site === 'same-origin' || site === 'none';
    if (!sameOrigin) throw new HttpError(403, 'Cross-site request rejected');
    return next();
  };
}

function isSameHost(origin: string, host: string | undefined): boolean {
  // Compared without the scheme: behind a proxy the server may not know that the site uses https.
  return host !== undefined && URL.canParse(origin) && new URL(origin).host === host.toLowerCase();
}

export interface RequestIdOptions {
  /** Default `x-request-id`. */
  header?: string;
  /** Use the id sent by the client or proxy, if it is a plain token. Default `false`. */
  trustHeader?: boolean;
  generate?: () => string;
}

/** Gives every request an id, in `req.state.requestId` and a response header. */
export function requestId(options: RequestIdOptions = {}): Middleware {
  const { header = 'x-request-id', trustHeader = false, generate = randomUUID } = options;
  return (req, res, next) => {
    const given = trustHeader ? req.get(header) : undefined;
    const id = given !== undefined && /^[\w.:-]{1,128}$/.test(given) ? given : generate();
    req.state.requestId = id;
    res._keepHeader(header, id);
    return next();
  };
}

export interface LogEntry {
  method: string;
  path: string;
  status: number;
  ms: number;
  ip: string;
  requestId: string | undefined;
}

export interface LoggerOptions {
  /** Receives each entry. Default: one line of text on standard output. */
  write?: (entry: LogEntry) => void;
}

/** Logs each request once it is answered. Query strings are left out: they may contain secrets. */
export function logger(options: LoggerOptions = {}): Middleware {
  const write =
    options.write ??
    (({ method, path, status, ms }: LogEntry) => console.log(`${method} ${path} ${status} ${ms.toFixed(1)} ms`));
  return (req, res, next) => {
    const start = performance.now();
    res.onFinish(() => {
      write({
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: performance.now() - start,
        ip: req.ip,
        requestId: req.state.requestId,
      });
    });
    return next();
  };
}
