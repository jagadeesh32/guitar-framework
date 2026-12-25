<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Security

To report a vulnerability, see [SECURITY.md](../SECURITY.md). Guitar Framework is young and has had no independent security audit.

## Always on

- Middleware for a path also covers [other spellings](middleware.md#paths) of that path, and applies to WebSockets.
- JSON bodies with keys that could change an object's prototype get a 400. `__proto__` keys are dropped from queries, forms, parameters and headers.
- Header values with line breaks are refused, cookie names and attributes are checked, and events cannot contain forged fields.
- Error details are logged, not sent.
- Bodies (1 MiB), handler time (30 seconds), idle connections (30 seconds) and WebSocket messages (1 MiB, 300 seconds each, 100 control frames per second) are limited.
- Requests that arrive while too many are already waiting for JavaScript (65,536 requests or 64 MiB) get a 503, so a busy app does not collect them without end.
- Request bodies must arrive within 300 seconds, with no pause over 30 seconds. Clients that stop reading a response are disconnected after 30 seconds. On an HTTP/2 connection where other streams still progress, that takes up to 300 seconds.
- Requests with a missing, duplicate or mismatched `Host` get a 400.
- Proxy headers are ignored unless `trustProxy` is set.
- Cookies are `HttpOnly` and `SameSite=Lax` by default.
- WebSockets accept browsers only from the same host by default, and on secure connections only from an `https` origin.

## Turn on what you need

```ts
const app = createApp({ secrets: [cookieSecret], maxConnections: 10_000 })

app.useSecurityHeaders().rateLimit({ max: 300, windowMs: 60_000 })
app.use(csrf())
app.use('/api', bearerAuth({ verify: (token) => verifyJwt(token) }))
```

- [`useSecurityHeaders()`](native-features.md#security-headers), [`rateLimit()`](native-features.md#rate-limit), [`csrf()`, `bearerAuth()` and `basicAuth()`](middleware.md#included-middleware), and [signed cookies](response.md#cookies).
- `csrf()` when you use cookies for sign-in. It never blocks `GET`, so a `GET` route must not change anything.
- `maxConnections`, because the default is no limit.

## Left to you

- Escaping values you put into HTML. `res.html()` sends the string as it is.
- Authorization: whether this user may see that record.
- Rate limits per user, and limits on sign-in attempts.
- Checking redirect targets that come from the client.
- Validating input, for which there are [schemas](validation.md).

## Static files do not pass through middleware

Rust serves the files of `serveStatic()` directly. Authentication middleware does **not** protect them. `listen()` fails when middleware or an `onRequest` hook would seem to cover a mount; `{ public: true }` is your confirmation that anyone may read the files. Serve protected files from a route with [`res.sendFile()`](response.md#files).

## Guard paths with `use`

`app.all('/admin/*path', guard)` runs only when no more specific route matches, so it does not protect `/admin/users`. Use `app.use('/admin', guard)`, and register it before the routes.

## `trustProxy`

With `trustProxy: true`, `req.ip` and the rate limit use the right-most address in `X-Forwarded-For`, and `req.secure` uses `X-Forwarded-Proto`. Set it only if every request comes through your proxy. Otherwise clients can choose their own address and avoid the rate limit.

Behind two proxies, the right-most address is that of the outer proxy, not the client.

`req.hostname` always comes from the client. Do not build links in emails from it.

## Compression and secrets

If a compressed response contains both a secret, such as a CSRF token, and text the client can choose, an attacker who can watch its size may be able to guess the secret (the BREACH attack). Send such responses uncompressed:

```ts
app.get('/form', (req, res) => {
  res.header('Cache-Control', 'no-transform').html(renderForm(req))
})
```

## Uploads and large bodies

Bodies are held in memory. The worst case is about `bodyLimit` times the number of simultaneous requests, so raise `bodyLimit` with care and set `maxConnections`.
