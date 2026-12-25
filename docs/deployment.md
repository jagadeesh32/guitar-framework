<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Deployment

Set `NODE_ENV=production` for your other packages. Guitar Framework itself behaves the same in every environment.

## Docker

Use an image with glibc. Alpine images do not work.

```dockerfile
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
```

- Add `node_modules` to `.dockerignore`, so that modules from your own machine are not copied.
- Start `node` directly, not through `npm start`, so that it receives the stop signal.
- Listen on `0.0.0.0`, the default, inside a container.
- `docker stop` kills the process after 10 seconds. Set `shutdownGraceMs` lower than that, for example 8000.

## Graceful shutdown

On `SIGINT` and `SIGTERM` the app stops accepting connections, waits up to `shutdownGraceMs` (10 seconds) for requests in progress, closes what remains, runs the `onClose` hooks and exits with code 0. A second signal exits immediately with code 1.

To do it yourself:

```ts
const app = createApp({ handleSignals: false })
app.onClose(() => database.end())
await app.listen(3000)

process.once('SIGTERM', async () => {
  await app.close(5000)
  process.exit(0)
})
```

## Behind a proxy

Bind to the local address when the proxy is on the same machine, and trust its headers:

```ts
const app = createApp({ trustProxy: true, keepAliveTimeoutMs: 75_000 })
await app.listen(3000, '127.0.0.1')
```

Set `trustProxy` only if clients cannot reach the app directly, see [Security](security.md#trustproxy). Make `keepAliveTimeoutMs` longer than the time your proxy keeps idle connections. Otherwise the proxy may use a connection at the moment the app closes it, which shows up as occasional 502 errors.

For nginx:

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      '';
}

upstream app {
  server 127.0.0.1:3000;
  keepalive 32;
}

server {
  listen 80;

  location / {
    proxy_pass http://app;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
  }
}
```

The `Upgrade` lines are for WebSockets. For server-sent events, also set `proxy_buffering off` on those paths. nginx cuts connections that are silent for 60 seconds; the 15-second heartbeat of `res.sse()` prevents that, and for quiet WebSockets raise `proxy_read_timeout`.

## Using all cores

All handlers of one process run on one JavaScript thread, as in Express. To use more cores for them, run several processes:

- Give each process its own port, or its own container, and let a proxy or load balancer distribute the requests.
- Several processes cannot share one port. `node:cluster` does not change that, because Rust opens the port: every worker after the first fails with `EADDRINUSE`.
- Networking uses a thread of its own in each process, so one process can use more than one core. Measure before you start as many processes as there are cores.
- Memory is not shared: rate limits, WebSocket rooms and anything you keep in variables are per process.

Read the port from the environment:

```ts
await app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1')
```

Start one process per port, normally through a process manager:

```sh
PORT=3000 node server.mjs &
PORT=3001 node server.mjs &
```

And list them all in the proxy:

```nginx
upstream app {
  server 127.0.0.1:3000;
  server 127.0.0.1:3001;
  keepalive 32;
}
```

`ioThreads` (default 1, at most 64) adds network threads within a process. One is usually enough to keep a JavaScript thread busy. More can help when Rust does most of the work, such as static files, TLS or compression.

## Limits to review

| Option | Default | Consider |
| --- | --- | --- |
| `bodyLimit` | 1 MiB | Raise it only as far as your uploads need |
| `handlerTimeoutMs` | 30000 | Lower it if clients give up sooner |
| `maxConnections` | no limit | Set it below the process's file descriptor limit |
| `rateLimit()` | off | Turn it on for anything public |

## Health check

```ts
app.get('/healthz', () => ({ ok: true }))
```

Rate limits apply to it as well.
