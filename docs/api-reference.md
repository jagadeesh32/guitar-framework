<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# API reference

Everything `guitar-framework` exports. `createApp` is also the default export.

## App

### `createApp(options?)`

Returns a `GuitarApp`.

| Option | Default | Meaning |
| --- | --- | --- |
| `bodyLimit` | 1 MiB | Largest accepted request body in bytes |
| `handlerTimeoutMs` | 30000 | Time to respond before the client gets a 504. 0 turns it off. |
| `keepAliveTimeoutMs` | 30000 | How long an idle connection stays open |
| `maxConnections` | 0 | Open connections beyond this are refused. 0 means no limit. |
| `ioThreads` | 1 | Network threads, 1 to 64 |
| `trailingSlash` | `'strict'` | `'ignore'` treats `/a` and `/a/` as one path |
| `trustProxy` | `false` | Believe `X-Forwarded-For` and `X-Forwarded-Proto`, see [Security](security.md#trustproxy) |
| `tls` | none | `{ cert, key }`, see [TLS](native-features.md#tls) |
| `secrets` | none | Keys for [signed cookies](response.md#cookies), at least 16 characters each |
| `protoPoisoning` | `'error'` | `'allow'` accepts JSON with `__proto__` or `constructor.prototype` keys |
| `handleSignals` | `true` | Shut down gracefully on `SIGINT` and `SIGTERM` |
| `shutdownGraceMs` | 10000 | How long shutdown waits for requests in progress |

### Starting and stopping

| Method | |
| --- | --- |
| `listen(port, host?, callback?)` | Start. Resolves with `{ port, host }`. The host defaults to `0.0.0.0`, which accepts connections from other machines. Port 0 picks a free port. |
| `close(graceMs?)` | Stop accepting connections, wait for requests in progress, then run the `onClose` hooks |

### Configuration

All of these return the app, and throw after `listen()`.

| Method | |
| --- | --- |
| `useCors(options?)` | [CORS](native-features.md#cors) |
| `rateLimit({ max, windowMs, trustProxy? })` | [Rate limit](native-features.md#rate-limit) per client address |
| `serveStatic(prefix, dir, { public? })` | [Static files](native-features.md#static-files) |
| `useCompression({ threshold?, gzip?, brotli? })` | [Compression](native-features.md#compression). Defaults: 1024, `true`, `true`. |
| `useSecurityHeaders(options?)` | [Security headers](native-features.md#security-headers) |
| `register(plugin, options?)` | [Plugins](plugins-and-hooks.md) |
| `decorateRequest(name, value)`, `decorateResponse(name, value)` | [Decorations](plugins-and-hooks.md#decorations) |
| `onRequest(hook)`, `onResponse(hook)`, `onClose(hook)` | [Hooks](plugins-and-hooks.md#hooks) |
| `onError(handler)` | [Error handling](error-handling.md) |
| `notFound(handler)` | Answer unmatched requests |
| `setBodyParser(type, parser)` | [Body parsers](request.md#body) |
| `setSerializer(fn)` | Replace `JSON.stringify` |

The app also has all methods of a router.

## Router

`createRouter()` returns a `GuitarRouter`. See [Routing](routing.md).

| Method | |
| --- | --- |
| `get`, `post`, `put`, `patch`, `delete`, `head`, `options`, `all` | `(path, schemas?, ...middleware, handler)` |
| `route(path)` | Returns a `RouteBuilder` with the same methods, without the path |
| `use(path?, ...middleware)` | Add [middleware](middleware.md) or routers |
| `ws(path, handlers, options?)` | [WebSockets](websockets.md) |

## Request and response

`GuitarRequest`, see [Request](request.md): `method`, `path`, `originalUrl`, `params`, `query`, `headers`, `get()`, `body`, `rawBody`, `formData()`, `is()`, `ip`, `secure`, `protocol`, `hostname`, `cookies`, `signedCookies`, `state`, `signal`.

`GuitarResponse`, see [Response](response.md): `status()`, `header()`, `set()`, `get()`, `removeHeader()`, `vary()`, `type()`, `cookie()`, `clearCookie()`, `attachment()`, `json()`, `send()`, `html()`, `redirect()`, `sendFile()`, `download()`, `write()`, `end()`, `stream()`, `sse()`, `onFinish()`, `headersSent`, `statusCode`.

Both classes are exported for `instanceof` and types. The framework creates the instances.

## Errors

| Export | |
| --- | --- |
| `new HttpError(status, message?, { headers?, cause? })` | An [error](error-handling.md) for the client |
| `ValidationError` | The 422 for [invalid requests](validation.md#invalid-requests), with `issues` |

## Middleware

| Function | Options |
| --- | --- |
| `bearerAuth(options)` | `token` (string or array) or `verify(token, req)`; `realm` |
| `basicAuth(options)` | `users` (passwords by name) or `verify(user, password, req)`; `realm` |
| `csrf(options?)` | `origins`: other origins that may send unsafe requests |
| `requestId(options?)` | `header` (`x-request-id`), `trustHeader` (`false`), `generate` (a random UUID) |
| `logger(options?)` | `write(entry)`: replaces the line on standard output |
| `safeEqual(a, b)` | Not a middleware: compares two strings in constant time |

## Types

| Area | Types |
| --- | --- |
| App | `AppOptions`, `ServerOptions`, `ListenAddress`, `ListenCallback`, `Plugin`, `Decoration` |
| Handlers | `Handler`, `Middleware`, `Next`, `ErrorHandler`, `RequestHook`, `ResponseHook`, `BodyParser` |
| Requests | `RouteParams`, `Query`, `RequestHeaders`, `HeaderValue` |
| To extend | `RequestDecorations`, `ResponseDecorations`, `RequestState` |
| Routing | `RouteBuilder`, `RouteSchemas`, `ValidatedHandler` |
| Validation | `StandardSchema`, `StandardResult`, `StandardIssue`, `ValidationIssue`, `ValidationLocation` |
| Responses | `CookieOptions`, `SendFileOptions`, `StreamSource`, `StreamChunk`, `SseOptions`, `SseEvent`, `SseStream` |
| WebSockets | `GuitarSocket`, `WebSocketHandlers`, `WebSocketOptions` |
| Native features | `CorsOptions`, `RateLimitOptions`, `StaticOptions`, `CompressionOptions`, `SecurityHeadersOptions` |
| Middleware | `BearerAuthOptions`, `BasicAuthOptions`, `CsrfOptions`, `RequestIdOptions`, `LoggerOptions`, `LogEntry` |
| Errors | `HttpErrorOptions` |
