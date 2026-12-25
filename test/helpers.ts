import net from 'node:net';
import type { TestContext } from 'node:test';
import { createApp, type AppOptions, type GuitarApp } from '../lib/index.js';

export interface TestServer {
  app: GuitarApp;
  port: number;
  url: string;
}

/** Starts an app on a free loopback port and closes it when the test ends. */
export async function start(
  t: TestContext,
  configure: (app: GuitarApp) => void,
  options: AppOptions = {},
): Promise<TestServer> {
  const app = createApp({ handleSignals: false, ...options });
  configure(app);
  const { port } = await app.listen(0, '127.0.0.1');
  t.after(() => app.close(0));
  return { app, port, url: `http://127.0.0.1:${port}` };
}

/** Replaces console.error for the test and returns what was logged as text. */
export function captureErrors(t: TestContext): () => string {
  const mock = t.mock.method(console, 'error', () => undefined);
  return () =>
    mock.mock.calls
      .flatMap((call) => call.arguments)
      .map((arg) => (arg instanceof Error ? arg.stack : String(arg)))
      .join('\n');
}

/** Sends bytes over a plain socket and resolves with everything received until it closes. */
export function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    socket.setTimeout(5_000, () => socket.destroy(new Error('no response within 5 s')));
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
  });
}

export interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Sends one request exactly as given, without the URL normalisation that fetch does.
 * `target` is the raw request target.
 */
export async function raw(
  port: number,
  target: string,
  { method = 'GET', headers = {}, body = '' }: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawResponse> {
  const lines = [`${method} ${target} HTTP/1.1`, 'Host: x', 'Connection: close'];
  if (body !== '') lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
  for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
  const text = await rawRequest(port, `${lines.join('\r\n')}\r\n\r\n${body}`);
  const end = text.indexOf('\r\n\r\n');
  const [first = '', ...rest] = text.slice(0, end).split('\r\n');
  const parsed: Record<string, string> = {};
  for (const line of rest) {
    const colon = line.indexOf(':');
    const name = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).trim();
    parsed[name] = name in parsed ? `${parsed[name]}, ${value}` : value;
  }
  return { status: Number(first.split(' ')[1]), headers: parsed, body: text.slice(end + 4) };
}

/** Waits until `check` returns something truthy, for effects that have no event to wait for. */
export async function eventually<T>(check: () => T, what = 'condition', timeoutMs = 5_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
