import { isThenable, type AppContext } from './internal.js';
import { logError } from './errors.js';
import type { GuitarRequest } from './request.js';
import type { GuitarResponse } from './response.js';
import { covers, isPlain, type Scope } from './scope.js';
import type { Handler, Middleware, Next } from './types.js';

export interface Step {
  run: Middleware;
  /** Checked for each request; absent when the route pattern already decided that the step runs. */
  scope: Scope | undefined;
  /** The route pattern rules the scope out unless the request path is an unusual one. */
  unusualOnly?: boolean;
}

function applies(step: Step, path: string): boolean {
  if (step.scope === undefined) return true;
  return !(step.unusualOnly && isPlain(path)) && covers(step.scope, path);
}

/** The end of a chain. Never throws, and its promise never rejects. */
export type Terminal = (req: GuitarRequest, res: GuitarResponse) => Promise<void> | undefined;

const RESOLVED: Promise<void> = Promise.resolve();

/** Builds the function that runs `steps` and then `terminal`. */
export function compileChain(app: AppContext, steps: readonly Step[], terminal: Terminal): Terminal {
  if (steps.length === 0) return terminal;
  return (req, res) => runFrom(app, steps, terminal, 0, req, res);
}

function runFrom(
  app: AppContext,
  steps: readonly Step[],
  terminal: Terminal,
  index: number,
  req: GuitarRequest,
  res: GuitarResponse,
): Promise<void> | undefined {
  let step = steps[index];
  while (step !== undefined && !applies(step, req.path)) step = steps[++index];
  if (step === undefined) return terminal(req, res);

  let below: Promise<void> | undefined;
  const next = createNext(app, req, res, () => (below = runFrom(app, steps, terminal, index + 1, req, res)));
  let result: unknown;
  try {
    result = step.run(req, res, next);
  } catch (err) {
    return app.fail(err, req, res);
  }
  // Most middleware returns nothing or what next() gave it; only its own promises need watching.
  if (result === undefined || result === RESOLVED || result === below || !isThenable(result)) return below;
  return settle(app, result, req, res);
}

async function settle(
  app: AppContext,
  pending: PromiseLike<unknown>,
  req: GuitarRequest,
  res: GuitarResponse,
): Promise<void> {
  try {
    await pending;
  } catch (err) {
    await app.fail(err, req, res);
  }
}

/** A `next` that works once, and never lets a request continue that was already answered. */
function createNext(
  app: AppContext,
  req: GuitarRequest,
  res: GuitarResponse,
  proceed: () => Promise<void> | undefined,
): Next {
  let used = false;
  return (err) => {
    if (used) return app.fail(new Error('next() was called more than once by the same middleware'), req, res) ?? RESOLVED;
    used = true;
    if (err !== undefined && err !== null) return app.fail(err, req, res) ?? RESOLVED;
    if (res.headersSent || res._failing) {
      logError(
        `${req.method} ${req.path}`,
        new Error('next() was called after the response was sent; the rest of the chain was skipped'),
      );
      return RESOLVED;
    }
    return proceed() ?? RESOLVED;
  };
}

/** Gives handlers that declare a third parameter a `next`; without an error it means "not found". */
export function withNext(app: AppContext, handler: Handler<any, any, any, any>): Handler {
  if (handler.length < 3) return handler;
  return (req, res) => {
    let rest: Promise<void> | undefined;
    const next = createNext(app, req, res, () => app.notFound(req, res));
    const result = handler(req, res, (err) => (rest = next(err)));
    if (!isThenable(result)) return result;
    // Whoever next() handed the request to answers it, not this handler.
    return Promise.resolve(result).then(async (value) => {
      if (value === undefined) await rest;
      return value;
    });
  };
}
