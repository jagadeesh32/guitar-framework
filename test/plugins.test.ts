import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp, HttpError, type GuitarApp, type Plugin } from '../lib/index.js';
import { captureErrors, deferred, start } from './helpers.js';

declare module '../lib/index.js' {
  interface RequestDecorations {
    counter: number;
    double(n: number): number;
    computed: { path: string };
    late?: string;
  }
  interface ResponseDecorations {
    ok(value: unknown): void;
  }
}

test('plugins take effect where they were registered, even when async', async (t) => {
  const order: string[] = [];
  const guard: Plugin<{ delay: number }> = async (app, { delay }) => {
    await sleep(delay);
    app.use('/secret', () => {
      throw new HttpError(401);
    });
    app.register(async (inner) => {
      await sleep(1);
      inner.get('/from-inner', () => 'inner');
      order.push('inner');
    });
    app.get('/from-plugin', () => 'plugin');
    order.push('outer');
  };
  const { url } = await start(t, (app) => {
    app.get('/secret/early', () => 'before the plugin');
    app.register(guard, { delay: 10 });
    app.get('/secret/data', () => 'SECRET');
  });
  assert.deepEqual(order, ['outer', 'inner']);
  assert.equal(await (await fetch(`${url}/secret/early`)).text(), 'before the plugin');
  assert.equal((await fetch(`${url}/secret/data`)).status, 401);
  assert.equal(await (await fetch(`${url}/from-plugin`)).text(), 'plugin');
  assert.equal(await (await fetch(`${url}/from-inner`)).text(), 'inner');
});

test('a failing plugin stops the app from starting', async () => {
  const app = createApp({ handleSignals: false });
  app.register(async () => {
    await sleep(1);
    throw new Error('no database');
  });
  await sleep(5);
  await assert.rejects(app.listen(0, '127.0.0.1'), /no database/);
  await assert.rejects(app.listen(0, '127.0.0.1'), /no database/);
  await app.close();
  assert.throws(
    () =>
      createApp({ handleSignals: false }).register(() => {
        throw new Error('sync failure');
      }),
    /sync failure/,
  );
});

test('decorations', async (t) => {
  let computed = 0;
  const decorateAll = (app: GuitarApp) => {
    app
      .decorateRequest('counter', 1)
      .decorateRequest('double', function (n: number) {
        return n * 2 * this.counter;
      })
      .decorateRequest('computed', {
        get: (req) => {
          computed++;
          return { path: req.path };
        },
      })
      .decorateResponse('ok', function (value: unknown) {
        this.json({ ok: true, value });
      });
  };
  const { url } = await start(t, (app) => {
    app.register(decorateAll);
    app.get('/use/:n', (req, res) => {
      req.counter += 1;
      const same = req.computed === req.computed;
      res.ok([req.counter, req.double(5), req.computed.path, same]);
    });
    app.get('/unused', () => 'x');
    app.get('/assign', (req, res) => {
      req.computed = { path: 'assigned' };
      res.ok(req.computed.path);
    });
  });
  for (const n of [1, 2]) {
    assert.deepEqual(await (await fetch(`${url}/use/${n}`)).json(), { ok: true, value: [2, 20, `/use/${n}`, true] });
  }
  await fetch(`${url}/unused`);
  assert.equal(computed, 2);
  assert.deepEqual(await (await fetch(`${url}/assign`)).json(), { ok: true, value: 'assigned' });
  assert.equal(computed, 2);

  // Another app is not affected.
  const other = await start(t, (app) => app.get('/', (req) => ({ has: 'counter' in req })));
  assert.deepEqual(await (await fetch(other.url)).json(), { has: false });
});

test('rejects decorations that would clash or leak between requests', () => {
  const app = createApp({ handleSignals: false });
  for (const name of ['body', 'params', 'constructor', '__proto__', 'toString', '']) {
    assert.throws(() => app.decorateRequest(name, 1), /taken or invalid/, name);
  }
  assert.throws(() => app.decorateRequest('user', {} as never), /share/);
  assert.throws(() => app.decorateRequest('list', [] as never), /share/);
  assert.throws(() => app.decorateRequest('map', new Map() as never), /share/);
  app.decorateRequest('once', null);
  assert.throws(() => app.decorateRequest('once', 1), /taken/);
});

