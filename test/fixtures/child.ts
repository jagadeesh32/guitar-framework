// Child process for the shutdown tests. Prints its port, then "request" when a request arrives.
import { createApp } from '../../lib/index.js';

const app = createApp({ shutdownGraceMs: 20_000 });
const hold = Number(process.argv[2]);

app.get('/hold', (_req, res) => {
  console.log('request');
  if (hold > 0) setTimeout(() => res.send('drained'), hold);
});
app.get('/close', (_req, res) => {
  res.send('closing');
  void app.close();
});

// Used on Windows, where the parent cannot send a signal.
process.on('message', (signal: NodeJS.Signals) => process.emit(signal));
process.channel?.unref();

void app.listen(0, '127.0.0.1', ({ port }) => console.log(port));
