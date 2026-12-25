<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Native features

These run in Rust. Requests they answer never reach JavaScript.

```ts
app
  .rateLimit({ max: 100, windowMs: 60_000 })
  .useCors({ origin: ['https://example.com'], credentials: true, maxAge: 600 })
  .serveStatic('/public', './public')
  .useCompression()
  .useSecurityHeaders()
```

The order in which you call them does not matter. It is always: rate limit, CORS preflight, routes and WebSockets, static files, then unmatched requests.

## CORS

`useCors(options?)`

| Option | Default | |
| --- | --- | --- |
| `origin` | `*` | Origin, or array of origins, that may read responses |
| `methods` | GET, HEAD, PUT, PATCH, POST, DELETE | |
| `allowedHeaders` | whatever the browser asks for | Request headers a page may send |
| `exposedHeaders` | none | Response headers a page may read |
| `credentials` | `false` | Allow cookies. Needs an explicit `origin`. |
| `maxAge` | none | Seconds a browser may remember the answer |

CORS lets other sites read your responses. It does not stop them from sending requests; see [`csrf()`](middleware.md#included-middleware).

## Rate limit

`rateLimit({ max, windowMs, trustProxy? })` allows each client address `max` requests per `windowMs` milliseconds. Beyond that the answer is a 429 with `Retry-After`. Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`.

`trustProxy` defaults to the app's option. Behind a proxy it is needed: otherwise all clients share the proxy's address and one limit. See [Deployment](deployment.md#behind-a-proxy).

IPv6 clients are counted by their /64 network, because one client usually has all of its addresses. There is one limit for the whole app. Counters are kept in memory per process, and are lost on restart. For limits per user or route, write a middleware with a shared store.

## Static files

`serveStatic(prefix, dir, { public? })` serves the files of an existing directory, with ETag, conditional and range requests.

- Routes take precedence over files.
- A directory serves its `index.html`.
- Hidden files, and links that lead out of the directory, are not served.
- Files are sent with `Cache-Control: public, max-age=0`, so browsers ask each time whether a file has changed.

**Middleware and hooks do not run for static files.** If the app has middleware without a path, `onRequest` hooks, or middleware whose path overlaps the mount, `listen()` fails. Pass `{ public: true }` to confirm that anyone may read the files:

```ts
app.use(logger())
app.serveStatic('/public', './public', { public: true })
```

Serve protected files from a route with [`res.sendFile()`](response.md#files).

## Compression

`useCompression({ threshold?, gzip?, brotli? })` compresses text-like responses of at least `threshold` bytes (1024) with Brotli or gzip, depending on what the client accepts. Set `gzip` or `brotli` to `false` to turn one off.

Streams and static files are not compressed. Neither are responses that have a `Content-Encoding`, or `Cache-Control: no-transform`.

Read about [secrets in compressed pages](security.md#compression-and-secrets) before turning this on for pages with CSRF tokens.

## Security headers

`useSecurityHeaders(options?)` adds these headers. A header set by the handler wins. Each option takes another value, or `false` to leave the header out.

| Option | Header | Default |
| --- | --- | --- |
| `contentSecurityPolicy` | `Content-Security-Policy` | `default-src 'self'; base-uri 'self'; frame-ancestors 'self'; object-src 'none'` |
| `hsts` | `Strict-Transport-Security`, over TLS only | `max-age=31536000` |
| `frameOptions` | `X-Frame-Options` | `SAMEORIGIN` |
| `referrerPolicy` | `Referrer-Policy` | `no-referrer` |
| `crossOriginOpenerPolicy` | `Cross-Origin-Opener-Policy` | `same-origin` |
| `crossOriginResourcePolicy` | `Cross-Origin-Resource-Policy` | `same-origin` |
| `noSniff` | `X-Content-Type-Options: nosniff` | `true` |
| `permissionsPolicy` | `Permissions-Policy` | not sent |

The default policy blocks inline scripts and styles and anything from other domains, so pages that use them need their own:

```ts
app.useSecurityHeaders({
  contentSecurityPolicy: "default-src 'self'; img-src 'self' https://images.example.com",
})
```

For files or an API that other sites load, set `crossOriginResourcePolicy: 'cross-origin'`.

## TLS

```ts
import { readFileSync } from 'node:fs'

const app = createApp({
  tls: { cert: readFileSync('cert.pem'), key: readFileSync('key.pem') },
})
await app.listen(443)
```

`cert` is the certificate chain, with your own certificate first. Both are PEM, as strings or Buffers. Clients can use HTTP/1.1 or HTTP/2 over TLS 1.2 or 1.3. There is no redirect from HTTP, and a renewed certificate needs a restart. Many deployments leave TLS to a [proxy](deployment.md#behind-a-proxy).
