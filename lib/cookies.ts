import { createHmac, timingSafeEqual } from 'node:crypto';

export interface CookieOptions {
  /** Lifetime in milliseconds, as in Express. Without it the cookie ends with the browser session. */
  maxAge?: number;
  expires?: Date;
  /** Default `/`. */
  path?: string;
  domain?: string;
  /** Default `true`: scripts in the page cannot read the cookie. */
  httpOnly?: boolean;
  /** Default: whether the request came over TLS (see `trustProxy`). */
  secure?: boolean;
  /** Default `lax`. `none` implies `secure`. `false` leaves the attribute out. */
  sameSite?: 'strict' | 'lax' | 'none' | false;
  partitioned?: boolean;
  /** Sign the value with the app's `secrets`; read it from `req.signedCookies`. */
  signed?: boolean;
}

const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const DOMAIN = /^\.?[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const COOKIE_PATH = /^\/[\x20-\x3a\x3c-\x7e]*$/;
const SAME_SITE = { strict: 'Strict', lax: 'Lax', none: 'None' } as const;

/** Parses a Cookie header into an object without a prototype. The first of two equal names wins. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = Object.create(null);
  if (header === undefined) return cookies;
  for (const pair of header.split(';')) {
    const equals = pair.indexOf('=');
    if (equals < 1) continue;
    const name = pair.slice(0, equals).trim();
    if (name === '' || name in cookies) continue;
    let value = pair.slice(equals + 1).trim();
    if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (value.includes('%')) {
      try {
        value = decodeURIComponent(value);
      } catch {
        // Not percent-encoded after all: keep the text as it was sent.
      }
    }
    cookies[name] = value;
  }
  return cookies;
}

/** Builds a Set-Cookie value. Throws on anything that could change the meaning of the header. */
export function serializeCookie(name: string, value: string, options: CookieOptions, secureRequest: boolean): string {
  if (typeof name !== 'string' || !NAME.test(name)) throw new TypeError(`Invalid cookie name: ${JSON.stringify(name)}`);
  if (typeof value !== 'string') throw new TypeError(`The value of cookie "${name}" must be a string`);
  const { path = '/', domain, maxAge, expires, httpOnly = true, sameSite = 'lax', partitioned = false } = options;
  const lowerName = name.toLowerCase();
  const hostPrefix = lowerName.startsWith('__host-');
  const needsSecure = sameSite === 'none' || partitioned || hostPrefix || lowerName.startsWith('__secure-');
  const secure = options.secure ?? (secureRequest || needsSecure);

  if (needsSecure && !secure) throw new TypeError(`Cookie "${name}" must be secure`);
  if (typeof path !== 'string' || !COOKIE_PATH.test(path)) throw new TypeError(`Invalid path for cookie "${name}"`);
  if (domain !== undefined && (typeof domain !== 'string' || !DOMAIN.test(domain))) {
    throw new TypeError(`Invalid domain for cookie "${name}"`);
  }
  if (hostPrefix && (path !== '/' || domain !== undefined)) {
    throw new TypeError(`Cookie "${name}" must have path "/" and no domain`);
  }

  // encodeURIComponent leaves no separator, quote, space or control character behind.
  let cookie = `${name}=${encodeURIComponent(value)}; Path=${path}`;
  if (domain !== undefined) cookie += `; Domain=${domain}`;
  if (maxAge !== undefined) {
    if (!Number.isFinite(maxAge)) throw new TypeError(`Invalid maxAge for cookie "${name}"`);
    cookie += `; Max-Age=${Math.max(0, Math.floor(maxAge / 1000))}`;
  }
  if (expires !== undefined) {
    if (!(expires instanceof Date) || Number.isNaN(expires.getTime())) {
      throw new TypeError(`Invalid expires for cookie "${name}"`);
    }
    cookie += `; Expires=${expires.toUTCString()}`;
  }
  if (httpOnly) cookie += '; HttpOnly';
  if (secure) cookie += '; Secure';
  if (sameSite !== false) {
    const attribute = Object.hasOwn(SAME_SITE, sameSite) ? SAME_SITE[sameSite] : undefined;
    if (attribute === undefined) throw new TypeError(`Invalid sameSite for cookie "${name}"`);
    cookie += `; SameSite=${attribute}`;
  }
  if (partitioned) cookie += '; Partitioned';
  return cookie;
}

/** The name is part of the signature, so a signed value cannot be moved to another cookie. */
function signature(name: string, value: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`${name}=${value}`).digest();
}

export function signCookie(name: string, value: string, secrets: readonly string[]): string {
  if (secrets.length === 0) throw new Error('Signed cookies need the `secrets` option of createApp()');
  return `${value}.${signature(name, value, secrets[0]!).toString('base64url')}`;
}

/** Returns the signed value, or `undefined` if no secret matches. */
export function unsignCookie(name: string, signed: string, secrets: readonly string[]): string | undefined {
  const dot = signed.lastIndexOf('.');
  if (dot < 0) return undefined;
  const value = signed.slice(0, dot);
  const text = signed.slice(dot + 1);
  const given = Buffer.from(text, 'base64url');
  // Decoding ignores stray characters; accept only the exact form that signCookie produces.
  if (given.length !== 32 || given.toString('base64url') !== text) return undefined;
  let valid = false;
  for (const secret of secrets) {
    if (timingSafeEqual(given, signature(name, value, secret))) valid = true;
  }
  return valid ? value : undefined;
}
