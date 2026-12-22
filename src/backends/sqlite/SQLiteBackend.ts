import { SqlBackend, type ScanEvent } from "../sql/SqlBackend.ts";
import { sqliteDialect } from "../sql/sqliteDialect.ts";
import { executorOf } from "../sql/sharedConnection.ts";
import { sqliteExecutor } from "./sqliteExecutor.ts";

/** A value the driver may return synchronously (embedded SQLite) or as a Promise (D1, Turso, WASM). */
export type Awaitable<T> = T | Promise<T>;

/** One write in an atomic batch: a statement plus its bound params. */
export interface SqliteWrite {
  sql: string;
  params: SqliteParam[];
}

/**
 * Minimal structural view of a SQLite driver, so the library never imports a concrete driver and stays
 * bundle-safe for every target. The caller injects the database. Every method may be **sync or async**
 * (`Awaitable`): a synchronous embedded driver (`node:sqlite` `DatabaseSync`, `better-sqlite3`) works
 * unchanged, and an asynchronous one (Cloudflare D1, Turso/libSQL, a WASM build) drops straight in.
 *
 *   new SQLiteBackend(new DatabaseSync(":memory:"))   // embedded, sync driver
 *   new D1Backend(env.DB)                              // edge, async driver (a thin preset)
 */
export interface SqliteStatement {
  all(...params: SqliteParam[]): Awaitable<unknown[]>;
  run(...params: SqliteParam[]): Awaitable<unknown>;
}
export interface SqliteDatabase {
  exec(sql: string): Awaitable<void>;
  prepare(sql: string): SqliteStatement;
  /**
   * Run a set of writes atomically. Optional: when absent, the backend brackets them with
   * `BEGIN IMMEDIATE`/`COMMIT` via `exec` (an interactive driver like `node:sqlite`). A batch-only
   * driver with no interactive transaction (Cloudflare D1) provides this instead, mapping to
   * `db.batch(...)`, and the backend then never issues a `BEGIN`.
   */
  batchWrite?(writes: SqliteWrite[]): Awaitable<unknown[] | void>;
}

export type SqliteParam = string | number | bigint | null | Uint8Array;

export interface SqliteBackendOptions {
  /**
   * Create tables, columns and indexes on first use (default `true`). Set `false` when your migrations
   * own the schema (wrangler's for D1): registration then issues no DDL, and each table must already be
   * what provisioning would build.
   */
  ensureSchema?: boolean;
  /** See `SqlBackendOptions.uniquePreCheck`. */
  uniquePreCheck?: boolean;
  /** See `SqlBackendOptions.onScan`. */
  onScan?: (event: ScanEvent) => void;
  /**
   * The most parameters one statement may bind (default 32,766, SQLite's own limit; `D1Backend` sets
   * D1's 100). Multi-row writes are split to stay within it; IN lists bind as one JSON parameter.
   */
  maxParams?: number;
  /**
   * Convert each table still in the blob layout of 3.0.0-rc.3 and earlier (`uuid`, `data`) to columns
   * when its model is first provisioned: one transaction per table (one batch on D1). Off by default,
   * and such a table is refused with `SqliteBlobLayoutError`. For a schema your own migrations own,
   * `sqliteColumnsSql` prints the same conversion. See docs/sqlite.md.
   */
  convertBlobTables?: boolean;
}

/**
 * SQLite as a columnar SQL store (ARCHITECTURE.md §3, §11): each model is a table with one typed column
 * per scalar field and an `_extra` JSON column for the rest, as on Postgres and MySQL, so filters,
 * sorts and aggregates run over real columns, indexes are column indexes, and a save writes only the
 * columns that changed. Over `node:sqlite`, `better-sqlite3`, or D1 (`D1Backend`).
 *
 * One connection: every statement takes its turn, and a `persist()` is one `BEGIN IMMEDIATE … COMMIT`
 * (one batch on D1). There is no interactive `transaction()`: `orm.transaction` batches its writes
 * and commits them as one `persist()`.
 *
 * A table still in the blob layout of 3.0.0-rc.3 and earlier (`uuid`, `data`) is refused until it is
 * converted: see `convertBlobTables`, `sqliteColumnsSql` and docs/sqlite.md.
 */
export class SQLiteBackend extends SqlBackend {
  constructor(database: SqliteDatabase, options: SqliteBackendOptions = {}) {
    super(sqliteDialect, executorOf(database, () => sqliteExecutor(database)), {
      maxParams: 32_766,
      ...options,
      interactiveTransactions: false,
      // One embedded database, written by this process alone.
      capabilities: { sharedStore: false, transactionalDdl: true }
    });
  }
}
