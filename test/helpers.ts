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

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
