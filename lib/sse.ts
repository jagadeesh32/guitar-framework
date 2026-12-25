import { checkInteger } from './internal.js';

export interface SseOptions {
  /** Interval of the comments that keep idle connections open. Default 15000; 0 disables them. */
  heartbeatMs?: number;
  /**
   * Data that may wait for a client that reads too slowly, in bytes. Beyond it the connection is
   * cut. Default 1 MiB.
   */
  maxBufferedBytes?: number;
}

export interface SseEvent {
  /** Sent as is when it is a string, otherwise as JSON. */
  data?: unknown;
  event?: string;
  id?: string | number;
  /** Reconnection delay for the client in milliseconds. */
  retry?: number;
}

/** What an event stream needs from its response. */
export interface SseTarget {
  write(text: string): true | Promise<boolean>;
  end(abort: boolean): void;
  onClose(callback: () => void): void;
}

const LINE_BREAK = /\r\n|\r|\n/;

const oneLine = (text: string): string => text.replace(/[\r\n\0]/g, '');

/** Formats an event. Line breaks can only ever produce more `data:` lines, not other fields. */
export function formatEvent(event: SseEvent): string {
  let text = '';
  if (event.event !== undefined) text += `event: ${oneLine(String(event.event))}\n`;
  if (event.id !== undefined) text += `id: ${oneLine(String(event.id))}\n`;
  if (event.retry !== undefined) text += `retry: ${checkInteger('retry', event.retry, 0)}\n`;
  if (event.data !== undefined) {
    const data = typeof event.data === 'string' ? event.data : (JSON.stringify(event.data) ?? '');
    for (const line of data.split(LINE_BREAK)) text += `data: ${line}\n`;
  }
  return `${text}\n`;
}

/** Server-sent events stream, created with `res.sse()`. */
export class SseStream {
  readonly #target: SseTarget;
  readonly #onClose: (() => void)[] = [];
  #timer: NodeJS.Timeout | undefined;
  #closed = false;
  #waiting = false;
  readonly #maxBuffered: number;
  /** Bytes written since the connection stopped accepting data. */
  #buffered = 0;

  /** @internal */
  constructor(target: SseTarget, open: boolean, options: SseOptions) {
    this.#target = target;
    const interval = checkInteger('heartbeatMs', options.heartbeatMs ?? 15_000, 0, 0x7fff_ffff);
    this.#maxBuffered = checkInteger('maxBufferedBytes', options.maxBufferedBytes ?? 1024 * 1024, 0);
    if (!open) {
      this.#closed = true;
      return;
    }
    target.onClose(() => this.#stop());
    if (interval > 0) {
      this.#timer = setInterval(() => {
        // A client that does not read must not be sent ever more heartbeats.
        if (!this.#waiting) void this.comment('');
      }, interval);
      this.#timer.unref();
    }
  }

  /** `true` once the client left or `close()` was called. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Sends an event. Await the result to respect a slow client: it resolves with `false` when the
   * stream is closed.
   */
  send(event: SseEvent): true | Promise<boolean> {
    return this.#write(formatEvent(event));
  }

  /** Sends a comment, which clients ignore. */
  comment(text: string): true | Promise<boolean> {
    return this.#write(`${text.split(LINE_BREAK).map((line) => `: ${line}`).join('\n')}\n\n`);
  }

  /** Calls back once when the stream closes, at once if it already has. */
  onClose(callback: () => void): this {
    if (this.#closed) callback();
    else this.#onClose.push(callback);
    return this;
  }

  close(): void {
    if (!this.#closed) this.#target.end(false);
  }

  #write(text: string): true | Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    if (this.#waiting) {
      this.#buffered += Buffer.byteLength(text);
      if (this.#buffered > this.#maxBuffered) {
        this.#target.end(true);
        return Promise.resolve(false);
      }
    }
    const result = this.#target.write(text);
    if (result !== true && !this.#waiting) {
      this.#waiting = true;
      void result.then(() => {
        this.#waiting = false;
        this.#buffered = 0;
      });
    }
    return result;
  }

  #stop(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    for (const callback of this.#onClose) callback();
  }
}
