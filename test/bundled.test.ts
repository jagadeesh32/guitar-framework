import assert from 'node:assert/strict';
import { test } from 'node:test';
import { basicAuth, bearerAuth, csrf, HttpError, logger, requestId, type LogEntry } from '../lib/index.js';
import { captureErrors, raw, start } from './helpers.js';

const basic = (text: string) => ({ authorization: `Basic ${Buffer.from(text).toString('base64')}` });

test('bearerAuth', async (t) => {
  const { port } = await start(t, (app) => {
    app
      .get('/fixed', bearerAuth({ token: ['token-one', 'token-two'], realm: 'here' }), () => 'in')
      .get(
        '/verify',
        bearerAuth({ verify: async (token) => (token === 'good' ? { id: 7 } : token === 'zero' ? 0 : undefined) }),
        (req) => req.state.user,
      )
      .get('/broken', bearerAuth({ verify: () => Promise.reject(new Error('secret db failure')) }), () => 'in');
  });
  captureErrors(t);
  const get = (path: string, authorization?: string) =>
    raw(port, path, { headers: authorization === undefined ? {} : { authorization } });
  for (const token of ['token-one', 'token-two']) assert.equal((await get('/fixed', `Bearer ${token}`)).body, 'in');
  assert.equal((await get('/fixed', 'bearer token-one')).status, 200);
  for (const value of [
    undefined,
    '',
    'Bearer',
    'Bearer ',
    'Bearer token',
    'Bearer token-one2',
    'Bearer TOKEN-ONE',
    'Basic token-one',
    'Bearer token-one, Bearer x',
    'token-one',
    'Bearer undefined',
  ]) {
    const res = await get('/fixed', value);
    assert.equal(res.status, 401, String(value));
    assert.equal(res.headers['www-authenticate'], 'Bearer realm="here"');
    assert.deepEqual(JSON.parse(res.body), { error: 'Unauthorized' });
  }
  assert.deepEqual(JSON.parse((await get('/verify', 'Bearer good')).body), { id: 7 });
  assert.equal((await get('/verify', 'Bearer zero')).status, 401);
  const broken = await get('/broken', 'Bearer x');
  assert.deepEqual([broken.status, broken.body], [500, '{"error":"Internal Server Error"}']);
});

test('basicAuth', async (t) => {
  const { port } = await start(t, (app) => {
    app.get('/', basicAuth({ users: { ada: 'pass:word', constructor: 'x' } }), (req) => req.state.user);
    app.get('/verify', basicAuth({ verify: (user, password) => (user === password ? true : ('yes' as never)) }), () => 'in');
  });
  assert.equal((await raw(port, '/', { headers: basic('ada:pass:word') })).body, 'ada');
  for (const text of ['ada:', 'ada', 'ada:pass', ':pass:word', 'toString:x', '__proto__:x', 'ada:x', 'bob:pass:word']) {
    const res = await raw(port, '/', { headers: basic(text) });
    assert.equal(res.status, 401, text);
    assert.match(res.headers['www-authenticate'] ?? '', /^Basic realm="Restricted"/);
  }
  assert.equal((await raw(port, '/')).status, 401);
  assert.equal((await raw(port, '/verify', { headers: basic('a:a') })).status, 200);
  assert.equal((await raw(port, '/verify', { headers: basic('a:b') })).status, 401);
});

test('auth options that would let everyone in are rejected', () => {
  for (const create of [
    () => bearerAuth({}),
    () => bearerAuth({ token: undefined }),
    () => bearerAuth({ token: '' }),
    () => bearerAuth({ token: [] }),
    () => bearerAuth({ token: ['good', undefined as never] }),
    () => bearerAuth({ token: 'x', realm: 'a"\r\nb' }),
    () => basicAuth({}),
    () => basicAuth({ users: {} }),
    () => basicAuth({ users: { ada: '' } }),
    () => basicAuth({ users: { ada: undefined as never } }),
    () => csrf({ origins: ['*'] }),
    () => csrf({ origins: ['https://a.example/'] }),
  ]) {
    assert.throws(create, TypeError, String(create));
  }
});

