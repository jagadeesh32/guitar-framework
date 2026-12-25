<img src="assets/logo.svg" alt="" width="56" align="right">

# Contributing

Issues and pull requests are welcome. For anything large, open an issue first. Report security problems [privately](SECURITY.md).

## Prerequisites

- Node.js 24. The package supports Node.js 20, but the tests use the built-in `WebSocket`, which needs 22 or newer.
- A stable Rust toolchain, installed with [rustup](https://rustup.rs)
- A C linker: Xcode Command Line Tools on macOS (`xcode-select --install`), `build-essential` on Debian and Ubuntu, Visual Studio Build Tools on Windows
- Optional: [Bun](https://bun.sh)

## Build from source

```sh
git clone https://github.com/jagadeesh32/guitar-framework.git
cd guitar-framework
npm install
npm run build
```

`npm run build` has two steps:

1. `build:native` compiles the Rust crate in release mode. It writes `guitar-framework.<platform>.node`, its loader `index.js` and the generated types `index.d.ts` to the project root.
2. `build:ts` compiles `lib/` to `dist/`.

`npm run build:debug` builds the Rust part faster, without optimizations.

To use your build in another project, run `npm install /path/to/guitar-framework` there. This is also the way to use a platform without a prebuilt binary.

## Test

```sh
npm test               # end-to-end tests; needs a build first
npm run test:rust      # Rust unit tests
npm run typecheck
cargo fmt --check
cargo clippy --all-targets -- -D warnings
```

`npm run example` starts the demo server, and `npm run example:bun` does so in Bun.

Add a test with every change in behavior, and update `docs/` and `CHANGELOG.md` when users will notice it. The package has no runtime dependencies, and should stay that way.

## Architecture

```text
client
  |
  v
tokio worker threads (Rust)
  hyper parses the request
  rate limit -> CORS preflight -> router -> static files -> unmatched
  |                                 |
  | answered in Rust                | route matched: body read, up to bodyLimit
  v                                 v
client                  ThreadsafeFunction, requests handed over in batches
                                    |
                                    v
                        JavaScript main thread
                          req and res built, middleware and handler run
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

**Crossing the boundary.** Rust passes requests to JavaScript in batches, each request complete with its body, and JavaScript replies with a single `respond` call per request. Streams take one call per chunk. Params, query and headers travel as JSON strings and are parsed only if the handler reads them.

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
  exchange.rs         batches passed to JavaScript, answers coming back
  stream.rs           streamed response bodies
  websocket.rs        WebSocket connections
  compression.rs      gzip and Brotli
  security.rs         security headers
  tls.rs              TLS
lib/                  TypeScript API, compiled to dist/
  app.ts              app, dispatch, error handling, plugins, shutdown
  router.ts           routes, routers and mounting
  chain.ts, scope.ts  middleware chains, and which paths middleware covers
  request.ts          request object and body parsing
  response.ts         response object; files.ts, stream.ts, sse.ts and cookies.ts support it
  validation.ts       Standard Schema validation
  websocket.ts        WebSocket guards and handlers
  middleware.ts       bundled middleware
  native.ts           the only file that talks to the Rust addon
examples/             runnable examples
test/                 end-to-end and unit tests
docs/                 documentation
benchmark/            bench.js and the servers it compares
Cargo.toml            Rust dependencies and release profile
package.json          scripts and napi configuration
```

## Renaming the framework

1. In `package.json`, change `name` and `napi.binaryName`.
2. In `Cargo.toml`, change `name` under `[package]`.
3. Delete the old `*.node` file, `index.js` and `index.d.ts`, then run `npm install` and `npm run build`.
4. Search for `guitar-framework` and `Guitar Framework` to update what remains, such as the `GuitarApp` type, the benchmark labels, the README and `docs/`.

## Releasing

A package needs the binaries of all platforms, so it is built by the [CI workflow](.github/workflows/ci.yml) rather than on one machine.

Work happens on `main`. Every push to `release` is built and tested on all platforms and then published to npm, if its version is new.

1. On `main`, describe the release in `CHANGELOG.md` and commit it.
2. Run `npm version patch` (or `minor`), which updates `package.json` and creates a commit and a tag.
3. Run `git push --follow-tags`, and wait for the workflow to pass.
4. Run `git push origin main:release`.

Publishing uses [trusted publishing](https://docs.npmjs.com/trusted-publishers), so no token is stored. If the version is already on npm, the workflow shows a warning and publishes nothing. A version such as `1.0.0-beta.1` is published under the `next` tag.