test('hooks see every request that reaches JavaScript', async (t) => {
  const logged = captureErrors(t);
  const seen: [string, number, boolean][] = [];
  const { url } = await start(t, (app) => {
    app
      .get('/', () => 'x')
      .get('/async', async () => sleep(5, 'y'))
      .get('/fail', () => {
        throw new HttpError(418);
      })
      .onRequest((req, res) => {
        res.header('x-hook', '1');
        if (req.query.block) res.status(403).send('blocked');
      })
      .onRequest(async (req) => {
        await sleep(1);
        if (req.query.explode) throw new HttpError(400, 'hook failed');
      })
      .onResponse((req, res, ms) => void seen.push([req.path, res.statusCode, ms >= 0]))
      .onResponse(async () => {
        throw new Error('hook problem');
      });
  });
  const status = async (path: string) => (await fetch(url + path)).status;
  assert.equal((await fetch(url)).headers.get('x-hook'), '1');
  assert.equal(await status('/async'), 200);
  assert.equal(await status('/fail'), 418);
  assert.equal(await status('/missing'), 404);
  assert.equal(await status('/?block=1'), 403);
  assert.equal(await status('/?explode=1'), 400);
  assert.deepEqual(seen, [
    ['/', 200, true],
    ['/async', 200, true],
    ['/fail', 418, true],
    ['/missing', 404, true],
    ['/', 403, true],
    ['/', 400, true],
  ]);
  assert.match(logged(), /hook problem/);
});

test('onClose hooks run once, last first, after the last request', async (t) => {
  captureErrors(t);
  const order: string[] = [];
  const started = deferred();
  const app = createApp({ handleSignals: false });
  app
    .get('/slow', async () => {
      started.resolve();
      await sleep(30);
      order.push('request');
      return 'x';
    })
    .onClose(() => void order.push('first'))
    .onClose(async () => {
      await sleep(1);
      order.push('second');
    });
  const { port } = await app.listen(0, '127.0.0.1');
  const response = fetch(`http://127.0.0.1:${port}/slow`);
  await started.promise;
  await Promise.all([app.close(), app.close()]);
  assert.equal(await (await response).text(), 'x');
  assert.deepEqual(order, ['request', 'second', 'first']);

  const failing = createApp({ handleSignals: false });
  let ran = false;
  failing.onClose(() => void (ran = true)).onClose(() => {
    throw new Error('cannot close');
  });
  await assert.rejects(failing.close(), /cannot close/);
  assert.ok(ran);
});

test('configuration is locked once the app listens', async (t) => {
  const { app } = await start(t, () => undefined);
  for (const change of [
    () => app.use(() => undefined),
    () => app.register(() => undefined),
    () => app.notFound(() => 'x'),
    () => app.onRequest(() => undefined),
    () => app.onResponse(() => undefined),
    () => app.decorateRequest('x', 1),
    () => app.setBodyParser('a/b', () => 1),
    () => app.setSerializer(() => ''),
    () => app.ws('/x', {}),
  ]) {
    assert.throws(change, /after listen/, String(change));
  }
});

test('invalid options are rejected', () => {
  for (const options of [
    { bodyLimit: -1 },
    { ioThreads: 0 },
    { keepAliveTimeoutMs: 1.5 },
    { maxConnections: NaN },
    { trailingSlash: 'maybe' },
    { protoPoisoning: 'remove' },
    { secrets: ['short'] },
    { secrets: 'not an array but long enough' },
  ]) {
    assert.throws(() => createApp(options as never), JSON.stringify(options));
  }
});

test('custom serializer', async (t) => {
  captureErrors(t);
  const { url } = await start(t, (app) => {
    app.setSerializer((value) => (value === 'bad' ? (undefined as never) : `<${JSON.stringify(value)}>`));
    app.get('/', () => ({ a: 1 })).get('/bad', (_req, res) => res.json('bad'));
  });
  assert.equal(await (await fetch(url)).text(), '<{"a":1}>');
  assert.equal((await fetch(`${url}/bad`)).status, 500);
});
