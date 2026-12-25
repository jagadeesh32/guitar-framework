// A plugin that opens a resource, decorates requests and responses, and cleans up on close.
//   npx tsx examples/plugin.ts
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp, HttpError, type Plugin } from '../lib/index.js';

/** Stands in for a real database client. */
class Database {
  static async connect(url: string): Promise<Database> {
    await sleep(10);
    console.log(`Connected to ${url}`);
    return new Database();
  }

  async findUser(id: string): Promise<{ id: string; name: string } | undefined> {
    return id === '1' ? { id, name: 'Ada Lovelace' } : undefined;
  }

  async close(): Promise<void> {
    console.log('Database closed');
  }
}

// In your own project, write the package name instead: declare module 'guitar-framework'.
declare module '../lib/index.js' {
  interface RequestDecorations {
    db: Database;
  }
  interface ResponseDecorations {
    /** Sends `value`, or a 404 when there is none. */
    found(value: unknown): void;
  }
}

const database: Plugin<{ url: string }> = async (app, { url }) => {
  // listen() waits for this, and fails if it fails.
  const db = await Database.connect(url);
  app
    .decorateRequest('db', { get: () => db })
    .decorateResponse('found', function (value: unknown) {
      if (value === undefined) throw new HttpError(404);
      this.json(value);
    })
    .onClose(() => db.close());
};

const timing: Plugin = (app) => {
  app.onResponse((req, res, ms) => console.log(`${req.method} ${req.path} ${res.statusCode} in ${ms.toFixed(1)} ms`));
};

const app = createApp();
app.register(database, { url: 'memory://example' });
app.register(timing);

app.get('/users/:id', async (req, res) => res.found(await req.db.findUser(req.params.id)));

void app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', ({ port }) => {
  console.log(`Try http://localhost:${port}/users/1`);
});
