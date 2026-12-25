import { createApp } from './app.js';

export { createApp, GuitarApp, type Plugin } from './app.js';
export { createRouter, GuitarRouter, type RouteBuilder } from './router.js';
export { GuitarRequest } from './request.js';
export { GuitarResponse } from './response.js';
export { HttpError, ValidationError, type HttpErrorOptions, type ValidationIssue, type ValidationLocation } from './errors.js';
export type { CookieOptions } from './cookies.js';
export type { SendFileOptions } from './files.js';
export type { SseEvent, SseOptions, SseStream } from './sse.js';
export type { StreamChunk, StreamSource } from './stream.js';
export type { GuitarSocket, WebSocketHandlers } from './websocket.js';
export {
  basicAuth,
  bearerAuth,
  csrf,
  logger,
  requestId,
  safeEqual,
  type BasicAuthOptions,
  type BearerAuthOptions,
  type CsrfOptions,
  type LogEntry,
  type LoggerOptions,
  type RequestIdOptions,
} from './middleware.js';
// A star export, so that the decoration interfaces can be extended through this module.
export * from './types.js';

export default createApp;
