import { SqlBackend, type SqlBackendOptions } from "../sql/SqlBackend.ts";
import { sqliteDialect } from "../sql/sqliteDialect.ts";
import { sqliteExecutor } from "./sqliteExecutor.ts";
import type { SqliteDatabase } from "./SQLiteBackend.ts";

export interface SqliteColumnarOptions extends Pick<SqlBackendOptions, "uniquePreCheck" | "onScan" | "ensureSchema"> {}

/** SQLite on the columnar SQL backend (in progress: replaces `SQLiteBackend`). */
export class SqliteColumnarBackend extends SqlBackend {
  constructor(db: SqliteDatabase, options: SqliteColumnarOptions = {}) {
    super(sqliteDialect, sqliteExecutor(db), {
      ...options,
      interactiveTransactions: false,
      // One embedded database, written by this process alone (D1: see D1Backend).
      capabilities: { sharedStore: false, transactionalDdl: true }
    });
  }
}
