// Tests an app over real HTTP with node:test, on a free port.
//   npx tsx --test examples/testing.ts
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp, HttpError, type GuitarApp } from '../lib/index.js';

// Usually in a file of its own. Building the app in a function, apart from listen(), gives every
// test a fresh one.
function buildApp(): GuitarApp {
  const todos: string[] = [];
  // The test runner handles Ctrl-C itself.
  const app = createApp({ handleSignals: false });
  app.get('/todos', () => todos);
  app.post('/todos', (req, res) => {
    const { title } = req.body ?? {};
    if (typeof title !== 'string' || title === '') throw new HttpError(400, 'A title is required');
    todos.push(title);
    res.status(201).json({ title });
  });
  return app;
}

/** Starts the app on a port that the system picks, and closes it after the test. */
async function start(t: TestContext): Promise<string> {
  const app = buildApp();
  t.after(() => app.close(0));
  const { port } = await app.listen(0, '127.0.0.1');
  return `http://127.0.0.1:${port}`;
}

function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('adds a todo', async (t) => {
  const url = await start(t);
  const created = await postJson(`${url}/todos`, { title: 'Write tests' });
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { title: 'Write tests' });
  assert.deepEqual(await (await fetch(`${url}/todos`)).json(), ['Write tests']);
});

test('refuses a todo without a title', async (t) => {
  const url = await start(t);
  const refused = await postJson(`${url}/todos`, {});
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: 'A title is required' });
  assert.deepEqual(await (await fetch(`${url}/todos`)).json(), []);
});
