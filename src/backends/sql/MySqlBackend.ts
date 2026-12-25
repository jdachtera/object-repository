/**
 * MySQL backend (ARCHITECTURE.md §3). Wraps any `mysql2`-style connection or pool — anything with
 * `query(sql, params) => [rows, fields]` (the `mysql2/promise` connection/pool, or a PlanetScale
 * client shaped the same way) — and hands it to the dialect-driven `SqlBackend`. No driver is
 * bundled; the caller injects it.
 *
 *   import { createPool } from "mysql2/promise";
 *   new RepositoryManager({ backend: new MySqlBackend(createPool({ uri })) });
 *
 * Each model is a real columnar table (one typed column per scalar field + a `_extra` JSON overflow
 * column); filters/sort/paging/COUNT and grouped aggregates push down to SQL, with the in-memory
 * reference as the fallback for ops the compiler doesn't yet emit.
 */
import { SqlBackend, type SqlBackendOptions, type SqlExecutor } from "./SqlBackend.ts";
import { mysqlDialect } from "./dialect.ts";
import { resilientExecutor, type ResilienceOptions } from "./resilience.ts";
import { executorOf, sharedTransactions, type Nested } from "./sharedConnection.ts";

/** The slice of a `mysql2/promise` connection/pool this backend needs. */
export interface MySqlConnection {
  query(sql: string, params: unknown[]): Promise<[Record<string, unknown>[], unknown]>;
  /** `mysql2` pool `getConnection()` — checked out so a transaction runs on one connection. */
  getConnection?(): Promise<
    MySqlConnection & { beginTransaction(): Promise<void>; commit(): Promise<void>; rollback(): Promise<void>; release?(): void; destroy?(): void }
  >;
  beginTransaction?(): Promise<void>;
  commit?(): Promise<void>;
  rollback?(): Promise<void>;
}

/**
 * mysql2's text-protocol parser reads some DOUBLEs one unit in the last place off: the server sends
 * `911.3604573597045`, and the row holds 911.3604573597044. JavaScript's own `Number()` parses the same
 * text exactly, so DOUBLE and FLOAT columns are read through it. DECIMAL is left as mysql2 returns it.
 * A BIGINT past 2^53 (a `bigint()` column) mysql2 rounds to the nearest double: it is read as its digits
 * instead, and as a number where that is exact.
 */
const exactFloats = (field: { type: string; string(): string | null }, next: () => unknown): unknown => {
  if (field.type === "LONGLONG") {
    const text = field.string();
    if (text === null) return null;
    const number = Number(text);
    return Number.isSafeInteger(number) ? number : text;
  }
  if (field.type !== "DOUBLE" && field.type !== "FLOAT") return next();
  const text = field.string();
  return text === null ? null : Number(text);
};

/** A mysql2 pool or connection takes per-query options; a bare `{ query }` shim gets `(sql, params)`. */
function query(target: Pick<MySqlConnection, "query">, sql: string, params: unknown[]): Promise<[Record<string, unknown>[], unknown]> {
  const native = target as { pool?: unknown; connection?: unknown };
  if (typeof native.pool === "object" || typeof native.connection === "object") {
    return target.query({ sql, values: params, typeCast: exactFloats } as never, undefined as never);
  }
  return target.query(sql, params);
}

/** Over a pool: each transaction has a connection to itself. */
function pooledExecutor(pool: MySqlConnection): SqlExecutor {
  return {
    run: async (sql, params) => (await query(pool, sql, params))[0],
    transaction: async (fn) => {
      const connection = await pool.getConnection!();
      let isStuck = false;
      try {
        await connection.beginTransaction();
        const result = await fn({ run: async (sql, params) => (await query(connection, sql, params))[0] });
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback().catch(() => (isStuck = true));
        throw error;
      } finally {
        // (With its transaction still open, what the next caller writes there would be part of it: not for the pool.)
        if (isStuck && connection.destroy) connection.destroy();
        else connection.release?.();
      }
    }
  };
}

/** Over one connection, shared with the application, which may have a transaction of its own open on it. */
function sharedExecutor(connection: MySqlConnection): SqlExecutor {
  const run: SqlExecutor["run"] = async (sql, params) => (await query(connection, sql, params))[0];
  // Only advertise transactions when the driver can start one: a bare `{ query }` shim just gets a non-atomic
  // persist.
  if (typeof connection.beginTransaction !== "function") return { run };
  const inTurn = sharedTransactions({
    run: (sql) => run(sql, []),
    begin: () => connection.beginTransaction!(), // it would commit one that is open
    commit: () => connection.commit!(),
    rollback: () => connection.rollback!(),
    join: async (known, savepoint) => {
      await run(`SAVEPOINT ${savepoint}`, []);
      if (known) return true;
      // Outside a transaction the savepoint is gone with its statement, and there is none to go back to.
      return run(`ROLLBACK TO SAVEPOINT ${savepoint}`, []).then(
        () => true,
        () => false
      );
    }
  });
  /** In a transaction, one inside it takes its turn among all that is joined to it on the connection. */
  const inside = (nested: Nested): SqlExecutor => ({
    run,
    savepoint: (fn) => nested.run((inner) => fn(inside(inner))),
    inOneGo: (fn, name) => nested.write(fn, name),
    isAround: () => nested.isAround()
  });
  return { run, transaction: (fn, options) => inTurn((nested) => fn(inside(nested)), options) };
}

export class MySqlBackend extends SqlBackend {
  /** `resilience` adds a per-call timeout + safe retry-with-backoff (reads/transactions) — see `resilientExecutor`.
   *  `options` carries backend-level flags such as `uniquePreCheck`. */
  constructor(connection: MySqlConnection, resilience?: ResilienceOptions, options?: SqlBackendOptions) {
    const pooled = typeof connection.getConnection === "function";
    const executor = pooled ? pooledExecutor(connection) : executorOf(connection, () => sharedExecutor(connection));
    super(mysqlDialect, resilience ? resilientExecutor(executor, resilience) : executor, options);
  }
}
