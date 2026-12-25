// A small JSON API: router, bearer authentication, validation and signed cookies.
//   API_TOKEN=my-local-token npx tsx examples/rest-api.ts
//   curl -H 'Authorization: Bearer my-local-token' localhost:3000/api/notes
import { randomBytes, randomUUID } from 'node:crypto';
import {
  bearerAuth,
  createApp,
  createRouter,
  csrf,
  HttpError,
  logger,
  requestId,
  type StandardIssue,
  type StandardSchema,
} from '../lib/index.js';

/** Reads a secret. Development gets a random one; production refuses to start without it. */
function secret(name: string): string {
  const value = process.env[name];
  if (value) return value;
  if (process.env.NODE_ENV === 'production') throw new Error(`${name} must be set`);
  return randomBytes(32).toString('base64url');
}

const apiToken = secret('API_TOKEN');

interface Note {
  id: string;
  title: string;
  tags: string[];
}

/**
 * Any Standard Schema validator works here, such as `z.object({...})` from zod. This one is written
 * by hand so that the example has no dependencies.
 */
const noteInput: StandardSchema<unknown, Omit<Note, 'id'>> = {
  '~standard': {
    version: 1,
    vendor: 'example',
    validate: (value) => {
      const { title, tags = [] } = (value ?? {}) as { title?: unknown; tags?: unknown };
      const issues: StandardIssue[] = [];
      if (typeof title !== 'string' || title.trim() === '') issues.push({ message: 'Required', path: ['title'] });
      if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string')) {
        issues.push({ message: 'Expected a list of strings', path: ['tags'] });
      }
      return issues.length > 0 ? { issues } : { value: { title: (title as string).trim(), tags: tags as string[] } };
    },
  },
};

const notes = new Map<string, Note>();

function findNote(id: string): Note {
  const note = notes.get(id);
  if (note === undefined) throw new HttpError(404, `No note with id ${id}`);
  return note;
}

const api = createRouter();
api.use(bearerAuth({ token: apiToken }));

api
  .route('/notes')
  .get((req) => {
    const { tag } = req.query;
    return [...notes.values()].filter((note) => typeof tag !== 'string' || note.tags.includes(tag));
  })
  .post({ body: noteInput }, (req, res) => {
    const note = { id: randomUUID(), ...req.body };
    notes.set(note.id, note);
    res.status(201).header('location', `/api/notes/${note.id}`).json(note);
  });

api
  .route('/notes/:id')
  .get((req) => findNote(req.params.id))
  .put({ body: noteInput }, (req) => {
    const note = { ...findNote(req.params.id), ...req.body };
    notes.set(note.id, note);
    return note;
  })
  .delete((req, res) => {
    notes.delete(findNote(req.params.id).id);
    res.status(204).end();
  });

const app = createApp({ secrets: [secret('COOKIE_SECRET')] });

app.use(requestId(), logger(), csrf());

app.get('/visits', (req, res) => {
  const visits = Number(req.signedCookies.visits ?? 0) + 1;
  res.cookie('visits', String(visits), { signed: true, maxAge: 7 * 24 * 60 * 60 * 1000 }).json({ visits });
});

app.use('/api', api);
app.notFound((req, res) => res.json({ error: `Nothing at ${req.path}` }));

void app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', ({ port }) => {
  console.log(`Listening on http://localhost:${port}`);
  if (!process.env.API_TOKEN) console.log(`API token for this run: ${apiToken}`);
});
