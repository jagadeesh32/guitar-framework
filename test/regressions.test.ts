// Problems found by a security review. Each test failed before its fix.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp, HttpError, type GuitarApp, type SseStream, type StandardSchema } from '../lib/index.js';
import { coverage, covers, isPlain, overlaps, parseScope } from '../lib/scope.js';
import { captureErrors, eventually, raw, start } from './helpers.js';

const deny = () => {
  throw new HttpError(401);
};
const schema = (validate: (value: any) => any): StandardSchema<any, any> => ({
  '~standard': { version: 1, vendor: 'test', validate },
});
const json = { 'content-type': 'application/json' };
const form = { 'content-type': 'application/x-www-form-urlencoded' };

test('a failing async validator is never left unhandled', async (t) => {
  captureErrors(t);
  const rejects = schema(async () => {
    await sleep(2);
    throw new Error('validator failed');
  });
  const throws = schema(() => {
    throw new Error('sync failure');
  });
  const { port } = await start(t, (app) => {
    app.post('/body', { query: rejects, body: schema((value) => ({ value })) }, () => 'x');
    app.post('/throws', { params: rejects, query: rejects, headers: throws }, () => 'x');
  });
  assert.equal((await raw(port, '/body', { method: 'POST', headers: json, body: '{' })).status, 400);
  assert.equal((await raw(port, '/throws', { method: 'POST' })).status, 500);
  await sleep(20); // An unhandled rejection would fail this test.
});

test('writing after a failed start or an error answer does not throw', async (t) => {
  captureErrors(t);
  const late: unknown[] = [];
  const attempt = async (action: () => unknown) => {
    try {
      late.push(await action());
    } catch (err) {
      late.push(err);
    }
  };
  const { port } = await start(t, (app) => {
    app.get('/first-write', (_req, res) => {
      res.header('x-name', '\u20ac').write('start');
      setTimeout(() => {
        void attempt(() => res.write('more'));
        void attempt(() => res.end('done'));
      }, 5);
    });
    app.get('/sse', (_req, res) => {
      const events = res.header('x-name', '\u20ac').sse();
      setTimeout(() => void attempt(() => events.send({ data: 1 })), 5);
    });
    app.get('/middleware', (_req, res, next) => {
      setTimeout(() => void attempt(() => res.write('x')), 5);
      return next(new Error('failed'));
    }, () => 'x');
  });
  for (const [target, expected] of [['/first-write', [false, undefined]], ['/sse', [false]], ['/middleware', [false]]] as const) {
    assert.equal((await raw(port, target)).status, 500);
    await eventually(() => late.length === expected.length, 'late writes');
    assert.deepEqual(late.splice(0), expected, target);
  }
});

test('dot segments in a parameter cannot step past a guard', async (t) => {
  const { port } = await start(t, (app) => {
    app.use('/admin', deny).use('/users/:id/private', deny);
    app.get('/public/:dir/:page', () => 'LEAK').get('/files/*path', () => 'LEAK');
  });
  for (const target of ['/public/%2e%2e/admin', '/public/../admin', '/files/../users/a%2Fb/private']) {
    assert.equal((await raw(port, target)).status, 401, target);
  }
  assert.equal((await raw(port, '/public/a/b')).body, 'LEAK');
});

test('scopes with encoded separators guard what they name', async (t) => {
  const { port } = await start(t, (app) => {
    app.use('/pkg/@corp%2Fsecret', deny).use('/a\\b', deny);
    app.get('/pkg/@corp%2Fsecret', () => 'LEAK').get('/pkg/:name', () => 'LEAK').get('/a/:x', () => 'LEAK');
  });
  for (const target of ['/pkg/@corp%2Fsecret', '/pkg/@corp%2fSECRET', '/a/b']) {
    assert.equal((await raw(port, target)).status, 401, target);
  }
  assert.equal((await raw(port, '/pkg/other')).body, 'LEAK');
  assert.ok(overlaps(parseScope('/a%2Fb'), '/a/b'));
  for (const scope of ['/a/../b', '/a/%2e', '/x%2F:id']) assert.throws(() => parseScope(scope), TypeError, scope);
});

test('decisions at compile time and at run time agree', () => {
  let seed = 20_261_225;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fff_ffff;
    return (seed >>> 8) % n;
  };
  const pick = (from: string[]) => from[random(from.length)]!;
  const several = (from: string[]) => Array.from({ length: 1 + random(3) }, () => pick(from));
  const scopes = ['a', 'B', 'b', ':p', 'x:p', ':p.js', 'é', 'a%2Fb'];
  const routes = ['a', 'A', 'b', ':q', ':q.js', 'x:q', 'a%2Fb', 'é'];
  const values = ['a', 'b', 'a%2Fb', '..', '%2e%2e', 'x', 'A%2F..', 'b%5Ca', 'a.js', '.', '%61'];
  const decided = { always: 0, never: 0, maybe: 0, unusual: 0 };
  for (let i = 0; i < 60_000; i++) {
    const scope = parseScope(`/${several(scopes).join('/')}`);
    const segments = several(routes);
    const wild = random(3) === 0;
    const route = `/${segments.join('/')}${wild ? '/*w' : ''}`;
    const target = `/${segments.map((s) => s.replace('é', '%C3%A9').replace(/:q/, () => pick(values))).join('/')}${wild ? `/${several(values).join('/')}` : ''}`;
    const decision = coverage(scope, route);
    decided[decision]++;
    const excluded = decision === 'never' || (decision === 'unusual' && isPlain(target));
    assert.ok(!excluded || !covers(scope, target), `${scope.path} | ${route} | ${target} | ${decision}`);
  }
  assert.ok(Object.values(decided).every((count) => count > 500), JSON.stringify(decided));
});

