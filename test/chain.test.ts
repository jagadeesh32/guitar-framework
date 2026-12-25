import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp, createRouter, HttpError, type Middleware } from '../lib/index.js';
import { captureErrors, start } from './helpers.js';

test('middleware runs in order around the handler', async (t) => {
  const log: string[] = [];
  const around = (name: string): Middleware => async (_req, _res, next) => {
    log.push(`${name} in`);
    await next();
    log.push(`${name} out`);
  };
  const { url } = await start(t, (app) => {
    app
      .get('/before', () => 'before')
      .use(around('a'), around('b'))
      .use((_req, _res, next) => void next())
      .get('/async', around('route'), async () => {
        await sleep(2);
        log.push('handler');
        return 'done';
      })
      .get('/sync', () => {
        log.push('handler');
        return 'sync';
      });
  });
  assert.equal(await (await fetch(`${url}/before`)).text(), 'before');
  assert.deepEqual(log, []);
  assert.equal(await (await fetch(`${url}/async`)).text(), 'done');
  assert.deepEqual(log.splice(0), ['a in', 'b in', 'route in', 'handler', 'route out', 'b out', 'a out']);
  assert.equal(await (await fetch(`${url}/sync`)).text(), 'sync');
  assert.deepEqual(log.splice(0), ['a in', 'b in', 'handler', 'b out', 'a out']);
});

test('synchronous chains finish before next() returns', async (t) => {
  let sentInside = false;
  const { url } = await start(t, (app) => {
    app.use((_req, res, next) => {
      const promise = next();
      sentInside = res.headersSent;
      assert.ok(promise instanceof Promise);
      return promise;
    });
    app.get('/', () => 'x');
  });
  await fetch(url);
  assert.equal(sentInside, true);
});

test('middleware can answer, pass data and call next later', async (t) => {
  let reached = 0;
  const { url } = await start(t, (app) => {
    app.use((req, res, next) => {
      if (req.query.stop) return res.status(403).send('stopped');
      req.state.user = 'ada';
      res.header('x-from', 'middleware');
      setTimeout(next, 1);
      return 'ignored';
    });
    app.get('/', (req) => {
      reached++;
      return req.state.user;
    });
  });
  const res = await fetch(url);
  assert.equal(await res.text(), 'ada');
  assert.equal(res.headers.get('x-from'), 'middleware');
  const stopped = await fetch(`${url}/?stop=1`);
  assert.deepEqual([stopped.status, await stopped.text()], [403, 'stopped']);
  assert.equal(reached, 1);
});

test('errors at every level reach onError exactly once', async (t) => {
  const logged = captureErrors(t);
  const seen: string[] = [];
  const failing: Record<string, Middleware> = {
    'throws': () => {
      throw new Error('throws');
    },
    'rejects': async () => {
      await sleep(1);
      throw new Error('rejects');
    },
    'next': (_req, _res, next) => next(new Error('next')),
    'next-later': (_req, _res, next) => void setTimeout(() => next(new Error('next-later')), 1),
    'next-falsy': (_req, _res, next) => next(0),
  };
  const { url } = await start(t, (app) => {
    app.onError(async (err, _req, res) => {
      seen.push(err instanceof Error ? err.message : String(err));
      await sleep(1);
      res.json({ handled: true });
    });
    // Forgets to await or return: a failure below must not become an unhandled rejection.
    app.use((_req, _res, next) => {
      next();
    });
    app.use(async (_req, _res, next) => {
      await next();
    });
    for (const [name, run] of Object.entries(failing)) {
      app.get(`/middleware/${name}`, run, () => 'unreachable');
      app.get(`/handler/${name}`, run);
    }
  });
  for (const place of ['middleware', 'handler']) {
    for (const name of Object.keys(failing)) {
      const res = await fetch(`${url}/${place}/${name}`);
      assert.equal(res.status, 500, `${place} ${name}`);
      assert.deepEqual(await res.json(), { handled: true });
      assert.deepEqual(seen.splice(0), [name === 'next-falsy' ? '0' : name], `${place} ${name}`);
    }
  }
  assert.equal(logged(), '');
});

