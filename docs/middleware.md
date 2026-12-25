<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Middleware

Middleware runs before the handler. It either responds or calls `next()`.

```ts
app.use(async (req, res, next) => {
  const start = performance.now()
  await next()
  console.log(req.path, performance.now() - start)
})

app.use('/admin', (req, res, next) => {
  if (!isAdmin(req)) throw new HttpError(403)
  return next()
})

app.get('/admin/report', loadReport, (req) => req.state.report)
```

## Rules

- Middleware applies to routes registered **after** it. With a path, it applies to that path and everything below it.
- `next()` returns a promise that resolves when everything after the middleware has run. It never rejects: errors go to [`onError`](error-handling.md). Set headers before calling `next()`, because the response has usually been sent when it resolves.
- `next(err)`, a throw and a rejected promise all fail the request. So does calling `next()` twice.
- If a middleware responds and also calls `next()`, the handler does not run, and the mistake is logged.
- Middleware that does neither ends in the handler timeout and a 504.
- Pass data on through `req.state`.
- Once an app has middleware, hooks or a `notFound` handler, unmatched requests pass through them too. 405 responses do not.

## Paths

The path given to `use()` can contain parameters but no wildcard.

Because middleware is often a guard, it is compared broadly: case is ignored, and the path is checked decoded, with repeated slashes, encoded slashes and dot segments both kept and resolved. `use('/admin')` therefore also covers `/%61dmin`, `/Admin` and `//admin`, even when they reach a route such as `/:section`.

## Static files

Rust serves static files, so middleware does not see them. If your middleware would seem to cover a [static mount](native-features.md#static-files), `listen()` fails until you pass `{ public: true }` to `serveStatic()`.

## Included middleware

```ts
import { basicAuth, bearerAuth, csrf, logger, requestId } from 'guitar-framework'

app.use(requestId(), logger())
app.use('/api', bearerAuth({ verify: (token) => verifyJwt(token) }))
app.use('/metrics', basicAuth({ users: { ops: 'replace-me' } }))
app.use('/account', csrf())
```

| Function | Purpose |
| --- | --- |
| `bearerAuth({ token })` or `({ verify })` | Requires `Authorization: Bearer`. A truthy result of `verify` is accepted and becomes `req.state.user`. |
| `basicAuth({ users })` or `({ verify })` | Requires a user name and password. The name becomes `req.state.user`. Use it over TLS only. |
| `csrf({ origins? })` | Rejects cross-site `POST`, `PUT`, `PATCH` and `DELETE` requests, judged by `Sec-Fetch-Site` and `Origin` |
| `requestId({ header?, trustHeader?, generate? })` | Sets `req.state.requestId` and the `X-Request-Id` response header |
| `logger({ write? })` | Logs method, path, status and time. Query strings are left out, because they can contain secrets. |

Fixed credentials are compared in constant time. `safeEqual(a, b)` does the same in your own checks. `logger` takes a function to write structured logs:

```ts
app.use(logger({ write: (entry) => console.log(JSON.stringify(entry)) }))
```

An entry has `method`, `path`, `status`, `ms`, `ip` and `requestId`.

CORS, rate limiting, compression and security headers are not middleware but [native features](native-features.md). Most Express middleware from npm does not work, see [Coming from Express](migrating-from-express.md).
