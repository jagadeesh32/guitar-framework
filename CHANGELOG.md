# Changelog

Until 1.0, a minor version (0.x) may contain breaking changes. They are listed here.

## 0.2.2

- README: new examples, each a complete program with its expected output
- A new example, `examples/guitars.ts`: a browser page and the JSON API behind it

The framework itself is unchanged.

## 0.2.1

- README: npm version, build status and license badges, and the install command for Bun
- Releases are published from GitHub Actions with npm trusted publishing

The framework itself is unchanged.

## 0.2.0

First public release.

- Express-style routing, routers, middleware, request and response objects for Node.js and Bun, with networking and routing in Rust
- Native CORS, rate limiting, static files, compression, security headers and TLS with HTTP/2
- WebSockets, streaming and server-sent events
- Validation with any Standard Schema library, with inferred types
- Plugins, decorations and hooks
- Signed cookies, bearer and basic authentication, CSRF protection, request ids and logging
- Graceful shutdown
- Prebuilt binaries for macOS (arm64), Linux with glibc (x64, arm64) and Windows (x64)
