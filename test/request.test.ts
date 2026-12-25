import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GuitarApp } from '../lib/index.js';
import { rawRequest, start } from './helpers.js';

const post = (url: string, type: string | undefined, body?: RequestInit['body']) =>
  fetch(url, { method: 'POST', body, headers: type === undefined ? {} : { 'content-type': type } });

test('parses the body by content type', async (t) => {
  const { url } = await start(t, (app) => {
    app.post('/body', (req, res) => {
      const { body } = req;
      res.json({ kind: Buffer.isBuffer(body) ? 'buffer' : typeof body, body: Buffer.isBuffer(body) ? [...body] : body });
    });
  });
  const send = async (type: string | undefined, body?: RequestInit['body']) => (await post(`${url}/body`, type, body)).json();

  assert.deepEqual(await send('application/json', '{"a":[1,"é"]}'), { kind: 'object', body: { a: [1, 'é'] } });
  assert.deepEqual(await send('Application/JSON; charset=utf-8', 'false'), { kind: 'boolean', body: false });
  assert.deepEqual(await send('application/vnd.api+json', '{"b":2}'), { kind: 'object', body: { b: 2 } });
  assert.deepEqual(await send('application/x-www-form-urlencoded', 'a=1&b=x+y&b=%26'), {
    kind: 'object',
    body: { a: '1', b: ['x y', '&'] },
  });
  assert.deepEqual(await send('text/plain', 'héllo'), { kind: 'string', body: 'héllo' });
  assert.deepEqual(await send('application/octet-stream', new Uint8Array([0, 255, 128])), {
    kind: 'buffer',
    body: [0, 255, 128],
  });
  assert.deepEqual(await send(undefined, new Uint8Array([1])), { kind: 'buffer', body: [1] });
  assert.deepEqual(await send('application/json'), { kind: 'undefined' });
});

test('malformed JSON gives 400 and leaves the raw body readable', async (t) => {
  const { url } = await start(t, (app) => {
    app.post('/sync', (req, res) => res.json(req.body));
    app.post('/async', async (req) => ({ got: req.body }));
    app.post('/raw', (req, res) => res.send(req.rawBody));
  });
  for (const path of ['/sync', '/async']) {
    const res = await post(url + path, 'application/json', '{"a":');
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Malformed JSON body' });
  }
  assert.equal(await (await post(`${url}/raw`, 'application/json', '{"a":')).text(), '{"a":');
});

test('parsed values are cached', async (t) => {
  const { url } = await start(t, (app) => {
    app.post('/cache/:id', (req, res) => {
      res.json([
        req.body === req.body,
        req.params === req.params,
        req.query === req.query,
        req.headers === req.headers,
        req.rawBody === req.rawBody,
      ]);
    });
  });
  const res = await post(`${url}/cache/1?a=1`, 'application/json', '{}');
  assert.deepEqual(await res.json(), [true, true, true, true, true]);
});

test('JSON bodies that could pollute a prototype are rejected', async (t) => {
  const configure = (app: GuitarApp) =>
    void app.post('/p', (req, res) => {
      const merged = Object.assign({}, req.body);
      res.json({ polluted: 'polluted' in {}, inherited: 'polluted' in merged, keys: Object.keys(req.body) });
    });
  const { url } = await start(t, configure);
  const json = (body: string) => post(`${url}/p`, 'application/json', body);
  for (const body of [
    '{"__proto__":{"polluted":1}}',
    '{"\\u005f_proto__":{"polluted":1}}',
    '{"a":[{"b":{"__proto__":null}}]}',
    '{"constructor":{"prototype":{"polluted":1}}}',
    '{"c\\u006fnstructor":{"\\u0070rototype":{"polluted":1}}}',
    `${'['.repeat(50_000)}{"__proto__":1}${']'.repeat(50_000)}`,
  ]) {
    const res = await json(body);
    assert.equal(res.status, 400, body.slice(0, 60));
    assert.deepEqual(await res.json(), { error: 'JSON body contains a forbidden key' });
  }
  // The words are harmless as values, and `constructor` alone is an ordinary key.
  const fine = await json('{"text":"__proto__ constructor prototype","constructor":"ACME","u":"\\u00e9"}');
  assert.equal(fine.status, 200);
  assert.deepEqual(((await fine.json()) as any).keys, ['text', 'constructor', 'u']);
  const form = await post(`${url}/p`, 'application/x-www-form-urlencoded', '__proto__=1');
  assert.deepEqual(await form.json(), { polluted: false, inherited: false, keys: [] });

  const lenient = await start(t, configure, { protoPoisoning: 'allow' });
  const allowed = await post(`${lenient.url}/p`, 'application/json', '{"__proto__":{"polluted":1}}');
  assert.equal(allowed.status, 200);
  assert.equal(((await allowed.json()) as any).polluted, false);
});

test('enforces the body limit for sized and chunked bodies', async (t) => {
  let calls = 0;
  const { url, port } = await start(
    t,
    (app) => {
      app.post('/limit', (req) => {
        calls++;
        return { size: req.rawBody?.length };
      });
    },
    { bodyLimit: 1000 },
  );
  assert.deepEqual(await (await post(`${url}/limit`, 'text/plain', 'x'.repeat(1000))).json(), { size: 1000 });

  const sized = await rawRequest(
    port,
    `POST /limit HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 1001\r\n\r\n${'x'.repeat(1001)}`,
  );
  assert.match(sized, /^HTTP\/1\.1 413 /);
  assert.match(sized, /\{"error":"Payload Too Large"\}/);

  const chunk = `258\r\n${'x'.repeat(600)}\r\n`;
  const chunked = await rawRequest(
    port,
    `POST /limit HTTP/1.1\r\nHost: x\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n${chunk}${chunk}0\r\n\r\n`,
  );
  assert.match(chunked, /^HTTP\/1\.1 413 /);
  assert.equal(calls, 1);
});

