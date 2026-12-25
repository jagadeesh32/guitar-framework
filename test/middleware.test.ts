import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../lib/index.js';
import { captureErrors, rawRequest, start } from './helpers.js';

const ORIGIN = 'https://app.example';
const preflight = (url: string, origin = ORIGIN) =>
  fetch(url, {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': 'PUT',
      'access-control-request-headers': 'x-token, content-type',
    },
  });

test('default CORS allows any origin on every response', async (t) => {
  captureErrors(t);
  const { url } = await start(t, (app) => {
    app
      .useCors()
      .get('/ok', () => 'ok')
      .get('/fail', () => {
        throw new Error('x');
      });
  });
  for (const [route, status] of [['/ok', 200], ['/fail', 500], ['/missing', 404]] as const) {
    const res = await fetch(url + route, { headers: { origin: ORIGIN } });
    assert.equal(res.status, status);
    assert.equal(res.headers.get('access-control-allow-origin'), '*', route);
    assert.equal(res.headers.get('access-control-allow-credentials'), null);
  }
});

test('answers preflight requests without calling a handler', async (t) => {
  let calls = 0;
  const { url } = await start(t, (app) => {
    app.useCors({
      origin: ORIGIN,
      methods: ['GET', 'PUT'],
      allowedHeaders: ['X-Token', 'Content-Type'],
      exposedHeaders: ['X-Total'],
      credentials: true,
      maxAge: 600,
    });
    app.put('/item', () => ++calls);
  });
  const res = await preflight(`${url}/item`);
  assert.ok(res.status === 204 || res.status === 200, `status ${res.status}`);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(res.headers.get('access-control-max-age'), '600');
  assert.match(res.headers.get('access-control-allow-methods') ?? '', /PUT/);
  assert.match(res.headers.get('access-control-allow-headers') ?? '', /x-token/i);
  assert.match(res.headers.get('vary') ?? '', /origin/i);
  assert.equal(calls, 0);

  const actual = await fetch(`${url}/item`, { method: 'PUT', headers: { origin: ORIGIN } });
  assert.equal(await actual.text(), '1');
  assert.equal(actual.headers.get('access-control-expose-headers')?.toLowerCase(), 'x-total');
});

test('reflects only listed origins', async (t) => {
  const other = 'https://second.example';
  const { url } = await start(t, (app) => {
    app.useCors({ origin: [ORIGIN, other], credentials: true }).get('/', () => 'ok');
  });
  for (const origin of [ORIGIN, other]) {
    const res = await fetch(url, { headers: { origin } });
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
    assert.match(res.headers.get('vary') ?? '', /origin/i);
  }
  for (const origin of ['https://evil.example', `${ORIGIN}.evil.example`, 'null']) {
    const res = await fetch(url, { headers: { origin } });
    assert.equal(res.headers.get('access-control-allow-origin'), null, origin);
    assert.equal((await preflight(url, origin)).headers.get('access-control-allow-origin'), null, origin);
  }
});

test('credentials need an explicit origin list', () => {
  const app = createApp({ handleSignals: false });
  assert.throws(() => app.useCors({ credentials: true }));
  assert.throws(() => app.useCors({ credentials: true, origin: '*' }));
  assert.throws(() => app.useCors({ credentials: true, origin: [ORIGIN, '*'] }));
});

const CONTENT = '0123456789'.repeat(10);

async function startStatic(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guitar-framework-static-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'public');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(root, 'secret.txt'), 'TOP-SECRET');
  fs.writeFileSync(path.join(dir, 'data.txt'), CONTENT);
  fs.writeFileSync(path.join(dir, 'page.html'), '<h1>page</h1>');
  fs.writeFileSync(path.join(dir, 'with space.txt'), 'space');
  fs.writeFileSync(path.join(dir, 'sub', 'app.js'), 'js');
  fs.symlinkSync(path.join(root, 'secret.txt'), path.join(dir, 'link.txt'));
  return start(t, (app) => {
    app.serveStatic('/public', dir);
    app.get('/public/route', () => 'from the route');
  });
}

