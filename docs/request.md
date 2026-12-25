<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Request

| Member | Content |
| --- | --- |
| `method`, `path` | Request method, and the raw path without the query string |
| `originalUrl` | Path and query string. The query is rebuilt from the decoded values, so its encoding can differ from what was sent. |
| `params` | Percent-decoded [path parameters](routing.md#paths) |
| `query` | A string per key, or an array of strings for repeated keys |
| `headers`, `get(name)` | Headers by lowercase name; `get` ignores case. Duplicates are joined with `, ` (cookies with `; `). |
| `body` | Parsed by content type, see below |
| `rawBody` | The unparsed bytes as a `Buffer`, or `undefined` when empty |
| `formData()` | Promise of a `FormData` |
| `is(...types)` | The first type that matches the Content-Type, or `false` |
| `ip` | Client address |
| `secure`, `protocol` | Whether the client used TLS |
| `hostname` | From the `Host` header, which the client controls |
| `cookies` | Cookies by name |
| `signedCookies` | Only cookies with a valid [signature](response.md#cookies) |
| `state` | An object for passing data from middleware to handlers |
| `signal` | An `AbortSignal`, see below |

`ip`, `secure` and `protocol` describe the direct connection. Behind a proxy, set [`trustProxy`](deployment.md#behind-a-proxy).

A query value can be an array when you expect a string, because the client decides. [Validation](validation.md) settles that.

## Body

The body is read completely, up to `bodyLimit` (1 MiB), before the handler runs. Larger bodies get a 413. `req.body` is parsed on first access:

| Content type | `req.body` |
| --- | --- |
| JSON | The parsed value. Malformed JSON throws, which gives the client a 400. |
| `application/x-www-form-urlencoded` | An object. More than 1000 fields give a 413. |
| `text/*` | A string |
| Anything else | A `Buffer` |
| Empty body | `undefined` |

JSON with a `__proto__` or `constructor.prototype` key gets a 400, because such a key can change unrelated objects when copied carelessly. `createApp({ protoPoisoning: 'allow' })` turns the check off.

Add a parser for another type, or replace one:

```ts
app.setBodyParser('application/yaml', (raw) => parseYaml(raw.toString()))
```

The type can be a MIME type, `text/*`, or a suffix such as `+xml`. Parsers must be synchronous. If one throws, the client gets a 400 without the error's message.

## Uploads

```ts
const app = createApp({ bodyLimit: 10 * 1024 * 1024 })

app.post('/avatar', async (req) => {
  const form = await req.formData()
  const file = form.get('avatar')
  if (!file || typeof file === 'string') throw new HttpError(400, 'Choose a file')
  await saveAvatar(await file.arrayBuffer())
  return { name: file.name, size: file.size }
})
```

Files are held in memory, so `bodyLimit` applies to the whole form, and it applies to every route. File names come from the client; do not use them as paths.

## Noticing that the client left

`req.signal` fires when the client disconnects **while the response is being streamed**. It does not fire for a handler that has not started its response. Pass it to work that feeds a stream:

```ts
app.get('/report', async (req, res) => {
  const upstream = await fetch('https://example.com/report', { signal: req.signal })
  if (!upstream.body) throw new HttpError(404)
  await res.type('text').stream(upstream.body)
})
```
