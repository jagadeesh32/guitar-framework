// Server-sent events: one timer feeds all clients, and stops when the last one has left.
//   npx tsx examples/streaming-sse.ts, then open http://localhost:3000
import os from 'node:os';
import { createApp, type SseStream } from '../lib/index.js';

const MAX_CLIENTS = 1000;

const page = `<!doctype html>
<meta charset="utf-8">
<title>Server load</title>
<p>Load average: <strong id="load">waiting</strong> <small id="state"></small></p>
<script>
  // EventSource reconnects by itself.
  const source = new EventSource('/events')
  const show = (id, text) => { document.getElementById(id).textContent = text }
  source.addEventListener('load', (event) => show('load', JSON.parse(event.data).load.toFixed(2)))
  source.onopen = () => show('state', 'connected')
  source.onerror = () => show('state', 'reconnecting')
</script>`;

const clients = new Set<SseStream>();
let timer: NodeJS.Timeout | undefined;
let lastId = 0;

function publish(): void {
  const event = { event: 'load', id: ++lastId, data: { load: os.loadavg()[0], clients: clients.size } };
  // Not awaited: a client that reads too slowly is cut off instead of holding up the others.
  for (const client of clients) void client.send(event);
}

const app = createApp();

app.get('/', (_req, res) => res.html(page));

app.get('/events', (_req, res) => {
  if (clients.size >= MAX_CLIENTS) {
    res.status(503).header('retry-after', '30').json({ error: 'Too many clients' });
    return;
  }
  const client = res.sse();
  clients.add(client);
  void client.send({ retry: 2_000 });
  timer ??= setInterval(publish, 1_000);
  console.log(`Client connected, ${clients.size} open`);

  // Runs when the client disconnects, and also when the app closes.
  client.onClose(() => {
    clients.delete(client);
    if (clients.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
    console.log(`Client left, ${clients.size} open`);
  });
});

void app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', ({ port }) => {
  console.log(`Listening on http://localhost:${port}`);
});