test('calling next() twice is an error and runs the handler once', async (t) => {
  const logged = captureErrors(t);
  let calls = 0;
  const { url } = await start(t, (app) => {
    const twice: Middleware = (_req, _res, next) => {
      next();
      next();
    };
    app.get('/sync', twice, () => ++calls);
    app.get('/slow', twice, async () => {
      calls++;
      await sleep(5);
      return 'too late';
    });
  });
  assert.equal(await (await fetch(`${url}/sync`)).text(), '1');
  assert.match(logged(), /more than once/);
  const slow = await fetch(`${url}/slow`);
  assert.equal(slow.status, 500);
  assert.deepEqual(await slow.json(), { error: 'Internal Server Error' });
  assert.equal(calls, 2);
});

test('a guard that answers and still calls next() does not let the request through', async (t) => {
  const logged = captureErrors(t);
  let calls = 0;
  const { url } = await start(t, (app) => {
    app.get(
      '/forgot-return',
      (_req, res, next) => {
        res.status(401).send('no');
        next();
      },
      () => ++calls,
    );
    app.get(
      '/failed-first',
      (_req, _res, next) => {
        setTimeout(next, 1);
        throw new HttpError(401, 'no');
      },
      () => ++calls,
    );
  });
  assert.equal((await fetch(`${url}/forgot-return`)).status, 401);
  assert.equal((await fetch(`${url}/failed-first`)).status, 401);
  await sleep(10);
  assert.equal(calls, 0);
  assert.match(logged(), /after the response was sent/);
});

test('errors after the response are logged, not sent', async (t) => {
  const logged = captureErrors(t);
  let onErrorCalls = 0;
  const { url } = await start(t, (app) => {
    app.onError(() => void onErrorCalls++);
    app.use(async (_req, _res, next) => {
      await next();
      throw new Error('after the fact');
    });
    app.get('/', () => 'fine');
  });
  const res = await fetch(url);
  assert.deepEqual([res.status, await res.text()], [200, 'fine']);
  assert.match(logged(), /after the fact/);
  assert.equal(onErrorCalls, 0);
});

test('middleware that does nothing ends in the handler timeout', async (t) => {
  const { url } = await start(t, (app) => app.use(() => undefined).get('/', () => 'x'), { handlerTimeoutMs: 50 });
  assert.equal((await fetch(url)).status, 504);
});

test('handlers may use a third parameter as in Express', async (t) => {
  captureErrors(t);
  const { url } = await start(t, (app) => {
    app
      .get('/error', (_req, _res, next) => next(new HttpError(409, 'taken')))
      .get('/pass', (_req, _res, next) => next())
      .get('/pass-async', async (_req, _res, next) => {
        await sleep(1);
        void next();
      })
      .notFound(async (_req, res) => {
        await sleep(1);
        res.send('nothing here');
      });
  });
  const error = await fetch(`${url}/error`);
  assert.deepEqual([error.status, await error.json()], [409, { error: 'taken' }]);
  for (const path of ['/pass', '/pass-async']) {
    const res = await fetch(url + path);
    assert.deepEqual([res.status, await res.text()], [404, 'nothing here'], path);
  }
});

test('unmatched requests pass through middleware', async (t) => {
  const seen: string[] = [];
  const { url } = await start(t, (app) => {
    app.get('/known', () => 'known');
    app.use((req, _res, next) => {
      seen.push(req.path);
      return next();
    });
    app.use('/admin', () => {
      throw new HttpError(401);
    });
  });
  const missing = await fetch(`${url}/nope`);
  assert.deepEqual([missing.status, await missing.json()], [404, { error: 'Not Found' }]);
  assert.equal((await fetch(`${url}/admin/nope`)).status, 401);
  assert.equal((await fetch(`${url}/nope`, { method: 'HEAD' })).status, 404);
  assert.deepEqual(seen, ['/nope', '/admin/nope', '/nope']);
});

