<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Validation

Pass schemas between the path and the handler. Any library that implements [Standard Schema](https://standardschema.dev) works, such as zod, valibot or arktype. None is included.

```ts
import { z } from 'zod'

app.post(
  '/users',
  {
    body: z.object({ name: z.string().min(1) }),
    query: z.object({ notify: z.stringbool().default(false) }),
  },
  (req, res) => {
    res.status(201).json({ name: req.body.name, notify: req.query.notify })
  },
)
```

| Schema | Checks | In the handler |
| --- | --- | --- |
| `body` | The parsed body | `req.body` is the schema's output |
| `query`, `params` | Strings, so convert numbers with `z.coerce.number()` or similar | `req.query`, `req.params` are the output |
| `headers` | Headers by lowercase name | The output is merged into `req.headers`, so the others stay available |
| `response` | JSON sent with a 2xx status | |

Types are inferred from the schemas.

Validation runs after all middleware, right before the handler. Middleware sees the unvalidated values.

## Invalid requests

The client gets a 422:

```json
{
  "error": "Validation failed",
  "issues": [{ "in": "body", "path": ["name"], "message": "Too small: expected string to have >=1 characters" }]
}
```

`in` is `body`, `query`, `params` or `headers`. In [`onError`](error-handling.md) this is a `ValidationError` with an `issues` property:

```ts
import { ValidationError } from 'guitar-framework'

app.onError((err, req, res) => {
  if (err instanceof ValidationError) res.json({ fields: err.issues.map((issue) => issue.path.join('.')) })
})
```

If `onError` does not answer, the default response is sent.

## Response schemas

```ts
import { z } from 'zod'

app.get('/users/:id', { response: z.object({ id: z.string(), name: z.string() }) }, async (req) => {
  return loadUser(req.params.id) // may contain a password hash, which is not sent
})
```

The schema's output is sent. zod and valibot objects drop undeclared fields, so this also keeps private fields from leaking. A mismatch is a bug in the server: it is logged and the client gets a 500. Response schemas must validate synchronously.
