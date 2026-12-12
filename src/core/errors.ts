/**
 * The base class of every error the library throws on purpose, so one `catch` can tell them apart from
 * a bug or a driver error: `error instanceof ObjectRepositoryError`, then `error.code`.
 *
 * `code` is stable and machine-readable (`VALIDATION_FAILED`, `UNIQUE_CONSTRAINT`, `FORBIDDEN`, …): it
 * is what crosses the wire, and what `RemoteBackend` rebuilds the typed error from on the client.
 */
export class ObjectRepositoryError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.code = code;
    this.name = new.target.name;
  }
}

/**
 * An error the server answered a request with, for a code that has no typed error of its own on the
 * client (`TOO_MANY_ROWS`, `FORBIDDEN_MODEL`, `BACKEND_ERROR`, …). `code` is the server's.
 */
export class RemoteError extends ObjectRepositoryError {
  constructor(code: string, message: string) {
    super(message, code);
  }
}

/** Whether `error` is one the library threw on purpose (see `ObjectRepositoryError`). */
export function isObjectRepositoryError(error: unknown): error is ObjectRepositoryError {
  return error instanceof ObjectRepositoryError;
}