test('HEAD ends the request signal, so that handlers clean up', async (t) => {
  let live = 0;
  const { port } = await start(t, (app) => {
    app.get('/', (req, res) => {
      res.sse();
      live++;
      req.signal.addEventListener('abort', () => live--);
    });
  });
  for (let i = 0; i < 3; i++) await raw(port, '/', { method: 'HEAD' });
  await eventually(() => live === 0, 'cleanup');
});

test('an event stream that is not read is cut off', async (t) => {
  let events: SseStream | undefined;
  const { port } = await start(t, (app) => {
    app.get('/', (_req, res) => {
      events = res.sse({ heartbeatMs: 0, maxBufferedBytes: 100_000 });
    });
  });
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  socket.pause();
  socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
  const stream = await eventually(() => events);
  let sent = 0;
  for (; sent < 2_000 && !stream.closed; sent++) void stream.send({ data: 'y'.repeat(10_000) });
  assert.ok(stream.closed, 'still open after 20 MB');
  assert.equal(await stream.send({ data: 'x' }), false);
  socket.destroy();
});

test('only errors meant for the client show their message', async (t) => {
  const logged = captureErrors(t);
  const { port } = await start(t, (app) => {
    app.get('/upstream', () => {
      throw Object.assign(new Error('bad key sk-live-1234'), { status: 401 });
    });
    app.get('/exposed', () => {
      throw Object.assign(new Error('not yours'), { status: 403, expose: true });
    });
  });
  const upstream = await raw(port, '/upstream');
  assert.deepEqual([upstream.status, upstream.body], [500, '{"error":"Internal Server Error"}']);
  assert.match(logged(), /sk-live-1234/);
  const exposed = await raw(port, '/exposed');
  assert.deepEqual([exposed.status, exposed.body], [403, '{"error":"not yours"}']);
});

test('static files need a confirmation next to global middleware and onRequest', async (t) => {
  for (const guard of [(app: GuitarApp) => app.use(deny), (app: GuitarApp) => app.onRequest(deny)]) {
    const app = createApp({ handleSignals: false });
    t.after(() => app.close(0));
    guard(app);
    app.serveStatic('/lib', __dirname);
    await assert.rejects(app.listen(0, '127.0.0.1'), /public: true/);
    const confirmed = createApp({ handleSignals: false });
    guard(confirmed);
    await confirmed.serveStatic('/lib', __dirname, { public: true }).listen(0, '127.0.0.1');
    await confirmed.close(0);
  }
});

test('an async body parser is refused without ending the process', async (t) => {
  const logged = captureErrors(t);
  const { port } = await start(t, (app) => {
    app.setBodyParser('text/x-async', async () => {
      throw new Error('parse failed');
    });
    app.post('/', (req) => req.body);
  });
  const res = await raw(port, '/', { method: 'POST', headers: { 'content-type': 'text/x-async' }, body: 'x' });
  assert.equal(res.status, 500);
  assert.match(logged(), /must be synchronous/);
  await sleep(5);
});

test('sendFile does not follow a link to a hidden file', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guitar-framework-hidden-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.env'), 'SECRET');
  fs.symlinkSync(path.join(root, '.env'), path.join(root, 'env.txt'));
  const { port } = await start(t, (app) => {
    app.get('/no', (_req, res) => res.sendFile('env.txt', { root }));
    app.get('/yes', (_req, res) => res.sendFile('env.txt', { root, dotfiles: true }));
  });
  assert.equal((await raw(port, '/no')).status, 404);
  assert.equal((await raw(port, '/yes')).body, 'SECRET');
});

test('__proto__ keys are dropped, and no form field is lost silently', async (t) => {
  const { port } = await start(t, (app) => {
    const describe = (value: object) => ({ keys: Object.keys(value), array: Array.isArray(Object.getPrototypeOf(Object.assign({}, value))) });
    app.get('/', (req) => describe(req.query));
    app.post('/', (req) => describe(req.body));
    app.post('/count', (req) => Object.keys(req.body).length);
  });
  const expected = { keys: ['a'], array: false };
  assert.deepEqual(JSON.parse((await raw(port, '/?__proto__=1&__proto__=2&a=1')).body), expected);
  const body = '__proto__=1&__proto__=2&a=1';
  assert.deepEqual(JSON.parse((await raw(port, '/', { method: 'POST', headers: form, body })).body), expected);
  const fields = (n: number) => Array.from({ length: n }, (_, i) => `k${i}=`).join('&');
  assert.equal((await raw(port, '/count', { method: 'POST', headers: form, body: fields(1000) })).body, '1000');
  assert.equal((await raw(port, '/count', { method: 'POST', headers: form, body: fields(1001) })).status, 413);
});
