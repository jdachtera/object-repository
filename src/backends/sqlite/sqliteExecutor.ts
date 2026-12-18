import type { SqlExecutor } from "../sql/SqlBackend.ts";
import type { SqliteDatabase, SqliteStatement, SqliteWrite } from "./SQLiteBackend.ts";

type Param = string | number | bigint | null | Uint8Array;

/** A statement that hands rows back (a read, or a write with `RETURNING`). */
const READS = /^\s*(?:SELECT|WITH|PRAGMA|VALUES)\b|\bRETURNING\b/i;

/** The driver's parameters: SQLite binds no boolean or `undefined`. */
function bindable(params: unknown[]): Param[] {
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    return value as Param;
  });
}

/**
 * The columnar SQL backend's executor over a SQLite driver (`SqliteDatabase`: `node:sqlite`,
 * `better-sqlite3`, or D1 through `D1Backend`).
 *
 * SQLite has one connection, so every statement and every transaction takes its turn on a lock: a
 * transaction's statements never interleave with another caller's, and no other caller's statement can
 * land inside an open transaction.
 *
 * A transaction is `BEGIN IMMEDIATE … COMMIT` on an interactive driver. A batch-only driver (D1, which
 * has no `BEGIN`) gets its atomicity from `batchWrite` instead: the transaction's writes are collected
 * and sent as one batch when it ends, and its reads (an existence check before an insert, the rows a
 * patch reads) run at once. So on D1 a read inside a transaction doesn't see that transaction's own
 * writes, and a writer between the read and the batch isn't excluded.
 */
export function sqliteExecutor(db: SqliteDatabase): SqlExecutor {
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    // A batch-only driver (D1) keeps no transaction open across an `await`: nothing to wait for.
    if (db.batchWrite) return work();
    const run = tail.then(work, work);
    tail = run.catch(() => {});
    return run;
  };

  const direct = async (sql: string, params: unknown[]): Promise<Record<string, unknown>[]> => {
    const statement = db.prepare(sql);
    const bound = bindable(params);
    if (READS.test(sql)) return exactIntegers(statement, (await readIntegers(statement).all(...bound)) as Record<string, unknown>[]);
    await statement.run(...bound);
    return [];
  };

  return {
    run: (sql, params) => exclusive(() => direct(sql, params)),
    transaction: (fn) =>
      exclusive(async () => {
        if (db.batchWrite) {
          const writes: SqliteWrite[] = [];
          const result = await fn({
            run: async (sql, params) => {
              if (READS.test(sql)) return direct(sql, params);
              writes.push({ sql, params: bindable(params) });
              return [];
            }
          });
          if (writes.length) await db.batchWrite(writes);
          return result;
        }
        await db.exec("BEGIN IMMEDIATE");
        try {
          const result = await fn({ run: direct });
          await db.exec("COMMIT");
          return result;
        } catch (error) {
          await Promise.resolve(db.exec("ROLLBACK")).catch(() => {});
          throw error;
        }
      })
  };
}

/**
 * Ask the driver for integers as bigints where it can (`node:sqlite`'s `setReadBigInts`, better-sqlite3's
 * `safeIntegers`): `node:sqlite` refuses to read an integer past 2^53 otherwise, and better-sqlite3 rounds
 * it — a `bigint()` column holds such values. D1 has neither and reads numbers.
 */
function readIntegers(statement: SqliteStatement): SqliteStatement {
  const driver = statement as { setReadBigInts?: (on: boolean) => void; safeIntegers?: (on?: boolean) => unknown };
  if (typeof driver.setReadBigInts === "function") driver.setReadBigInts(true);
  else if (typeof driver.safeIntegers === "function") driver.safeIntegers(true);
  return statement;
}

/** Rows with every bigint that a number holds exactly read back as that number; only a true 64-bit value stays one. */
function exactIntegers(_statement: SqliteStatement, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  for (const row of rows) {
    for (const key in row) {
      const value = row[key];
      if (typeof value === "bigint" && value >= -9007199254740991n && value <= 9007199254740991n) row[key] = Number(value);
    }
  }
  return rows;
}
