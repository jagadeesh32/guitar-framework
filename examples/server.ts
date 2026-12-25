// A tour of the framework: native middleware, typed parameters, async handlers, files and errors.
//   npx tsx examples/server.ts
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp, HttpError, logger, requestId } from '../lib/index.js';

const users = new Map([
  ['1', { id: '1', name: 'Ada Lovelace' }],
  ['42', { id: '42', name: 'Grace Hopper' }],
]);

const app = createApp({ bodyLimit: 1024 * 1024, handlerTimeoutMs: 10_000 });

// Handled in Rust: none of these call into JavaScript. `public` confirms that the middleware below
// is not expected to run for the static files.
app
  .useCors({ origin: ['http://localhost:5173', 'http://localhost:3000'], credentials: true, maxAge: 600 })
  .rateLimit({ max: 10_000, windowMs: 60_000 })
  .serveStatic('/public', path.join(__dirname, 'public'), { public: true });

// Synchronous handler.
app.get('/', (_req, res) => {
  res.status(200).header('X-Powered-By', 'Rust').json({ message: 'Hello from Guitar Framework' });
});

app.get('/text', (_req, res) => {
  res.send('plain text');
});

// Middleware applies to the routes registered after it, so the two routes above skip it.
app.use(requestId(), logger());

// Path parameters are typed from the route literal; repeated query keys become arrays.
app.get('/users/:id', (req, res) => {
  const user = users.get(req.params.id);
  if (!user) throw new HttpError(404, `No user with id ${req.params.id}`);
  res.json({ user, query: req.query });
});

// Asynchronous handler. A returned value is sent as the response.
app.get('/slow', async (req) => {
  const ms = Math.min(Math.max(Number(req.query.ms) || 100, 0), 5_000);
  await sleep(ms);
  return { waitedMs: ms };
});

app.post('/echo', (req, res) => {
  res.status(201).json({ contentType: req.headers['content-type'], body: req.body });
});

app.put('/users/:id', (req, res) => {
  const { name } = req.body ?? {};
  if (typeof name !== 'string' || name === '') throw new HttpError(400, 'A name is required');
  const user = { id: req.params.id, name };
  users.set(user.id, user);
  res.json(user);
});

app.delete('/users/:id', (req, res) => {
  if (!users.delete(req.params.id)) throw new HttpError(404, `No user with id ${req.params.id}`);
  res.status(204).end();
});

// The path comes from the client; sendFile keeps it inside `root`.
app.get('/files/*path', (req, res) => res.sendFile(req.params.path, { root: path.join(__dirname, 'public') }));

// Server-sent events: one tick per second until the client leaves.
app.get('/ticks', (_req, res) => {
  const events = res.sse();
  let count = 0;
  const timer = setInterval(() => void events.send({ event: 'tick', data: { count: ++count } }), 1_000);
  events.onClose(() => clearInterval(timer));
});

app.get('/error', async () => {
  throw new Error('this message is logged, never sent to the client');
});

app.onError((err, req, res) => {
  if (res.statusCode === 500) console.error(`${req.method} ${req.path} failed:`, err);
  const message = res.statusCode < 500 && err instanceof Error ? err.message : 'Something went wrong';
  res.json({ error: message, path: req.path });
});

app
  .listen(Number(process.env.PORT ?? 3000), '127.0.0.1', ({ port }) => {
    console.log(`Guitar Framework is listening on http://localhost:${port} (Ctrl+C to stop)`);
  })
  .catch((err: unknown) => {
    console.error('Could not start the server:', err);
    process.exit(1);
  });
