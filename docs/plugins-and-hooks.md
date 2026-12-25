<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Plugins and hooks

## Plugins

A plugin is a function that extends an app. It can be async, for example to open a connection.

```ts
import type { Plugin } from 'guitar-framework'

declare module 'guitar-framework' {
  interface RequestDecorations {
    db: Database
  }
}

const database: Plugin<{ url: string }> = async (app, { url }) => {
  const db = await connect(url)
  app.decorateRequest('db', { get: () => db })
  app.onClose(() => db.close())
}

app.register(database, { url: 'postgres://localhost/app' })
app.get('/users', (req) => req.db.query('select * from users'))
```

- The plugin gets an app of its own. Routes and middleware it adds take effect where `register` was called, even after an `await`.
- `listen()` waits for async plugins, and rejects if one fails.
- Middleware added by a plugin applies to routes registered after it, in the plugin and in the app.

## Decorations

`decorateRequest(name, value)` and `decorateResponse(name, value)` add a member to every request or response. The value is a primitive, a method, or `{ get }`, which is computed on first use, once per request.

```ts
import { createApp } from 'guitar-framework'

declare module 'guitar-framework' {
  interface RequestDecorations {
    locale: string
  }
  interface ResponseDecorations {
    ok(data: unknown): void
  }
}

const app = createApp()
app.decorateRequest('locale', { get: (req) => req.get('accept-language')?.slice(0, 2) ?? 'en' })
app.decorateResponse('ok', function (data) {
  this.json({ ok: true, data })
})

app.get('/', (req, res) => res.ok({ locale: req.locale }))
```

Type `req.state` the same way, by extending `RequestState`.

## Hooks

| Hook | Runs |
| --- | --- |
| `onRequest((req, res) => ...)` | Before all middleware. If it sends a response, the request goes no further. |
| `onResponse((req, res, ms) => ...)` | After each response sent from JavaScript, or when its stream ends |
| `onError((err, req, res) => ...)` | For each error, see [Error handling](error-handling.md) |
| `onClose(() => ...)` | When the app has closed. The last hook added runs first. |

```ts
app.onResponse((req, res, ms) => {
  if (ms > 500) console.warn(`${req.method} ${req.path} took ${ms.toFixed()} ms`)
})
```

Hooks do not see requests that Rust answers by itself: static files, CORS preflights, rate-limited requests and 405 responses.
