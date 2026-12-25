import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { GuitarRequest, GuitarResponse } from '../lib/index.js';
import { formatEvent } from '../lib/sse.js';
import { captureErrors, deferred, eventually, raw, start } from './helpers.js';

async function* chunks(...items: (string | Uint8Array)[]) {
  for (const item of items) {
    await sleep(1);
    yield item;
  }
}

test('streams every kind of source', async (t) => {
  const { url } = await start(t, (app) => {
    app
      .get('/iterable', (_req, res) => res.type('text').stream(chunks('a', new Uint8Array([98]), '', 'c')))
      .get('/readable', async (_req, res) => {
        await res.stream(Readable.from(['x', 'y']));
      })
      .get('/web', (_req, res) => void res.stream(new Blob(['web']).stream() as ReadableStream<Uint8Array>))
      .get('/empty', (_req, res) => res.stream(chunks()))
      .get('/write', async (_req, res) => {
        res.status(201).type('html').write('<p>');
        assert.equal(res.headersSent, true);
        await sleep(1);
        res.write('é');
        res.end('</p>');
      })
      .get('/slow-start', (_req, res) =>
        res.stream(
          (async function* () {
            await sleep(400);
            yield 'late';
          })(),
        ),
      );
  });
  const get = async (route: string) => {
    const res = await fetch(url + route);
    return [res.status, res.headers.get('content-type'), await res.text()];
  };
  assert.deepEqual(await get('/iterable'), [200, 'text/plain; charset=utf-8', 'abc']);
  assert.deepEqual(await get('/readable'), [200, 'application/octet-stream', 'xy']);
  assert.deepEqual(await get('/web'), [200, 'application/octet-stream', 'web']);
  assert.deepEqual(await get('/empty'), [200, 'application/octet-stream', '']);
  assert.deepEqual(await get('/write'), [201, 'text/html; charset=utf-8', '<p>é</p>']);
  assert.deepEqual(await get('/slow-start'), [200, 'application/octet-stream', 'late']);
});

test('a large stream arrives intact through backpressure', async (t) => {
  let waits = 0;
  const { url } = await start(t, (app) => {
    app.get('/', async (_req, res) => {
      for (let i = 0; i < 400; i++) {
        const written = res.write(Buffer.alloc(64 * 1024, i % 251));
        if (written !== true) {
          waits++;
          assert.equal(await written, true);
        }
      }
      res.end();
    });
  });
  const body = Buffer.from(await (await fetch(url)).arrayBuffer());
  assert.equal(body.length, 400 * 64 * 1024);
  for (let i = 0; i < 400; i++) assert.equal(body[i * 64 * 1024 + 7], i % 251);
  assert.ok(waits > 0, 'there never was backpressure');
});

test('a source that fails first gives an error response, later it breaks the connection', async (t) => {
  const logged = captureErrors(t);
  const { url } = await start(t, (app) => {
    app
      .get('/first', (_req, res) => res.stream(fs.createReadStream('/does/not/exist')))
      .get('/later', (_req, res) =>
        res.stream(
          (async function* () {
            yield 'partial';
            await sleep(5);
            throw new Error('secret source failure');
          })(),
        ),
      )
      .get('/object', (_req, res) => res.stream(Readable.from([{ a: 1 }])))
      .get('/header', (_req, res) => res.header('bad name', 'x').stream(chunks('a')))
      .get('/no-source', (_req, res) => res.stream('text' as never))
      .get('/handler', async (_req, res) => {
        res.write('partial');
        await sleep(1);
        throw new Error('handler failed while writing');
      });
  });
  for (const route of ['/first', '/object', '/header', '/no-source']) {
    const res = await fetch(url + route);
    assert.equal(res.status, 500, route);
    assert.deepEqual(await res.json(), { error: 'Internal Server Error' }, route);
  }
  for (const route of ['/later', '/handler']) {
    // The connection may break before or after the headers have arrived.
    await assert.rejects(async () => (await fetch(url + route)).text(), route);
  }
  assert.match(logged(), /secret source failure/);
  assert.match(logged(), /handler failed while writing/);
});

