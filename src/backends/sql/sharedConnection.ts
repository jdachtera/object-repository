/**
 * Transactions on a connection that isn't checked out of a pool: the library shares it with the application,
 * and one of its writes with the next. A connection has one transaction at a time, so
 *
 *  - where the application has one open, the library's is a savepoint in it: it ends as the application's
 *    does, and a failure takes back the library's own statements alone;
 *  - the library's own take turns, since two at once would commit and roll back each other's writes;
 *  - one opened by the code inside another (an `orm.transaction` in an `orm.transaction`) is a savepoint of
 *    that one: waiting for its turn, it would wait for itself.
 *
 * The application's own statements can't be made to wait: it mustn't open or end a transaction while a call
 * of the library's is running on the connection.
 */
import { findStorage } from "../../repository/txContext.ts";
import type { SqlExecutor, TransactionOptions } from "./SqlBackend.ts";
import { partOfAnother } from "./resilience.ts";

/** The savepoint of a transaction inside another. A nested one's shadows it until it is released. */
export const SAVEPOINT = "object_repository";

export interface ConnectionControl {
  /** Run one statement without parameters. */
  run(sql: string): Promise<unknown>;
  begin(): Promise<unknown>;
  commit(): Promise<unknown>;
  rollback(): Promise<unknown>;
  /** Set `SAVEPOINT` in the transaction open on the connection, and resolve to `false` where none is. `known`: one is. */
  join(known: boolean): Promise<boolean>;
}

/** The connection, or a transaction open on it: what the transactions directly in it take turns on. */
interface Level {
  parent?: Level;
  last: Promise<unknown>;
  ended?: boolean;
}

const executors = new WeakMap<object, SqlExecutor>();

/** The executor over `connection`: one for all the backends on it, or they wouldn't take turns. */
export function executorOf(connection: object, create: () => SqlExecutor): SqlExecutor {
  const executor = executors.get(connection) ?? create();
  executors.set(connection, executor);
  return executor;
}

/** `transaction` for an executor over one connection. */
export function sharedTransactions(control: ConnectionControl): <T>(fn: () => Promise<T>, options?: TransactionOptions) => Promise<T> {
  const connection: Level = { last: Promise.resolve() };
  const Storage = findStorage();
  const context = Storage && new Storage<Level>();
  // Where the runtime can't tell a transaction's own code from a concurrent caller's (a browser), a caller is
  // taken to be inside while one that runs the application's code is open.
  let interactive = connection;
  const around = (): Level => {
    let level = (context ? context.getStore() : interactive) ?? connection;
    while (level.ended && level.parent) level = level.parent;
    return level;
  };

  return (fn, options) => {
    const parent = around();
    const turn = parent.last.then(async () => {
      const joined = await control.join(parent !== connection);
      const own: Level = { parent, last: Promise.resolve() };
      const outer = interactive;
      try {
        if (!joined) await control.begin();
        if (options?.interactive) interactive = own;
        const result = await (context ? context.run(own, fn) : fn());
        await end(own);
        await (joined ? control.run(`RELEASE SAVEPOINT ${SAVEPOINT}`) : control.commit());
        return result;
      } catch (error) {
        await end(own);
        if (joined) {
          await control.run(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`).catch(() => {});
          await control.run(`RELEASE SAVEPOINT ${SAVEPOINT}`).catch(() => {});
        } else await control.rollback().catch(() => {});
        // What failed may have been all of the transaction around this one (a deadlock on MySQL): run again on
        // its own, this part would be stored without the rest.
        if (typeof error === "object" && error !== null) joined ? partOfAnother.add(error) : partOfAnother.delete(error);
        throw error;
      } finally {
        interactive = outer;
      }
    });
    parent.last = turn.catch(() => {});
    return turn;
  };

  /** Nothing more joins `level`, and what has (without being awaited in it) is done. */
  async function end(level: Level): Promise<void> {
    level.ended = true;
    await level.last;
  }
}