test('header names are lowercase and duplicates are joined', async (t) => {
  const { port } = await start(t, (app) => app.get('/headers', (req, res) => res.json(req.headers)));
  const response = await rawRequest(
    port,
    'GET /headers HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-Multi: a\r\nx-multi: b\r\nCookie: c=1\r\nCookie: d=2\r\n\r\n',
  );
  const headers = JSON.parse(response.slice(response.indexOf('\r\n\r\n') + 4));
  assert.equal(headers['x-multi'], 'a, b');
  assert.equal(headers.cookie, 'c=1; d=2');
  assert.equal(headers.host, 'x');
});

test('a megabyte body arrives and returns intact', async (t) => {
  const { url } = await start(t, (app) => app.post('/big', (req, res) => res.send(req.rawBody)));
  const body = Buffer.alloc(1024 * 1024, 'abcdefg');
  const res = await post(`${url}/big`, 'application/octet-stream', body);
  assert.equal(res.status, 200);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(body));
});

test('describes the request', async (t) => {
  const { url, port } = await start(t, (app) => {
    app.post('/info/:id', (req, res) => {
      res.json({
        secure: req.secure,
        protocol: req.protocol,
        hostname: req.hostname,
        originalUrl: req.originalUrl,
        agent: [req.get('User-Agent'), req.get('missing') === undefined],
        is: [req.is('json'), req.is('html', 'application/*'), req.is('+json'), req.is('text/*')],
      });
    });
    app.get('/host', (req, res) => res.json(req.hostname ?? null));
    app.get('/ip', (req, res) => res.json(req.ip));
    app.get('/state', (req, res) => {
      req.state.a = 1;
      res.json([req.state, Object.getPrototypeOf(req.state), req.state === req.state, req.signal.aborted]);
    });
  });
  const res = await fetch(`${url}/info/7?a=1&b=x%20y&a=2`, {
    method: 'POST',
    headers: { 'content-type': 'application/vnd.api+json', 'user-agent': 'tester' },
    body: '{}',
  });
  assert.deepEqual(await res.json(), {
    secure: false,
    protocol: 'http',
    hostname: '127.0.0.1',
    originalUrl: '/info/7?a=1&a=2&b=x+y',
    agent: ['tester', true],
    is: ['json', 'application/*', '+json', false],
  });
  for (const [host, expected] of [['example.com:8080', 'example.com'], ['[::1]:3000', '[::1]'], ['plain', 'plain']]) {
    const raw = await rawRequest(port, `GET /host HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    assert.ok(raw.endsWith(JSON.stringify(expected)), raw);
  }
  assert.deepEqual(await (await fetch(`${url}/state`)).json(), [{ a: 1 }, null, true, false]);
  assert.equal(await (await fetch(`${url}/ip`)).json(), '127.0.0.1');
});

test('trustProxy decides who is believed about ip and protocol', async (t) => {
  for (const trustProxy of [false, true]) {
    const { url } = await start(t, (app) => app.get('/', (req, res) => res.json([req.ip, req.secure])), { trustProxy });
    const res = await fetch(url, { headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9', 'x-forwarded-proto': 'https' } });
    assert.deepEqual(await res.json(), trustProxy ? ['203.0.113.9', true] : ['127.0.0.1', false]);
  }
});

test('reads multipart and URL-encoded forms', async (t) => {
  const { url } = await start(t, (app) => {
    app.post('/form', async (req) => {
      const form = await req.formData();
      const file = form.get('file');
      return { name: form.get('name'), file: file instanceof File ? [file.name, await file.text()] : null };
    });
  });
  const form = new FormData();
  form.set('name', 'Ada');
  form.set('file', new File(['content'], 'a.txt'));
  const multipart = await fetch(`${url}/form`, { method: 'POST', body: form });
  assert.deepEqual(await multipart.json(), { name: 'Ada', file: ['a.txt', 'content'] });
  assert.deepEqual(await (await post(`${url}/form`, 'application/x-www-form-urlencoded', 'name=Bo')).json(), {
    name: 'Bo',
    file: null,
  });
  assert.equal((await post(`${url}/form`, 'application/json', '{}')).status, 415);
  const broken = await post(`${url}/form`, 'multipart/form-data; boundary=x', 'garbage');
  assert.equal(broken.status, 400);
  assert.deepEqual(await broken.json(), { error: 'Malformed form body' });
});

test('custom body parsers', async (t) => {
  const { url } = await start(t, (app) => {
    app
      .setBodyParser('application/csv', (raw) => raw.toString().split(','))
      .setBodyParser('+xml', (raw, req) => [req.method, raw.length])
      .setBodyParser('application/broken', () => {
        throw new Error('secret parser detail');
      })
      .post('/', (req, res) => res.json(req.body));
  });
  assert.deepEqual(await (await post(url, 'application/csv', 'a,b')).json(), ['a', 'b']);
  assert.deepEqual(await (await post(url, 'image/svg+xml; charset=utf-8', '<a/>')).json(), ['POST', 4]);
  assert.deepEqual(await (await post(url, 'application/json', '[1]')).json(), [1]);
  const broken = await post(url, 'application/broken', 'x');
  assert.equal(broken.status, 400);
  assert.deepEqual(await broken.json(), { error: 'Malformed body' });
});