/** Requests `target`, waits for the first data, and hangs up. */
async function hangUp(port: number, target: string): Promise<void> {
  const socket = net.connect(port, '127.0.0.1');
  socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\n\r\n`);
  await new Promise((resolve) => socket.once('data', resolve));
  socket.destroy();
}

test('a client that leaves releases the source', async (t) => {
  const logged = captureErrors(t);
  const released: string[] = [];
  const finished: string[] = [];
  let source: Readable | undefined;
  let request: GuitarRequest | undefined;
  const { port, url } = await start(t, (app) => {
    app.onResponse((req) => void finished.push(req.path));
    app.get('/idle-readable', (_req, res) => {
      source = new Readable({ read: () => undefined });
      source.push('first');
      return res.stream(source);
    });
    app.get('/generator', (_req, res) =>
      res.stream(
        (async function* () {
          try {
            for (;;) {
              yield 'x'.repeat(1000);
              await sleep(1);
            }
          } finally {
            released.push('generator');
          }
        })(),
      ),
    );
    app.get('/web', (_req, res) =>
      res.stream(
        new ReadableStream({
          start: (controller) => controller.enqueue('first'),
          cancel: () => void released.push('web'),
        }),
      ),
    );
    app.get('/signal', async (req, res) => {
      request = req;
      res.write('first');
      await new Promise((resolve) => req.signal.addEventListener('abort', resolve));
      released.push('signal');
      assert.equal(await res.write('nobody'), false);
      res.end();
    });
    app.get('/ok', () => 'ok');
  });
  await Promise.all(['/idle-readable', '/generator', '/web', '/signal'].map((target) => hangUp(port, target)));
  await eventually(() => source?.destroyed && released.length === 3, 'release of all sources');
  assert.deepEqual(released.sort(), ['generator', 'signal', 'web']);
  await eventually(() => finished.length === 4, 'onResponse of all streams');
  assert.equal(request?.signal.aborted, true);
  assert.equal(await (await fetch(`${url}/ok`)).text(), 'ok');
  assert.equal(logged(), '');
});

test('streams outlive the handler timeout', async (t) => {
  const { url } = await start(
    t,
    (app) => {
      app.get('/', async (_req, res) => {
        res.write('a');
        await sleep(700);
        res.end('b');
      });
    },
    { handlerTimeoutMs: 400 },
  );
  assert.equal(await (await fetch(url)).text(), 'ab');
});

test('HEAD does not consume a source', async (t) => {
  let pulled = 0;
  const { url } = await start(t, (app) => {
    app.get('/stream', (_req, res) =>
      res.stream(
        (async function* () {
          pulled++;
          yield 'x';
        })(),
      ),
    );
    app.get('/sse', (_req, res) => {
      assert.equal(res.sse().closed, true);
    });
  });
  assert.equal((await fetch(`${url}/stream`, { method: 'HEAD' })).headers.get('content-type'), 'application/octet-stream');
  const sse = await fetch(`${url}/sse`, { method: 'HEAD' });
  assert.match(sse.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.equal(pulled, 0);
});

test('misusing a stream throws', async (t) => {
  const errors: string[] = [];
  const attempt = (action: () => unknown) => {
    try {
      action();
    } catch (err) {
      errors.push((err as Error).message);
    }
  };
  const { url } = await start(t, (app) => {
    app.get('/', (_req, res) => {
      res.write('a');
      attempt(() => res.send('b'));
      attempt(() => res.stream(chunks('c')));
      attempt(() => res.write(5 as never));
      res.end();
      attempt(() => res.write('d'));
      attempt(() => res.end());
    });
  });
  assert.equal(await (await fetch(url)).text(), 'a');
  assert.equal(errors.length, 5);
});

test('server-sent events', async (t) => {
  const { url } = await start(t, (app) => {
    app.get('/events', async (_req, res) => {
      const events = res.sse();
      events.send({ event: 'greeting', id: 1, retry: 1000, data: { hello: 'world' } });
      events.send({ data: 'two\nlines' });
      events.comment('note');
      events.close();
      assert.equal(await events.send({ data: 'late' }), false);
    });
  });
  const res = await fetch(`${url}/events`);
  assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.match(res.headers.get('cache-control') ?? '', /no-cache/);
  assert.equal(
    await res.text(),
    'event: greeting\nid: 1\nretry: 1000\ndata: {"hello":"world"}\n\ndata: two\ndata: lines\n\n: note\n\n',
  );
});

test('line breaks in events cannot forge fields or events', () => {
  const evil = 'x\n\ndata: forged\r\revent: evil\r\n\r\nid: 9\0';
  assert.equal(formatEvent({ event: evil, id: evil }).split('\n').length, 4);
  for (const text of [formatEvent({ data: evil }), formatEvent({ event: evil }), formatEvent({ id: evil })]) {
    assert.doesNotMatch(text, /\r/);
    // Exactly one event: the only blank line is the one at the end.
    assert.equal(text.indexOf('\n\n'), text.length - 2);
    for (const line of text.trimEnd().split('\n')) assert.match(line, /^(data|event|id): /);
  }
  assert.doesNotMatch(formatEvent({ id: 'a\0b' }), /\0/);
  assert.throws(() => formatEvent({ retry: '1\ndata: x' as never }), RangeError);
});

test('event streams send heartbeats and do not hold up a shutdown', async (t) => {
  const closed = deferred();
  const { app, url } = await start(t, (a) => {
    a.get('/', (_req, res) => {
      res.sse({ heartbeatMs: 5 }).onClose(closed.resolve);
    });
  });
  const res = await fetch(url);
  const reader = res.body!.getReader();
  assert.equal(Buffer.from((await reader.read()).value!).toString().slice(0, 4), ': \n\n');
  const started = Date.now();
  await app.close(10_000);
  assert.ok(Date.now() - started < 5_000);
  await closed.promise;
  while (!(await reader.read()).done);
});

const CONTENT = 'abcdefghij'.repeat(50_000);

async function startFiles(t: TestContext) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guitar-framework-files-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'root');
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(base, 'root-sibling'));
  fs.writeFileSync(path.join(base, 'secret.txt'), 'TOP-SECRET');
  fs.writeFileSync(path.join(base, 'root-sibling', 'secret.txt'), 'TOP-SECRET');
  fs.writeFileSync(path.join(root, 'small.txt'), 'small file');
  fs.writeFileSync(path.join(root, 'empty.txt'), '');
  fs.writeFileSync(path.join(root, 'large.bin'), CONTENT);
  fs.writeFileSync(path.join(root, '.env'), 'TOP-SECRET');
  fs.writeFileSync(path.join(root, 'sub', 'page.html'), '<p>');
  fs.symlinkSync(path.join(base, 'secret.txt'), path.join(root, 'link.txt'));
  fs.symlinkSync(base, path.join(root, 'linked-dir'));
  fs.symlinkSync(path.join(root, 'small.txt'), path.join(root, 'inside-link.txt'));
  const send = (req: GuitarRequest<{ path: string }>, res: GuitarResponse) => res.sendFile(req.params.path, { root });
  const server = await start(t, (app) => {
    app
      .get('/f/*path', send)
      .get('/absolute', (_req, res) => res.sendFile(path.join(root, 'small.txt')))
      .get('/relative', (_req, res) => res.sendFile('small.txt'))
      .get('/no-root', (_req, res) => res.sendFile('a', { root: path.join(base, 'missing') }))
      .get('/download', (req, res) => res.download('small.txt', req.query.name as string | undefined, { root }))
      .get('/attachment', (req, res) => res.attachment(String(req.query.name)).send('x'));
  });
  return { ...server, root };
}

test('sends files with conditional and range requests', async (t) => {
  const { url } = await startFiles(t);
  const small = await fetch(`${url}/f/small.txt`);
  assert.equal(small.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(small.headers.get('content-length'), '10');
  assert.equal(await small.text(), 'small file');
  assert.equal(await (await fetch(`${url}/absolute`)).text(), 'small file');
  assert.equal(await (await fetch(`${url}/f/inside-link.txt`)).text(), 'small file');
  assert.equal(await (await fetch(`${url}/f/empty.txt`)).text(), '');
  assert.match((await fetch(`${url}/f/sub/page.html`)).headers.get('content-type') ?? '', /^text\/html/);
  const large = await fetch(`${url}/f/large.bin`);
  assert.equal(large.headers.get('content-length'), String(CONTENT.length));
  assert.equal(await large.text(), CONTENT);

  const etag = small.headers.get('etag')!;
  const modified = small.headers.get('last-modified')!;
  for (const headers of [{ 'if-none-match': etag }, { 'if-none-match': `"x", ${etag}` }, { 'if-modified-since': modified }]) {
    const res = await fetch(`${url}/f/small.txt`, { headers });
    assert.deepEqual([res.status, await res.text()], [304, ''], JSON.stringify(headers));
  }
  assert.equal((await fetch(`${url}/f/small.txt`, { headers: { 'if-none-match': '"x"' } })).status, 200);

  const range = async (value: string, extra: Record<string, string> = {}, file = 'small.txt') => {
    const res = await fetch(`${url}/f/${file}`, { headers: { range: value, ...extra } });
    return [res.status, res.headers.get('content-range'), await res.text()];
  };
  assert.deepEqual(await range('bytes=0-4'), [206, 'bytes 0-4/10', 'small']);
  assert.deepEqual(await range('bytes=-4'), [206, 'bytes 6-9/10', 'file']);
  assert.deepEqual(await range('bytes=6-999'), [206, 'bytes 6-9/10', 'file']);
  assert.deepEqual(await range('bytes=10-'), [416, 'bytes */10', '']);
  assert.deepEqual(await range('bytes=4-1'), [200, null, 'small file']);
  assert.deepEqual(await range('bytes=0-1,3-4'), [200, null, 'small file']);
  assert.deepEqual(await range('bytes=0-4', { 'if-range': modified }), [206, 'bytes 0-4/10', 'small']);
  assert.deepEqual(await range('bytes=0-4', { 'if-range': '"other"' }), [200, null, 'small file']);
  assert.deepEqual(await range('bytes=-300000', {}, 'large.bin'), [206, 'bytes 200000-499999/500000', CONTENT.slice(200_000)]);

  const head = await fetch(`${url}/f/small.txt`, { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers.get('content-type'), await head.text()], [200, 'text/plain; charset=utf-8', '']);
});

test('sendFile cannot leave its root', async (t) => {
  captureErrors(t);
  const { port } = await startFiles(t);
  await Promise.all(
    [
      '../secret.txt',
      '%2e%2e/secret.txt',
      '..%2fsecret.txt',
      'sub/../../secret.txt',
      '..%2froot-sibling%2fsecret.txt',
      '..%5csecret.txt',
      '%2fetc%2fpasswd',
      '/etc/passwd',
      'small.txt%00.html',
      'link.txt',
      'linked-dir/secret.txt',
      '.env',
      'sub',
      'sub/',
      '.',
      'missing.txt',
      'small.txt/x',
      'x'.repeat(5000),
    ].map(async (target) => {
      const res = await raw(port, `/f/${target}`);
      assert.equal(res.status, 404, `${target.slice(0, 40)}: ${res.body}`);
      assert.deepEqual(JSON.parse(res.body), { error: 'Not Found' });
    }),
  );
  for (const target of ['/relative', '/no-root']) {
    const res = await raw(port, target);
    assert.deepEqual([res.status, res.body], [500, '{"error":"Internal Server Error"}'], target);
  }
});

test('download names cannot inject parameters or headers', async (t) => {
  const { port } = await startFiles(t);
  const disposition = async (route: string, name: string) =>
    (await raw(port, `${route}?name=${encodeURIComponent(name)}`)).headers['content-disposition'];
  assert.equal(await disposition('/download', 'report.txt'), 'attachment; filename="report.txt"');
  assert.equal(await disposition('/attachment', '/etc/../x/plain name.txt'), 'attachment; filename="plain name.txt"');
  assert.equal(
    await disposition('/attachment', 'é"; filename=evil.exe\r\nX-Evil: 1'),
    `attachment; filename="__; filename=evil.exeX-Evil: 1"; filename*=UTF-8''%C3%A9%22%3B%20filename%3Devil.exeX-Evil%3A%201`,
  );
  assert.equal((await raw(port, '/attachment?name=a%0d%0aX-Evil:1')).headers['x-evil'], undefined);
  assert.equal((await raw(port, '/download')).headers['content-disposition'], 'attachment; filename="small.txt"');
});
