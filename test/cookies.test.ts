import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CookieOptions } from '../lib/index.js';
import { parseCookies, serializeCookie, signCookie, unsignCookie } from '../lib/cookies.js';
import { captureErrors, raw, start } from './helpers.js';

const SECRET = 'correct horse battery staple';
const OLD_SECRET = 'an older secret of enough length';

test('cookies have safe defaults', () => {
  assert.equal(serializeCookie('a', 'b', {}, false), 'a=b; Path=/; HttpOnly; SameSite=Lax');
  assert.equal(serializeCookie('a', 'b', {}, true), 'a=b; Path=/; HttpOnly; Secure; SameSite=Lax');
  assert.equal(
    serializeCookie(
      'a',
      'b',
      { maxAge: 90_500, expires: new Date(0), path: '/x', domain: 'example.com', httpOnly: false, sameSite: 'strict' },
      false,
    ),
    'a=b; Path=/x; Domain=example.com; Max-Age=90; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Strict',
  );
  assert.match(serializeCookie('a', 'b', { sameSite: 'none' }, false), /; Secure; SameSite=None/);
  assert.match(serializeCookie('__Host-a', 'b', {}, false), /; Secure/);
});

test('cookies cannot carry injected attributes or headers', () => {
  for (const name of ['', 'a b', 'a;b', 'a=b', 'a\r\nb', 'é', 'a,b', undefined as never]) {
    assert.throws(() => serializeCookie(name, 'x', {}, false), TypeError, JSON.stringify(name));
  }
  const cookie = serializeCookie('a', 'x; Domain=evil.example\r\nSet-Cookie: b=c, "é\0', {}, false);
  assert.match(cookie, /^a=[\w%.*!~'()-]+; Path=\/; HttpOnly; SameSite=Lax$/);

  const invalid: CookieOptions[] = [
    { path: '/x; Domain=evil.example' },
    { path: '/x\r\ny' },
    { path: 'x' },
    { domain: 'a.example; Secure' },
    { domain: 'a\nb' },
    { domain: '' },
    { sameSite: 'lax; Domain=x' as never },
    { sameSite: 'constructor' as never },
    { maxAge: NaN },
    { maxAge: '1; x' as never },
    { expires: new Date(NaN) },
    { expires: 'tomorrow; x' as never },
    { sameSite: 'none', secure: false },
  ];
  for (const options of invalid) assert.throws(() => serializeCookie('a', 'b', options, false), TypeError, JSON.stringify(options));
  assert.throws(() => serializeCookie('a', { toString: () => 'x' } as never, {}, false), TypeError);
  assert.throws(() => serializeCookie('__Host-a', 'b', { domain: 'example.com' }, true), TypeError);
  assert.throws(() => serializeCookie('__Secure-a', 'b', { secure: false }, true), TypeError);
});

test('parses the Cookie header without surprises', () => {
  const cookies = parseCookies('a=1; b="two"; c=x%20y; a=later; bad=%zz; __proto__=p; =x; novalue; d=e=f');
  assert.deepEqual({ ...cookies }, { a: '1', b: 'two', c: 'x y', bad: '%zz', ['__proto__']: 'p', d: 'e=f' });
  assert.equal(Object.getPrototypeOf(cookies), null);
  assert.deepEqual(Object.keys(parseCookies(undefined)), []);
});

test('signatures cover name and value, and keys rotate', () => {
  const signed = signCookie('session', 'user.1', [SECRET, OLD_SECRET]);
  assert.equal(unsignCookie('session', signed, [SECRET]), 'user.1');
  assert.equal(unsignCookie('session', signed, ['another secret, just as long', SECRET]), 'user.1');
  assert.equal(unsignCookie('session', signed, [OLD_SECRET]), undefined);
  assert.equal(unsignCookie('session', signed, []), undefined);
  assert.equal(unsignCookie('admin', signed, [SECRET]), undefined);
  const signature = signed.slice(signed.lastIndexOf('.') + 1);
  for (const forged of [
    `user.2.${signature}`,
    `user.1.${signature.slice(0, -1)}`,
    `user.1.${signature}=`,
    `user.1.${signature} `,
    'user.1.',
    'user.1',
    '',
    `.${signature}`,
  ]) {
    assert.equal(unsignCookie('session', forged, [SECRET]), undefined, forged);
  }
  assert.throws(() => signCookie('a', 'b', []), /secrets/);
});

test('sets, reads and clears cookies over HTTP', async (t) => {
  captureErrors(t);
  const { url, port } = await start(
    t,
    (app) => {
      app
        .get('/set', (_req, res) => res.cookie('plain', 'a b').cookie('session', 'u1', { signed: true }).send('ok'))
        .get('/read', (req, res) => res.json({ plain: req.cookies.plain, signed: req.signedCookies }))
        .get('/clear', (_req, res) => res.clearCookie('session', { path: '/x' }).end())
        .get('/inject', (req, res) => res.cookie('c', String(req.query.v)).end())
        .get('/inject-name', (req, res) => res.cookie(String(req.query.v), 'x').end());
    },
    { secrets: [SECRET] },
  );
  const [plain, session] = (await fetch(`${url}/set`)).headers.getSetCookie();
  assert.equal(plain, 'plain=a%20b; Path=/; HttpOnly; SameSite=Lax');
  const pair = session!.split(';')[0]!;
  const read = async (cookie: string) => (await fetch(`${url}/read`, { headers: { cookie } })).json();
  assert.deepEqual(await read(`plain=a%20b; ${pair}`), { plain: 'a b', signed: { session: 'u1' } });
  assert.deepEqual(await read(pair.replace('u1', 'u2')), { signed: {} });
  assert.deepEqual(await read(pair.replace('session', 'other')), { signed: {} });

  const cleared = (await fetch(`${url}/clear`)).headers.get('set-cookie') ?? '';
  assert.match(cleared, /^session=; Path=\/x; Max-Age=0; Expires=Thu, 01 Jan 1970/);

  const injected = await raw(port, '/inject?v=x%0d%0aX-Evil:%201%3b%20Domain=evil');
  assert.equal(injected.status, 200);
  assert.equal(injected.headers['x-evil'], undefined);
  assert.doesNotMatch(injected.headers['set-cookie'] ?? '', /; Domain/);
  const badName = await raw(port, '/inject-name?v=a%0d%0aX-Evil:%201');
  assert.equal(badName.status, 500);
  assert.equal(badName.headers['x-evil'], undefined);
  assert.deepEqual(JSON.parse(badName.body), { error: 'Internal Server Error' });
});

test('trusts X-Forwarded-Proto for Secure only when told to', async (t) => {
  for (const trustProxy of [false, true]) {
    const { url } = await start(t, (app) => app.get('/', (_req, res) => res.cookie('a', 'b').end()), { trustProxy });
    const res = await fetch(url, { headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(/; Secure/.test(res.headers.get('set-cookie') ?? ''), trustProxy);
  }
});
