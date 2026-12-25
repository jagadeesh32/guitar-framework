// Checked by `npm run typecheck`: a @ts-expect-error without an error fails the build.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createApp,
  createRouter,
  type GuitarRequest,
  type Middleware,
  type Plugin,
  type RouteParams,
  type StandardSchema,
} from '../lib/index.js';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const expectType = <T extends true>(..._: T[]): void => undefined;

declare const userSchema: StandardSchema<{ name: string }, { name: string; id: number }>;
declare const pageSchema: StandardSchema<unknown, { page: number }>;

/** Never called; only its types matter. */
function typeChecks(): void {
  expectType<Equal<RouteParams<'/a/:x/b/:y'>, { x: string; y: string }>>();
  expectType<Equal<RouteParams<'/files/*path'>, { path: string }>>();
  expectType<Equal<RouteParams<'/user-:id.json'>, { id: string }>>();
  expectType<Equal<RouteParams<string>, Record<string, string>>>();

  const app = createApp();
  const pass: Middleware = (_req, _res, next) => next();

  app.get('/users/:id', (req) => {
    const id: string = req.params.id;
    // @ts-expect-error not a parameter of this path
    req.params.name;
    return id;
  });
  app.get('/users/:id', pass, (req, _res, next) => {
    expectType<Equal<typeof req.params, { id: string }>>();
    void next(new Error('x'));
  });
  app.post('/users/:id', { body: userSchema, query: pageSchema }, pass, (req) => {
    expectType<Equal<typeof req.body, { name: string; id: number }>>();
    expectType<Equal<typeof req.query, { page: number }>>();
    expectType<Equal<typeof req.params, { id: string }>>();
    // @ts-expect-error the output has no such property
    req.body.other;
  });
  app.post('/a', { params: pageSchema }, (req) => {
    const page: number = req.params.page;
    const query: string | string[] | undefined = req.query.any;
    return [page, query];
  });
  // @ts-expect-error unknown schema key
  app.post('/a', { boddy: userSchema }, () => 'x');
  // @ts-expect-error not a Standard Schema
  app.post('/a', { body: {} }, () => 'x');
  // @ts-expect-error a handler is required
  app.get('/a');

  createRouter()
    .route('/things/:thing')
    .get((req) => req.params.thing)
    .put({ body: userSchema }, (req) => req.body.id.toFixed())
    // @ts-expect-error not a parameter of this path
    .delete((req) => req.params.other);

  app.ws('/rooms/:room', {
    open: (socket) => socket.send(socket.req.params.room),
    // @ts-expect-error not a parameter of this path
    close: (socket) => socket.req.params.other,
  });

  const plugin: Plugin<{ url: string }> = (instance, { url }) => void instance.get('/x', () => url);
  app.register(plugin, { url: 'x' });
  // @ts-expect-error wrong option type
  app.register(plugin, { url: 1 });
  app.register((instance) => void instance.get('/y', () => 'y'));

  app.get('/res', (req, res) => {
    res.cookie('a', 'b', { sameSite: 'strict', maxAge: 1000 }).status(201).json({});
    // @ts-expect-error invalid attribute
    res.cookie('a', 'b', { sameSite: 'sometimes' });
    // @ts-expect-error json() ends the chain
    res.json({}).status(1);
    // @ts-expect-error the method is read-only
    req.method = 'GET';
  });
  // @ts-expect-error objects would be shared by all requests
  app.decorateRequest('list', []);
  // @ts-expect-error there is no such mode
  createApp({ trailingSlash: 'sometimes' });

  const helper = (req: GuitarRequest): string => req.path;
  app.get('/helper/:id', (req) => helper(req));
}

test('type checks compile', () => assert.equal(typeof typeChecks, 'function'));
