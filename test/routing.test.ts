import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../lib/index.js';
import { start } from './helpers.js';

test('dispatches every supported method', async (t) => {
  const { url } = await start(t, (app) => {
    app
      .get('/item', (req, res) => res.json(req.method))
      .post('/item', (req, res) => res.json(req.method))
      .put('/item', (req, res) => res.json(req.method))
      .patch('/item', (req, res) => res.json(req.method))
      .delete('/item', (req, res) => res.json(req.method));
  });
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = await fetch(`${url}/item`, { method });
    assert.equal(res.status, 200);
    assert.equal(await res.json(), method);
  }
});

test('extracts and decodes path parameters', async (t) => {
  const { url } = await start(t, (app) => {
    app.get('/users/:id', (req, res) => res.json({ path: req.path, params: req.params }));
    app.get('/users/me', (_req, res) => res.json('static'));
    app.get('/users/:userId/posts/:postId', (req, res) => {
      // Checks the inferred types as well as the values.
      const user: string = req.params.userId;
      const post: string = req.params.postId;
      res.json([user, post]);
    });
    app.get('/files/*path', (req, res) => res.json(req.params.path));
    app.get('/plain', (req, res) => res.json(Object.keys(req.params)));
  });
  const get = async (path: string) => (await fetch(url + path)).json();
  assert.deepEqual(await get('/users/42'), { path: '/users/42', params: { id: '42' } });
  assert.deepEqual(await get('/users/a%20b%2Fc%C3%A9?x=1'), {
    path: '/users/a%20b%2Fc%C3%A9',
    params: { id: 'a b/cé' },
  });
  assert.equal(await get('/users/me'), 'static');
  assert.deepEqual(await get('/users/7/posts/9'), ['7', '9']);
  assert.equal(await get('/files/a/b/c.txt'), 'a/b/c.txt');
  assert.deepEqual(await get('/plain'), []);
});

test('parses the query string', async (t) => {
  const { url } = await start(t, (app) => app.get('/q', (req, res) => res.json(req.query)));
  const get = async (query: string) => (await fetch(`${url}/q${query}`)).json();
  assert.deepEqual(await get('?page=1&q=a+b%26c&empty='), { page: '1', q: 'a b&c', empty: '' });
  assert.deepEqual(await get('?tag=a&tag=b&tag=c'), { tag: ['a', 'b', 'c'] });
  assert.deepEqual(await get(''), {});
});

test('client-chosen names cannot reach a prototype', async (t) => {
  const { url } = await start(t, (app) => {
    app.get('/q/:id', (req, res) => {
      res.json({
        polluted: 'polluted' in {},
        constructorSeen: req.query.constructor !== undefined,
        prototypes: [req.params, req.query, req.headers].map((map) => Object.getPrototypeOf(map)),
        keys: Object.keys(req.query),
      });
    });
  });
  const res = await fetch(`${url}/q/1?__proto__=polluted&a=1`, { headers: [['__proto__', 'x']] });
  assert.deepEqual(await res.json(), {
    polluted: false,
    constructorSeen: false,
    prototypes: [null, null, null],
    keys: ['__proto__', 'a'],
  });
});

test('answers 404 and 405 as JSON', async (t) => {
  const { url } = await start(t, (app) => {
    app.get('/thing', (_req, res) => res.send('get')).put('/thing', (_req, res) => res.send('put'));
  });
  const missing = await fetch(`${url}/nope`);
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get('content-type') ?? '', /application\/json/);
  assert.deepEqual(await missing.json(), { error: 'Not Found' });

  const wrong = await fetch(`${url}/thing`, { method: 'DELETE' });
  assert.equal(wrong.status, 405);
  assert.deepEqual(await wrong.json(), { error: 'Method Not Allowed' });
  const allow = (wrong.headers.get('allow') ?? '').split(',').map((method) => method.trim());
  assert.ok(allow.includes('GET') && allow.includes('PUT'), `Allow was ${allow}`);
  assert.ok(!allow.includes('DELETE'));
});

test('HEAD uses the GET route without a body', async (t) => {
  const { url } = await start(t, (app) => app.get('/h', (_req, res) => res.header('x-route', 'get').send('hello')));
  const res = await fetch(`${url}/h`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-route'), 'get');
  assert.equal(await res.text(), '');
  assert.equal((await fetch(`${url}/none`, { method: 'HEAD' })).status, 404);
});

test('rejects invalid registrations', () => {
  const app = createApp({ handleSignals: false });
  app.get('/a/:id', () => 'first');
  assert.throws(() => app.get('/a/:id', () => 'again'));
  assert.throws(() => app.get('/a/:other', () => 'conflict'));
  assert.throws(() => app.get('no-slash', () => 'bad'));
  assert.throws(() => app.get('/x/*rest/more', () => 'bad'));
  assert.throws(() => app.get('/b', undefined as never), TypeError);
  app.post('/a/:id', () => 'other method');
});

test('a failed registration does not shift later handlers', async (t) => {
  const { url } = await start(t, (app) => {
    app.get('/one', () => 'one');
    assert.throws(() => app.get('/one', () => 'duplicate'));
    app.get('/two', () => 'two');
  });
  assert.equal(await (await fetch(`${url}/one`)).text(), 'one');
  assert.equal(await (await fetch(`${url}/two`)).text(), 'two');
});

test('concurrent requests do not get mixed up', async (t) => {
  const { url } = await start(t, (app) => {
    app.post('/echo/:n', async (req, res) => {
      const { n } = req.params;
      if (Number(n) % 2) await sleep(Number(n) % 7);
      res.header('x-n', n).json({ n, q: req.query.q, body: req.body });
    });
  });
  await Promise.all(
    Array.from({ length: 400 }, async (_, i) => {
      const n = String(i);
      const res = await fetch(`${url}/echo/${n}?q=${n}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ n }),
      });
      assert.equal(res.headers.get('x-n'), n);
      assert.deepEqual(await res.json(), { n, q: n, body: { n } });
    }),
  );
});

test('speaks HTTP/2 without TLS and multiplexes', async (t) => {
  const { url } = await start(t, (app) => {
    app.post('/h2/:n', async (req) => {
      await sleep(Number(req.params.n) % 3);
      return { n: req.params.n, body: req.body };
    });
  });
  const session = http2.connect(url);
  t.after(() => session.destroy());
  const call = (n: number) =>
    new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const stream = session.request({ ':method': 'POST', ':path': `/h2/${n}`, 'content-type': 'text/plain' });
      let status: number | undefined;
      let body = '';
      stream.setEncoding('utf8');
      stream.on('response', (headers) => (status = headers[':status']));
      stream.on('data', (chunk: string) => (body += chunk));
      stream.on('end', () => resolve({ status, body }));
      stream.on('error', reject);
      stream.end(`body ${n}`);
    });
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => call(i)));
  results.forEach(({ status, body }, i) => {
    assert.equal(status, 200);
    assert.deepEqual(JSON.parse(body), { n: String(i), body: `body ${i}` });
  });
});
