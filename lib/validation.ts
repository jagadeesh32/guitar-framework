import type { Terminal } from './chain.js';
import { ValidationError, type ValidationIssue, type ValidationLocation } from './errors.js';
import { isThenable, noop, type AppContext } from './internal.js';
import type { GuitarRequest } from './request.js';
import type { GuitarResponse } from './response.js';
import type { Handler, RouteSchemas, StandardResult, StandardSchema } from './types.js';

const LOCATIONS = ['params', 'query', 'headers', 'body'] as const satisfies ValidationLocation[];
const KEYS = new Set<string>([...LOCATIONS, 'response']);

/** Checks the schemas when a route is registered, so that a typo cannot switch validation off. */
export function checkSchemas(schemas: RouteSchemas): void {
  for (const [key, schema] of Object.entries(schemas)) {
    if (!KEYS.has(key)) throw new TypeError(`Unknown route option "${key}"`);
    if (typeof (schema as StandardSchema | undefined)?.['~standard']?.validate !== 'function') {
      throw new TypeError(`Route option "${key}" is not a Standard Schema validator`);
    }
  }
}

function issuesOf(location: ValidationLocation, result: StandardResult<unknown>): ValidationIssue[] {
  return (result.issues ?? []).map(({ message, path }) => ({
    in: location,
    path: (path ?? []).map((part) => {
      const key = typeof part === 'object' ? part.key : part;
      return typeof key === 'symbol' ? String(key) : key;
    }),
    message,
  }));
}

/** Validates the request, then calls the handler with the schemas' outputs in place. */
export function validated(app: AppContext, schemas: RouteSchemas, handler: Handler): Terminal {
  const parts = LOCATIONS.flatMap((location) => {
    const schema = schemas[location] as StandardSchema | undefined;
    return schema === undefined ? [] : [{ location, schema: schema['~standard'] }];
  });
  const check = schemas.response === undefined ? undefined : responseCheck(schemas.response);

  const accept = (req: GuitarRequest, results: StandardResult<unknown>[]): void => {
    const issues = results.flatMap((result, i) => issuesOf(parts[i]!.location, result));
    if (issues.length > 0) throw new ValidationError(issues);
    results.forEach((result, i) => {
      if (result.issues === undefined) req._setValidated(parts[i]!.location, result.value);
    });
  };

  return (req, res) => {
    if (check !== undefined) res._setCheck(check);
    try {
      const results: (StandardResult<unknown> | Promise<StandardResult<unknown>>)[] = [];
      for (const { location, schema } of parts) {
        const result = schema.validate(req[location]);
        // Marked as handled at once: a later part may fail before anyone awaits this one.
        if (isThenable(result)) Promise.resolve(result).catch(noop);
        results.push(result);
      }
      if (results.some(isThenable)) return finishAsync(req, res, results);
      accept(req, results as StandardResult<unknown>[]);
    } catch (err) {
      return app.fail(err, req, res);
    }
    return app.invoke(handler, req, res);
  };

  async function finishAsync(
    req: GuitarRequest,
    res: GuitarResponse,
    results: (StandardResult<unknown> | Promise<StandardResult<unknown>>)[],
  ): Promise<void> {
    try {
      accept(req, await Promise.all(results));
    } catch (err) {
      await app.fail(err, req, res);
      return;
    }
    await app.invoke(handler, req, res);
  }
}

function responseCheck(schema: StandardSchema): (value: unknown) => unknown {
  return (value) => {
    const result = schema['~standard'].validate(value);
    if (isThenable(result)) {
      Promise.resolve(result).catch(noop);
      throw new TypeError('A response schema must validate synchronously');
    }
    const { issues } = result;
    if (issues !== undefined) {
      const details = issues.map(({ message, path }) => `${(path ?? []).map((p) => String(typeof p === 'object' ? p.key : p)).join('.')}: ${message}`);
      throw new Error(`The response does not match its schema (${details.join('; ')})`);
    }
    return (result as { value: unknown }).value;
  };
}
