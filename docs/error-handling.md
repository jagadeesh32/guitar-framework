<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Error handling

Throw from any handler or middleware, sync or async. There is no need for wrappers or `try`/`catch` around async handlers.

```ts
import { HttpError } from 'guitar-framework'

app.get('/users/:id', async (req) => {
  const user = await findUser(req.params.id)
  if (!user) throw new HttpError(404, 'No such user')
  return user
})
```

The client gets `{"error":"No such user"}` with status 404. Headers can be added:

```ts
throw new HttpError(401, 'Sign in first', { headers: { 'www-authenticate': 'Bearer' } })
```

## What the client sees

- An `HttpError` with a status from 400 to 499 sends its status and message.
- Everything else is logged and sends a 500 with `{"error":"Internal Server Error"}`, so internal details do not leak.

The second rule includes errors from other libraries that happen to have a `status`, such as a 401 from an API you called. Set `expose: true` on an error to have it treated like an `HttpError`.

## Your own error responses

```ts
app.onError((err, req, res) => {
  if (res.statusCode >= 500) {
    console.error(req.method, req.path, err)
    res.json({ message: 'Something went wrong' })
  } else {
    res.json({ message: (err as Error).message })
  }
})
```

- `onError` receives each error from middleware, handlers and validation once. It replaces the default logging.
- The status is already set by the rules above. You can change it.
- Headers set before the error are dropped.
- If it finishes without responding, the default response is sent.
- Errors that occur after the response was sent are only logged.

## Errors from Rust

These are JSON such as `{"error":"Not Found"}` and do not go through `onError`:

| Status | Reason |
| --- | --- |
| 400 | Malformed percent-encoding in a path parameter, or an invalid `Host` header |
| 404 | No route, unless the app has middleware, hooks or a `notFound` handler |
| 405 | The path exists, but not for this method |
| 408 | The request body stalled, or took too long in total |
| 413 | The body is larger than `bodyLimit` |
| 429 | Rate limit |
| 503 | The app is shutting down, or too many requests are waiting for JavaScript |
| 504 | The handler did not respond within `handlerTimeoutMs` |

After a 504 the handler keeps running, but its response is ignored.
