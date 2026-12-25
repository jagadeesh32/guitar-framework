import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from './errors.js';

export interface SendFileOptions {
  /** Directory the path is relative to and must stay in. Required unless the path is absolute. */
  root?: string;
  /** Allow names that start with a dot. Default `false`. */
  dotfiles?: boolean;
}

export interface OpenFile {
  handle: FileHandle;
  size: number;
  modified: Date;
  type: string;
}

const TYPES: ReadonlyMap<string, string> = new Map([
  ['avif', 'image/avif'],
  ['css', 'text/css; charset=utf-8'],
  ['csv', 'text/csv; charset=utf-8'],
  ['gif', 'image/gif'],
  ['gz', 'application/gzip'],
  ['htm', 'text/html; charset=utf-8'],
  ['html', 'text/html; charset=utf-8'],
  ['ico', 'image/x-icon'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['js', 'text/javascript; charset=utf-8'],
  ['json', 'application/json; charset=utf-8'],
  ['md', 'text/markdown; charset=utf-8'],
  ['mjs', 'text/javascript; charset=utf-8'],
  ['mp3', 'audio/mpeg'],
  ['mp4', 'video/mp4'],
  ['pdf', 'application/pdf'],
  ['png', 'image/png'],
  ['svg', 'image/svg+xml'],
  ['txt', 'text/plain; charset=utf-8'],
  ['wasm', 'application/wasm'],
  ['webm', 'video/webm'],
  ['webp', 'image/webp'],
  ['woff', 'font/woff'],
  ['woff2', 'font/woff2'],
  ['xml', 'application/xml; charset=utf-8'],
  ['zip', 'application/zip'],
]);

/** Errors that mean "there is no such file for this client". */
const MISSING = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG', 'EISDIR', 'ENXIO', 'EINVAL']);

function notFound(cause?: unknown): HttpError {
  return new HttpError(404, 'Not Found', { cause });
}

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Refuses names that could leave the root or mean something special on some platform. */
function checkRelative(file: string, dotfiles: boolean): void {
  if (/[\0\\]/.test(file) || (process.platform === 'win32' && file.includes(':'))) throw notFound();
  for (const segment of file.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') throw notFound();
    if (!dotfiles && segment.startsWith('.')) throw notFound();
  }
}

/** Opens a regular file, or throws a 404 `HttpError`. The caller closes the handle. */
export async function openFile(file: string, options: SendFileOptions): Promise<OpenFile> {
  let real: string;
  if (options.root === undefined) {
    if (!path.isAbsolute(file)) throw new TypeError('sendFile() needs an absolute path or the `root` option');
    if (file.split(/[/\\]/).includes('..')) throw new TypeError('sendFile() without `root` does not accept ".." in the path');
    real = file;
  } else {
    checkRelative(file, options.dotfiles ?? false);
    // A missing root is a mistake of the server, not of the client, so it is not a 404.
    const root = await realpath(options.root);
    try {
      real = await realpath(path.join(root, file));
    } catch (err) {
      throw asNotFound(err);
    }
    if (!isInside(root, real)) throw notFound();
    // Again for the real path: a link must not reveal a hidden file.
    if (!options.dotfiles && path.relative(root, real).split(path.sep).some((name) => name.startsWith('.'))) {
      throw notFound();
    }
  }

  let handle: FileHandle;
  try {
    // The resolved path has no symlink at its end unless someone swaps the file right now, which
    // NOFOLLOW catches. NONBLOCK keeps a named pipe from blocking the open.
    const noFollow = options.root === undefined ? 0 : (constants.O_NOFOLLOW ?? 0);
    handle = await open(real, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    throw asNotFound(err);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw notFound();
    const type = TYPES.get(path.extname(file).slice(1).toLowerCase()) ?? 'application/octet-stream';
    return { handle, size: stat.size, modified: stat.mtime, type };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

function asNotFound(err: unknown): unknown {
  return MISSING.has((err as NodeJS.ErrnoException).code ?? '') ? notFound(err) : err;
}

export interface ByteRange {
  start: number;
  /** Inclusive. */
  end: number;
}

/** Parses a Range header with one range. `undefined`: ignore it. `false`: not satisfiable. */
export function parseRange(header: string | undefined, size: number): ByteRange | false | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (match === null || (match[1] === '' && match[2] === '')) return undefined;
  const last = match[2] === '' ? size - 1 : Number(match[2]);
  if (match[1] === '') {
    if (last === 0 || size === 0) return false;
    return { start: Math.max(0, size - last), end: size - 1 };
  }
  const start = Number(match[1]);
  if (match[2] !== '' && last < start) return undefined;
  return start < size ? { start, end: Math.min(last, size - 1) } : false;
}

/** Builds an `attachment` Content-Disposition that is safe for any file name. */
export function contentDisposition(filename?: string): string {
  if (filename === undefined) return 'attachment';
  const name = path.posix.basename(filename.replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]|\p{Surrogate}/gu, '');
  if (name === '') return 'attachment';
  const fallback = name.replace(/[^\x20-\x7e]|["%\\]/g, '_');
  if (fallback === name) return `attachment; filename="${name}"`;
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
