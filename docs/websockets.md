<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# WebSockets

```ts
app.ws('/rooms/:room', {
  open: (socket, req) => {
    socket.send(`Welcome to ${req.params.room}`)
  },
  message: (socket, data) => {
    socket.send(data)
  },
  close: (socket, code, reason) => {
    console.log(socket.id, code, reason)
  },
})
```

Text messages arrive as strings, binary ones as Buffers. All handlers are optional.

| Socket member | |
| --- | --- |
| `send(data)` | Send a string or binary data. Returns `false` when the socket is closed. |
| `json(value)` | Send a value as JSON |
| `close(code?, reason?)` | Close, with a code of 1000 to 1014 or 3000 to 4999 and a reason of up to 123 bytes |
| `isOpen`, `id` | State, and a number that identifies the socket |
| `req` | The request that opened the socket, with `params`, `query`, `cookies` and `state` |

| Option | Default | |
| --- | --- | --- |
| `maxPayload` | 1 MiB | Largest accepted message in bytes |
| `idleTimeoutMs` | 120000 | A silent client is pinged before this time is over, and disconnected after it |
| `origins` | same host | Other web origins that may connect |

Options are the third argument: `app.ws(path, handlers, { maxPayload: 64 * 1024 })`.

## Who may connect

Browsers let any website open a WebSocket to your server with the user's cookies. A browser may therefore connect only from the same host, unless `origins` lists others. On a secure connection the origin must also use `https`. `origins: ['*']` turns the check off. Programs other than browsers can send any origin, so this check does not replace authentication.

Middleware covering the path runs before `open`, and so does the optional `upgrade` guard:

```ts
app.ws('/live', {
  upgrade: (req, res, next) => {
    if (!req.signedCookies.session) throw new HttpError(401)
    return next()
  },
  open: (socket) => {
    socket.json({ ready: true })
  },
})
```

Guards run after the HTTP handshake. When one of them answers or fails, the socket is closed with code 1008, and the client does not see a 401 or 403.

## Rooms and broadcasts

There is no built-in publish/subscribe. Keep a set of sockets:

```ts
import type { GuitarSocket } from 'guitar-framework'

const sockets = new Set<GuitarSocket>()

app.ws('/chat', {
  open: (socket) => {
    sockets.add(socket)
  },
  message: (socket, data) => {
    for (const other of sockets) other.send(data)
  },
  close: (socket) => {
    sockets.delete(socket)
  },
})
```

With several server processes, connect them through something like Redis.

## Limits and close codes

| Code | When |
| --- | --- |
| 1001 | The app shuts down |
| 1008 | A guard refused the connection |
| 1009 | A message is larger than `maxPayload`, or too many messages arrived before `open` finished |
| 1011 | A handler threw. The error is logged. |

- If `open` is async, messages wait until it settles. At most 256 messages and `maxPayload` bytes are kept. Do not keep `open` running for the life of the socket.
- A client that reads too slowly is disconnected.
- WebSockets need HTTP/1.1, which browsers use for them. Message compression is not supported.
