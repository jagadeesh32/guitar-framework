import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coverage, covers, overlaps, parseScope } from '../lib/scope.js';

test('decides coverage from the route pattern where it can', () => {
  const cases: [string, string, string][] = [
    ['/', '/anything/:id', 'always'],
    ['/admin', '/admin', 'always'],
    ['/admin', '/admin/users/:id', 'always'],
    ['/admin/', '/ADMIN/x', 'always'],
    ['/Admin', '/admin', 'always'],
    ['/admin', '//admin//x', 'always'],
    ['/admin', '/administrator', 'never'],
    ['/admin', '/public/:id', 'unusual'],
    ['/admin', '/public/x', 'never'],
    ['/admin/x', '/admin', 'never'],
    ['/admin', '/:section', 'maybe'],
    ['/admin', '/:section/x', 'maybe'],
    ['/admin', '/*path', 'maybe'],
    ['/files/private', '/files/*path', 'maybe'],
    ['/admin', '/files/*path', 'unusual'],
    ['/admin/x', '/:a', 'maybe'],
    ['/a/b/x', '/:p/y', 'maybe'],
    ['/orgs/:o/b', '/orgs/:o/c', 'unusual'],
    ['/admin', '/%61dmin', 'maybe'],
    ['/user-1', '/user-:id', 'maybe'],
    ['/orgs/:org', '/orgs/:id/users', 'always'],
    ['/orgs/:org', '/orgs/acme', 'always'],
    ['/orgs/:org', '/orgs', 'never'],
    ['/user-:id', '/user-5/x', 'always'],
    ['/user-:id', '/:any', 'maybe'],
  ];
  for (const [scope, route, expected] of cases) {
    assert.equal(coverage(parseScope(scope), route), expected, `${scope} on ${route}`);
  }
});

test('a request path is read in every way a handler could read it', () => {
  const inside = [
    ['/admin', '/admin'],
    ['/admin', '/admin/'],
    ['/admin', '/%61dmin/x'],
    ['/admin', '/%41DMIN/x'],
    ['/admin', '//admin/x'],
    ['/admin', '/admin%2Fx'],
    ['/admin', '/%2fadmin'],
    ['/admin', '/./admin'],
    ['/admin', '/x/../admin/y'],
    ['/admin', '/x/%2e%2e/admin'],
    ['/admin', '/x%2F..%2Fadmin'],
    ['/admin', '/x/..%5cadmin'],
    ['/admin', '/admin/../x'],
    ['/admin', '/admin%zz/../admin'],
    ['/files/private', '/files/private%2Fsecret'],
    ['/files/private', '/files//private/secret'],
    ['/a/:x/b', '/a/p%2Fq/b'],
    ['/a/:x/b', '/a/p%2Fq/b%2Fc'],
    ['/a/:x/b', '/a/1/b'],
    ['/user-:id/b', '/user-1%2Fz/b'],
  ];
  const outside = [
    ['/admin', '/'],
    ['/admin', '/administrator'],
    ['/admin', '/x/admin'],
    ['/admin', '/%2561dmin'],
    ['/a/:x/b', '/a/b'],
    ['/a/:x/b', '/a/p/q/b'],
    ['/user-:id', '/user-'],
  ];
  for (const [scope, path] of inside) assert.ok(covers(parseScope(scope!), path!), `${scope} should cover ${path}`);
  for (const [scope, path] of outside) assert.ok(!covers(parseScope(scope!), path!), `${scope} should not cover ${path}`);
});

test('matching stays fast for paths built to be slow', () => {
  const scope = parseScope('/:a/:b/:c/:d/x');
  const started = performance.now();
  assert.equal(covers(scope, `/${'y%2F'.repeat(20_000)}`), false);
  assert.ok(performance.now() - started < 1_000);
});

test('static mounts overlap in both directions', () => {
  assert.ok(overlaps(parseScope('/admin'), '/admin/files'));
  assert.ok(overlaps(parseScope('/admin/files'), '/admin'));
  assert.ok(overlaps(parseScope('/admin'), '/'));
  assert.ok(overlaps(parseScope('/ADMIN'), '/admin/'));
  assert.ok(!overlaps(parseScope('/admin'), '/public'));
});

test('rejects scopes that would not mean what they say', () => {
  for (const path of ['admin', '/admin/*', '/a?b', '', '/:a:b']) assert.throws(() => parseScope(path), TypeError, path);
});
