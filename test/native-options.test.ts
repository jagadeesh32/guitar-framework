import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { createApp } from '../lib/index.js';
import { raw, start } from './helpers.js';

test('trailingSlash: ignore matches both forms', async (t) => {
  const { url } = await start(t, (app) => app.get('/a', () => 'a').get('/b/', () => 'b').get('/c/:id', (req) => req.params.id), {
    trailingSlash: 'ignore',
  });
  for (const [route, body] of [['/a', 'a'], ['/a/', 'a'], ['/b', 'b'], ['/b/', 'b'], ['/c/1/', '1']]) {
    assert.equal(await (await fetch(url + route)).text(), body, route);
  }
});

const TEXT = 'compressible text '.repeat(500);

test('compresses responses the client accepts', async (t) => {
  const { url } = await start(t, (app) => {
    app
      .useCompression()
      .get('/large', () => TEXT)
      .get('/small', () => 'small')
      .get('/encoded', (_req, res) => res.header('content-encoding', 'identity').send(TEXT))
      .get('/stream', (_req, res) => {
        res.write(TEXT);
        res.end();
      });
  });
  const get = async (route: string, encoding: string) => {
    // Unlike fetch, http leaves the body compressed.
    const req = http.get(url + route, { headers: { 'accept-encoding': encoding } });
    const [res] = (await once(req, 'response')) as [http.IncomingMessage];
    const body = Buffer.concat(await res.toArray());
    return { encoding: res.headers['content-encoding'], vary: res.headers.vary, body };
  };
  const gzip = await get('/large', 'gzip');
  assert.equal(gzip.encoding, 'gzip');
  assert.match(gzip.vary ?? '', /accept-encoding/i);
  assert.equal(zlib.gunzipSync(gzip.body).toString(), TEXT);
  const brotli = await get('/large', 'gzip;q=0.5, br');
  assert.equal(brotli.encoding, 'br');
  assert.equal(zlib.brotliDecompressSync(brotli.body).toString(), TEXT);
  for (const [route, encoding] of [['/large', 'identity'], ['/large', 'gzip;q=0'], ['/small', 'gzip'], ['/stream', 'gzip']]) {
    const res = await get(route!, encoding!);
    assert.equal(res.encoding, undefined, `${route} ${encoding}`);
    assert.equal(res.body.toString(), route === '/small' ? 'small' : TEXT);
  }
});

test('adds security headers to every response, unless the handler chose its own', async (t) => {
  const { port } = await start(t, (app) => {
    app
      .useSecurityHeaders({ permissionsPolicy: 'camera=()', referrerPolicy: false })
      .get('/', () => 'x')
      .get('/own', (_req, res) => res.header('x-frame-options', 'DENY').send('x'));
  });
  for (const target of ['/', '/missing']) {
    const { headers } = await raw(port, target);
    assert.equal(headers['x-content-type-options'], 'nosniff', target);
    assert.equal(headers['x-frame-options'], 'SAMEORIGIN');
    assert.equal(headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(headers['cross-origin-resource-policy'], 'same-origin');
    assert.match(headers['content-security-policy'] ?? '', /default-src 'self'/);
    assert.equal(headers['permissions-policy'], 'camera=()');
    assert.equal(headers['referrer-policy'], undefined);
    assert.equal(headers['strict-transport-security'], undefined);
  }
  assert.equal((await raw(port, '/own')).headers['x-frame-options'], 'DENY');
  assert.throws(() => createApp({ handleSignals: false }).useSecurityHeaders({ frameOptions: 'a\r\nb: c' }));
});

test('serves HTTPS over HTTP/1.1 and HTTP/2', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guitar-framework-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [keyFile, certFile] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
  try {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', keyFile, '-out', certFile],
      { stdio: 'ignore' },
    );
  } catch {
    t.skip('openssl is needed to create a certificate');
    return;
  }
  const tls = { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile, 'utf8') };
  const { port } = await start(
    t,
    (app) => app.useSecurityHeaders().get('/', (req, res) => res.cookie('a', 'b').json([req.secure, req.protocol, req.hostname])),
    { tls },
  );
  const first = await new Promise<{ headers: NodeJS.Dict<string | string[]>; body: string }>((resolve, reject) => {
    https
      .get({ host: '127.0.0.1', port, ca: tls.cert, servername: 'localhost', headers: { host: 'localhost' }, checkServerIdentity: () => undefined }, (res) => {
        let body = '';
        res.setEncoding('utf8').on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ headers: res.headers, body }));
      })
      .on('error', reject);
  });
  assert.deepEqual(JSON.parse(first.body), [true, 'https', 'localhost']);
  assert.match(String(first.headers['set-cookie']), /; Secure/);
  assert.match(String(first.headers['strict-transport-security']), /max-age=/);

  const session = http2.connect(`https://127.0.0.1:${port}`, { ca: tls.cert, servername: 'localhost', checkServerIdentity: () => undefined });
  t.after(() => session.destroy());
  const stream = session.request({ ':path': '/', ':authority': 'localhost' });
  let body = '';
  for await (const chunk of stream.setEncoding('utf8')) body += chunk;
  assert.deepEqual(JSON.parse(body), [true, 'https', 'localhost']);

  assert.throws(() => createApp({ handleSignals: false, tls: { cert: 'nonsense', key: 'nonsense' } }));
});
