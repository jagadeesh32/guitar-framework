import type { Bridge } from './native.js';
import type { GuitarRequest } from './request.js';
import type { GuitarResponse } from './response.js';
import type { BodyParser, Handler, ResponseHook } from './types.js';

/** What requests and responses need from their app. */
export interface AppContext {
  readonly bridge: Bridge;
  readonly secrets: readonly string[];
  readonly allowPoisonedJson: boolean;
  readonly bodyParsers: ReadonlyMap<string, BodyParser> | undefined;
  readonly responseHooks: readonly ResponseHook[] | undefined;
  /** Responses being streamed, by request id. */
  readonly streams: Map<number, GuitarResponse>;
  stringify: (value: unknown) => string | undefined;
  /**
   * Answers a failed request. Never throws; the promise, present when `onError` is async, never
   * rejects. `fromResponse` says that the response itself could not be sent.
   */
  fail(err: unknown, req: GuitarRequest, res: GuitarResponse, fromResponse?: boolean): Promise<void> | undefined;
  /** Runs a route handler and sends what it returns. Never throws or rejects. */
  invoke(handler: Handler<any, any, any, any>, req: GuitarRequest, res: GuitarResponse): Promise<void> | undefined;
  /** Answers a request that no route handles. Never throws or rejects. */
  notFound(req: GuitarRequest, res: GuitarResponse): Promise<void> | undefined;
}

export const noop = (): void => undefined;

export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

export function toBuffer(data: Uint8Array): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

export function checkInteger(name: string, value: number, min: number, max = 0xffff_ffff): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}, got ${value}`);
  }
  return value;
}
