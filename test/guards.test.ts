// Tries to get past path-scoped middleware the way an attacker would.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApp, createRouter, HttpError, type GuitarApp } from '../lib/index.js';
import { raw, start } from './helpers.js';

const deny = () => {
  throw new HttpError(401);
};

/** Handlers reveal the parameters, as a handler that uses them for access would. */
function configure(app: GuitarApp): void {
  app.use('/admin', deny);
  app.use('/files/private', deny);
  const admin = createRouter().get('/', () => 'SECRET').get('/users/:id', () => 'SECRET').post('/users', () => 'SECRET');
  app.use('/admin', admin);
  app.get('/:section', (req) => `SECRET ${req.params.section}`);
  app.get('/:section/users', (req) => `SECRET ${req.params.section}`);
  app.get('/files/*path', (req) => `SECRET ${req.params.path}`);
  app.get('/open/:id', () => 'open');
}

const targets = [
  '/admin',
  '/admin/',
  '/admin?x=/public',
  '/admin/users',
  '/admin/users/1',
  '/admin/users/1/',
  '/ADMIN',
  '/Admin/users',
  '/%61dmin',
  '/%61%64%6d%69%6e/users',
  '/%41dmin',
  '/admin%2Fusers',
  '/admin%2fusers%2f1',
  '/admin%2F',
  '/%2Fadmin',
  '/%2E%2Fadmin',
  '/x%2F..%2Fadmin',
  '/admin%5Cusers',
  '//admin',
  '//admin//users',
  '/./admin',
  '/%2e/admin',
  '/open/../admin',
  '/open/%2e%2e/admin',
  '/admin/./users',
  '/admin/nothing-here',
  '/files/private',
  '/files/private/key',
  '/files//private/key',
  '/files/private%2Fkey',
  '/files/%70rivate/key',
  '/files/PRIVATE/key',
  '/files/./private/key',
  '/files/x/../private/key',
  '/files/x/%2e%2e/private/key',
  '/files/x%2F..%2Fprivate%2Fkey',
  '/files/..%2fadmin',
  'http://x/admin',
];

for (const trailingSlash of ['strict', 'ignore'] as const) {
  test(`guards cannot be bypassed (trailingSlash: ${trailingSlash})`, async (t) => {
    const { port } = await start(t, configure, { trailingSlash });
    await Promise.all(
      targets.flatMap((target) =>
        ['GET', 'HEAD', 'POST'].map(async (method) => {
          const res = await raw(port, target, { method });
          assert.ok(res.status >= 400, `${method} ${target} gave ${res.status}`);
          assert.doesNotMatch(res.body, /SECRET/, `${method} ${target}`);
        }),
      ),
    );
    // Everything else is still reachable, so the guard is not simply refusing all requests.
    assert.match((await raw(port, '/administrator')).body, /SECRET administrator/);
    assert.match((await raw(port, '/files/public/key')).body, /SECRET public\/key/);
    assert.equal((await raw(port, '/open/1')).body, 'open');
    assert.equal((await raw(port, '/open/1/')).status, trailingSlash === 'ignore' ? 200 : 404);
  });
}

test('a guard on a parameterised mount covers every way to reach it', async (t) => {
  const { port } = await start(t, (app) => {
    const settings = createRouter();
    settings.use(deny).get('/', () => 'SECRET');
    app.use('/orgs/:org/settings', settings);
    app.get('/orgs/:org/:page', (req) => `SECRET ${req.params.page}`);
    app.use('/teams/:team/settings', deny);
    app.get('/teams/*rest', (req) => `SECRET ${req.params.rest}`);
  });
  for (const target of [
    '/orgs/a/settings',
    '/orgs/a/Settings',
    '/orgs/a/%73ettings',
    '/orgs/a%2Fb/settings',
    '/orgs/a/settings/x',
    '/orgs/a%2Fsettings',
    '/orgs/a//settings',
    '/orgs/a/settings%2Fx',
  ]) {
    for (const path of [target, target.replace('/orgs', '/teams')]) {
      const res = await raw(port, path);
      assert.equal(res.status, 401, `${path}: ${res.body}`);
    }
  }
  assert.equal((await raw(port, '/teams/a/b/c')).body, 'SECRET a/b/c');
  assert.equal((await raw(port, '/orgs/a/about')).body, 'SECRET about');
});

test('a method override header does not exist', async (t) => {
  const { port } = await start(t, (app) => app.get('/x', () => 'get').delete('/x', deny));
  assert.equal((await raw(port, '/x', { headers: { 'x-http-method-override': 'DELETE' } })).body, 'get');
});

test('listen refuses static mounts that a guard seems to protect', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guitar-framework-guards-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'file');
  const attempts: [string, (app: GuitarApp) => void][] = [
    ['/private', (app) => app.use('/private', deny)],
    ['/private/files', (app) => app.use('/private', deny)],
    ['/', (app) => app.use('/private', deny)],
    ['/Private', (app) => app.use('/private', deny)],
    ['/private', (app) => app.use('/private', createRouter().use(deny))],
  ];
  for (const [prefix, guard] of attempts) {
    const app = createApp({ handleSignals: false });
    app.serveStatic(prefix, dir);
    guard(app);
    await assert.rejects(app.listen(0, '127.0.0.1'), /does not protect the static files/, prefix);
    await app.close();
  }
  const { url } = await start(t, (app) => {
    app.use('/private', deny).serveStatic('/private', dir, { public: true }).serveStatic('/other', dir);
  });
  assert.equal(await (await fetch(`${url}/private/a.txt`)).text(), 'file');
  assert.equal(await (await fetch(`${url}/other/a.txt`)).text(), 'file');
});
