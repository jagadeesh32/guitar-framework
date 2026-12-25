/**
 * Decides whether middleware registered for a path applies to a route or to a request path.
 *
 * Middleware is often a guard, so every doubt is resolved in favour of running it: comparison
 * ignores case, and a request path is read in each way a handler might read it, with encoded
 * slashes as data or as separators, and with dot segments literal or resolved.
 */

/** A parameter in a scope, with the literal text around it (decoded, lowercase). */
interface ScopeParam {
  prefix: string;
  suffix: string;
}

/** One path segment of a scope: literal text (decoded, lowercase), or a parameter. */
type ScopeSegment = string | ScopeParam;

export interface Scope {
  /** As written, for messages. */
  readonly path: string;
  /** Empty for middleware that applies everywhere. */
  readonly segments: readonly ScopeSegment[];
}

/**
 * `maybe` needs a check of each request path. `unusual` needs it only for paths that are not
 * {@link isPlain}: dot segments or encoded slashes could lead them into the scope.
 */
export type Coverage = 'always' | 'never' | 'maybe' | 'unusual';

const PARAM = /:[A-Za-z0-9_]+/;
const SEPARATOR = /[/\\]/;

/** Percent-decodes what can be decoded; malformed escapes stay as they are. */
export function decodeLenient(text: string): string {
  if (!text.includes('%')) return text;
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'));
  }
}

function matchesSegment(scope: ScopeSegment, text: string): boolean {
  if (typeof scope === 'string') return scope === text;
  const { prefix, suffix } = scope;
  return text.length > prefix.length + suffix.length && text.startsWith(prefix) && text.endsWith(suffix);
}

/** Decoded, lowercase parts of literal path text, split where a request path would be split. */
function literalParts(text: string): string[] {
  return decodeLenient(text).toLowerCase().split(SEPARATOR).filter((part) => part !== '');
}

export function parseScope(path: string): Scope {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new TypeError(`Middleware path ${JSON.stringify(path)} must start with "/"`);
  }
  if (/[*?#]/.test(path)) {
    throw new TypeError(`Middleware path ${JSON.stringify(path)} must be a plain prefix: it already covers everything below it`);
  }
  const segments = path
    .split('/')
    .filter((segment) => segment !== '')
    .flatMap((segment): ScopeSegment[] => {
      const [prefix, suffix, ...more] = segment.split(PARAM).map((text) => decodeLenient(text).toLowerCase());
      if (suffix === undefined) {
        const parts = literalParts(segment);
        if (parts.some((part) => part === '.' || part === '..')) {
          throw new TypeError(`Middleware path ${JSON.stringify(path)} cannot contain dot segments`);
        }
        return parts;
      }
      if (SEPARATOR.test(prefix! + suffix)) {
        throw new TypeError(`Middleware path ${JSON.stringify(path)} has an encoded slash next to a parameter`);
      }
      if (more.length > 0) throw new TypeError(`Middleware path ${JSON.stringify(path)} has two parameters in one segment`);
      return [{ prefix: prefix!, suffix }];
    });
  return { path, segments };
}

/** Compares a scope with a route pattern, before any request is known. */
export function coverage(scope: Scope, route: string): Coverage {
  const segments = route.split('/').filter((segment) => segment !== '');
  // `/files/*path` also matches `/files/../admin`, and `/x/:dir/:page` matches `/x/../admin`. A
  // handler that forwards or resolves the path takes both to `/admin`.
  const otherwise = segments.some(isDynamic) ? 'unusual' : 'never';
  for (let i = 0; i < scope.segments.length; i++) {
    const wanted = scope.segments[i]!;
    const segment = segments[i];
    if (segment === undefined || (!isDynamic(segment) && !matchesSegment(wanted, segment.toLowerCase()))) {
      return otherwise;
    }
    if (isDynamic(segment)) {
      const wholeParam = PARAM.test(segment) && segment.replace(PARAM, '') === '';
      if (wholeParam && typeof wanted !== 'string' && wanted.prefix === '' && wanted.suffix === '') continue;
      return 'maybe';
    }
  }
  return 'always';
}

