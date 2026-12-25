// Validates the body, query and response of a route. Invalid requests get a 422 listing the issues.
//   npx tsx examples/validation.ts
import { createApp, type StandardIssue, type StandardSchema } from '../lib/index.js';

/**
 * Makes a Standard Schema validator from a function that reports issues or returns the output.
 *
 * With zod (or valibot, or arktype) you would not need this. Their schemas go straight into the
 * route options, and `req.body` gets its type from them too:
 *
 *   const newProduct = z.object({ name: z.string().trim().min(1).max(100), price: z.number().positive() });
 *   app.post('/products', { body: newProduct }, handler);
 */
function schema<Output>(
  check: (input: Record<string, unknown>, fail: (field: string, message: string) => void) => Output,
): StandardSchema<unknown, Output> {
  return {
    '~standard': {
      version: 1,
      vendor: 'example',
      validate: (value) => {
        if (typeof value !== 'object' || value === null) return { issues: [{ message: 'Expected an object' }] };
        const issues: StandardIssue[] = [];
        const output = check(value as Record<string, unknown>, (field, message) => issues.push({ message, path: [field] }));
        return issues.length > 0 ? { issues } : { value: output };
      },
    },
  };
}

interface NewProduct {
  name: string;
  price: number;
}

interface Product extends NewProduct {
  id: number;
}

// Only the listed fields are returned, so anything else the client sends is dropped.
const newProduct = schema<NewProduct>(({ name, price }, fail) => {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed === '' || trimmed.length > 100) fail('name', 'Expected 1 to 100 characters');
  if (typeof price !== 'number' || !(price > 0)) fail('price', 'Expected a positive number');
  return { name: trimmed, price: price as number };
});

// Query values arrive as strings. The handler sees the output, here a number with a default.
const page = schema<{ limit: number }>(({ limit = '10' }, fail) => {
  const number = typeof limit === 'string' && /^\d{1,3}$/.test(limit) ? Number(limit) : 0;
  if (number < 1 || number > 100) fail('limit', 'Expected a number from 1 to 100');
  return { limit: number };
});

// A response schema keeps internal fields, such as `supplier` below, from leaking.
const publicProduct = schema<Product>(({ id, name, price }, fail) => {
  if (typeof id !== 'number') fail('id', 'Expected a number');
  return { id: id as number, name: name as string, price: price as number };
});

const products: (Product & { supplier: string })[] = [];

const app = createApp();

app.post('/products', { body: newProduct, response: publicProduct }, (req, res) => {
  const product = { id: products.length + 1, ...req.body, supplier: 'internal' };
  products.push(product);
  res.status(201).json(product);
});

app.get('/products', { query: page }, (req) =>
  products.slice(0, req.query.limit).map(({ id, name, price }) => ({ id, name, price })),
);

void app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', ({ port }) => {
  console.log(`Listening on http://localhost:${port}`);
});
