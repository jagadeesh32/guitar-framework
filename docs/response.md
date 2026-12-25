<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Response

| Method | Effect |
| --- | --- |
| `status(code)` | Set the status |
| `header(name, value)`, `set(name, value)` | Set a header. An array sends it several times. `Set-Cookie` is added, not replaced. |
| `get(name)`, `removeHeader(name)`, `vary(...names)` | Read, remove, or add to `Vary` |
| `type(contentType)` | Set the content type, from a MIME type or a short name such as `html` |
| `cookie(name, value, options?)`, `clearCookie(name, options?)` | Set or delete a [cookie](#cookies) |
| `json(value)` | Send JSON |
| `send(value)` | Send a string as `text/plain`, a `Buffer` as is, or anything else as JSON |
| `html(markup)` | Send HTML. The string is not escaped. |
| `redirect(url, status?)` | Send a redirect, 302 by default |
| `sendFile(path, { root })` | Send a [file](#files) |
| `attachment(name?)`, `download(path, name?, { root })` | Offer the response, or a file, as a download |
| `stream(source)` | Send a [stream](#streaming) |
| `write(chunk)`, `end(body?)` | Stream by hand, or finish without choosing a content type |
| `sse(options?)` | Start a stream of [server-sent events](#server-sent-events) |
| `onFinish(callback)` | Call back once the response was handed over, or its stream ended |
| `headersSent`, `statusCode` | Current state |

```ts
app.post('/users', (req, res) => {
  res.status(201).header('Location', '/users/7').json({ id: 7 })
})
```

The methods that set something return the response. The ones that send do not, so they come last. Sending twice throws.

Framing headers such as `Transfer-Encoding` and `Connection` are managed by Rust.

`app.setSerializer(fn)` replaces `JSON.stringify` for the whole app.

## Cookies

```ts
const app = createApp({ secrets: ['a-long-random-secret'] })

app.post('/login', (req, res) => {
  res.cookie('session', 'abc', { signed: true, maxAge: 24 * 60 * 60 * 1000 }).json({ ok: true })
})
app.get('/me', (req) => ({ session: req.signedCookies.session }))
app.post('/logout', (req, res) => {
  res.clearCookie('session').json({ ok: true })
})
```

| Option | Default |
| --- | --- |
| `httpOnly` | `true`: scripts in the page cannot read the cookie |
| `sameSite` | `'lax'`. Also `'strict'`, `'none'` (needs `secure`), or `false` to leave it out |
| `secure` | `true` when the request came over TLS |
| `path` | `/` |
| `maxAge` | none, in **milliseconds** as in Express. Without `maxAge` or `expires` the cookie ends with the browser session. |
| `expires`, `domain`, `partitioned` | none |
| `signed` | `false` |

A signed cookie carries an HMAC-SHA256 signature made with the app's `secrets`. The client can still read the value, but not change it. The signature does not expire, so put an expiry into the value if it matters.

Each secret needs at least 16 characters. To rotate, put the new one first and keep the old one until its cookies have expired: the first signs, all verify.

`clearCookie` needs the same `path` and `domain` the cookie was set with.

## Files

```ts
app.get('/files/:name', (req, res) => res.sendFile(req.params.name, { root: './uploads' }))
app.get('/invoice', (req, res) => res.download('/srv/invoices/7.pdf', 'invoice.pdf'))
```

With `root`, the path may come from the client. Names with `..`, hidden files, and symbolic links that leave the directory or lead to a hidden file give a 404. `dotfiles: true` allows hidden files. Without `root`, the path must be absolute and must not come from the client.

ETag, conditional requests and single ranges are handled. Files sent this way pass through your middleware, unlike [static files](native-features.md#static-files).

## Streaming

`stream()` takes a Node.js `Readable`, a `ReadableStream`, or an async iterable of strings and binary data:

```ts
import { createReadStream } from 'node:fs'

app.get('/log', (req, res) => res.type('text').stream(createReadStream('/var/log/app.log')))

app.get('/rows', (req, res) => {
  async function* rows() {
    for await (const row of queryRows()) yield `${JSON.stringify(row)}\n`
  }
  return res.type('application/x-ndjson').stream(rows())
})
```

The source is released when the client leaves. If it fails before producing data, the client gets an error response; later, the connection is cut.

`write()` sends one piece. It returns `true`, or a promise when the client is slower than the source. Await it to keep memory bounded:

```ts
app.get('/numbers', async (req, res) => {
  res.type('text')
  for (let i = 0; i < 1e6; i++) {
    const written = res.write(`${i}\n`)
    if (written !== true && !(await written)) return // the client is gone
  }
  res.end()
})
```

Once a stream has started, the handler timeout no longer applies.

## Server-sent events

```ts
app.get('/events', (req, res) => {
  const events = res.sse()
  const timer = setInterval(() => events.send({ event: 'tick', data: { now: Date.now() } }), 1000)
  events.onClose(() => clearInterval(timer))
})
```

`send()` takes `data`, `event`, `id` and `retry` (milliseconds). Data that is not a string is sent as JSON. The stream also has `comment(text)`, `close()` and `closed`.

| Option | Default | Meaning |
| --- | --- | --- |
| `heartbeatMs` | 15000 | Interval of comments that keep the connection open. 0 turns them off. |
| `maxBufferedBytes` | 1 MiB | When more is waiting for a slow client, the connection is cut. |

Event streams are closed when the app shuts down.
