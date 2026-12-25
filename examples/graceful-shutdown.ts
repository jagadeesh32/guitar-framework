// Finishes open requests on SIGINT or SIGTERM, then closes a resource.
//   npx tsx examples/graceful-shutdown.ts
//   Request /slow, press Ctrl-C while it runs, and it still gets its answer.
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../lib/index.js';

async function main(): Promise<void> {
  // An audit log stands in for a database pool or a message queue.
  const file = path.join(os.tmpdir(), `audit-${process.pid}.log`);
  const audit = await open(file, 'a', 0o600);

  // The app handles the signals itself. Requests get up to 5 seconds; a second signal exits at once.
  const app = createApp({ shutdownGraceMs: 5_000 });

  app.get('/slow', async () => {
    console.log('Request started');
    await sleep(2_000);
    // Still open during the shutdown, because onClose waits for the requests.
    await audit.appendFile(`${new Date().toISOString()} slow request\n`);
    return { done: true };
  });

  // Runs after the last request. With several hooks, the last one added runs first.
  app.onClose(async () => {
    await audit.sync();
    await audit.close();
    console.log(`Closed ${file}`);
  });

  const { port } = await app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1');
  console.log(`Listening on http://localhost:${port}, process ${process.pid}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
