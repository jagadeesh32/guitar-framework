<a href="README.md"><img src="../assets/logo.svg" alt="Guitar Framework documentation" width="56" align="right"></a>

# Routing

`get`, `post`, `put`, `patch`, `delete`, `head`, `options` and `all` take a path, optional [schemas](validation.md), optional middleware, and a handler.

```ts
app.get('/users/:id', (req, res) => res.json({ id: req.params.id }))
app.get('/account', requireLogin, (req) => req.state.user)
app.route('/notes').get(listNotes).post(createNote)
```

Register everything before `listen()`. Later changes throw.

## Paths

| Pattern | Matches | `req.params` |
| --- | --- | --- |
| `/users/new` | exactly that path | |
| `/users/:id` | one segment | `{ id: '42' }` |
| `/files/*path` | the rest of the path, at least one character | `{ path: 'a/b.txt' }` |

- A wildcard must come last, and a segment can hold only one parameter. Regular expressions and optional segments are not supported.
- Values are percent-decoded. Malformed encoding gives a 400.
- Paths are case-sensitive.
- `/a` and `/a/` are different paths. `createApp({ trailingSlash: 'ignore' })` treats them as one.

## Which route wins

The most specific route does, whatever the order of registration: `/users/new` is preferred to `/users/:id`, and also to `/users/*rest`.

These are errors, reported at registration or by `listen()`: two handlers for the same method and path, and a parameter and a wildcard in the same place, such as `/users/:id` and `/users/*rest`.

Only one route runs per request. In particular, `app.all('/admin/*path', guard)` does not protect `/admin/users` if that route exists. Use [`app.use('/admin', guard)`](middleware.md).

## Methods

- `HEAD` uses the matching `GET` route, without the body, unless there is a `head` route.
- `all` covers GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS.
- A known path with another method gets a 405 with an `Allow` header.
- An unknown path gets a 404. `app.notFound(handler)` replaces that answer; the status is already set:

```ts
app.notFound((req, res) => {
  res.json({ error: `Nothing at ${req.path}` })
})
```

## Handlers

A handler can be sync or async, and can respond in either of two ways:

```ts
app.get('/a', (req, res) => {
  res.status(201).json({ ok: true })
})

app.get('/b', async (req) => {
  return { user: await findUser(req.query.name) }
})
```

- A returned value other than `undefined` is sent as if passed to `res.send()`, unless the handler already responded.
- An async handler that resolves without responding gives a 500.
- A sync handler may respond later, for example from a callback, until the handler timeout (30 seconds, then 504). Use braces in that case: `(req, res) => setTimeout(...)` returns the timer, which would be sent as the response.
- A handler that declares a third parameter receives `next`. `next(err)` fails the request, and `next()` gives a 404.

## Routers

A router groups routes and middleware under a prefix.

```ts
import { bearerAuth, createRouter } from 'guitar-framework'

const api = createRouter()
api.use(bearerAuth({ token: 'replace-me' }))
api.get('/users/:id', getUser)

app.use('/api', api)
```

Routers have the same routing methods as the app and can be nested. A mount path can have parameters, which are then in `req.params`. `req.path` is always the full path.

As in Express, middleware of a router also applies to routes registered later in the app below the same mount path.
