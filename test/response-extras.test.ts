import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { test } from 'node:test';
import { captureErrors, raw, start } from './helpers.js';

test('header helpers', async (t) => {
  let seen: unknown[] = [];
  const { url } = await start(t, (app) => {
    app.get('/', (_req, res) => {
      res.header('X-A', 'a').header('x-b', ['1', '2']).type('html');
      seen = [res.get('x-a'), res.get('X-B'), res.get('none')];
      res.removeHeader('X-A').removeHeader('content-type');
      res.vary('Origin').vary('Accept', 'origin').vary('X-One, X-Two');
      res.send('text');
    });
    app.get('/html', (_req, res) => res.html('<b>hi</b>'));
    app.get('/vary-all', (_req, res) => res.vary('Accept', '*').end());
  });
  const res = await fetch(url);
  assert.deepEqual(seen, ['a', ['1', '2'], undefined]);
  assert.equal(res.headers.get('x-a'), null);
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(res.headers.get('vary'), 'Origin, Accept, X-One, X-Two');
  assert.match((await fetch(`${url}/html`)).headers.get('content-type') ?? '', /^text\/html/);
  assert.equal((await fetch(`${url}/vary-all`)).headers.get('vary'), '*');
});

test('client input cannot split headers', async (t) => {
  captureErrors(t);
  const { port } = await start(t, (app) => {
    app
      .get('/redirect', (req, res) => res.redirect(String(req.query.v)))
      .get('/header', (req, res) => res.header('x-echo', String(req.query.v)).end())
      .get('/type', (req, res) => res.type(`a/${String(req.query.v)}`).end())
      .get('/vary', (req, res) => res.vary(String(req.query.v)).end())
      .get('/stream', (req, res) => {
        res.header('x-echo', String(req.query.v)).write('x');
        res.end();
      });
  });
  const payload = 'a%0d%0aX-Evil:%201%0d%0a%0d%0abody';
  for (const route of ['/redirect', '/header', '/type', '/vary', '/stream']) {
    const res = await raw(port, `${route}?v=${payload}`);
    assert.equal(res.headers['x-evil'], undefined, route);
    assert.equal(res.status, route === '/redirect' ? 302 : 500, route);
  }
});

test('a value that cannot be sent from a timer gives 500 instead of ending the process', async (t) => {
  const logged = captureErrors(t);
  const { url } = await start(t, (app) => {
    app.get('/', (_req, res) => {
      setTimeout(() => res.json({ big: 1n }), 1);
    });
  });
  const res = await fetch(url);
  assert.deepEqual([res.status, await res.json()], [500, { error: 'Internal Server Error' }]);
  assert.match(logged(), /BigInt/);
});

test('the host of an HTTP/2 request is known', async (t) => {
  const { url } = await start(t, (app) => app.get('/', (req, res) => res.json(req.hostname ?? null)));
  const session = http2.connect(url);
  t.after(() => session.destroy());
  let body = '';
  for await (const chunk of session.request({ ':path': '/', ':authority': 'example.com:81' }).setEncoding('utf8')) body += chunk;
  assert.equal(body, '"example.com"');
});
