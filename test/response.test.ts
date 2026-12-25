import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpError, type GuitarResponse } from '../lib/index.js';
import { captureErrors, deferred, start } from './helpers.js';

const GENERIC = { error: 'Internal Server Error' };

test('sends each kind of body with a fitting content type', async (t) => {
  const { url } = await start(t, (app) => {
    app
      .get('/json', (_req, res) => res.status(201).header('X-Powered-By', 'Rust').json({ ok: true }))
      .get('/text', (_req, res) => res.send('héllo'))
      .get('/object', (_req, res) => res.send({ a: 1 }))
      .get('/buffer', (_req, res) => res.send(Buffer.from([0, 200])))
      .get('/view', (_req, res) => res.send(new Uint8Array([9, 1, 2, 9]).subarray(1, 3)))
      .get('/html', (_req, res) => res.type('html').send('<p>hi</p>'))
      .get('/custom', (_req, res) => res.type('application/problem+json').json({ title: 'x' }))
      .get('/end', (_req, res) => res.status(202).end())
      .get('/no-content', (_req, res) => res.status(204).json({ dropped: true }));
  });
  const get = (path: string) => fetch(url + path);

  const json = await get('/json');
  assert.equal(json.status, 201);
  assert.equal(json.headers.get('x-powered-by'), 'Rust');
  assert.match(json.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await json.json(), { ok: true });

  const text = await get('/text');
  assert.match(text.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(await text.text(), 'héllo');

  assert.deepEqual(await (await get('/object')).json(), { a: 1 });
  assert.deepEqual([...new Uint8Array(await (await get('/buffer')).arrayBuffer())], [0, 200]);
  assert.deepEqual([...new Uint8Array(await (await get('/view')).arrayBuffer())], [1, 2]);
  assert.match((await get('/html')).headers.get('content-type') ?? '', /^text\/html/);
  assert.equal((await get('/custom')).headers.get('content-type'), 'application/problem+json');

  const end = await get('/end');
  assert.equal(end.status, 202);
  assert.equal(await end.text(), '');
  const noContent = await get('/no-content');
  assert.equal(noContent.status, 204);
  assert.equal(noContent.headers.get('content-type'), null);
  assert.equal(await noContent.text(), '');
});

test('headers are replaced, except Set-Cookie which repeats', async (t) => {
  const { url } = await start(t, (app) => {
    app.get('/', (_req, res) => {
      res
        .set('X-One', 'first')
        .set('x-one', 2)
        .header('Set-Cookie', 'a=1')
        .header('set-cookie', ['b=2', 'c=3'])
        .end();
    });
  });
  const res = await fetch(url);
  assert.equal(res.headers.get('x-one'), '2');
  assert.deepEqual(res.headers.getSetCookie(), ['a=1', 'b=2', 'c=3']);
});

test('redirects and escapes the location', async (t) => {
  const { url } = await start(t, (app) => {
    app
      .get('/a', (_req, res) => res.redirect('/b?x=%20'))
      .get('/b', (_req, res) => res.redirect('/é\r\nX-Injected: 1', 308));
  });
  const a = await fetch(`${url}/a`, { redirect: 'manual' });
  assert.equal(a.status, 302);
  assert.equal(a.headers.get('location'), '/b?x=%20');
  const b = await fetch(`${url}/b`, { redirect: 'manual' });
  assert.equal(b.status, 308);
  assert.equal(b.headers.get('location'), '/%C3%A9%0D%0AX-Injected:%201');
  assert.equal(b.headers.get('x-injected'), null);
});

test('returned values are sent', async (t) => {
  const { url } = await start(t, (app) => {
    app
      .get('/sync', () => 'sync')
      .get('/async', async () => ({ async: true }))
      .get('/zero', () => 0)
      .get('/both', (_req, res) => {
        res.send('sent');
        return 'ignored';
      });
  });
  const text = async (path: string) => (await fetch(url + path)).text();
  assert.equal(await text('/sync'), 'sync');
  assert.equal(await text('/async'), '{"async":true}');
  assert.equal(await text('/zero'), '0');
  assert.equal(await text('/both'), 'sent');
});

test('a sync handler may reply later', async (t) => {
  const { url } = await start(t, (app) => {
    app.get('/later', (_req, res) => {
      setTimeout(() => res.send('later'), 10);
    });
  });
  assert.equal(await (await fetch(`${url}/later`)).text(), 'later');
});

test('failures give a generic 500 and are logged, not leaked', async (t) => {
  const logged = captureErrors(t);
  const { url } = await start(t, (app) => {
    app
      .get('/throw', () => {
        throw new Error('secret-sync');
      })
      .get('/reject', async () => {
        throw new Error('secret-async');
      })
      .get('/late', async (_req, res) => {
        res.type('html').status(201);
        await sleep(1);
        throw new Error('secret-late');
      })
      .get('/null', () => {
        throw null;
      })
      .get('/status', () => {
        throw Object.assign(new Error('secret-503'), { status: 503 });
      })
      .get('/circular', (_req, res) => {
        const value: Record<string, unknown> = {};
        value.self = value;
        res.json(value);
      })
      .get('/silent', async () => undefined);
  });
  for (const path of ['/throw', '/reject', '/late', '/null', '/status', '/circular', '/silent']) {
    const res = await fetch(url + path);
    assert.equal(res.status, 500, path);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    assert.deepEqual(await res.json(), GENERIC, path);
  }
  for (const secret of ['secret-sync', 'secret-async', 'secret-late', 'secret-503', 'without sending']) {
    assert.ok(logged().includes(secret), `${secret} was not logged`);
  }
});

test('4xx errors expose their message', async (t) => {
  const { url } = await start(t, (app) => {
    app
      .get('/teapot', () => {
        throw new HttpError(418, 'short and stout');
      })
      .get('/plain', async () => {
        throw Object.assign(new Error('not yours'), { status: 403, expose: true });
      })
      .get('/default', () => {
        throw new HttpError(409);
      });
  });
  const get = async (path: string) => {
    const res = await fetch(url + path);
    return [res.status, await res.json()];
  };
  assert.deepEqual(await get('/teapot'), [418, { error: 'short and stout' }]);
  assert.deepEqual(await get('/plain'), [403, { error: 'not yours' }]);
  assert.deepEqual(await get('/default'), [409, { error: 'Conflict' }]);
});

test('onError answers, and its own failures fall back to the default', async (t) => {
  captureErrors(t);
  const { url } = await start(t, (app) => {
    app
      .get('/:mode', (req) => {
        throw new HttpError(req.params.mode === 'client' ? 422 : 500, 'original');
      })
      .onError(async (err, req, res) => {
        const mode = req.path.slice(1);
        if (mode === 'throws') throw new Error('secret in onError');
        if (mode === 'bad-header') return res.header('bad name', 'x').json({});
        if (mode === 'ignores') return;
        await sleep(1);
        res.json({ handled: (err as Error).message });
      });
  });
  const get = async (path: string) => {
    const res = await fetch(url + path);
    return [res.status, await res.json()];
  };
  assert.deepEqual(await get('/client'), [422, { handled: 'original' }]);
  assert.deepEqual(await get('/server'), [500, { handled: 'original' }]);
  assert.deepEqual(await get('/throws'), [500, GENERIC]);
  assert.deepEqual(await get('/bad-header'), [500, GENERIC]);
  assert.deepEqual(await get('/ignores'), [500, GENERIC]);
});

test('a synchronous onError that throws still produces a response', async (t) => {
  captureErrors(t);
  const { url } = await start(t, (app) => {
    app.get('/', () => {
      throw new Error('first');
    });
    app.onError(() => {
      throw new Error('second');
    });
  });
  const res = await fetch(url);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), GENERIC);
});

