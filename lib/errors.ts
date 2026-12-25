import { STATUS_CODES } from 'node:http';

export interface HttpErrorOptions extends ErrorOptions {
  /** Headers added to the error response, for example `{ 'www-authenticate': 'Bearer' }`. */
  headers?: Readonly<Record<string, string>>;
}

/**
 * Error whose message is sent to the client when `status` is 4xx. Other errors are treated the same
 * when they have `expose: true`; without it their `status` is ignored, because it may come from
 * somewhere else, such as an upstream API.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>> | undefined;

  constructor(status: number, message: string = STATUS_CODES[status] ?? 'Error', options?: HttpErrorOptions) {
    super(message, options);
    this.name = 'HttpError';
    this.status = status;
    this.headers = options?.headers;
  }
}

export type ValidationLocation = 'body' | 'query' | 'params' | 'headers';

export interface ValidationIssue {
  in: ValidationLocation;
  path: (string | number)[];
  message: string;
}

/** 422 thrown when a request does not match the route's schemas. */
export class ValidationError extends HttpError {
  readonly issues: readonly ValidationIssue[];

  constructor(issues: readonly ValidationIssue[]) {
    super(422, 'Validation failed');
    this.name = 'ValidationError';
    this.issues = issues;
  }
}

/** The error's own `status` when it is 4xx and meant for the client, otherwise 500. */
export function errorStatus(err: unknown): number {
  if (typeof err !== 'object' || err === null) return 500;
  const { status, expose } = err as { status?: unknown; expose?: unknown };
  if (!(err instanceof HttpError) && expose !== true) return 500;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500 ? status : 500;
}

/** The JSON body the client gets when `onError` does not answer. Only 4xx messages are exposed. */
export function publicError(err: unknown, status: number): object {
  if (status < 500) {
    const { message } = err as { message?: unknown };
    if (err instanceof ValidationError) return { error: err.message, issues: err.issues };
    if (typeof message === 'string' && message !== '') return { error: message };
  }
  return { error: STATUS_CODES[status] ?? 'Error' };
}

export function logError(message: string, err: unknown): void {
  console.error(`[guitar-framework] ${message}:`, err);
}
