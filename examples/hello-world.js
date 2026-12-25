// The smallest app, in JavaScript with CommonJS.
//   node examples/hello-world.js
const { createApp } = require('../dist/index.js');

const app = createApp();

app.get('/', () => 'Hello, world!');

// A returned object is sent as JSON.
app.get('/hello/:name', (req) => ({ hello: req.params.name }));

app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', ({ port }) => {
  console.log(`Listening on http://localhost:${port}`);
});