test('csrf rejects unsafe cross-site requests', async (t) => {
  const { port } = await start(t, (app) => {
    app.use(csrf({ origins: ['https://admin.example'] })).all('/', () => 'in');
  });
  const status = async (method: string, headers: Record<string, string>) => (await raw(port, '/', { method, headers })).status;
  // The test client always sends "Host: x".
  const allowed: Record<string, string>[] = [
    {},
    { origin: 'http://x' },
    { origin: 'https://x' },
    { 'sec-fetch-site': 'same-origin', origin: 'http://x' },
    { 'sec-fetch-site': 'none' },
    { 'sec-fetch-site': 'cross-site', origin: 'https://admin.example' },
  ];
  const rejected: Record<string, string>[] = [
    { origin: 'https://evil.example' },
    { origin: 'null' },
    { origin: 'http://x.evil.example' },
    { origin: 'http://x:8080' },
    { origin: 'http://x@evil.example' },
    { origin: 'garbage' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'cross-site', origin: 'http://x' },
    { 'sec-fetch-site': 'same-site', origin: 'http://sub.x' },
    { 'sec-fetch-site': 'unheard-of' },
    { origin: 'https://admin.example.evil.example' },
  ];
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const headers of allowed) assert.equal(await status(method, headers), 200, `${method} ${JSON.stringify(headers)}`);
    for (const headers of rejected) assert.equal(await status(method, headers), 403, `${method} ${JSON.stringify(headers)}`);
  }
  assert.equal(await status('GET', { 'sec-fetch-site': 'cross-site' }), 200);
});

test('requestId is unique, also on errors, and distrusts clients', async (t) => {
  const { port } = await start(t, (app) => {
    app
      .get('/trusting', requestId({ trustHeader: true, header: 'x-trace' }), (req) => req.state.requestId)
      .use(requestId())
      .get('/', (req) => req.state.requestId)
      .get('/fail', () => {
        throw new HttpError(400);
      });
  });
  const first = await raw(port, '/', { headers: { 'x-request-id': 'chosen-by-client' } });
  assert.match(first.body, /^[0-9a-f-]{36}$/);
  assert.equal(first.headers['x-request-id'], first.body);
  assert.notEqual((await raw(port, '/')).body, first.body);
  const failed = await raw(port, '/fail');
  assert.equal(failed.status, 400);
  assert.match(failed.headers['x-request-id'] ?? '', /^[0-9a-f-]{36}$/);
  assert.equal((await raw(port, '/trusting', { headers: { 'x-trace': 'abc.1' } })).body, 'abc.1');
  assert.notEqual((await raw(port, '/trusting', { headers: { 'x-trace': 'a b"<script>' } })).body, 'a b"<script>');
});

test('logger reports the final status without the query', async (t) => {
  const entries: LogEntry[] = [];
  const lines = t.mock.method(console, 'log', () => undefined);
  const { port } = await start(t, (app) => {
    app
      .get('/text', logger(), () => 'x')
      .use(logger({ write: (entry) => void entries.push(entry) }), requestId())
      .get('/later', (_req, res) => void setTimeout(() => res.status(202).send('x'), 5))
      .get('/fail', async () => {
        throw new HttpError(409);
      });
  });
  await raw(port, '/later?token=secret');
  await raw(port, '/fail');
  await raw(port, '/missing');
  assert.deepEqual(entries.map(({ method, path, status }) => [method, path, status]), [
    ['GET', '/later', 202],
    ['GET', '/fail', 409],
    ['GET', '/missing', 404],
  ]);
  assert.ok(entries[0]!.ms >= 4);
  assert.match(entries[0]!.requestId ?? '', /-/);
  await raw(port, '/text?token=secret');
  assert.match(String(lines.mock.calls[0]?.arguments[0]), /^GET \/text 200 [\d.]+ ms$/);
});
