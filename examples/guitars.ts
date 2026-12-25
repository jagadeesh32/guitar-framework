// A guitar catalogue: a browser page and the JSON API behind it.
//   npx tsx examples/guitars.ts
//   curl localhost:3000/api/guitars
import { createApp, HttpError, logger } from '../lib/index.js';

interface Guitar {
  id: number;
  name: string;
  strings: number;
}

const guitars = new Map<number, Guitar>([
  [1, { id: 1, name: 'Classical', strings: 6 }],
  [2, { id: 2, name: 'Bass', strings: 4 }],
]);
let nextId = 3;

function findGuitar(id: string): Guitar {
  const guitar = guitars.get(Number(id));
  if (guitar === undefined) throw new HttpError(404, `No guitar with id ${id}`);
  return guitar;
}

// textContent, not innerHTML: names come from users.
const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Guitars</title>
<h1>Guitars</h1>
<ul id="list"></ul>
<form id="form">
  <input name="name" placeholder="Name" aria-label="Name" required>
  <input name="strings" type="number" min="1" max="18" value="6" aria-label="Strings" required>
  <button>Add</button>
</form>
<script>
  const list = document.getElementById('list');
  const form = document.getElementById('form');
  async function refresh() {
    const guitars = await (await fetch('/api/guitars')).json();
    list.replaceChildren(...guitars.map((guitar) => {
      const item = document.createElement('li');
      item.textContent = guitar.name + ' (' + guitar.strings + ' strings)';
      return item;
    }));
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const response = await fetch('/api/guitars', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: form.elements.name.value, strings: Number(form.elements.strings.value) }),
    });
    if (!response.ok) return alert((await response.json()).error);
    form.reset();
    await refresh();
  });
  refresh();
</script>
</html>`;

const app = createApp();
app.use(logger());

app.get('/', (_req, res) => {
  res.html(page);
});

app.get('/api/guitars', () => [...guitars.values()]);

app.get('/api/guitars/:id', (req) => findGuitar(req.params.id));

app.post('/api/guitars', (req, res) => {
  const { name, strings } = req.body ?? {};
  if (typeof name !== 'string' || name.trim() === '') throw new HttpError(400, 'A name is required');
  if (!Number.isInteger(strings) || strings < 1 || strings > 18) {
    throw new HttpError(400, 'strings must be a whole number from 1 to 18');
  }
  const guitar: Guitar = { id: nextId++, name: name.trim(), strings };
  guitars.set(guitar.id, guitar);
  res.status(201).header('location', `/api/guitars/${guitar.id}`).json(guitar);
});

app.delete('/api/guitars/:id', (req, res) => {
  guitars.delete(findGuitar(req.params.id).id);
  res.status(204).end();
});

void app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', ({ port }) => {
  console.log(`Listening on http://localhost:${port}`);
});
