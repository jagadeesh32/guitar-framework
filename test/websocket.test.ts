import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { bearerAuth, createRouter, type GuitarSocket } from '../lib/index.js';
import { deferred, eventually, start } from './helpers.js';

async function connect(url: string): Promise<WebSocket> {
  const socket = new WebSocket(url.replace('http', 'ws'));
  socket.binaryType = 'arraybuffer';
  await once(socket, 'open');
  return socket;
}

const nextMessage = async (socket: WebSocket) => ((await once(socket, 'message'))[0] as MessageEvent).data;
const nextClose = async (socket: WebSocket) => (await once(socket, 'close'))[0] as CloseEvent;

/** Handshake by hand, for headers a browser would not let a page choose. Returns the status and the bytes after it. */
async function handshake(port: number, target: string, headers: Record<string, string> = {}) {
  const socket = net.connect(port, '127.0.0.1');
  const lines = [
    `GET ${target} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ];
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  let data = Buffer.alloc(0);
  socket.on('data', (chunk) => (data = Buffer.concat([data, chunk])));
  socket.on('error', () => undefined);
  await eventually(() => data.includes('\r\n\r\n'), 'handshake response');
  const status = Number(data.toString('latin1').split(' ')[1]);
  /** Close code of the first frame, when it is a close frame. */
  const closeCode = async () => {
    const start = data.indexOf('\r\n\r\n') + 4;
    await eventually(() => data.length >= start + 4, 'close frame');
    return data[start] === 0x88 ? data.readUInt16BE(start + 2) : undefined;
  };
  return { status, closeCode, socket };
}

test('exchanges text and binary messages', async (t) => {
  const closed = deferred<[number, string]>();
  const { url } = await start(t, (app) => {
    app.ws('/rooms/:room', {
      open: (socket, req) => void socket.json({ room: req.params.room, q: req.query.q }),
      message: (socket, data) => void socket.send(typeof data === 'string' ? data.toUpperCase() : data),
      close: (_socket, code, reason) => closed.resolve([code, reason]),
    });
    app.get('/rooms/:room', () => 'plain http');
  });
  const socket = new WebSocket(`${url.replace('http', 'ws')}/rooms/a%20b?q=1`);
  socket.binaryType = 'arraybuffer';
  assert.deepEqual(JSON.parse(await nextMessage(socket)), { room: 'a b', q: '1' });
  socket.send('héllo');
  assert.equal(await nextMessage(socket), 'HÉLLO');
  socket.send(new Uint8Array([1, 2, 255]));
  assert.deepEqual([...new Uint8Array(await nextMessage(socket))], [1, 2, 255]);
  socket.close(4001, 'bye');
  assert.deepEqual(await closed.promise, [4001, 'bye']);
  assert.equal(await (await fetch(`${url}/rooms/x`)).text(), 'plain http');
});

test('middleware covering the path guards the upgrade', async (t) => {
  let opened = 0;
  const { port } = await start(t, (app) => {
    const router = createRouter();
    router.use(bearerAuth({ token: 'let-me-in' })).ws('/feed', { open: () => void opened++ });
    app.use('/private', router);
    app.use('/admin', (_req, res) => res.status(403).end());
    app.ws('/:section/feed', { open: () => void opened++ });
  });
  for (const target of ['/private/feed', '/%70rivate/feed', '/PRIVATE/feed', '/admin/feed', '/%61dmin/feed', '/admin%2Fx/feed']) {
    const { status, closeCode, socket } = await handshake(port, target);
    if (status === 101) assert.equal(await closeCode(), 1008, target);
    else assert.ok(status >= 400, target);
    socket.destroy();
  }
  assert.equal(opened, 0);
  const allowed = await handshake(port, '/private/feed', { authorization: 'Bearer let-me-in' });
  assert.equal(allowed.status, 101);
  await eventually(() => opened === 1, 'open');
  allowed.socket.destroy();
});

test('other sites cannot open sockets unless listed', async (t) => {
  const { port } = await start(t, (app) => {
    app
      .ws('/same', {})
      .ws('/listed', {}, { origins: ['https://app.example'] })
      .ws('/any', {}, { origins: ['*'] });
  });
  const cases: [string, string | undefined, boolean][] = [
    ['/same', undefined, true],
    ['/same', `http://127.0.0.1:${port}`, true],
    ['/same', 'https://evil.example', false],
    ['/same', 'null', false],
    ['/same', `http://127.0.0.1:${port}.evil.example`, false],
    ['/listed', 'https://app.example', true],
    ['/listed', 'https://evil.example', false],
    ['/listed', 'https://app.example.evil.example', false],
    ['/any', 'https://evil.example', true],
  ];
  for (const [target, origin, allowed] of cases) {
    const { status, socket } = await handshake(port, target, origin === undefined ? {} : { origin });
    assert.equal(status === 101, allowed, `${target} from ${origin}: ${status}`);
    socket.destroy();
  }
});

test('limits the message size', async (t) => {
  let received = 0;
  const { url } = await start(t, (app) => {
    app.ws('/', { message: (_socket, data) => void (received = data.length) }, { maxPayload: 100 });
  });
  const socket = await connect(url);
  socket.send('x'.repeat(100));
  await eventually(() => received === 100, 'message within the limit');
  socket.send('x'.repeat(101));
  assert.equal((await nextClose(socket)).code, 1009);
  assert.equal(received, 100);
});

test('closing the app closes sockets with 1001', async (t) => {
  const { app, url } = await start(t, (a) => a.ws('/', {}));
  const socket = await connect(url);
  const closed = nextClose(socket);
  const started = Date.now();
  await app.close(5_000);
  assert.equal((await closed).code, 1001);
  assert.ok(Date.now() - started < 4_000);
});

test('broadcasts to many sockets', async (t) => {
  const members = new Set<GuitarSocket>();
  const { url } = await start(t, (app) => {
    app.ws('/', {
      open: (socket) => void members.add(socket),
      message: (_socket, data) => {
        for (const member of members) member.send(data as string);
      },
      close: (socket) => void members.delete(socket),
    });
  });
  const sockets = await Promise.all(Array.from({ length: 20 }, () => connect(url)));
  await eventually(() => members.size === 20, 'all members');
  const received = Promise.all(sockets.map(nextMessage));
  sockets[0]!.send('news');
  assert.deepEqual(await received, Array(20).fill('news'));
  for (const socket of sockets) socket.close();
  await eventually(() => members.size === 0, 'all members leaving');
});
