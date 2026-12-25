/**
 * PostgreSQL backend (ARCHITECTURE.md §3). A thin adapter: it wraps any `pg`-style client or pool —
 * anything with `query(text, params) => { rows }` (the `pg` `Pool`/`Client`, a serverless Neon
 * client, or `pg-mem`'s adapter) — and hands it to the dialect-driven `SqlBackend`. The library
 * imports no Postgres driver; the caller injects it.
 *
 *   import { Pool } from "pg";
 *   new RepositoryManager({ backend: new PostgresBackend(new Pool({ connectionString })) });
 *
 * Each model is a real columnar table (one typed column per scalar field + a `_extra` JSON overflow
 * column); filters/sort/paging/COUNT and grouped aggregates push down to SQL, with the in-memory
 * reference as the fallback for ops the compiler doesn't yet emit.
 *
 * Text-backed columns are created `COLLATE "C"`, so text sorts and range-compares by code point, as on
 * every other backend, whatever the database's default collation. Tables are looked up in
 * `current_schema()`, where an unqualified `CREATE TABLE` puts them.
 */
import { SqlBackend, type SqlBackendOptions, type SqlExecutor } from "./SqlBackend.ts";
import { postgresDialect } from "./dialect.ts";
import { resilientExecutor, type ResilienceOptions } from "./resilience.ts";
import { executorOf, inSavepoint, sharedTransactions, type Nested } from "./sharedConnection.ts";

