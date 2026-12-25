import { parse as parseUrlEncoded } from 'node:querystring';
import { parseCookies, unsignCookie } from './cookies.js';
import { HttpError, errorStatus } from './errors.js';
import { isThenable, noop, type AppContext } from './internal.js';
import type { RawRequest } from './native.js';
import type { Query, RequestDecorations, RequestHeaders, RequestState } from './types.js';

/**
 * Parses a flat JSON object from the native side. The prototype is removed so that names such as
 * `constructor` are only visible when the client really sent them.
 */
function parseMap(json: string | undefined): object {
  return json === undefined ? Object.create(null) : withoutPrototype(JSON.parse(json));
}

/** Also drops a `__proto__` key, which would take effect when the object is copied into another. */
function withoutPrototype(map: object): object {
  Object.setPrototypeOf(map, null);
  if ('__proto__' in map) delete map.__proto__;
  return map;
}

const MAX_FORM_FIELDS = 1000;

function parseForm(text: string): object {
  let fields = 1;
  for (let at = text.indexOf('&'); at !== -1; at = text.indexOf('&', at + 1)) fields++;
  // querystring would drop the rest without a word.
  if (fields > MAX_FORM_FIELDS) throw new HttpError(413, 'Too many form fields');
  return withoutPrototype(parseUrlEncoded(text, '&', '=', { maxKeys: 0 }));
}

/** Text without any of these cannot contain a dangerous key, even written with escapes. */
const SUSPICIOUS = /__proto__|constructor|\\u/;

function isPoisoned(root: unknown): boolean {
  // An explicit stack: the nesting depth is chosen by the client.
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null) continue;
    if (!Array.isArray(value)) {
      if (Object.hasOwn(value, '__proto__')) return true;
      if (Object.hasOwn(value, 'constructor')) {
        const { constructor } = value as { constructor: unknown };
        if (typeof constructor === 'object' && constructor !== null && Object.hasOwn(constructor, 'prototype')) {
          return true;
        }
      }
    }
    for (const child of Object.values(value)) {
      if (typeof child === 'object' && child !== null) pending.push(child);
    }
  }
  return false;
}

function mediaType(contentType: string | undefined): string {
  return (contentType ?? '').split(';', 1)[0]!.trim().toLowerCase();
}

const TYPE_NAMES: Readonly<Record<string, string>> = {
  __proto__: null as never,
  json: 'application/json',
  html: 'text/html',
  text: 'text/plain',
  xml: 'application/xml',
  urlencoded: 'application/x-www-form-urlencoded',
  multipart: 'multipart/form-data',
};

/** Whether a media type matches `json`, `application/json`, `text/*` or `+json`. */
export function matchesType(actual: string, wanted: string): boolean {
  const type = TYPE_NAMES[wanted] ?? wanted.toLowerCase();
  if (type.startsWith('+')) return actual.endsWith(type);
  if (type === '*/*') return actual !== '';
  if (type.endsWith('/*')) return actual.startsWith(type.slice(0, -1));
  return actual === type || (type === 'application/json' && actual.endsWith('+json'));
}

/** Rarely used parts of a request, created on first use. */
interface RequestExtra {
  state?: RequestState;
  cookies?: Record<string, string>;
  signedCookies?: Record<string, string>;
  controller?: AbortController;
  gone?: boolean;
}

export interface GuitarRequest<Params, Body, Q, Headers> extends RequestDecorations {}

export class GuitarRequest<Params = Record<string, string>, Body = any, Q = Query, Headers = RequestHeaders> {
  readonly method: string;
  /** Raw request path, without the query string. */
  readonly path: string;
  readonly #raw: RawRequest;
  readonly #app: AppContext;
  #params: Params | undefined;
  #query: Q | undefined;
  #headers: Headers | undefined;
  #body: Body | undefined;
  #bodyParsed = false;
  #extra: RequestExtra | undefined;

  /** @internal */
  constructor(raw: RawRequest, app: AppContext) {
    this.method = raw.method;
    this.path = raw.path;
    this.#raw = raw;
    this.#app = app;
  }

  /** Percent-decoded route parameters. */
  get params(): Params {
    return (this.#params ??= parseMap(this.#raw.paramsJson) as Params);
  }

  /** Decoded query string; repeated keys become arrays. */
  get query(): Q {
    return (this.#query ??= parseMap(this.#raw.queryJson) as Q);
  }

  /** Request headers with lowercase names. */
  get headers(): Headers {
    return (this.#headers ??= parseMap(this.#raw.headersJson) as Headers);
  }

  /** Unparsed body bytes, or `undefined` when the body is empty. */
  get rawBody(): Buffer | undefined {
    return this.#raw.body;
  }

  /**
   * Body parsed according to Content-Type: a parser set with `app.setBodyParser()`, JSON,
   * URL-encoded form, text, or otherwise a Buffer. `undefined` when empty. Reading malformed JSON
   * throws a 400 `HttpError`.
   */
  get body(): Body {
    if (!this.#bodyParsed) {
      this.#body = this.#parseBody() as Body;
      this.#bodyParsed = true;
    }
    return this.#body as Body;
  }

  #parseBody(): unknown {
    const raw = this.#raw.body;
    if (raw === undefined || raw.length === 0) return undefined;
    const type = mediaType(this.get('content-type'));
    const { bodyParsers } = this.#app;
    if (bodyParsers !== undefined) {
      for (const [wanted, parser] of bodyParsers) {
        if (!matchesType(type, wanted)) continue;
        let value: unknown;
        try {
          value = parser(raw, this as unknown as GuitarRequest);
        } catch (cause) {
          if (errorStatus(cause) < 500) throw cause;
          throw new HttpError(400, 'Malformed body', { cause });
        }
        if (isThenable(value)) {
          Promise.resolve(value).catch(noop);
          throw new TypeError(`The body parser for ${wanted} must be synchronous; await in the handler, from req.rawBody`);
        }
        return value;
      }
    }
    if (type === 'application/json' || type.endsWith('+json')) return this.#parseJson(raw.toString());
    if (type === 'application/x-www-form-urlencoded') return parseForm(raw.toString());
    if (type.startsWith('text/')) return raw.toString();
    return raw;
  }

  #parseJson(text: string): unknown {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (cause) {
      throw new HttpError(400, 'Malformed JSON body', { cause });
    }
    if (!this.#app.allowPoisonedJson && SUSPICIOUS.test(text) && isPoisoned(value)) {
      throw new HttpError(400, 'JSON body contains a forbidden key');
    }
    return value;
  }

