// Login and logout with a signed session cookie, CSRF protection and a protected router.
//   DEMO_PASSWORD='correct horse battery' npx tsx examples/auth.ts
import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { createApp, createRouter, csrf, HttpError, type Middleware } from '../lib/index.js';

const production = process.env.NODE_ENV === 'production';

/** Reads a secret. Development gets a random one; production refuses to start without it. */
function secret(name: string): string {
  const value = process.env[name];
  if (value) return value;
  if (production) throw new Error(`${name} must be set`);
  return randomBytes(32).toString('base64url');
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------

const COST: ScryptOptions = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, COST, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

interface PasswordHash {
  salt: Buffer;
  key: Buffer;
}

async function hashPassword(password: string): Promise<PasswordHash> {
  const salt = randomBytes(16);
  return { salt, key: await derive(password, salt) };
}

async function verifyPassword(password: string, { salt, key }: PasswordHash): Promise<boolean> {
  return timingSafeEqual(await derive(password, salt), key);
}

// ---------------------------------------------------------------------------
// Sessions: kept on the server, so that logging out really ends them. Use a shared store such as
// Redis when there is more than one process.
// ---------------------------------------------------------------------------

const SESSION_MS = 8 * 60 * 60 * 1000;
// Browsers accept a __Host- cookie only over HTTPS, from this exact host.
const COOKIE = production ? '__Host-session' : 'session';
const sessions = new Map<string, { user: string; expires: number }>();

setInterval(() => {
  for (const [id, { expires }] of sessions) if (expires <= Date.now()) sessions.delete(id);
}, 60_000).unref();

const requireUser: Middleware = (req, _res, next) => {
  const session = sessions.get(req.signedCookies[COOKIE] ?? '');
  if (session === undefined || session.expires <= Date.now()) throw new HttpError(401, 'Please log in');
  req.state.user = session.user;
  return next();
};

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const demoPassword = secret('DEMO_PASSWORD');
  const users = new Map([['ada', await hashPassword(demoPassword)]]);
  // Checked for unknown users, so that the response time does not reveal which names exist.
  const nobody = await hashPassword(randomBytes(32).toString('hex'));

  // To rotate the key, put the new one in front: [new, old].
  const app = createApp({ secrets: [secret('SESSION_SECRET')], bodyLimit: 16 * 1024 });
  // Slows down password guessing. It counts all requests of a client, not only logins.
  app.rateLimit({ max: 60, windowMs: 60_000 });
  // Refuses unsafe requests that another site makes a browser send.
  app.use(csrf());

  app.post('/login', async (req, res) => {
    const { user, password } = req.body ?? {};
    if (typeof user !== 'string' || typeof password !== 'string' || password.length > 1024) {
      throw new HttpError(400, 'Expected user and password');
    }
    const known = users.get(user);
    const valid = await verifyPassword(password, known ?? nobody);
    if (known === undefined || !valid) throw new HttpError(401, 'Wrong user or password');

    // Always a new id, so that one planted before the login is worthless.
    sessions.delete(req.signedCookies[COOKIE] ?? '');
    const id = randomBytes(32).toString('base64url');
    sessions.set(id, { user, expires: Date.now() + SESSION_MS });
    // HttpOnly and SameSite=Lax are defaults.
    res.cookie(COOKIE, id, { signed: true, maxAge: SESSION_MS, secure: production || req.secure });
    res.json({ user });
  });

  app.post('/logout', (req, res) => {
    sessions.delete(req.signedCookies[COOKIE] ?? '');
    res.clearCookie(COOKIE).status(204).end();
  });

  // Everything on this router needs a session, including routes added later.
  const account = createRouter();
  account.use(requireUser);
  account.get('/', (req, res) => {
    res.header('cache-control', 'no-store').json({ user: req.state.user });
  });
  app.use('/account', account);

  const { port } = await app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1');
  console.log(`Listening on http://localhost:${port}`);
  if (!process.env.DEMO_PASSWORD) console.log(`Log in as "ada" with the password ${demoPassword}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
