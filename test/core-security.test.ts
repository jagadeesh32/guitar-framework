import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http2 from 'node:http2';
import net from 'node:net';
import { test, type TestContext } from 'node:test';
import { NativeServer } from '../index.js';
import { Bridge, type BridgeHandlers, type BridgeOptions } from '../lib/native.js';
import { deferred, eventually } from './helpers.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Keeps this thread, and so every handler, from running. */
function block(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function listen(t: TestContext, options: BridgeOptions, setup: (bridge: Bridge) => void, handlers: Partial<BridgeHandlers>) {
  const bridge = new Bridge(options);
  setup(bridge);
  t.after(() => bridge.close(0));
  const port = await bridge.listen(0, '127.0.0.1', {
    onRequest: (raw) => void bridge.respond(raw.id, 200, [], raw.path),
    onSocketOpen: () => undefined,
    onSocketMessage: () => undefined,
    onSocketClose: () => undefined,
    ...handlers,
  });
  return { bridge, port };
}

/** Sends bytes and returns everything received until the server closes or the time is up. */
async function exchange(port: number, data: string, ms = 1_000): Promise<string> {
  const socket = net.connect(port, '127.0.0.1');
  let received = '';
  socket.on('data', (chunk) => (received += chunk.toString('latin1')));
  socket.on('error', () => undefined);
  socket.write(data, 'latin1');
  // Not `once`, which rejects when the server resets the connection.
  await Promise.race([new Promise((resolve) => socket.on('close', resolve)), sleep(ms)]);
  socket.destroy();
  return received;
}

const statuses = (text: string) => [...text.matchAll(/HTTP\/1\.1 (\d+)/g)].map((match) => Number(match[1]));

/** Runs code in another process, since this one is going to be blocked. */
function client(t: TestContext, port: number, code: string) {
  const child = spawn(process.execPath, ['-e', `const net = require('net'), http2 = require('http2'), port = ${port};${code}`], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  return { exited: once(child, 'exit'), output: () => output };
}

test('requests of clients that left never reach a handler, and the queue is bounded', async (t) => {
  const seen: string[] = [];
  const { bridge, port } = await listen(t, {}, (b) => b.setFallback(1), {
    onRequest: (raw) => {
      if (raw.path === '/block') block(4_000);
      else seen.push(raw.path);
      bridge.respond(raw.id, 200, [], 'ok');
    },
  });
  // 100 MiB of bodies while JavaScript is busy. The last clients find the queue full.
  const attack = client(
    t,
    port,
    `
    const body = Buffer.alloc(1 << 20), answers = [];
    const post = (path) => new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('POST ' + path + ' HTTP/1.1\\r\\nHost: a\\r\\nContent-Length: ' + body.length + '\\r\\n\\r\\n');
        socket.write(body, () => setTimeout(() => { socket.destroy(); resolve(); }, 15));
      });
      socket.on('data', (data) => answers.push(String(data).slice(9, 12)));
      socket.on('error', () => {});
    });
    (async () => {
      net.connect(port, '127.0.0.1').on('error', () => {}).resume().write('GET /block HTTP/1.1\\r\\nHost: a\\r\\n\\r\\n');
      await new Promise((resolve) => setTimeout(resolve, 200));
      for (let i = 0; i < 100; i++) await post('/dead');
      console.log(answers.join());
      process.exit();
    })();
    `,
  );
  await attack.exited;
  await eventually(() => attack.output() !== '', 'the output of the attack');
  const refused = attack.output().trim().split(',');
  assert.ok(refused.length >= 30, `${refused.length} requests refused`);
  assert.deepEqual([...new Set(refused)], ['503']);
  assert.match(await exchange(port, 'GET /alive HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n'), /200 OK/);
  assert.deepEqual(seen, ['/alive']);
});

test('HTTP/2 requests reset by the client are skipped, and their neighbours stay intact', async (t) => {
  const seen: [string, string | undefined][] = [];
  const { bridge, port } = await listen(t, {}, (b) => b.setFallback(1), {
    onRequest: (raw) => {
      if (raw.path === '/block') block(1_500);
      else seen.push([raw.path, raw.body?.toString()]);
      bridge.respond(raw.id, 200, [], 'ok');
    },
  });
  const other = client(
    t,
    port,
    `
    const session = http2.connect('http://127.0.0.1:' + port);
    const post = (path, body) => {
      const stream = session.request({ ':path': path, ':method': 'POST' });
      stream.on('error', () => {}).resume();
      stream.end(body);
      return stream;
    };
    session.on('remoteSettings', () => {
      post('/block');
      setTimeout(() => {
        for (let i = 0; i < 20; i++) {
          const stream = post((i % 2 ? '/dead' : '/live') + i, 'body' + i);
          if (i % 2) setTimeout(() => stream.close(http2.constants.NGHTTP2_CANCEL), 100);
        }
      }, 200);
      setTimeout(() => process.exit(), 2500);
    });
    `,
  );
  await other.exited;
  const expected = Array.from({ length: 10 }, (_, i): [string, string] => [`/live${i * 2}`, `body${i * 2}`]);
  assert.deepEqual(seen.sort((a, b) => Number(a[0].slice(5)) - Number(b[0].slice(5))), expected);
});

test('an IPv6 /64 network is limited as one client', async (t) => {
  const { port } = await listen(
    t,
    { trustProxy: true },
    (b) => {
      b.setFallback(1);
      b.rateLimit({ max: 1, windowMs: 60_000 });
    },
    {},
  );
  const from = async (ip: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/`, { headers: { 'x-forwarded-for': ip } });
    await response.text();
    return response.status;
  };
  assert.equal(await from('2001:db8:1:1::1'), 200);
  assert.equal(await from('2001:db8:1:1:abcd::2'), 429);
  assert.equal(await from('2001:db8:1:2::1'), 200);
});

test('the address a handler sees is not shortened', async (t) => {
  const { bridge, port } = await listen(t, { trustProxy: true }, (b) => b.setFallback(1), {
    onRequest: (raw) => void bridge.respond(raw.id, 200, [], raw.ip),
  });
  const response = await fetch(`http://127.0.0.1:${port}/`, { headers: { 'x-forwarded-for': '2001:db8:1:1::1' } });
  assert.equal(await response.text(), '2001:db8:1:1::1');
});

test('the host of a request must be unambiguous', async (t) => {
  const { port } = await listen(t, {}, (b) => b.setFallback(1), {});
  const cases: [string, number][] = [
    ['GET / HTTP/1.1\r\nHost: a\r\n', 200],
    ['GET / HTTP/1.0\r\n', 200],
    ['GET http://a/ HTTP/1.1\r\nHost: a\r\n', 200],
    ['GET / HTTP/1.1\r\n', 400],
    ['GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n', 400],
    ['GET / HTTP/1.1\r\nHost: a\r\nHost: a\r\n', 400],
    ['GET http://evil/ HTTP/1.1\r\nHost: a\r\n', 400],
  ];
  for (const [head, status] of cases) {
    const answer = await exchange(port, `${head}Connection: close\r\n\r\n`);
    assert.equal(Number(answer.split(' ')[1]), status, JSON.stringify(head));
  }
  const session = http2.connect(`http://127.0.0.1:${port}`);
  t.after(() => session.destroy());
  for (const [host, status] of [['a', 200], ['b', 400]] as const) {
    const stream = session.request({ ':authority': 'a', host });
    const [headers] = await once(stream.resume(), 'response');
    assert.equal(headers[':status'], status, host);
  }
});

test('behind a TLS proxy, a page loaded over http cannot open sockets', async (t) => {
  const { port } = await listen(t, { trustProxy: true }, (b) => b.addWebSocket('/', 1), {});
  const upgrade = (origin: string, proto: string) =>
    exchange(
      port,
      'GET / HTTP/1.1\r\nHost: a.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: ${origin}\r\nX-Forwarded-Proto: ${proto}\r\n\r\n`,
      200,
    );
  assert.deepEqual(statuses(await upgrade('https://a.example', 'https')), [101]);
  assert.deepEqual(statuses(await upgrade('http://a.example', 'https')), [403]);
  assert.deepEqual(statuses(await upgrade('http://a.example', 'http')), [101]);
});

test('a record that cannot be decoded affects no other one', async (t) => {
  const warnings: string[] = [];
  const onWarning = (warning: Error) => void warnings.push(warning.message);
  process.on('warning', onWarning);
  t.after(() => process.off('warning', onWarning));
  const { takeBody, take } = NativeServer.prototype;
  t.after(() => Object.assign(NativeServer.prototype, { takeBody, take }));

  const seen: string[] = [];
  const { bridge, port } = await listen(t, {}, (b) => b.setFallback(1), {
    onRequest: (raw) => {
      if (raw.path === '/block') block(500);
      else seen.push(`${raw.path}:${raw.body?.toString() ?? ''}`);
      bridge.respond(raw.id, 200, [], raw.path);
    },
  });
  let failures = 1;
  NativeServer.prototype.takeBody = function () {
    const body = takeBody.call(this);
    if (failures-- > 0) throw new Error('simulated allocation failure');
    return body;
  };
  const session = http2.connect(`http://127.0.0.1:${port}`);
  t.after(() => session.destroy());
  const post = async (path: string, body?: string) => {
    const stream = session.request({ ':path': path, ':method': 'POST' });
    stream.end(body);
    const [headers] = await once(stream.resume(), 'response');
    return headers[':status'];
  };
  await once(session, 'remoteSettings');
  const answers = await Promise.all([post('/first', '1'), post('/second', '22'), post('/third'), post('/fourth', '4444')]);
  assert.deepEqual(answers, [500, 200, 200, 200]);
  assert.deepEqual(seen, ['/second:22', '/third:', '/fourth:4444']);

  // The numbers of a batch are lost with it, but the server goes on.
  failures = 0;
  let broken = true;
  NativeServer.prototype.take = function (meta) {
    if (!broken) return take.call(this, meta);
    broken = false;
    throw new Error('simulated failure');
  };
  assert.equal(await post('/after', 'x'), 200);
  await eventually(() => warnings.length === 2, 'two warnings');
});

test('constant traffic does not starve timers', { timeout: 60_000 }, async (t) => {
  // Counts messages rather than time, so that the speed of the machine does not matter.
  const enough = deferred();
  let handled = 0;
  let sinceTimer = 0;
  let longest = 0;
  const { bridge, port } = await listen(t, {}, (b) => b.addWebSocket('/', 1), {
    onSocketMessage: () => {
      block(0.5);
      longest = Math.max(longest, ++sinceTimer);
      if (++handled === 1_500) enough.resolve();
    },
  });
  const timer = setInterval(() => (sinceTimer = 0), 5);
  t.after(() => clearInterval(timer));
  client(
    t,
    port,
    `
    const socket = new WebSocket('ws://127.0.0.1:' + port + '/'), data = Buffer.alloc(60000);
    socket.onopen = () => setInterval(() => { while (socket.bufferedAmount < 2e7) socket.send(data); }, 5);
    `,
  );
  await enough.promise;
  // One turn handles at most 8 batches of 64. A few more fit in before the timer is due.
  assert.ok(longest <= 600, `${longest} messages were handled before a timer ran`);
  await bridge.close(0);
});

test('an open WebSocket keeps its maxConnections slot', async (t) => {
  const { port } = await listen(t, { maxConnections: 1 }, (b) => (b.addWebSocket('/ws', 1), b.setFallback(2)), {});
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await once(socket, 'open');
  const request = 'GET / HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n';
  assert.deepEqual(statuses(await exchange(port, request, 300)), []);
  socket.close();
  await once(socket, 'close');
  assert.deepEqual(statuses(await exchange(port, request, 3_000)), [200]);
});
