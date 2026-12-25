// The smallest app, in JavaScript with ES modules.
//   node examples/hello-world-esm.mjs
import { createApp } from '../dist/index.js';

const app = createApp();

app.get('/', () => 'Hello, world!');

// A returned object is sent as JSON.
app.get('/hello/:name', (req) => ({ hello: req.params.name }));

const { port } = await app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1');
console.log(`Listening on http://localhost:${port}`);
