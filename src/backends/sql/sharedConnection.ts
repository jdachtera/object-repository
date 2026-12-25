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

/**
 * The savepoint of a transaction inside another, `depth` levels down. Each level has a name of its own: on MySQL one of a name
 * that is there takes its place, and the outer level's would be gone.
 */
export const savepointName = (depth: number): string => (depth > 1 ? `object_repository_${depth}` : "object_repository");

/**
 * Run `fn` as a part of the transaction open on a connection that can be taken back by itself: the savepoint `name`. `run` runs
 * a statement on it, `settled` resolves once what `fn` hasn't waited for no longer runs there.
 */
export async function inSavepoint<T>(run: (sql: string) => Promise<unknown>, name: string, fn: () => Promise<T>, settled = async (): Promise<void> => {}): Promise<T> {
  await settled();
  await run(`SAVEPOINT ${name}`);
  try {
    const result = await fn();
    await settled();
    await run(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (error) {
    await settled();
    await run(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => {}); // (gone where the whole transaction is)
    await run(`RELEASE SAVEPOINT ${name}`).catch(() => {});
    throw error;
  }
}

export interface ConnectionControl {
  /** Run one statement without parameters. */
  run(sql: string): Promise<unknown>;
  begin(): Promise<unknown>;
  commit(): Promise<unknown>;
  rollback(): Promise<unknown>;
  /** Set the savepoint `name` in the transaction open on the connection, and resolve to `false` where none is. `known`: one is. */
  join(known: boolean, name: string): Promise<boolean>;
}

/** A transaction that is open on the connection, for what is run as a part of it. */
export interface Nested {
  /** Run `fn`, the application's code, inside it, as a savepoint of it, once it is its turn. */
  run<T>(fn: (nested: Nested) => Promise<T>): Promise<T>;
  /** Run the statements of one write in it, as the savepoint `name`: nobody else on the connection begins or ends one meanwhile. */
  write<T>(fn: () => Promise<T>, name: string): Promise<T>;
  /** Whether the calling code runs in one inside it: what else is asked for in it waits for that one. */
  isAround(): boolean;
}

/** The connection, or a transaction open on it: what the transactions directly in it take turns on. */
interface Level {
  parent?: Level;
  depth: number;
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

/** `transaction` for an executor over one connection. `fn` is given what begins one inside its own, wherever that is called from. */
export function sharedTransactions(control: ConnectionControl): <T>(fn: (nested: Nested) => Promise<T>, options?: TransactionOptions) => Promise<T> {
  const connection: Level = { depth: 0, last: Promise.resolve() };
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

  /**
   * Where one begins that is asked for inside `level`: in that, or in the one inside it that the calling code runs in. (That may be
   * another manager's: `level` would wait for it, and it for this one.)
   */
  const inside = (level: Level): Level => {
    const current = around();
    for (let at: Level | undefined = context && current; at; at = at.parent) if (at === level) return current;
    return level;
  };

  /**
   * The savepoints of all levels are set and released one after the other, and those of single writes with all that is in them: on MySQL
   * one goes when one that was set before it is released.
   */
  let last: Promise<unknown> = Promise.resolve();
  const oneByOne = <T>(run: () => Promise<T>): Promise<T> => {
    const turn = last.then(run);
    last = turn.catch(() => {});
    return turn;
  };

  /** What `level` is to those inside it. */
  const nested = (level: Level): Nested => ({
    run: (fn) => begin(inside(level), fn, { interactive: true }),
    write: (fn, name) => oneByOne(() => inSavepoint((sql) => control.run(sql), name, fn)),
    isAround: () => inside(level) !== level
  });

  const begin = <T>(parent: Level, fn: (nested: Nested) => Promise<T>, options?: TransactionOptions): Promise<T> => {
    const turn = parent.last.then(async () => {
      const own: Level = { parent, depth: parent.depth + 1, last: Promise.resolve() };
      const savepoint = savepointName(own.depth);
      const joined = await oneByOne(() => control.join(parent !== connection, savepoint));
      const outer = interactive;
      const run = () => fn(nested(own));
      try {
        if (!joined) await control.begin();
        if (options?.interactive) interactive = own;
        const result = await (context ? context.run(own, run) : run());
        await end(own);
        await oneByOne(() => (joined ? control.run(`RELEASE SAVEPOINT ${savepoint}`) : control.commit()));
        return result;
      } catch (error) {
        await end(own);
        await oneByOne(async () => {
          if (!joined) return control.rollback();
          await control.run(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => {});
          return control.run(`RELEASE SAVEPOINT ${savepoint}`);
        }).catch(() => {});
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
  return (fn, options) => begin(around(), fn, options);

  /** Nothing more joins `level`, and what has (without being awaited in it) is done. */
  async function end(level: Level): Promise<void> {
    level.ended = true;
    await level.last;
  }
}