  /** Parses a `multipart/form-data` or URL-encoded body. Files are `File` objects held in memory. */
  async formData(): Promise<FormData> {
    const contentType = this.get('content-type');
    const type = mediaType(contentType);
    if (type !== 'multipart/form-data' && type !== 'application/x-www-form-urlencoded') {
      throw new HttpError(415, 'Expected a form body');
    }
    try {
      return await new Response(this.#raw.body ?? '', { headers: { 'content-type': contentType! } }).formData();
    } catch (cause) {
      throw new HttpError(400, 'Malformed form body', { cause });
    }
  }

  /** Client address: the peer, or with `trustProxy` the right-most X-Forwarded-For entry. */
  get ip(): string {
    return this.#raw.ip;
  }

  /** Whether the client used TLS; with `trustProxy` this believes X-Forwarded-Proto. */
  get secure(): boolean {
    return this.#raw.secure;
  }

  get protocol(): 'http' | 'https' {
    return this.#raw.secure ? 'https' : 'http';
  }

  /** Host name from the Host header, without the port. The client chooses it: do not trust it. */
  get hostname(): string | undefined {
    const host = this.get('host');
    if (host === undefined) return undefined;
    const end = host.startsWith('[') ? host.indexOf(']') + 1 : host.indexOf(':');
    return end > 0 ? host.slice(0, end) : host;
  }

  /** Path with the query string, which is rebuilt from the decoded values. */
  get originalUrl(): string {
    if (this.#raw.queryJson === undefined) return this.path;
    const search = new URLSearchParams();
    // Not `this.query`: a schema may have replaced it.
    for (const [name, value] of Object.entries(JSON.parse(this.#raw.queryJson) as Query)) {
      for (const item of Array.isArray(value) ? value : [value ?? '']) search.append(name, item);
    }
    const text = search.toString();
    return text === '' ? this.path : `${this.path}?${text}`;
  }

  /** A request header, by a name in any case. */
  get(name: string): string | undefined {
    return (this.headers as RequestHeaders)[name.toLowerCase()];
  }

  /**
   * The first of `types` that the request's Content-Type matches, or `false`. Accepts MIME types,
   * wildcards such as `text/*`, suffixes such as `+xml`, and short names such as `json`.
   */
  is(...types: string[]): string | false {
    const actual = mediaType(this.get('content-type'));
    return types.find((type) => matchesType(actual, type)) ?? false;
  }

  get cookies(): Record<string, string> {
    return ((this.#extra ??= {}).cookies ??= parseCookies(this.get('cookie')));
  }

  /** Cookies whose signature is valid, with the signature removed. All others are missing. */
  get signedCookies(): Record<string, string> {
    const extra = (this.#extra ??= {});
    if (extra.signedCookies === undefined) {
      const signed: Record<string, string> = Object.create(null);
      for (const [name, value] of Object.entries(this.cookies)) {
        const verified = unsignCookie(name, value, this.#app.secrets);
        if (verified !== undefined) signed[name] = verified;
      }
      extra.signedCookies = signed;
    }
    return extra.signedCookies;
  }

  /** An object for passing data from middleware to handlers. */
  get state(): RequestState {
    return ((this.#extra ??= {}).state ??= Object.create(null) as RequestState);
  }

  /**
   * Aborts when the client disconnects while the response is being streamed, and right after a
   * stream was started that nobody reads, as for HEAD.
   */
  get signal(): AbortSignal {
    const extra = (this.#extra ??= {});
    if (extra.controller === undefined) {
      extra.controller = new AbortController();
      if (extra.gone) extra.controller.abort();
    }
    return extra.controller.signal;
  }

  /** @internal */
  _clientGone(): void {
    const extra = (this.#extra ??= {});
    extra.gone = true;
    extra.controller?.abort();
  }

  /** @internal Replaces parts of the request with the output of the route's schemas. */
  _setValidated(part: 'body' | 'query' | 'params' | 'headers', value: any): void {
    if (part === 'body') {
      this.#body = value;
      this.#bodyParsed = true;
    } else if (part === 'query') {
      this.#query = value;
    } else if (part === 'params') {
      this.#params = value;
    } else {
      // Schemas usually drop what they do not know; the other headers must stay readable.
      this.#headers = Object.assign(Object.create(null), this.headers, value);
    }
  }
}
