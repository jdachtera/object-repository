/**
 * The base class of the errors the library defines, so one `catch` can tell them apart from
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
    // Each subclass sets its own name as a string: a minifier renames classes, so `new.target.name`
    // would read `t` in a consumer's production bundle. This is only the fallback.
    this.name = "ObjectRepositoryError";
  }
}

/**
 * An error the server answered a request with, for a code that has no typed error of its own on the
 * client (`TOO_MANY_ROWS`, `FORBIDDEN_MODEL`, `BACKEND_ERROR`, …). `code` is the server's.
 */
export class RemoteError extends ObjectRepositoryError {
  constructor(code: string, message: string) {
    super(message, code);
    this.name = "RemoteError";
  }
}

/**
 * A search refused because it would have to read more than `maxScan` records: the engine has no index that
 * answers it. Narrow the collection, declare an index the engine can use, or raise `maxScan`.
 */
export class ScanLimitError extends ObjectRepositoryError {
  constructor(
    readonly model: string,
    readonly maxScan: number,
    advice: string
  ) {
    super(`nearest() on "${model}" would read more than ${maxScan} records. ${advice}`, "SCAN_LIMIT");
    this.name = "ScanLimitError";
  }
}

/**
 * A removal refused because records still reference the removed one through a relation declared
 * `onDelete: "restrict"`: `referrers` records of `model` hold it in `relation`. Nothing of the persist that
 * carried the removal was written.
 */
export class ReferenceRestrictError extends ObjectRepositoryError {
  constructor(
    readonly removedModel: string,
    readonly model: string,
    readonly relation: string,
    readonly referrers: number
  ) {
    super(
      `Can't remove a "${removedModel}" record: ${referrers} "${model}" record${referrers === 1 ? "" : "s"} still reference${referrers === 1 ? "s" : ""} it through "${relation}" (onDelete: "restrict").`,
      "REFERENCE_RESTRICT"
    );
    this.name = "ReferenceRestrictError";
  }
}

/**
 * A flush refused because a record it was to remove no longer matches what the removal is conditional on
 * (`Backend.remove`, `unmet: "fail"`). Nothing of the flush was written.
 */
export class RemovalConditionError extends ObjectRepositoryError {
  constructor(
    readonly model: string,
    readonly uuid: string
  ) {
    super(`A "${model}" record to be removed (${JSON.stringify(uuid)}) has changed since it was read, and nothing was written.`, REMOVAL_CONDITION);
    this.name = "RemovalConditionError";
  }
}

/** The `code` of a `RemovalConditionError`. */
export const REMOVAL_CONDITION = "REMOVAL_CONDITION";

/**
 * A transaction refused at its commit, on a store that writes all of a transaction's changes there (every one but Postgres
 * and MySQL): what a patch or a removal in it went by of the record `uuid` of `model` (a guard, the value it added to, that the record
 * is there, or that it hung on another one that goes) has been changed by somebody else since. Nothing of the transaction was stored.
 * Run again, it goes by what is there now: `orm.transaction(fn, { retries })` does that.
 */
export class TransactionConflictError extends ObjectRepositoryError {
  constructor(
    readonly model: string,
    readonly uuid: string
  ) {
    super(
      `The transaction was refused, and nothing of it is stored: the "${model}" record ${JSON.stringify(uuid)}, which it had patched or ` +
        "removed by what it read, was changed by another writer before the commit. Run the transaction again, or have that done: " +
        "orm.transaction(fn, { retries: 5 }).",
      TRANSACTION_CONFLICT
    );
    this.name = "TransactionConflictError";
  }
}

/** The `code` of a `TransactionConflictError`. */
export const TRANSACTION_CONFLICT = "TRANSACTION_CONFLICT";

/** `VALIDATION_FAILED` and so on: see `isRefusal`. */
const REFUSALS: ReadonlySet<string> = new Set([
  "VALIDATION_FAILED", "UNIQUE_CONSTRAINT", "FORBIDDEN", "SCAN_LIMIT", REMOVAL_CONDITION, TRANSACTION_CONFLICT
]);

/**
 * Whether a client is told of `error` in full: its input or its write refused, a rule it is under. What else the
 * library or a driver throws may name what is the server's own business, as may what another server answered it.
 */
export function isRefusal(error: unknown): error is ObjectRepositoryError {
  return error instanceof ObjectRepositoryError && !(error instanceof RemoteError) && REFUSALS.has(error.code);
}

/** Whether `error` is one the library threw on purpose (see `ObjectRepositoryError`). */
export function isObjectRepositoryError(error: unknown): error is ObjectRepositoryError {
  return error instanceof ObjectRepositoryError;
}
