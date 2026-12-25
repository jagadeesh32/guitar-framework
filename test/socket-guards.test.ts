// The guard logic of app.ws() against a scripted native layer, to control the order of events.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp, HttpError, type AppOptions, type GuitarApp } from '../lib/index.js';
import { Bridge, type BridgeHandlers, type RawRequest } from '../lib/native.js';
import { captureErrors } from './helpers.js';

async function startScripted(t: TestContext, configure: (app: GuitarApp) => void, options: AppOptions = {}) {
  const ids: number[] = [];
  const closed: [number, number | undefined, string | undefined][] = [];
  const sent: [number, string | Buffer][] = [];
  let handlers!: BridgeHandlers;
  t.mock.method(Bridge.prototype, 'addWebSocket', (_path: string, id: number) => void ids.push(id));
  t.mock.method(Bridge.prototype, 'listen', async (_port: number, _host: string, h: BridgeHandlers) => {
    handlers = h;
    return 1;
  });
  t.mock.method(Bridge.prototype, 'socketClose', (id: number, code?: number, reason?: string) => void closed.push([id, code, reason]));
  t.mock.method(Bridge.prototype, 'socketSend', (id: number, data: string | Buffer) => Boolean(sent.push([id, data])));
  const app = createApp({ handleSignals: false, ...options });
  configure(app);
  await app.listen(0);
  t.after(() => app.close(0));
  const open = (socketId: number, path: string) => {
    const raw: RawRequest = {
      id: 0,
      handlerId: ids[0]!,
      method: 'GET',
      path,
      ip: '127.0.0.1',
      secure: false,
      paramsJson: undefined,
      queryJson: undefined,
      headersJson: '{}',
      body: undefined,
    };
    handlers.onSocketOpen(socketId, raw);
  };
  return { handlers, open, closed, sent };
}

test('guards run before open, and refuse the socket', async (t) => {
  const logged = captureErrors(t);
  const events: string[] = [];
  const { handlers, open, closed } = await startScripted(t, (app) => {
    app.use('/chat', (req, res, next) => {
      if (req.path.endsWith('respond')) return res.status(403).send('no');
      if (req.path.endsWith('throw')) throw new HttpError(401);
      if (req.path.endsWith('crash')) throw new Error('guard crashed');
      if (req.path.endsWith('stream')) return void res.write('x');
      if (req.path.endsWith('both')) {
        res.status(403).send('no');
        return next();
      }
      req.state.user = 'ada';
      return next();
    });
    app.ws('/:any/:room', {
      upgrade: [(req, _res, next) => (req.path.endsWith('own') ? next(new HttpError(403)) : next())],
      open: (socket, req) => void events.push(`open ${req.state.user} ${socket.id}`),
      message: (socket, data) => void events.push(`message ${String(data)} ${socket.id}`),
      close: (socket, code) => void events.push(`close ${code} ${socket.id}`),
    });
  });
  const refusals: [string, number][] = [
    ['respond', 1008],
    ['throw', 1008],
    ['crash', 1011],
    ['stream', 1008],
    ['both', 1008],
    ['own', 1008],
  ];
  refusals.forEach(([name], i) => {
    open(i, i % 2 ? `/chat/${name}` : `/%63HAT/${name}`);
    handlers.onSocketMessage(i, 'early');
    handlers.onSocketClose(i, 1008, '');
  });
  assert.deepEqual(closed.map(([id, code]) => [id, code]), refusals.map(([, code], i) => [i, code]));
  assert.deepEqual(events, []);
  assert.match(logged(), /guard crashed/);

  open(50, '/chat/fine');
  handlers.onSocketMessage(50, 'hello');
  handlers.onSocketClose(50, 1000, '');
  handlers.onSocketMessage(50, 'late');
  assert.deepEqual(events, ['open ada 50', 'message hello 50', 'close 1000 50']);
});

test('messages wait for asynchronous guards, within limits', async (t) => {
  const events: string[] = [];
  const { handlers, open, closed } = await startScripted(
    t,
    (app) => {
      app.use(async (req, _res, next) => {
        if (req.path === '/hang') return;
        await sleep(5);
        await next();
      });
      app.ws(
        '/:x',
        {
          open: (socket) => void events.push(`open ${socket.id}`),
          message: (socket, data) => void events.push(`${String(data)} ${socket.id}`),
          close: () => void events.push('close'),
        },
        { maxPayload: 10 },
      );
    },
    { handlerTimeoutMs: 250 },
  );
  open(1, '/a');
  handlers.onSocketMessage(1, 'one');
  handlers.onSocketMessage(1, 'two');
  open(2, '/a');
  handlers.onSocketMessage(2, 'x'.repeat(11));
  open(3, '/a');
  handlers.onSocketClose(3, 1006, '');
  open(4, '/hang');
  assert.deepEqual(events, []);
  await sleep(500);
  assert.deepEqual(events, ['open 1', 'one 1', 'two 1']);
  assert.deepEqual(closed.map(([id, code]) => [id, code]), [[2, 1009], [4, 1008]]);
});

test('handler failures close the socket and are logged', async (t) => {
  const logged = captureErrors(t);
  const { handlers, open, closed, sent } = await startScripted(t, (app) => {
    app.ws('/:x', {
      open: async (socket) => {
        if (socket.req.path === '/reject') throw new Error('open rejected');
        assert.throws(() => socket.close(1005), RangeError);
        assert.throws(() => socket.close(NaN), RangeError);
        assert.throws(() => socket.close(1000, 'x'.repeat(124)), RangeError);
        assert.throws(() => socket.send({} as never), TypeError);
        socket.json({ a: 1 });
      },
      message: (socket) => {
        socket.close(4000, 'done');
        assert.equal(socket.isOpen, false);
        assert.equal(socket.send('x'), false);
      },
    });
  });
  open(1, '/reject');
  open(2, '/fine');
  await sleep(1);
  handlers.onSocketMessage(2, 'bye');
  assert.deepEqual(closed, [[1, 1011, 'Internal error'], [2, 4000, 'done']]);
  assert.deepEqual(sent, [[2, '{"a":1}']]);
  assert.match(logged(), /open rejected/);
});

test('messages wait for an async open, and are dropped when it fails', async (t) => {
  captureErrors(t);
  const events: string[] = [];
  const { handlers, open, closed } = await startScripted(t, (app) => {
    app.ws(
      '/:x',
      {
        open: async (socket) => {
          await sleep(5);
          if (socket.req.path === '/fail') throw new Error('no session');
          if (socket.req.path === '/refuse') socket.close(1008);
          events.push(`ready ${socket.id}`);
        },
        message: (socket, data) => void events.push(`${String(data)} ${socket.id}`),
      },
      { maxPayload: 10 },
    );
  });
  ['/ok', '/fail', '/refuse', '/flood'].forEach((path, i) => {
    open(i, path);
    handlers.onSocketMessage(i, 'early');
  });
  handlers.onSocketMessage(3, 'x'.repeat(10));
  await sleep(20);
  handlers.onSocketMessage(0, 'late');
  handlers.onSocketMessage(1, 'late');
  assert.deepEqual(events, ['ready 0', 'early 0', 'ready 2', 'ready 3', 'late 0']);
  assert.deepEqual(closed.map(([id, code]) => [id, code]).sort(), [[1, 1011], [2, 1008], [3, 1009]]);
});
