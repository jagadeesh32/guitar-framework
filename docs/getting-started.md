<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Getting started

## Requirements

- Node.js 20 or newer, or a current version of Bun
- One of the platforms with a prebuilt binary:

| System | Processors |
| --- | --- |
| macOS | Apple silicon (arm64), Intel (x64) |
| Linux with glibc | x64, arm64 |
| Windows | x64 |

You do not need Rust. Alpine Linux and other systems based on musl are not supported. The Linux binaries are built on Ubuntu 22.04 (glibc 2.35), so use a distribution at least that recent, such as Debian 12 or Ubuntu 22.04. For anything else, [build from source](../CONTRIBUTING.md).

## Install

```sh
npm install guitar-framework
```

or `bun add guitar-framework`. The package has no runtime dependencies.

## A first server

Save this as `server.mjs`:

```js
import { createApp } from 'guitar-framework'

const app = createApp()

app.get('/', (req, res) => {
  res.send('Hello')
})

app.get('/users/:id', async (req, res) => {
  res.json({ id: req.params.id, page: req.query.page })
})

app.post('/echo', (req) => req.body)

const { port } = await app.listen(3000)
console.log(`Listening on http://localhost:${port}`)
```

```sh
node server.mjs
curl 'http://localhost:3000/users/42?page=1'
curl -H 'content-type: application/json' -d '{"a":1}' http://localhost:3000/echo
```

Press Ctrl-C to stop. The server finishes the requests in progress first.

In CommonJS files, use `const { createApp } = require('guitar-framework')` and `app.listen(3000).then(...)`.

## TypeScript

Types are included. Install the Node.js types, which they refer to:

```sh
npm install --save-dev typescript tsx @types/node
```

Path parameters are inferred from the route, so `req.params.id` is a `string` here and `req.params.name` is an error:

```ts
import { createApp } from 'guitar-framework'

const app = createApp()

app.get('/users/:id', (req) => ({ id: req.params.id }))

await app.listen(3000)
```

Start it with `npx tsx server.ts`, or with `bun server.ts`. Top-level `await` needs `"type": "module"` in `package.json`, or the extension `.mts`.

## The two parts

Rust accepts connections, parses HTTP, reads bodies and finds the route. It also handles CORS, rate limits and static files by itself, without calling JavaScript. Your middleware and handlers run on the JavaScript thread, as in any Node.js server.

This matters in one place above all: requests answered in Rust do not pass through your middleware. See [Security](security.md#static-files-do-not-pass-through-middleware).

## Next

- [Routing](routing.md), [Middleware](middleware.md), [Request](request.md) and [Response](response.md)
- [Coming from Express](migrating-from-express.md)
- [Examples](https://github.com/jagadeesh32/guitar-framework/tree/main/examples)
- [Deployment](deployment.md) and [Security](security.md), before you go to production
