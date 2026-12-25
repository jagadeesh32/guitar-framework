<img src="../assets/logo.svg" alt="" width="56" align="right">

# Examples

Each file is a complete program about one topic. Inside this repository they import `../lib/index.js` (TypeScript) or `../dist/index.js` (JavaScript). In your own project, import `guitar-framework` instead:

```ts
import { createApp } from 'guitar-framework'
```

## Running them

From the root of the repository, after `npm install` and `npm run build`:

```sh
npx tsx examples/server.ts        # TypeScript with Node.js
bun examples/server.ts            # TypeScript with Bun
node examples/hello-world.js      # JavaScript, also works with bun
```

They listen on `127.0.0.1:3000` (`https.ts` on 3443). Set `PORT` to change that, and stop them with Ctrl-C.

| Example | Shows | Run | Try |
| --- | --- | --- | --- |
| [hello-world.js](hello-world.js) | The smallest app, CommonJS | `node examples/hello-world.js` | `curl localhost:3000/hello/Ada` |
| [hello-world-esm.mjs](hello-world-esm.mjs) | The same with ES modules | `node examples/hello-world-esm.mjs` | `curl localhost:3000/hello/Ada` |
| [server.ts](server.ts) | A tour: CORS, rate limit and static files in Rust, typed parameters, async handlers, `sendFile` | `npx tsx examples/server.ts` | `curl 'localhost:3000/users/42?tag=a&tag=b'` |
| [guitars.ts](guitars.ts) | A browser page and the JSON API behind it | `npx tsx examples/guitars.ts` | open `http://localhost:3000`, or `curl localhost:3000/api/guitars` |
| [rest-api.ts](rest-api.ts) | JSON API with a router, bearer token, validation and signed cookies | `API_TOKEN=my-local-token npx tsx examples/rest-api.ts` | `curl -H 'Authorization: Bearer my-local-token' -H 'Content-Type: application/json' -d '{"title":"Buy milk"}' localhost:3000/api/notes` |
| [auth.ts](auth.ts) | Login and logout: scrypt, signed session cookie, CSRF protection, protected router | `DEMO_PASSWORD='correct horse battery' npx tsx examples/auth.ts` | [see below](#auth) |
| [validation.ts](validation.ts) | Body, query and response schemas, and where zod fits | `npx tsx examples/validation.ts` | `curl -H 'Content-Type: application/json' -d '{"name":"","price":-1}' localhost:3000/products` |
| [error-handling.ts](error-handling.ts) | `HttpError`, your own error classes, `onError`, `notFound` | `npx tsx examples/error-handling.ts` | `curl -i localhost:3000/report` |
| [file-upload.ts](file-upload.ts) | `req.formData()`, size limit, generated file names, downloads | `npx tsx examples/file-upload.ts` | `curl -F file=@package.json localhost:3000/files` |
| [streaming-sse.ts](streaming-sse.ts) | Server-sent events with a browser page, cleanup on disconnect | `npx tsx examples/streaming-sse.ts` | `curl -N localhost:3000/events` |
| [chat.ts](chat.ts) | WebSocket chat with a browser page, and a read-only event feed | `npx tsx examples/chat.ts` | `curl -N localhost:3000/feed` |
| [https.ts](https.ts) | TLS with HTTP/2, security headers | [see below](#https) | `curl --cacert ~/.local-certs/cert.pem https://localhost:3443/` |
| [plugin.ts](plugin.ts) | A plugin that opens a resource, adds typed members to requests and responses, and cleans up | `npx tsx examples/plugin.ts` | `curl localhost:3000/users/1` |
| [graceful-shutdown.ts](graceful-shutdown.ts) | Finishing open requests, then closing a resource in `onClose` | `npx tsx examples/graceful-shutdown.ts` | `curl localhost:3000/slow`, then Ctrl-C in the server's terminal |
| [testing.ts](testing.ts) | Tests with `node:test` on a free port | `npx tsx --test examples/testing.ts` | |

## Auth

```sh
curl -c cookies.txt -H 'Content-Type: application/json' \
  -d '{"user":"ada","password":"correct horse battery"}' localhost:3000/login
curl -b cookies.txt localhost:3000/account
curl -b cookies.txt -c cookies.txt -X POST localhost:3000/logout
curl -i -b cookies.txt localhost:3000/account     # 401 again
rm cookies.txt
```

What a browser sends when another site submits a form is refused with a 403:

```sh
curl -i -X POST -H 'Sec-Fetch-Site: cross-site' localhost:3000/logout
```

## HTTPS

Create a certificate for local use, outside the repository, then start the server with its paths:

```sh
mkdir -p ~/.local-certs && (umask 077; openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
  -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1 \
  -keyout ~/.local-certs/key.pem -out ~/.local-certs/cert.pem)

TLS_CERT=~/.local-certs/cert.pem TLS_KEY=~/.local-certs/key.pem npx tsx examples/https.ts
```

Browsers warn about this certificate because nobody they trust has signed it. In production, use one from a certificate authority such as Let's Encrypt.

## Secrets

`auth.ts` and `rest-api.ts` read their secrets from environment variables: `SESSION_SECRET` and `DEMO_PASSWORD`, `COOKIE_SECRET` and `API_TOKEN`. During development a missing one is replaced by a random value, so cookies stop working when the server restarts. With `NODE_ENV=production` the server refuses to start without them.

A good value for a cookie secret:

```sh
openssl rand -base64 32
```
