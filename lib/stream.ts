import { Readable } from 'node:stream';
import { noop, toBuffer } from './internal.js';

export type StreamChunk = string | Uint8Array;
export type StreamSource = Readable | ReadableStream<StreamChunk> | AsyncIterable<StreamChunk>;

/** Uniform view of the things `res.stream()` accepts. */
export interface ChunkReader {
  next(): Promise<IteratorResult<unknown>>;
  /** Releases the source, also while a `next()` is waiting. Never throws. */
  cancel(): void;
}

export function openSource(source: StreamSource): ChunkReader {
  if (source instanceof Readable) {
    // Destroying a source can surface an error after the iterator stopped listening.
    source.on('error', noop);
    const iterator = source[Symbol.asyncIterator]();
    return { next: () => iterator.next(), cancel: () => void source.destroy() };
  }
  if (source instanceof ReadableStream) {
    const reader = source.getReader();
    return {
      next: () => reader.read() as Promise<IteratorResult<unknown>>,
      cancel: () => void reader.cancel().catch(noop),
    };
  }
  if (typeof source === 'object' && source !== null && Symbol.asyncIterator in source) {
    const iterator = source[Symbol.asyncIterator]();
    return {
      next: async () => iterator.next(),
      cancel: () => {
        // An async generator runs its `finally` blocks once its current await settles.
        void (async () => iterator.return?.())().catch(noop);
      },
    };
  }
  throw new TypeError('res.stream() needs a Readable, a ReadableStream or an async iterable');
}

export function toChunk(chunk: unknown): string | Buffer {
  if (typeof chunk === 'string') return chunk;
  if (chunk instanceof Uint8Array) return toBuffer(chunk);
  throw new TypeError(`A response stream carries strings and binary data, not ${chunk === null ? 'null' : typeof chunk}`);
}