/** Whether a request path can only be read in one way: no escapes, dot segments or empty segments. */
export function isPlain(path: string): boolean {
  return !/[%\\]|\/[./]/.test(path);
}

/** Whether the segment can stand for different texts, or for more than one segment. */
function isDynamic(segment: string): boolean {
  return /[:*%\\]/.test(segment) || segment === '.' || segment === '..';
}

/** Whether a scope and a static mount have files in common. */
export function overlaps(scope: Scope, mount: string): boolean {
  const segments = literalParts(mount);
  const shared = Math.min(segments.length, scope.segments.length);
  for (let i = 0; i < shared; i++) {
    if (!matchesSegment(scope.segments[i]!, segments[i]!)) return false;
  }
  return true;
}

/** The decoded, lowercase segments of a path. */
interface PathParts {
  parts: string[];
  /** `joined[i]` tells that part i follows an encoded slash, which may have been meant as data. */
  joined: boolean[];
}

interface PathReadings {
  literal: PathParts;
  /** The same path with dot segments resolved, when it has any. */
  resolved: PathParts | undefined;
}

function readPath(path: string): PathReadings {
  const parts: string[] = [];
  const joined: boolean[] = [];
  let dots = false;
  for (const raw of path.split('/')) {
    let first = true;
    for (const part of decodeLenient(raw).toLowerCase().split(SEPARATOR)) {
      if (part === '') continue;
      if (part === '.' || part === '..') dots = true;
      parts.push(part);
      joined.push(!first);
      first = false;
    }
  }
  const literal = { parts, joined };
  if (!dots) return { literal, resolved: undefined };
  const resolved: PathParts = { parts: [], joined: [] };
  parts.forEach((part, i) => {
    if (part === '..') {
      resolved.parts.pop();
      resolved.joined.pop();
    } else if (part !== '.') {
      resolved.parts.push(part);
      resolved.joined.push(joined[i]!);
    }
  });
  return { literal, resolved };
}

/**
 * Whether the path starts with the scope. A parameter may span parts joined by encoded slashes, so
 * this tracks every position the match can be at; the work stays linear in the path length.
 */
function startsWithScope(scope: readonly ScopeSegment[], { parts, joined }: PathParts): boolean {
  let positions = new Set([0]);
  for (const wanted of scope) {
    const next = new Set<number>();
    if (typeof wanted === 'string') {
      for (const at of positions) if (parts[at] === wanted) next.add(at + 1);
    } else {
      let open = false;
      for (let i = 0; i < parts.length; i++) {
        if (!joined[i]) open = false;
        const part = parts[i]!;
        if (positions.has(i) && part.startsWith(wanted.prefix) && !open) {
          open = true;
          // Within a single part there must be something left for the parameter.
          if (part.length <= wanted.prefix.length + wanted.suffix.length) continue;
        }
        if (open && part.endsWith(wanted.suffix)) next.add(i + 1);
      }
    }
    if (next.size === 0) return false;
    positions = next;
  }
  return true;
}

let lastPath: string | undefined;
let lastReadings: PathReadings | undefined;

/** Whether a scope covers the path of an actual request. */
export function covers(scope: Scope, path: string): boolean {
  if (scope.segments.length === 0) return true;
  // One request is usually checked against several scopes in a row.
  if (path !== lastPath || lastReadings === undefined) {
    lastReadings = readPath(path);
    lastPath = path;
  }
  const { literal, resolved } = lastReadings;
  return startsWithScope(scope.segments, literal) || (resolved !== undefined && startsWithScope(scope.segments, resolved));
}

/** Joins a mount prefix and a path: `/api` and `/` give `/api`. */
export function joinPath(prefix: string, path: string): string {
  if (prefix === '') return path;
  const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  return path === '/' && base !== '' ? base : base + path;
}
