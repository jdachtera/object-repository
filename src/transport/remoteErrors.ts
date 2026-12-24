import type { WireError } from "../core/Transport.ts";
import {
  REMOVAL_CONDITION, RemoteError, RemovalConditionError, ScanLimitError, TRANSACTION_CONFLICT, TransactionConflictError, type ObjectRepositoryError
} from "../core/errors.ts";
import { ValidationError } from "../properties/schema.ts";
import { UniqueConstraintError } from "../backends/util/unique.ts";
import { PolicyError } from "../backends/decorators/PolicyBackend.ts";

/**
 * The typed error a server's answer stands for, rebuilt on the client: a `ValidationError` (with its
 * issues) for `VALIDATION_FAILED`, a `UniqueConstraintError` (model and fields) for `UNIQUE_CONSTRAINT`,
 * a `PolicyError` for `FORBIDDEN`, a `ScanLimitError` for `SCAN_LIMIT`, a `TransactionConflictError` (model and uuid) for
 * `TRANSACTION_CONFLICT`, and a `RemoteError` carrying the server's code for anything else.
 * So the same `catch (e) { if (e instanceof UniqueConstraintError) … }` works in-process and remote.
 */
export function remoteError(error: WireError | undefined, fallback: string): ObjectRepositoryError {
  if (!error) return new RemoteError("REMOTE_ERROR", fallback);
  const details = error.details ?? {};
  switch (error.code) {
    case "VALIDATION_FAILED": {
      const issues = Array.isArray(details.issues)
        ? (details.issues as { message?: unknown; path?: unknown }[]).map((issue) => ({
            message: String(issue.message ?? error.message),
            ...(Array.isArray(issue.path) ? { path: issue.path as PropertyKey[] } : {})
          }))
        : [{ message: error.message }];
      return new ValidationError(issues);
    }
    case "UNIQUE_CONSTRAINT":
      if (typeof details.model === "string" && Array.isArray(details.fields)) {
        return new UniqueConstraintError(details.model, details.fields.map(String));
      }
      return new RemoteError(error.code, `${error.code}: ${error.message}`);
    case "SCAN_LIMIT":
      if (typeof details.model !== "string" || typeof details.maxScan !== "number") return new RemoteError(error.code, `${error.code}: ${error.message}`);
      return Object.assign(new ScanLimitError(details.model, details.maxScan, ""), { message: error.message });
    case REMOVAL_CONDITION:
      return new RemovalConditionError(String(details.model), String(details.uuid));
    case TRANSACTION_CONFLICT:
      return new TransactionConflictError(String(details.model), String(details.uuid));
    case "FORBIDDEN":
      return new PolicyError(error.message);
    default:
      // The code leads the message, so a log line or a regex on it still finds it.
      return new RemoteError(error.code, `${error.code}: ${error.message}`);
  }
}