test('a second send throws and the first response wins', async (t) => {
  const logged = captureErrors(t);
  let error: unknown;
  const sent: boolean[] = [];
  const { url } = await start(t, (app) => {
    app
      .get('/caught', (_req, res) => {
        sent.push(res.headersSent);
        res.send('first');
        sent.push(res.headersSent);
        try {
          res.json('second');
        } catch (err) {
          error = err;
        }
      })
      .get('/uncaught', async (_req, res) => {
        res.send('first');
        res.send('second');
      });
  });
  assert.equal(await (await fetch(`${url}/caught`)).text(), 'first');
  assert.match(String(error), /already sent/);
  assert.deepEqual(sent, [false, true]);
  const uncaught = await fetch(`${url}/uncaught`);
  assert.equal(uncaught.status, 200);
  assert.equal(await uncaught.text(), 'first');
  assert.match(logged(), /already sent/);
});

test('invalid headers and statuses give 500, never injection', async (t) => {
  captureErrors(t);
  const { url } = await start(t, (app) => {
    app
      .get('/name', (_req, res) => res.header('bad name', 'x').send('no'))
      .get('/value', (_req, res) => res.header('x-a', 'a\r\nx-injected: 1').send('no'))
      .get('/deferred', (_req, res) => {
        setTimeout(() => res.header('bad name', 'x').send('no'), 1);
      })
      .get('/undefined', (_req, res) => res.header('x-a', undefined as never).send('no'))
      .get('/status-low', (_req, res) => res.status(42).send('no'))
      .get('/status-nan', (_req, res) => res.status(NaN).send('no'))
      .get('/status-wraps', (_req, res) => res.status(65_536 + 200).send('no'));
  });
  for (const path of ['/name', '/value', '/deferred', '/undefined', '/status-low', '/status-nan', '/status-wraps']) {
    const res = await fetch(url + path);
    assert.equal(res.status, 500, path);
    assert.equal(res.headers.get('x-injected'), null);
    assert.deepEqual(await res.json(), GENERIC, path);
  }
});

test('a handler that never answers gets 504, and a late reply is harmless', async (t) => {
  const pending = deferred<GuitarResponse>();
  const { url } = await start(
    t,
    (app) => {
      app.get('/hang', (_req, res) => pending.resolve(res));
      app.get('/ok', () => 'ok');
    },
    // Long enough for /ok to answer in time on a busy machine.
    { handlerTimeoutMs: 1000 },
  );
  const res = await fetch(`${url}/hang`);
  assert.equal(res.status, 504);
  assert.deepEqual(await res.json(), { error: 'Gateway Timeout' });
  (await pending.promise).send('too late');
  assert.equal(await (await fetch(`${url}/ok`)).text(), 'ok');
});
