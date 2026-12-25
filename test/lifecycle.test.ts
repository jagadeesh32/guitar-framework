import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { test, type TestContext } from 'node:test';
import { createApp, type GuitarResponse } from '../lib/index.js';
import { deferred, start } from './helpers.js';

test('listen reports the address by promise and by callback', async (t) => {
  for (const withHost of [true, false]) {
    const app = createApp({ handleSignals: false });
    t.after(() => app.close(0));
    app.get('/', () => 'ok');
    const seen = deferred<{ port: number; host: string }>();
    const address = await (withHost ? app.listen(0, '127.0.0.1', seen.resolve) : app.listen(0, seen.resolve));
    assert.deepEqual(await seen.promise, address);
    assert.equal(address.host, withHost ? '127.0.0.1' : '0.0.0.0');
    assert.ok(address.port > 0);
    assert.equal(await (await fetch(`http://127.0.0.1:${address.port}`)).text(), 'ok');
  }
});

test('listen rejects when it cannot listen', async (t) => {
  const { app, port } = await start(t, () => undefined);
  await assert.rejects(app.listen(0, '127.0.0.1'), /already/);
  const second = createApp({ handleSignals: false });
  await assert.rejects(second.listen(port, '127.0.0.1'));
  await assert.rejects(second.listen(70_000, '127.0.0.1'), RangeError);
  await second.close();
});

test('configuration is rejected after listen', async (t) => {
  const { app } = await start(t, () => undefined);
  assert.throws(() => app.get('/late', () => 'no'));
  assert.throws(() => app.useCors());
  assert.throws(() => app.serveStatic('/x', __dirname));
  assert.throws(() => app.rateLimit({ max: 1, windowMs: 1 }));
});

test('close drains an in-flight request and refuses new connections', async (t) => {
  const pending = deferred<GuitarResponse>();
  const { app, port, url } = await start(t, (a) => {
    a.get('/hold', (_req, res) => pending.resolve(res)).get('/', () => 'ok');
  });
  // Leaves an idle keep-alive connection, which must not hold up the close.
  await (await fetch(url)).text();
  const response = fetch(`${url}/hold`);
  const res = await pending.promise;

  let closed = false;
  const closing = app.close(10_000).then(() => (closed = true));
  // The listener closes asynchronously, so retry until a new connection is refused.
  const refused = async () => {
    const socket = net.connect(port, '127.0.0.1');
    try {
      await once(socket, 'connect');
      return false;
    } catch {
      return true;
    } finally {
      socket.destroy();
    }
  };
  const deadline = Date.now() + 5_000;
  let isRefused = await refused();
  while (!isRefused && Date.now() < deadline) isRefused = await refused();
  assert.ok(isRefused, 'still accepting connections');
  assert.equal(closed, false);

  const started = Date.now();
  res.send('drained');
  assert.equal(await (await response).text(), 'drained');
  await closing;
  assert.ok(Date.now() - started < 5_000, 'close waited for the full grace period');
});

test('close gives up on a stuck request after the grace period', async (t) => {
  const received = deferred();
  const { app, url } = await start(t, (a) => {
    a.get('/stuck', () => received.resolve());
  });
  const outcome = fetch(`${url}/stuck`).then(
    (res) => res.status,
    () => 'connection closed',
  );
  await received.promise;
  const started = Date.now();
  await app.close(100);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 90 && elapsed < 3_000, `closed after ${elapsed} ms`);
  assert.ok([503, 'connection closed'].includes(await outcome));
});

test('close is idempotent, also before listen', async (t) => {
  const { app } = await start(t, () => undefined);
  await Promise.all([app.close(), app.close()]);
  await app.close();
  const unused = createApp({ handleSignals: false });
  await unused.close();
  await unused.close();
  await assert.rejects(unused.listen(0), /closed/);
});

test('signal listeners exist only while listening', async () => {
  const count = () => process.listenerCount('SIGTERM') + process.listenerCount('SIGINT');
  const before = count();
  const first = createApp();
  const second = createApp();
  await Promise.all([first.listen(0, '127.0.0.1'), second.listen(0, '127.0.0.1')]);
  assert.equal(count(), before + 2);
  await first.close();
  assert.equal(count(), before + 2);
  await second.close();
  assert.equal(count(), before);

  const optedOut = createApp({ handleSignals: false });
  await optedOut.listen(0, '127.0.0.1');
  assert.equal(count(), before);
  await optedOut.close();
});

test('a client that disconnects leaves the server working', async (t) => {
  const pending: GuitarResponse[] = [];
  const arrived = deferred();
  const { port, url } = await start(t, (app) => {
    app.get('/hold', (_req, res) => {
      if (pending.push(res) === 20) arrived.resolve();
    });
    app.get('/', () => 'ok');
  });
  const sockets = Array.from({ length: 20 }, () => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write('GET /hold HTTP/1.1\r\nHost: x\r\n\r\n'));
    return socket;
  });
  await arrived.promise;
  await Promise.all(
    sockets.map((socket) => {
      socket.destroy();
      return once(socket, 'close');
    }),
  );
  assert.equal(await (await fetch(url)).text(), 'ok');
  for (const res of pending) res.send('nobody is listening');
  assert.equal(await (await fetch(url)).text(), 'ok');
});

// Windows cannot send signals: kill() always ends the process at once. There the child is told to
// emit the signal event itself, which runs the same shutdown code.
const EMULATE_SIGNALS = process.platform === 'win32';

async function startChild(t: TestContext, holdMs: number) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(__dirname, 'fixtures', 'child.ts'), String(holdMs)],
    { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'inherit', ...(EMULATE_SIGNALS ? (['ipc'] as const) : [])] },
  );
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  const signal = (name: 'SIGTERM' | 'SIGINT') => {
    if (EMULATE_SIGNALS) child.send(name);
    else child.kill(name);
  };
  const lines = readline.createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  const nextLine = async () => String((await lines.next()).value);
  return { signal, exited, nextLine, url: `http://127.0.0.1:${await nextLine()}` };
}

for (const name of ['SIGTERM', 'SIGINT'] as const) {
  test(`${name} drains and exits with 0`, { timeout: 30_000 }, async (t) => {
    const { signal, exited, nextLine, url } = await startChild(t, 200);
    const response = fetch(`${url}/hold`);
    assert.equal(await nextLine(), 'request');
    signal(name);
    assert.equal(await (await response).text(), 'drained');
    assert.deepEqual(await exited, [0, null]);
  });
}

test('a second signal forces exit code 1', { timeout: 30_000 }, async (t) => {
  const { signal, exited, nextLine, url } = await startChild(t, 0);
  const response = fetch(`${url}/hold`).catch(() => undefined);
  assert.equal(await nextLine(), 'request');
  signal('SIGTERM');
  // Two pending signals of one kind may be merged, so use the other one.
  signal('SIGINT');
  assert.deepEqual(await exited, [1, null]);
  await response;
});

test('the process exits by itself after close', { timeout: 30_000 }, async (t) => {
  const { exited, url } = await startChild(t, 0);
  assert.equal(await (await fetch(`${url}/close`)).text(), 'closing');
  assert.deepEqual(await exited, [0, null]);
});
