import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp, HttpError } from '../lib/index.js';

const users = new Map([
  ['1', { id: '1', name: 'Ada Lovelace' }],
  ['42', { id: '42', name: 'Grace Hopper' }],
]);

const app = createApp({ bodyLimit: 1024 * 1024, handlerTimeoutMs: 10_000 });

// Handled in Rust: none of these call into JavaScript.
app
  .useCors({ origin: ['http://localhost:5173', 'http://localhost:3000'], credentials: true, maxAge: 600 })
  .rateLimit({ max: 10_000, windowMs: 60_000 })
  .serveStatic('/public', path.join(__dirname, 'public'));

// Synchronous handler.
app.get('/', (_req, res) => {
  res.status(200).header('X-Powered-By', 'Rust').json({ message: 'Hello from Guitar Framework' });
});

app.get('/text', (_req, res) => {
  res.send('plain text');
});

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

app.get('/files/*path', (req, res) => {
  res.json({ path: req.params.path });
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
  .listen(Number(process.env.PORT ?? 3000), ({ port }) => {
    console.log(`Guitar Framework is listening on http://localhost:${port} (Ctrl+C to stop)`);
  })
  .catch((err: unknown) => {
    console.error('Could not start the server:', err);
    process.exit(1);
  });
