import assert from 'node:assert/strict';
import { test } from 'node:test';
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

test('a __proto__ key in a body does not change any prototype', async (t) => {
  const { url } = await start(t, (app) => {
    app.post('/p', (req, res) => {
      res.json({ own: Object.hasOwn(req.body, '__proto__'), polluted: 'polluted' in {} });
    });
  });
  const json = await post(`${url}/p`, 'application/json', '{"__proto__":{"polluted":1}}');
  assert.deepEqual(await json.json(), { own: true, polluted: false });
  const form = await post(`${url}/p`, 'application/x-www-form-urlencoded', '__proto__=1');
  assert.deepEqual(await form.json(), { own: true, polluted: false });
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
