// A chat over WebSocket, with a read-only feed over server-sent events.
//   npx tsx examples/chat.ts, then open http://localhost:3000 in two windows
import { createApp, HttpError, type GuitarSocket, type SseStream } from '../lib/index.js';

const MAX_MESSAGE = 500;

const page = `<!doctype html>
<meta charset="utf-8">
<title>Chat</title>
<ul id="log"></ul>
<form id="form"><input id="text" autocomplete="off" maxlength="${MAX_MESSAGE}"> <button>Send</button></form>
<script>
  const name = prompt('Your name') || 'guest'
  const socket = new WebSocket(location.origin.replace('http', 'ws') + '/chat?name=' + encodeURIComponent(name))
  const show = (text) => {
    const item = document.createElement('li')
    item.textContent = text
    document.getElementById('log').append(item)
  }
  socket.onmessage = (event) => {
    const { from, text } = JSON.parse(event.data)
    show(from + ': ' + text)
  }
  socket.onclose = (event) => show('Disconnected ' + event.reason)
  document.getElementById('form').onsubmit = (event) => {
    event.preventDefault()
    const input = document.getElementById('text')
    socket.send(input.value)
    input.value = ''
  }
</script>`;

const members = new Set<GuitarSocket>();
const watchers = new Set<SseStream>();
let lastId = 0;

function broadcast(from: string, text: string): void {
  for (const member of members) member.json({ from, text });
  lastId++;
  for (const watcher of watchers) void watcher.send({ event: 'message', id: lastId, data: { from, text } });
}

const app = createApp();

app.get('/', (_req, res) => res.html(page));

app.ws(
  '/chat',
  {
    // Runs before the socket opens. Refusing here closes it with code 1008.
    upgrade: (req, _res, next) => {
      const { name } = req.query;
      if (typeof name !== 'string' || !/^[\p{L}\p{N} _-]{1,30}$/u.test(name)) throw new HttpError(400, 'Invalid name');
      req.state.name = name;
      return next();
    },
    open: (socket, req) => {
      members.add(socket);
      broadcast('server', `${req.state.name} joined`);
    },
    message: (socket, data) => {
      if (typeof data === 'string' && data !== '') broadcast(socket.req.state.name, data.slice(0, MAX_MESSAGE));
    },
    close: (socket) => {
      members.delete(socket);
      broadcast('server', `${socket.req.state.name} left`);
    },
  },
  { maxPayload: 4 * 1024 },
);

// curl -N localhost:3000/feed
app.get('/feed', (_req, res) => {
  const events = res.sse();
  watchers.add(events);
  events.onClose(() => watchers.delete(events));
});

void app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', ({ port }) => {
  console.log(`Chat on http://localhost:${port}`);
});