/** The slice of a `pg` client/pool this backend needs (a `Pool` also exposes `connect`). */
export interface PgClient {
  query(sql: string, params: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  /**
   * `pg` `Pool.connect()` — checked out so a transaction runs on one dedicated connection. The `connect` of a
   * `pg` `Client`, which opens it, is never called: hand it over connected.
   */
  connect?(): Promise<{ query: PgClient["query"]; release?: (destroy?: boolean) => void } | void>;
}

type Query = PgClient["query"];
type Settings = Readonly<Record<string, string | null>>;

/**
 * Apply `settings` until the transaction ends (outside one, for this statement alone), and resolve to what
 * they were. `null` is the server's default: also what a setting of an extension is that nothing has loaded yet.
 */
async function set(query: Query, settings: Settings): Promise<Settings> {
  const names = Object.keys(settings);
  const columns = names.map((name, i) => `nullif(current_setting('${name}', true), '') AS "was${i}", set_config('${name}', $${i + 1}, true) AS "now${i}"`);
  const [row] = (await query(`SELECT ${columns.join(", ")}`, Object.values(settings))).rows;
  return Object.fromEntries(names.map((name, i) => [name, row![`was${i}`] as string | null]));
}

/** A read under settings applied to the transaction that is open on the connection, which had them as `before`. */
async function readInTransaction(query: Query, before: Settings, sql: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  try {
    return (await query(sql, params)).rows;
  } finally {
    // Refused after a failed read: the transaction can only be rolled back then, and its settings with it.
    await set(query, before).catch(() => {});
  }
}

/** Run `fn` between BEGIN and COMMIT; an error rolls back and is thrown again. `stuck` is told where that failed too. */
async function transaction<T>(query: Query, fn: () => Promise<T>, stuck?: () => void): Promise<T> {
  try {
    await query("BEGIN", []);
    const result = await fn();
    await query("COMMIT", []);
    return result;
  } catch (error) {
    await query("ROLLBACK", []).catch(() => stuck?.());
    throw error;
  }
}

/**
 * The searches on one connection, one after the other: what settings one applies are the transaction's while it runs,
 * so another beside it would run under them, take them for the transaction's own, and leave them behind.
 */
class Searches {
  private last: Promise<unknown> = Promise.resolve();
  run<T>(search: () => Promise<T>): Promise<T> {
    const result = this.last.then(search);
    this.last = result.catch(() => {});
    return result;
  }
  /** Resolves when those asked for so far are done. */
  async done(): Promise<void> {
    await this.last;
  }
}

/** What runs statements in the transaction that is open on the connection. `shared`: how one inside it is run, where that isn't its alone. */
const inTransaction = (query: Query, searches: Searches, shared?: Pick<SqlExecutor, "savepoint" | "isAround">): SqlExecutor => ({
  run: async (sql, params) => (await query(sql, params)).rows,
  runWith: (settings, sql, params) => searches.run(async () => readInTransaction(query, await set(query, settings), sql, params)),
  savepoint: (fn, name) => inSavepoint((sql) => query(sql, []), name, () => fn(inTransaction(query, searches)), () => searches.done()),
  ...shared
});

/** A read under settings in a transaction of its own. */
const readAlone = (query: Query, settings: Settings, sql: string, params: unknown[], stuck?: () => void) =>
  transaction(
    query,
    async () => {
      await set(query, settings);
      return (await query(sql, params)).rows;
    },
    stuck
  );

/** Over a pool: each transaction has a connection to itself. */
function pooledExecutor(pool: PgClient): SqlExecutor {
  // One whose transaction couldn't be rolled back isn't given back to the pool: a statement can still be running on it
  // that the driver no longer waits for (`query_timeout`), and what the next caller writes there would be part of a
  // transaction that nobody commits.
  const checkedOut = async <T>(fn: (query: Query, stuck: () => void) => Promise<T>): Promise<T> => {
    const connection = (await pool.connect!())!;
    let isStuck = false;
    try {
      return await fn((sql, params) => connection.query(sql, params), () => (isStuck = true));
    } finally {
      if (isStuck) connection.release?.(true);
      else connection.release?.();
    }
  };
  return {
    run: async (sql, params) => (await pool.query(sql, params)).rows,
    transaction: (fn) =>
      checkedOut((query, stuck) => {
        const searches = new Searches();
        // One the transaction didn't wait for mustn't reach the connection when it is another's.
        return transaction(query, () => fn(inTransaction(query, searches)).finally(() => searches.done()), stuck);
      }),
    runWith: (settings, sql, params) => checkedOut((query, stuck) => readAlone(query, settings, sql, params, stuck))
  };
}

/** The setting `isOpen` asks a connection with: the library's own, which nothing reads. */
const MARK = "object_repository.transaction";

/** Over one connection, shared with the application, which may have a transaction of its own open on it. */
function sharedExecutor(client: PgClient): SqlExecutor {
  const query: Query = (sql, params) => client.query(sql, params);
  // How many of the library's transactions are open on it or about to be, and its searches, in them or not.
  let open = 0;
  const searches = new Searches();

  /** Whether a transaction is open: outside one, a setting made for the transaction is gone by the next statement. */
  const isOpen = async (): Promise<boolean> => {
    try {
      await set(query, { [MARK]: "open" });
      return (await query(`SELECT current_setting('${MARK}', true) AS "mark"`, [])).rows[0]?.mark === "open";
    } catch (error) {
      // One that has failed is open all the same, and the application's to end. Any other error is of a server
      // without such settings (pg-mem), which can't say.
      if (String((error as { code?: unknown } | null)?.code).startsWith("25")) throw error;
      return false;
    }
  };

  const inTurn = sharedTransactions({
    run: (sql) => query(sql, []),
    begin: () => query("BEGIN", []),
    commit: () => query("COMMIT", []),
    rollback: () => query("ROLLBACK", []),
    join: async (known, savepoint) => {
      await searches.done(); // one may be in a transaction of its own
      if (!known && !(await isOpen())) return false;
      await query(`SAVEPOINT ${savepoint}`, []);
      return true;
    }
  });
  /** In a transaction, one inside it takes its turn among all that is joined to it on the connection. */
  const inside = (nested: Nested): SqlExecutor =>
    inTransaction(query, searches, { savepoint: (fn) => nested.run((inner) => fn(inside(inner))), isAround: () => nested.isAround() });

  /** A search, in the transaction that is open on the connection, or else in one of its own. */
  const readShared = async (settings: Settings, sql: string, params: unknown[]) => {
    const before = await set(query, settings);
    const kept = Object.keys(settings).map((name, i) => `current_setting('${name}', true) = $${i + 1}`);
    const inside = open > 0 || (await query(`SELECT ${kept.join(" AND ")} AS "kept"`, Object.values(settings))).rows[0]!.kept === true;
    return inside || open > 0 ? readInTransaction(query, before, sql, params) : readAlone(query, settings, sql, params);
  };

  return {
    run: async (sql, params) => (await query(sql, params)).rows,
    transaction: async (fn, options) => {
      open++;
      try {
        return await inTurn((nested) => fn(inside(nested)), options);
      } finally {
        open--;
      }
    },
    transactionOpen: isOpen,
    runWith: (settings, sql, params) => searches.run(() => readShared(settings, sql, params))
  };
}

export class PostgresBackend extends SqlBackend {
  /** `resilience` adds a per-call timeout + safe retry-with-backoff (reads/transactions) — see `resilientExecutor`.
   *  `options` carries backend-level flags such as `uniquePreCheck`. */
  constructor(client: PgClient, resilience?: ResilienceOptions, options?: SqlBackendOptions) {
    // A `pg` Client has a `connect` too, which opens it; it is told from a pool by its connection's parameters.
    const pooled = typeof client.connect === "function" && !("connectionParameters" in client);
    const executor = pooled ? pooledExecutor(client) : executorOf(client, () => sharedExecutor(client));
    super(postgresDialect, resilience ? resilientExecutor(executor, resilience) : executor, options);
  }
}
