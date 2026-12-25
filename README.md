# Guitar Framework

An Express-inspired web framework for Node.js and Bun. HTTP parsing, routing, CORS, rate limiting and static files run in Rust (hyper, tokio, matchit). Your handlers stay in JavaScript or TypeScript.

```ts
import { createApp } from 'guitar-framework'

const app = createApp()

app.get('/users/:id', async (req, res) => {
  res.status(200).header('X-Powered-By', 'Rust').json({ id: req.params.id, page: req.query.page })
})

app.listen(3000).then(({ port }) => console.log(`Listening on ${port}`))
```

This is an MVP. Read [Limitations](#limitations) before relying on it.

## Prerequisites

- Node.js 20 or newer
- A stable Rust toolchain, installed with [rustup](https://rustup.rs)
- A C linker: Xcode Command Line Tools on macOS (`xcode-select --install`), `build-essential` on Debian and Ubuntu, Visual Studio Build Tools on Windows
- Optional: [Bun](https://bun.sh), to run the same binary there

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

## Install and build

```sh
npm install
npm run build
```

`npm run build` has two steps:

1. `build:native` compiles the Rust crate in release mode. It writes `guitar-framework.<platform>.node`, its loader `index.js` and the generated types `index.d.ts` to the project root.
2. `build:ts` compiles `lib/` to `dist/`.

Use `npm run build:debug` for faster, unoptimized Rust builds during development.

The package is not published to npm. To use it in another project on the same machine, build it, then run `npm install /path/to/this/directory` there.

## Run the example

```sh
npm run example        # Node.js
npm run example:bun    # Bun
```

The source is [`examples/server.ts`](examples/server.ts). Stop it with Ctrl-C, which triggers a graceful shutdown.

## Test

```sh
npm test               # end-to-end tests; needs a build first
npm run test:rust      # Rust unit tests
npm run typecheck
```

## Benchmark

```sh
npm run build
npm run bench
```

The benchmark compares Guitar Framework with Express 5 and a bare `node:http` server on two routes, `GET /json` and `GET /users/42?page=1`. The default run takes about one minute.

- Each server runs in its own process with `NODE_ENV=production`. Only one is measured at a time.
- Before measuring, the script checks that all targets return the same status, content type and body.
- Each measurement starts a fresh server, warms it up, then records.
- Express runs with `etag` and `x-powered-by` disabled, because the other targets send neither header. Stock Express does slightly more work per response.
- The exit code is non-zero if any request failed or returned a non-2xx status.

| Flag | Meaning | Default |
| --- | --- | --- |
| `-d, --duration <s>` | Measured seconds per route and target | 8 |
| `-w, --warmup <s>` | Warm-up seconds before each measurement, 0 to skip | 2 |
| `-c, --connections <n>` | Open connections, rounded down to a multiple of the workers | 100 |
| `-p, --pipelining <n>` | Pipelined requests per connection | 1 |
| `--workers <n>` | Load generator threads | half the cores, 1 to 4 |
| `-t, --targets <list>` | Any of `node,express,guitar-framework` | all |
| `--json <file>` | Also write the results to a file | off |

```sh
npm run bench -- --duration 15 --connections 200 --targets express,guitar-framework --json results.json
```

### Results

Apple M2 (8 cores), Node 24.15.0, Express 5.3.0, default settings, zero errors:

| Target | `/json` req/s | p99 | `/users/:id?page=` req/s | p99 | vs Express |
| --- | ---: | ---: | ---: | ---: | ---: |
| Guitar Framework | 161,010 | 1 ms | 142,200 | 1 ms | 2.68x / 2.50x |
| `node:http` | 92,129 | 2 ms | 83,697 | 2 ms | 1.54x / 1.47x |
| Express | 59,974 | 3 ms | 56,788 | 3 ms | 1.00x |

A second, shorter run in reverse order gave 2.59x and 2.38x.

**Guitar Framework uses more CPU to get there.** In the second run its process averaged about 2.8 cores, against 1.0 for Express and 0.9 for `node:http`. Throughput per core is therefore about the same as Express. The gain is per process: networking moves off the JavaScript thread, which leaves it more room for handlers. If you already run one Express process per core, expect a much smaller difference.

The load generator and the server share one machine and compete for CPU, so treat the ratios as indicative. autocannon reports latency in whole milliseconds. The handlers do almost no work; once a handler queries a database or renders a page, that work usually dominates and the frameworks differ less.

### Using oha instead

[oha](https://github.com/hatoo/oha) is a load generator written in Rust (`brew install oha` or `cargo install oha`). It uses less CPU than autocannon and reports finer latencies. Start one server at a time:

```sh
NODE_ENV=production PORT=3001 node benchmark/servers/guitar-framework.js   # or express.js, node.js
```

Then, in another terminal:

```sh
oha -z 10s -c 100 http://127.0.0.1:3001/json
oha -z 10s -c 100 'http://127.0.0.1:3001/users/42?page=1'
```

## API

### `createApp(options?)`

| Option | Default | Meaning |
| --- | --- | --- |
| `bodyLimit` | 1 MiB | Largest accepted request body in bytes. Larger bodies get 413. |
| `handlerTimeoutMs` | 30000 | Time a handler has to respond before the client gets 504. 0 disables it. |
| `handleSignals` | `true` | Shut down gracefully on `SIGINT` and `SIGTERM`. |
| `shutdownGraceMs` | 10000 | How long shutdown waits for requests in progress. |

Every method that configures the app is chainable. Add routes and native middleware before calling `listen()`; afterwards they throw.

### Routes

`app.get`, `app.post`, `app.put`, `app.patch` and `app.delete` take a path and a handler.

```ts
app.get('/users/:id', (req, res) => res.json({ id: req.params.id }))
app.get('/files/*path', (req, res) => res.send(req.params.path))
app.post('/users', async (req, res) => {
  const user = await saveUser(req.body)
  res.status(201).json(user)
})
```

- `:name` matches one segment. `*name` matches the rest of the path and must come last.
- Matching does not depend on registration order. Conflicting or invalid patterns throw when registered.
- Paths are case-sensitive and a trailing slash matters, unlike in Express. A segment can hold only one parameter.
- `HEAD` requests use the matching `GET` route. A known path with the wrong method gets 405 with an `Allow` header.

### Handlers

Handlers can be sync or async.

- A returned value other than `undefined` is sent as if passed to `res.send()`, unless the handler already responded.
- An async handler that resolves without responding gets a 500. A sync handler may respond later, for example from a callback, until the handler timeout. Use braces in that case: `(req, res) => setTimeout(...)` returns the timer, which would be sent as the response.

### Request

| Property | Content |
| --- | --- |
| `method`, `path` | Request method, and the raw path without the query string |
| `params` | Percent-decoded path parameters |
| `query` | Strings, or an array of strings for repeated keys |
| `headers` | Lowercase names. Duplicates are joined with `, ` (cookies with `; `). |
| `body` | Parsed by content type, see below. `undefined` when empty. |
| `rawBody` | The unparsed bytes |

JSON bodies are parsed (reading `req.body` throws on malformed JSON, which gives the client a 400), URL-encoded forms become an object, `text/*` becomes a string, and anything else is a `Buffer`. `params`, `query`, `headers` and `body` are parsed on first access.

### Response

| Method | Effect |
| --- | --- |
| `status(code)` | Set the status |
| `header(name, value)`, `set(name, value)` | Set a header |
| `type(contentType)` | Set the content type, from a MIME type or a short name such as `html` |
| `json(value)` | Send JSON |
| `send(value)` | Send a string (as `text/plain`, not HTML as in Express), a `Buffer`, or an object as JSON |
| `redirect(url, status?)` | Send a redirect, 302 by default |
| `end(body?)` | Finish the response without choosing a content type |
| `headersSent` | Whether a response was already sent |

Sending twice throws. Framing headers such as `Content-Length`, `Transfer-Encoding` and `Connection` are managed by Rust; values set by a handler are ignored.

### Native middleware

These run in Rust. Requests they answer never reach JavaScript.

```ts
app
  .useCors({ origin: ['https://example.com'], credentials: true, maxAge: 600 })
  .rateLimit({ max: 100, windowMs: 60_000 })
  .serveStatic('/public', './public')
```

- `useCors(options?)` accepts `origin` (string or array), `methods`, `allowedHeaders`, `exposedHeaders`, `credentials` and `maxAge`. The default origin is `*`. `credentials: true` requires an explicit origin list.
- `rateLimit({ max, windowMs, trustProxy? })` limits requests per client address and answers 429 with `Retry-After`. Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. `trustProxy` uses the right-most `X-Forwarded-For` address, the one added by the nearest proxy. Set it only when every request comes through a proxy, because clients can forge the header otherwise.
- `serveStatic(prefix, dir)` serves files from an existing directory. Routes take precedence over static files.

The order is fixed, whatever order you call them in: rate limit, CORS preflight, routes, then static files.

### Errors

```ts
app.onError((err, req, res) => {
  console.error(err)
  res.json({ error: 'Something went wrong' })
})
```

`onError` receives exceptions and rejected promises from handlers, and replaces the default logging. The response status is already set: to the error's own `status` if that is from 400 to 499, otherwise to 500.

Without `onError`, the client gets a JSON error. A 4xx error sends its message; anything else is logged and sends a generic 500, so internal details do not leak. Throw `HttpError` to choose the status:

```ts
import { HttpError } from 'guitar-framework'

throw new HttpError(404, 'No such user')
```

Errors produced in Rust are JSON such as `{"error":"Not Found"}`: 400 (malformed percent-encoding in a path parameter), 404, 405, 408 (request body stalled for 30 seconds), 413, 429, 503 (shutting down) and 504 (handler timeout). They do not go through `onError`.

### Listening and shutdown

```ts
const { port, host } = await app.listen(3000, '127.0.0.1')
await app.close()
```

- `listen(port, host?, callback?)` defaults to host `0.0.0.0`, which accepts connections from other machines. Port 0 picks a free port.
- `close(graceMs?)` stops accepting connections, waits for requests in progress, and closes what remains after the grace period.
- `SIGINT` and `SIGTERM` do the same and then exit with code 0. A second signal exits immediately with code 1. Pass `handleSignals: false` to manage signals yourself.

## Architecture

```text
client
  |
  v
tokio worker threads (Rust)
  hyper parses the request
  rate limit -> CORS preflight -> router -> static files
  |                                 |
  | answered in Rust                | route matched: body read, up to bodyLimit
  v                                 v
client                  ThreadsafeFunction, one call per request
                                    |
                                    v
                        JavaScript main thread
                          req and res built, handler runs
                                    |
                                    v
                        respond(id, status, headers, body)
                                    |
                                    v
                        oneshot channel wakes the waiting tokio task
                                    |
                                    v
                                 client
```

**Where work happens.** Socket I/O, HTTP parsing, body buffering, routing and the native middleware run on tokio's threads. Handlers, body parsing and `JSON.stringify` run on the JavaScript thread. While a handler awaits something, neither side is blocked.

**Crossing the boundary.** Rust passes each request to JavaScript in a single call that carries everything, and JavaScript replies with a single `respond` call. Params, query and headers travel as JSON strings and are parsed only if the handler reads them.

**Memory safety.** Tokio tasks and JavaScript share no references to request data. Each side gets owned values, and the two are linked only by a numeric id. Rust keeps a table from id to the `oneshot` sender for each pending request. The entry is removed when the response arrives, the client disconnects or the timeout fires, so abandoned requests do not accumulate. A late `respond` finds no entry and has no effect.

**Shutdown.** Closing the server releases the `ThreadsafeFunction`, so it no longer keeps the Node.js process alive.

## Project layout

```text
src/                  Rust core
  lib.rs              N-API exports
  server.rs           listener, connections, request pipeline, shutdown
  router.rs           matchit routing
  middleware.rs       CORS and rate limiting
  static_files.rs     static file serving
  context.rs          request and response data, pending requests
lib/                  TypeScript API, compiled to dist/
examples/server.ts    demo server
test/                 end-to-end tests
benchmark/            bench.js and the servers it compares
Cargo.toml            Rust dependencies and release profile
package.json          scripts and napi configuration
```

`index.js`, `index.d.ts`, `*.node`, `dist/` and `target/` are build output.

## Renaming the framework

1. In `package.json`, change `name` and `napi.binaryName`.
2. In `Cargo.toml`, change `name` under `[package]`.
3. Delete the old `*.node` file, `index.js` and `index.d.ts`, then run `npm install` and `npm run build`.
4. Search for `guitar-framework` and `Guitar Framework` to update what remains, such as the `GuitarApp` type, the benchmark labels and this README.

## Limitations

- **No JavaScript middleware chain.** There is no `app.use()` or `next()`, and Express middleware does not work. Share logic by wrapping handlers in functions.
- **No built-in TLS.** HTTP/2 is available only as cleartext h2c, which browsers do not support. Put a TLS-terminating proxy such as nginx or Caddy in front.
- **Binaries only for the platform you build on.** Other platforms need their own build. `package.json` lists the intended targets, but there is no CI that builds them.
- **One JavaScript thread runs all handlers.** CPU-heavy handlers delay every other request that needs JavaScript, as in Express. Rust threads help only with the work done in Rust.
- **Rate limiting is per process.** Counters are in memory, so they are not shared between processes and reset on restart.
- **Bodies are buffered.** Requests are read fully before the handler runs and responses are sent whole. There is no streaming, WebSocket or multipart support.

- **Tested on one platform.** So far it has been built and tested only on macOS arm64.

## License

MIT
