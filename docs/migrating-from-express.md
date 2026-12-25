<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Coming from Express

The API looks like Express, but `req` and `res` are not Node.js streams. Packages that expect `req.pipe()`, `res.setHeader()` or `res.on()` do not work, and that includes most Express middleware from npm. Check which ones you depend on first.

## Replacements

| Express | Guitar Framework |
| --- | --- |
| `express()` | `createApp()` |
| `express.Router()` | `createRouter()` |
| `express.json()`, `express.urlencoded()`, `express.text()` | Built in |
| `multer` | [`await req.formData()`](request.md#uploads), in memory |
| `cookie-parser` | `req.cookies`, `req.signedCookies` |
| `express.static()` | [`app.serveStatic()`](native-features.md#static-files), outside the middleware chain |
| `cors`, `helmet`, `compression` | `useCors()`, `useSecurityHeaders()`, `useCompression()` |
| `express-rate-limit`, `morgan` | `rateLimit()`, `logger()` |
| `app.use((err, req, res, next) => ...)` | `app.onError((err, req, res) => ...)` |
| Last `app.use()` as 404 handler | `app.notFound()` |
| `app.locals`, `res.locals` | A [decoration](plugins-and-hooks.md#decorations), `req.state` |
| `res.on('finish', ...)` | `res.onFinish(...)` or `app.onResponse(...)` |
| `app.set('trust proxy', ...)` | `createApp({ trustProxy: true })` |
| `res.render()` | Render to a string, then `res.html()` |

## An example

Express:

```js
const express = require('express')
const app = express()
app.use(express.json())
app.use('/public', express.static('public'))

app.post('/users', async (req, res, next) => {
  try {
    res.status(201).json(await createUser(req.body))
  } catch (err) {
    next(err)
  }
})

app.use((req, res) => res.status(404).json({ error: 'Not found' }))
app.use((err, req, res, next) => res.status(500).json({ error: 'Failed' }))
app.listen(3000)
```

Guitar Framework:

```ts
import { createApp } from 'guitar-framework'

const app = createApp()
app.serveStatic('/public', './public')

app.post('/users', async (req, res) => {
  res.status(201).json(await createUser(req.body))
})

app.notFound((req, res) => res.json({ error: 'Not found' }))
app.onError((err, req, res) => res.json({ error: 'Failed' }))
await app.listen(3000)
```

## What behaves differently

**Routing**

- The most specific route wins, not the first one registered. Two handlers for the same method and path are an error, and there is no `next('route')`.
- `app.all('/admin/*path', guard)` does not guard a more specific route such as `/admin/users`, because only that route runs. Use `app.use('/admin', guard)`.
- Paths are case-sensitive, and a trailing slash matters unless `trailingSlash` is `'ignore'`. Regular expressions and optional segments are not supported.
- `req.path` is the full path inside routers too. There is no `req.baseUrl`. Parameters of a mount path are always merged.
- Routes cannot be added after `listen()`.

**Handlers and middleware**

- Return values are sent, and rejected promises are handled.
- `next()` after a response has been sent does not run the handler.
- Middleware does not run for static files.

**Responses**

- `res.send('text')` sends plain text. Use `res.html()` for HTML.
- `json()`, `send()` and `end()` return nothing, so they end a chain of calls.
- `res.sendStatus()`, `res.format()`, `res.jsonp()` and `res.links()` do not exist.
- Responses from handlers have no automatic `ETag`. `sendFile()` and static files do.

**Security**

- A cookie is `HttpOnly` and `SameSite=Lax` unless you say otherwise. Signed cookies use another format, so existing ones become invalid.
- An error's `status` and message reach the client only from `HttpError`, or with `expose: true`.
- `trustProxy` is on or off. It uses only the address added by the nearest proxy.