test('routers nest, and their middleware stays below the mount path', async (t) => {
  const { url } = await start(t, (app) => {
    const mark = (name: string): Middleware => (req, _res, next) => {
      (req.state.marks ??= []).push(name);
      return next();
    };
    const inner = createRouter();
    inner.use(mark('inner')).get('/', (req) => ['inner root', req.state.marks]);
    inner.get('/:id', (req) => [req.params, req.state.marks]);
    const api = createRouter();
    api.use(mark('api')).get('/ping', (req) => ['ping', req.state.marks ?? []]);
    api.use('/orgs/:org/items', inner);
    app.use('/api', mark('mount'), api);
    app.get('/apiary', (req) => req.state.marks ?? []);
    app.get('/api/late', (req) => req.state.marks);
    // Routes added after mounting still count.
    api.get('/added', (req) => req.state.marks);
    app.route('/multi').get(() => 'got').post(mark('own'), (req) => req.state.marks);
  });
  const get = async (path: string, init?: RequestInit) => {
    const res = await fetch(url + path, init);
    const text = await res.text();
    return text.startsWith('[') || text.startsWith('{') ? JSON.parse(text) : text;
  };
  assert.deepEqual(await get('/api/ping'), ['ping', ['mount', 'api']]);
  assert.deepEqual(await get('/api/orgs/acme/items'), ['inner root', ['mount', 'api', 'inner']]);
  assert.deepEqual(await get('/api/orgs/acme/items/5'), [{ org: 'acme', id: '5' }, ['mount', 'api', 'inner']]);
  assert.deepEqual(await get('/api/added'), ['mount', 'api']);
  assert.deepEqual(await get('/apiary'), []);
  // As in Express, a router's middleware also sees what was registered later below its path.
  assert.deepEqual(await get('/api/late'), ['mount', 'api']);
  assert.equal(await get('/multi'), 'got');
  assert.deepEqual(await get('/multi', { method: 'POST' }), ['own']);
});

test('head, options and all', async (t) => {
  const { url } = await start(t, (app) => {
    app
      .get('/h', () => 'get')
      .head('/h', (_req, res) => res.header('x-head', 'own').end())
      .options('/h', (_req, res) => res.header('allow', 'GET').status(204).end())
      .all('/all', (req, res) => res.header('x-method', req.method).end());
  });
  assert.equal((await fetch(`${url}/h`, { method: 'HEAD' })).headers.get('x-head'), 'own');
  assert.equal((await fetch(`${url}/h`, { method: 'OPTIONS' })).headers.get('allow'), 'GET');
  for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const res = await fetch(`${url}/all`, { method });
    assert.deepEqual([res.status, res.headers.get('x-method')], [200, method]);
  }
});

test('rejects misuse when it is registered', async () => {
  const app = createApp({ handleSignals: false });
  assert.throws(() => app.use('/x'), TypeError);
  assert.throws(() => app.use('/x/*', () => undefined), TypeError);
  assert.throws(() => app.use(undefined as never), TypeError);
  assert.throws(() => app.use(((_err: unknown, _req: unknown, _res: unknown, _next: unknown) => undefined) as never), /onError/);
  assert.throws(() => app.use(createApp({ handleSignals: false })), /cannot be mounted/);
  assert.throws(() => app.get('/x', 'no' as never, () => 'x'), TypeError);

  const router = createRouter();
  router.use('/again', router);
  app.use(router);
  await assert.rejects(app.listen(0, '127.0.0.1'), /inside itself/);

  const conflicting = createApp({ handleSignals: false });
  conflicting.get('/a', () => 1).use(createRouter().get('/a', () => 2));
  await assert.rejects(conflicting.listen(0, '127.0.0.1'), /GET \/a/);
});
