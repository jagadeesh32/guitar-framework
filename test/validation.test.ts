import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp, HttpError, ValidationError, type StandardResult, type StandardSchema } from '../lib/index.js';
import { captureErrors, start } from './helpers.js';

/** Minimal Standard Schema validators, in place of zod or valibot. */
export function schema<Output>(validate: (value: any) => StandardResult<Output> | Promise<StandardResult<Output>>): StandardSchema<unknown, Output> {
  return { '~standard': { version: 1, vendor: 'test', validate } };
}

const user = schema<{ name: string }>((value) =>
  typeof value?.name === 'string'
    ? { value: { name: value.name.trim() } }
    : { issues: [{ message: 'Expected a string', path: [{ key: 'user' }, 'name', 0] }, { message: 'whole' }] },
);
const paging = schema<{ page: number }>((value) => {
  const page = Number(value.page ?? 1);
  return Number.isInteger(page) ? { value: { page } } : { issues: [{ message: 'Expected an integer', path: ['page'] }] };
});

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

test('replaces the request parts with the schema outputs', async (t) => {
  const { url } = await start(t, (app) => {
    app.post(
      '/users/:id',
      {
        body: user,
        query: paging,
        params: schema<{ id: number }>((value) => ({ value: { id: Number(value.id) } })),
        headers: schema<{ 'x-flag': boolean }>((value) => ({ value: { 'x-flag': value['x-flag'] === 'on' } })),
      },
      (req) => {
        const name: string = req.body.name;
        const next: number = req.query.page + 1;
        const id: number = req.params.id;
        const flag: boolean = req.headers['x-flag'];
        return { name, next, id, flag, type: req.get('content-type'), url: req.originalUrl };
      },
    );
  });
  const res = await post(`${url}/users/7?page=2`, { name: ' Ada ', admin: true }, { 'x-flag': 'on' });
  assert.deepEqual(await res.json(), {
    name: 'Ada',
    next: 3,
    id: 7,
    flag: true,
    type: 'application/json',
    url: '/users/7?page=2',
  });
});

test('answers 422 with all issues, and never calls the handler', async (t) => {
  let calls = 0;
  const { url } = await start(t, (app) => {
    app.post('/', { body: user, query: paging }, () => ++calls);
    app.post('/guarded', { body: user }, () => {
      throw new HttpError(401);
    }, () => ++calls);
  });
  const res = await post(`${url}/?page=x`, { name: 5 });
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), {
    error: 'Validation failed',
    issues: [
      { in: 'query', path: ['page'], message: 'Expected an integer' },
      { in: 'body', path: ['user', 'name', 0], message: 'Expected a string' },
      { in: 'body', path: [], message: 'whole' },
    ],
  });
  // Route middleware comes first, so strangers learn nothing about the schema.
  assert.equal((await post(`${url}/guarded`, {})).status, 401);
  assert.equal(calls, 0);

  const malformed = await fetch(url, { method: 'POST', body: '{', headers: { 'content-type': 'application/json' } });
  assert.equal(malformed.status, 400);
});

test('asynchronous validators, and validators that fail', async (t) => {
  const logged = captureErrors(t);
  const { url } = await start(t, (app) => {
    const slow = schema<{ n: number }>(async (value) => {
      await sleep(1);
      if (value.n === 0) throw new Error('secret validator failure');
      return value.n > 0 ? { value: { n: value.n * 2 } } : { issues: [{ message: 'too small' }] };
    });
    app.post('/', { body: slow }, (req, res) => void setTimeout(() => res.json(req.body.n), 1));
  });
  assert.equal(await (await post(url, { n: 2 })).json(), 4);
  assert.equal((await post(url, { n: -1 })).status, 422);
  const failed = await post(url, { n: 0 });
  assert.deepEqual([failed.status, await failed.json()], [500, { error: 'Internal Server Error' }]);
  assert.match(logged(), /secret validator failure/);
});

test('onError receives a ValidationError', async (t) => {
  const { url } = await start(t, (app) => {
    app.post('/', { body: user }, () => 'x').onError((err, _req, res) => {
      assert.ok(err instanceof ValidationError);
      res.json({ status: res.statusCode, count: err.issues.length });
    });
  });
  assert.deepEqual(await (await post(url, {})).json(), { status: 422, count: 2 });
});

test('a response schema strips what is not declared', async (t) => {
  const logged = captureErrors(t);
  const { url } = await start(t, (app) => {
    const asyncSchema = schema<string>(async (value) => ({ value }));
    app
      .get('/returned', { response: user }, () => ({ name: 'Ada', passwordHash: 'secret' }))
      .get('/json', { response: user }, async (_req, res) => res.json({ name: 'Bo', passwordHash: 'secret' }))
      .get('/wrong', { response: user }, () => ({ passwordHash: 'secret' }))
      .get('/error', { response: user }, (_req, res) => res.status(404).json({ reason: 'unknown' }))
      .get('/async', { response: asyncSchema }, () => 'x');
  });
  const get = async (path: string) => {
    const res = await fetch(url + path);
    return [res.status, await res.json()];
  };
  assert.deepEqual(await get('/returned'), [200, { name: 'Ada' }]);
  assert.deepEqual(await get('/json'), [200, { name: 'Bo' }]);
  assert.deepEqual(await get('/wrong'), [500, { error: 'Internal Server Error' }]);
  assert.deepEqual(await get('/error'), [404, { reason: 'unknown' }]);
  assert.equal((await get('/async'))[0], 500);
  assert.match(logged(), /does not match its schema/);
});

test('a mistyped or invalid schema is rejected at registration', () => {
  const app = createApp({ handleSignals: false });
  assert.throws(() => app.post('/', { boddy: user } as never, () => 'x'), /Unknown route option/);
  assert.throws(() => app.post('/', { body: {} } as never, () => 'x'), /Standard Schema/);
  assert.throws(() => app.post('/', { body: undefined } as never, () => 'x'), /Standard Schema/);
});
