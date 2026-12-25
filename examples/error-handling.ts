// Errors for the client, errors for the log, and one place that formats both.
//   npx tsx examples/error-handling.ts
import { createApp, HttpError, requestId, ValidationError } from '../lib/index.js';

/** `expose` marks a status and message of your own error class as meant for the client. */
class OutOfStock extends Error {
  readonly status = 409;
  readonly expose = true;

  constructor(readonly product: string) {
    super(`${product} is out of stock`);
  }
}

const app = createApp();

app.use(requestId());

// The message of a 4xx HttpError is sent to the client.
app.get('/users/:id', (req) => {
  throw new HttpError(404, `No user with id ${req.params.id}`);
});

app.post('/orders', () => {
  throw new OutOfStock('Teapot');
});

// Anything else is a 500. Rejected promises are caught like thrown errors.
app.get('/report', async () => {
  try {
    await Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:5432'));
  } catch (cause) {
    throw new Error('Could not load the report', { cause });
  }
});

// Errors that a client may retry can carry headers.
app.get('/busy', () => {
  throw new HttpError(429, 'Try again later', { headers: { 'retry-after': '10' } });
});

// The status is already set: the error's own 4xx, or 500.
app.onError((err, req, res) => {
  const { requestId: id } = req.state;
  if (res.statusCode >= 500) {
    // Details go to the log only. The id lets a user report which failure they saw.
    console.error(`${id} ${req.method} ${req.path} failed:`, err);
    res.json({ error: 'Something went wrong', requestId: id });
    return;
  }
  res.json({
    error: err instanceof Error ? err.message : 'Bad request',
    issues: err instanceof ValidationError ? err.issues : undefined,
    requestId: id,
  });
});

app.notFound((req, res) => res.json({ error: `Nothing at ${req.path}`, requestId: req.state.requestId }));

void app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', ({ port }) => {
  console.log(`Listening on http://localhost:${port}`);
});
