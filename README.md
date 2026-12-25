<p align="center">
  <img src="https://raw.githubusercontent.com/jagadeesh32/guitar-framework/main/assets/banner.svg" alt="Guitar Framework: Express-style API, Rust core, for Node.js and Bun" width="820">
</p>

# Guitar Framework

[![npm version](https://img.shields.io/npm/v/guitar-framework)](https://www.npmjs.com/package/guitar-framework)
[![CI](https://github.com/jagadeesh32/guitar-framework/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jagadeesh32/guitar-framework/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/npm/l/guitar-framework)](https://github.com/jagadeesh32/guitar-framework/blob/main/LICENSE)

An Express-style web framework for Node.js and Bun, with its networking core in Rust. Rust handles HTTP, routing, CORS, rate limiting, static files, compression, TLS and WebSocket connections. Your handlers and middleware stay in JavaScript or TypeScript.

> **Before 1.0.** The API can still change between minor versions, and the framework has not seen much production use. Read the [limitations](#limitations) first.

## Install

```sh
npm install guitar-framework    # or: bun add guitar-framework
```

It needs Node.js 20 or newer, or Bun. Prebuilt binaries are included, so you do not need Rust:

| macOS | Linux with glibc | Windows |
| --- | --- | --- |
| arm64 (Apple silicon) | x64, arm64 | x64 |

Alpine Linux (musl) is not supported.

## Quick start

Save this as `server.mjs`:

```js
import { createApp } from 'guitar-framework'

const app = createApp()

app.get('/', () => 'Hello, world!')
app.get('/hello/:name', (req) => ({ hello: req.params.name }))

const { port } = await app.listen(3000)
console.log(`Listening on http://localhost:${port}`)
```

Start it with `node server.mjs`, then try it:

```console
$ curl localhost:3000/hello/Ada
{"hello":"Ada"}
```

Return a value and it is sent: strings as text, objects as JSON. TypeScript types are included, and path parameters are typed from the route. [Getting started](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/getting-started.md) has more.

## Examples

Each one is a complete program. Save it as `server.mjs` and run `node server.mjs`.

[JSON API](#json-api) · [Validation](#validation) · [WebSocket chat](#websocket-chat) · [Live updates](#live-updates) · [File upload](#file-upload) · [Rust-powered features](#rust-powered-features)

### JSON API

Routers group routes, and middleware protects them. Handlers can be async without a wrapper: throw, and the client gets a proper error response.

```js
import { bearerAuth, createApp, createRouter, HttpError, logger } from 'guitar-framework'

const guitars = new Map([
  ['1', { id: '1', name: 'Classical', strings: 6 }],
  ['2', { id: '2', name: 'Bass', strings: 4 }],
])

const api = createRouter()
api.use(bearerAuth({ token: process.env.API_TOKEN ?? 'dev-token' }))

api.get('/guitars', () => [...guitars.values()])

api.get('/guitars/:id', async (req) => {
  const guitar = guitars.get(req.params.id)
  if (!guitar) throw new HttpError(404, 'No such guitar')
  return guitar
})

const app = createApp()
app.use(logger())
app.use('/api', api)

await app.listen(3000)
```

```console
$ curl -H 'Authorization: Bearer dev-token' localhost:3000/api/guitars/2
{"id":"2","name":"Bass","strings":4}

$ curl -H 'Authorization: Bearer dev-token' localhost:3000/api/guitars/9
{"error":"No such guitar"}
```

### Validation

Put a schema between the path and the handler. This uses zod (`npm install zod`); valibot, arktype and any other [Standard Schema](https://standardschema.dev) library work too. In TypeScript, `req.body` gets its type from the schema.

```js
import { createApp } from 'guitar-framework'
import { z } from 'zod'

const Guitar = z.object({
  name: z.string().min(1),
  strings: z.number().int().min(1).max(18).default(6),
})

const app = createApp()

app.post('/guitars', { body: Guitar }, (req, res) => {
  res.status(201).json(req.body)
})

await app.listen(3000)
```

```console
$ curl -H 'Content-Type: application/json' -d '{"name":"Classical"}' localhost:3000/guitars
{"name":"Classical","strings":6}

$ curl -H 'Content-Type: application/json' -d '{"name":"Bass","strings":"four"}' localhost:3000/guitars
{"error":"Validation failed","issues":[{"in":"body","path":["strings"],"message":"Invalid input: expected number, received string"}]}
```

### WebSocket chat

Everyone in the same room sees every message.

```js
import { createApp } from 'guitar-framework'

const app = createApp()
const sockets = new Set()

app.ws('/rooms/:room', {
  open: (socket) => {
    sockets.add(socket)
    socket.json({ welcome: socket.req.params.room })
  },
  message: (socket, text) => {
    const { room } = socket.req.params
    for (const other of sockets) {
      if (other.req.params.room === room) other.json({ room, text: String(text) })
    }
  },
  close: (socket) => {
    sockets.delete(socket)
  },
})

await app.listen(3000)
```

Connect from another JavaScript program, here with Node.js 22 or newer, or Bun:

```js
const socket = new WebSocket('ws://localhost:3000/rooms/jazz')
socket.onopen = () => socket.send('Hello!')
socket.onmessage = (event) => console.log(event.data)
// {"welcome":"jazz"}
// {"room":"jazz","text":"Hello!"}
```

### Live updates

Server-sent events push data to a page, and the browser reconnects by itself. Open `http://localhost:3000` to watch the clock tick.

```js
import { createApp } from 'guitar-framework'

const app = createApp()

app.get('/', (req, res) => {
  res.html(`<!doctype html>
    <h1 id="clock">Connecting</h1>
    <script>
      new EventSource('/clock').onmessage = (event) => {
        document.getElementById('clock').textContent = JSON.parse(event.data).time
      }
    </script>`)
})

app.get('/clock', (req, res) => {
  const events = res.sse()
  const timer = setInterval(() => {
    events.send({ data: { time: new Date().toLocaleTimeString() } })
  }, 1000)
  events.onClose(() => clearInterval(timer))
})

await app.listen(3000)
```

### File upload

Uploads use the standard `FormData` and `File` types. Bodies over the limit are refused before your code runs.

```js
import { createApp, HttpError } from 'guitar-framework'

const app = createApp({ bodyLimit: 5 * 1024 * 1024 })

app.post('/upload', async (req) => {
  const file = (await req.formData()).get('file')
  if (!(file instanceof File)) throw new HttpError(400, 'Choose a file')
  return { name: file.name, bytes: file.size }
})

await app.listen(3000)
```

```console
$ echo 'E A D G B E' > tuning.txt
$ curl -F file=@tuning.txt localhost:3000/upload
{"name":"tuning.txt","bytes":12}
```

### Rust-powered features

These run in Rust. Requests they answer by themselves never reach JavaScript. This example needs a `public` directory next to it.

```js
import { createApp } from 'guitar-framework'

const app = createApp()

app
  .useCors({ origin: 'https://example.com' })
  .rateLimit({ max: 100, windowMs: 60_000 })
  .serveStatic('/public', './public', { public: true })
  .useCompression()
  .useSecurityHeaders()

app.get('/', () => ({ fast: true }))

await app.listen(3000)
```

Static files do not pass through your middleware. [Read why that matters](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/security.md#static-files-do-not-pass-through-middleware) before you serve private files.

There are more programs in [examples](https://github.com/jagadeesh32/guitar-framework/tree/main/examples), including login, HTTPS, plugins and testing.

**Also included:** plugins and hooks, signed cookies, file uploads and downloads, bearer and basic authentication, CSRF protection, request ids, HTTPS with HTTP/2, and graceful shutdown. There are no runtime dependencies.

## Documentation

| Guide | |
| --- | --- |
| [Getting started](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/getting-started.md) | Requirements, first server, TypeScript |
| [Routing](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/routing.md) | Paths, handlers, routers |
| [Middleware](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/middleware.md) | Rules, and what is included |
| [Request](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/request.md) and [Response](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/response.md) | Bodies, uploads, cookies, files, streams, server-sent events |
| [Validation](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/validation.md) | Schemas for requests and responses |
| [WebSockets](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/websockets.md) | Handlers, guards, limits |
| [Native features](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/native-features.md) | CORS, rate limit, static files, compression, security headers, TLS |
| [Plugins and hooks](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/plugins-and-hooks.md) | Extending the app |
| [Error handling](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/error-handling.md) | What clients see |
| [Security](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/security.md) | Defaults, and what is left to you |
| [Deployment](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/deployment.md) | Docker, proxies, shutdown, several cores |
| [Coming from Express](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/migrating-from-express.md) | Replacements and differences |
| [API reference](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/api-reference.md) | Every export and option |

What changed in each version is in the [changelog](https://github.com/jagadeesh32/guitar-framework/blob/main/CHANGELOG.md).

## Benchmark

Requests per second for one process, on an Apple M2 (8 cores) with Node 24.15, Bun 1.3 and wrk (4 threads, 100 connections). "Per core" divides that by the CPU cores the server used. Servers run on Node.js unless marked.

| Server | `/json` req/s | per core | `/users/:id` req/s | per core | p99 | vs Express |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| uWebSockets.js | 241,924 | 244,232 | 229,942 | 231,817 | 0.8 ms | 4.0x |
| **Guitar Framework (Bun)** | 200,717 | 170,351 | 192,902 | 158,888 | 0.7 ms | 3.3x |
| **Guitar Framework** | 199,850 | 165,310 | 189,559 | 147,151 | 0.7 ms | 3.3x |
| Bun.serve (Bun) | 177,234 | 178,081 | 133,782 | 133,846 | 1.4 ms | 2.9x |
| Elysia (Bun) | 162,500 | 162,949 | 138,511 | 138,556 | 1.4 ms | 2.7x |
| Hono (Bun) | 152,023 | 152,671 | 135,290 | 135,434 | 1.4 ms | 2.5x |
| hyper-express | 121,071 | 120,481 | 113,515 | 112,942 | 1.7 ms | 2.0x |
| `node:http` | 88,732 | 87,944 | 81,213 | 80,150 | 2.4 ms | 1.5x |
| Fastify | 84,829 | 83,974 | 82,543 | 81,789 | 2.1 ms | 1.4x |
| Hono | 79,682 | 78,650 | 78,093 | 77,068 | 2.5 ms | 1.3x |
| Express | 60,989 | 60,231 | 56,710 | 56,065 | 3.5 ms | 1.0x |
| Koa | 60,066 | 59,171 | 53,814 | 52,942 | 3.7 ms | 1.0x |
| NestJS | 50,877 | 50,242 | 47,960 | 47,383 | 4.1 ms | 0.8x |

- Guitar Framework uses about 1.25 cores, because networking runs on a thread of its own. The others use one.
- uWebSockets.js is the fastest. Bun's own server is ahead per core on `/json`, and behind on `/users/:id`.
- Values are averages of two passes in opposite orders, which agreed within 4%, with no failed requests. p99 is the worst of the two routes and passes. "vs Express" compares `/json` req/s.
- All servers return identical responses. Express and NestJS run without `ETag` and `X-Powered-By`, which makes them slightly faster than by default.
- The load generator shares the machine with the server, and the handlers do almost no work. In an application that queries a database, the differences are much smaller.

[How to run it yourself](https://github.com/jagadeesh32/guitar-framework/blob/main/benchmark/README.md)

## Limitations

- **Most Express middleware from npm does not work**, because `req` and `res` are not Node.js streams. [Coming from Express](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/migrating-from-express.md) lists replacements.
- **Static files bypass JavaScript.** Middleware, hooks and compression do not apply to them.
- **Request bodies are held in memory**, up to `bodyLimit` (1 MiB by default), including uploads.
- **One JavaScript thread runs all handlers.** CPU-heavy handlers delay every other request that needs JavaScript, as in Express.
- **Processes cannot share a port.** `node:cluster` workers fail with `EADDRINUSE`. To use more cores for handlers, [run one port per process](https://github.com/jagadeesh32/guitar-framework/blob/main/docs/deployment.md#using-all-cores) behind a proxy.
- **A disconnect is noticed only while streaming.** `req.signal` does not fire for a handler that has not started its response.
- **WebSocket guards run after the handshake**, so a refused client sees close code 1008 instead of an HTTP error. There is no message compression and no built-in publish/subscribe.
- **Rate limits are per process**, kept in memory, and reset on restart.
- **There are no template engines.** Render to a string and pass it to `res.html()`.

## Contributing

[CONTRIBUTING.md](https://github.com/jagadeesh32/guitar-framework/blob/main/CONTRIBUTING.md) explains how to build from source and how the code is organized. Report vulnerabilities as described in [SECURITY.md](https://github.com/jagadeesh32/guitar-framework/blob/main/SECURITY.md).

## License

[MIT](https://github.com/jagadeesh32/guitar-framework/blob/main/LICENSE)
