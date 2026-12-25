// Uploads with a size limit, stored under generated names, and a download route.
//   npx tsx examples/file-upload.ts, then open http://localhost:3000
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp, csrf, HttpError } from '../lib/index.js';

const MAX_BYTES = 5 * 1024 * 1024;

const page = `<!doctype html>
<meta charset="utf-8">
<title>Upload</title>
<form method="post" action="/files" enctype="multipart/form-data">
  <input type="file" name="file" required> <button>Upload</button>
</form>`;

async function main(): Promise<void> {
  // A private directory outside anything that is served as static files.
  const directory = await mkdtemp(path.join(os.tmpdir(), 'uploads-'));
  /** Original names by id. A real app would keep them in a database. */
  const names = new Map<string, string>();

  // Larger bodies get a 413 before any JavaScript runs. Uploads are held in memory while they are
  // read, so keep the limit low. It includes the multipart framing.
  const app = createApp({ bodyLimit: MAX_BYTES });
  app.rateLimit({ max: 60, windowMs: 60_000 });
  app.use(csrf());
  app.onClose(() => rm(directory, { recursive: true, force: true }));

  app.get('/', (_req, res) => res.html(page));

  app.post('/files', async (req, res) => {
    const file = (await req.formData()).get('file');
    if (!(file instanceof File) || file.size === 0) throw new HttpError(400, 'Expected a file in the field "file"');

    // The client's name is never used as a path; it is only suggested again on download.
    const id = randomUUID();
    await writeFile(path.join(directory, id), Buffer.from(await file.arrayBuffer()), { flag: 'wx', mode: 0o600 });
    names.set(id, file.name);
    res.status(201).header('location', `/files/${id}`).json({ id, name: file.name, size: file.size });
  });

  app.get('/files/:id', (req, res) => {
    const name = names.get(req.params.id);
    if (name === undefined) throw new HttpError(404, 'No such file');
    // Always an attachment: showing an uploaded HTML or SVG file would run its scripts on this site.
    res.header('x-content-type-options', 'nosniff');
    return res.download(req.params.id, name, { root: directory });
  });

  const { port } = await app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1');
  console.log(`Listening on http://localhost:${port}, storing files in ${directory}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