test('serves static files', async (t) => {
  const { url } = await startStatic(t);
  const get = (file: string, init?: RequestInit) => fetch(`${url}/public/${file}`, init);

  const data = await get('data.txt');
  assert.equal(data.status, 200);
  assert.match(data.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(await data.text(), CONTENT);
  assert.match((await get('page.html')).headers.get('content-type') ?? '', /^text\/html/);
  assert.match((await get('sub/app.js')).headers.get('content-type') ?? '', /javascript/);
  assert.equal(await (await get('with%20space.txt')).text(), 'space');
  assert.equal(await (await get('route')).text(), 'from the route');
  assert.equal((await get('missing.txt')).status, 404);

  const head = await get('data.txt', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(CONTENT.length));
  assert.equal(await head.text(), '');
  assert.equal((await get('data.txt', { method: 'POST' })).status, 405);
});

test('revalidates static files with 304', async (t) => {
  const { url } = await startStatic(t);
  const first = await fetch(`${url}/public/data.txt`);
  await first.arrayBuffer();
  const modified = first.headers.get('last-modified');
  assert.ok(modified, 'no Last-Modified header');
  const etag = first.headers.get('etag');
  for (const headers of [{ 'if-modified-since': modified }, ...(etag ? [{ 'if-none-match': etag }] : [])]) {
    const res = await fetch(`${url}/public/data.txt`, { headers });
    assert.equal(res.status, 304, JSON.stringify(headers));
    assert.equal(await res.text(), '');
  }
});

test('serves byte ranges of static files', async (t) => {
  const { url } = await startStatic(t);
  const range = (value: string) => fetch(`${url}/public/data.txt`, { headers: { range: value } });
  const middle = await range('bytes=5-14');
  assert.equal(middle.status, 206);
  assert.equal(middle.headers.get('content-range'), 'bytes 5-14/100');
  assert.equal(await middle.text(), '5678901234');
  const tail = await range('bytes=-3');
  assert.equal(tail.status, 206);
  assert.equal(await tail.text(), '789');
  const outside = await range('bytes=100-');
  assert.equal(outside.status, 416);
  assert.equal(outside.headers.get('content-range'), 'bytes */100');
});

test('static files cannot be escaped', async (t) => {
  const { port } = await startStatic(t);
  const targets = [
    '/public/../secret.txt',
    '/public/sub/../../secret.txt',
    '/public/%2e%2e/secret.txt',
    '/public/..%2fsecret.txt',
    '/public/%2e%2e%2fsecret.txt',
    '/public/..%5csecret.txt',
    '/public/%252e%252e/secret.txt',
    '/public//../secret.txt',
    '/public/..;/secret.txt',
    '/public/data.txt%00.html',
    '/public/%2fetc/passwd',
    '/public//etc/passwd',
    '/public/link.txt',
  ];
  await Promise.all(
    targets.map(async (target) => {
      const res = await rawRequest(port, `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      assert.match(res, /^HTTP\/1\.1 4\d\d /, target);
      assert.doesNotMatch(res, /TOP-SECRET|root:/, target);
    }),
  );
});

test('serveStatic rejects something that is not a directory', () => {
  const app = createApp({ handleSignals: false });
  assert.throws(() => app.serveStatic('/x', path.join(os.tmpdir(), 'guitar-framework-does-not-exist')));
  assert.throws(() => app.serveStatic('/x', __filename));
});

test('limits the request rate, with CORS headers on the 429', async (t) => {
  let calls = 0;
  const { url } = await start(t, (app) => {
    app
      .useCors()
      .rateLimit({ max: 3, windowMs: 1000 })
      .get('/', () => ++calls);
  });
  const get = () => fetch(url, { headers: { origin: ORIGIN } });
  for (const remaining of ['2', '1', '0']) {
    const res = await get();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-ratelimit-limit'), '3');
    assert.equal(res.headers.get('x-ratelimit-remaining'), remaining);
    assert.match(res.headers.get('x-ratelimit-reset') ?? '', /^[01]$/);
  }
  const limited = await get();
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: 'Too Many Requests' });
  assert.equal(limited.headers.get('retry-after'), '1');
  assert.equal(limited.headers.get('x-ratelimit-remaining'), '0');
  assert.equal(limited.headers.get('access-control-allow-origin'), '*');
  assert.equal(calls, 3);

  const deadline = Date.now() + 5_000;
  let status = 429;
  while (status === 429 && Date.now() < deadline) {
    await sleep(100);
    const res = await get();
    await res.arrayBuffer();
    status = res.status;
  }
  assert.equal(status, 200, 'the window never reset');
});

test('trustProxy selects the client address', async (t) => {
  const run = async (trustProxy: boolean) => {
    const { url } = await start(t, (app) => app.rateLimit({ max: 1, windowMs: 60_000, trustProxy }).get('/', () => 'ok'));
    const statuses: number[] = [];
    for (const ip of ['203.0.113.1', '203.0.113.2']) {
      statuses.push((await fetch(url, { headers: { 'x-forwarded-for': ip } })).status);
    }
    return statuses;
  };
  assert.deepEqual(await run(false), [200, 429]);
  assert.deepEqual(await run(true), [200, 200]);
});

test('rejects invalid rate limits', () => {
  const app = createApp({ handleSignals: false });
  for (const options of [{ max: 0, windowMs: 1 }, { max: 1, windowMs: 0 }, { max: -1, windowMs: 1 }, { max: NaN, windowMs: 1 }]) {
    assert.throws(() => app.rateLimit(options), JSON.stringify(options));
  }
});
