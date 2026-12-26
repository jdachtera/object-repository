/**
 * Run one scenario on every engine and hold each to the in-memory reference.
 *
 * For fixtures that port a real application's schema (src/fixtures/*): a scenario defines its models
 * on a fresh store, writes, queries, and returns what the application would see. `onEveryEngine` runs
 * it once on the reference to get the expected result, then on each engine, and asserts they agree.
 *
 *   const engines = useEngines("wp_");                 // a table prefix (and Mongo database) of its own
 *   onEveryEngine(engines, "a post's terms, through the join model", async (backend) => { ... });
 *
 * The live engines (Postgres, MySQL, Mongo) are held exclusively for the file and emptied of the
 * fixture's tables before each case, so a fixture must name every model with its prefix. They skip
 * when no server is reachable, unless REQUIRE_LIVE_DBS is set (as in CI), where that fails instead.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import "fake-indexeddb/auto";
import pg from "pg";
import { newDb, DataType } from "pg-mem";
import { createConnection, createPool, type Pool as MySqlPool } from "mysql2/promise";
import { Decimal128, MongoClient, type Db } from "mongodb";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { D1Backend, type D1Database, type D1PreparedStatement } from "../backends/sqlite/D1Backend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { MongoBackend } from "../backends/mongo/MongoBackend.js";
import { isReservedModel, type Backend } from "../core/Backend.js";
import { exclusiveLiveDbs, requireLiveDb } from "./liveDb.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";
const MONGO_URL = process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017";

/**
 * The library's own bookkeeping tables, emptied with the fixture's: those of its reserved prefix, and what a replica
 * (`SyncBackend`) and a server's log (`BackendSyncTarget`) keep in their stores. A table left out here keeps its rows from
 * one scenario to the next, and on a run without its own schema per file (no live URL set) from the last run: the
 * sequences did, so a sequence started where the previous run's had stopped, and so did a replica's outbox.
 */
const SYNC_TABLES = ["_outbox", "_sync_state", "_sync_base", "__sync_changes__"];
const isLibrarys = (table: string): boolean => isReservedModel(table) || SYNC_TABLES.includes(table);

/**
 * A pg-mem database with the Postgres functions the backend's DDL needs and pg-mem lacks: `translate`,
 * which a case-insensitive index (`IndexField.caseInsensitive`) keys on.
 */
export function pgMem(): ReturnType<typeof newDb> {
  const db = newDb();
  db.public.registerFunction({
    name: "translate",
    args: [DataType.text, DataType.text, DataType.text],
    returns: DataType.text,
    implementation: (text: string | null, from: string, to: string) =>
      text === null ? null : [...text].map((c) => (from.includes(c) ? (to[from.indexOf(c)] ?? "") : c)).join("")
  });
  return db;
}

export interface Engine {
  name: string;
  /** A fresh, empty store, or `null` where this engine isn't reachable (the case skips). */
  open(): Promise<Backend | null>;
}

export interface Engines {
  prefix: string;
  /** Every engine under test, the reference excluded. */
  list: Engine[];
  /** The reference: what every engine is held to. */
  reference(): Backend;
  /**
   * Run `fn` with the engine named `name` to itself: concurrent tests in a file queue here, one at a time
   * per engine, so one never empties the tables another is using.
   */
  exclusive<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

/**
 * Register the engines for this test file. `prefix` must start every model name the fixture defines
 * (e.g. "wp_"): it is what gets dropped between cases, and names the fixture's Mongo database.
 */
/**
 * The Mongo database `useEngines(prefix)` works in. One per worker: files sharing a prefix (a fixture's
 * app and bugs tests) run at once in different workers, and each clears its database between cases.
 */
export function mongoFixtureDb(prefix: string): string {
  return `fixture_${prefix.replace(/_+$/, "")}_${process.env.VITEST_POOL_ID ?? "0"}`;
}

export function useEngines(prefix: string): Engines {
  if (!/^[a-z][a-z0-9_]*$/.test(prefix)) throw new Error(`useEngines: prefix "${prefix}" must be lowercase letters, digits and underscores`);
  let release: () => Promise<void> = async () => {};
  let pgPool: pg.Pool | undefined;
  let myPool: MySqlPool | undefined;
  let mongo: MongoClient | undefined;
  let mongoDb: Db | undefined;
  let idb = 0;

  beforeAll(async () => {
    release = await exclusiveLiveDbs(PG_URL, MYSQL_URL);
    // A short timeout tells a missing server from a live one; the pools the cases then use wait longer,
    // since a busy server (CI runs the live files in parallel) can take more than that to accept one.
    try {
      const probe = new pg.Client({ connectionString: PG_URL, connectionTimeoutMillis: 2000 });
      await probe.connect();
      await probe.end();
      pgPool = new pg.Pool({ connectionString: PG_URL, connectionTimeoutMillis: 30_000 });
    } catch (error) {
      requireLiveDb(error);
    }
    try {
      const probe = await createConnection({ uri: MYSQL_URL, connectTimeout: 2000 });
      await probe.end();
      myPool = createPool({ uri: MYSQL_URL, connectTimeout: 30_000 });
    } catch (error) {
      requireLiveDb(error);
    }
    try {
      const probe = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 2000 });
      await probe.connect();
      await probe.close();
      const client = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 30_000 });
      await client.connect();
      mongo = client;
      mongoDb = client.db(mongoFixtureDb(prefix));
    } catch (error) {
      requireLiveDb(error);
    }
  }, 700_000);

  afterAll(async () => {
    await pgPool?.end().catch(() => {});
    await myPool?.end().catch(() => {});
    await mongo?.close().catch(() => {});
    await release();
  });

  const pgTables = async (pool: pg.Pool): Promise<string[]> =>
    (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = current_schema()")).rows
      .map((row: { tablename: string }) => row.tablename)
      .filter((name: string) => name.startsWith(prefix) || isLibrarys(name));
  const myTables = async (pool: MySqlPool): Promise<string[]> => {
    const [rows] = (await pool.query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()")) as unknown as [
      Array<{ name: string }>
    ];
    return rows.map((row) => row.name).filter((name) => name.startsWith(prefix) || isLibrarys(name));
  };

  const queues = new Map<string, Promise<unknown>>();
  const exclusive = <T,>(name: string, fn: () => Promise<T>): Promise<T> => {
    const run = (queues.get(name) ?? Promise.resolve()).then(fn, fn);
    queues.set(name, run.catch(() => {}));
    return run;
  };

  return {
    prefix,
    exclusive,
    reference: () => new InMemoryBackend(),
    list: [
      { name: "SQLite", open: async () => new SQLiteBackend(new DatabaseSync(":memory:")) },
      { name: "IndexedDB", open: async () => new IndexedDBBackend({ name: `${prefix}${idb++}` }) },
      { name: "Postgres (pg-mem)", open: async () => new PostgresBackend(new (pgMem().adapters.createPg().Pool)()) },
      {
        name: "Postgres",
        open: async () => {
          if (!pgPool) return null;
          const tables = await pgTables(pgPool);
          if (tables.length) await pgPool.query(`DROP TABLE IF EXISTS ${tables.map((t) => `"${t}"`).join(", ")} CASCADE`);
          return new PostgresBackend(pgPool);
        }
      },
      {
        name: "MySQL",
        open: async () => {
          if (!myPool) return null;
          const tables = await myTables(myPool);
          if (tables.length) await myPool.query(`DROP TABLE IF EXISTS ${tables.map((t) => `\`${t}\``).join(", ")}`);
          return new MySqlBackend(myPool);
        }
      },
      {
        name: "Mongo",
        open: async () => {
          if (!mongoDb) return null;
          await mongoDb.dropDatabase();
          return new MongoBackend(mongoDb as never, undefined, { decimal128: Decimal128 });
        }
      }
    ]
  };
}

/**
 * D1 over `node:sqlite`: asynchronous, a batch its only transaction, and its 100 parameters a statement. `isRemote`: a statement is on its
 * way for a while, and so is its answer, as over a network.
 */
class FakeD1 implements D1Database {
  constructor(private readonly isRemote = false, private readonly db = new DatabaseSync(":memory:")) {}
  private async travel(): Promise<void> {
    if (this.isRemote) await new Promise((resolve) => setImmediate(resolve));
  }
  prepare(sql: string): D1PreparedStatement & { now(): unknown } {
    let bound: unknown[] = [];
    const all = () => {
      if (bound.length > 100) throw new Error("too many SQL variables");
      return this.db.prepare(sql).all(...(bound as never[]));
    };
    const statement = {
      bind: (...params: unknown[]) => ((bound = params), statement),
      all: async <T,>() => {
        await this.travel();
        const results = all() as T[];
        await this.travel();
        return { results };
      },
      run: async () => {
        await this.travel();
        return statement.now();
      },
      now: () => ({ success: true, results: all() })
    };
    return statement;
  }
  /** One transaction, run without yielding: as on D1, no other statement lands inside a batch. */
  async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
    await this.travel();
    this.db.exec("BEGIN");
    try {
      const out = statements.map((statement) => (statement as ReturnType<FakeD1["prepare"]>).now());
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  async exec(sql: string): Promise<unknown> {
    return this.db.exec(sql);
  }
}

/** Run the file's scenarios on a (faked) D1 too: SQLite without an interactive transaction. */
export function withD1(engines: Engines, options: { isRemote?: boolean } = {}): void {
  engines.list.push({ name: "D1", open: async () => new D1Backend(new FakeD1(options.isRemote)) });
}

/** … and on a Mongo that runs transactions (`MONGO_RS_URL`), where a persist is one. */
export function withReplicaSet(engines: Engines): void {
  const url = process.env.MONGO_RS_URL;
  if (!url) return;
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 30_000 });
  engines.list.push({
    name: "Mongo (replica set)",
    open: async () => {
      const db = client.db(`${mongoFixtureDb(engines.prefix)}_rs`);
      await db.dropDatabase();
      return new MongoBackend(db as never, undefined, { decimal128: Decimal128 });
    }
  });
  afterAll(() => client.close());
}

/**
 * One test per engine: `scenario` runs on the reference and on that engine, and what it returns must
 * be equal. Return plain data in a deterministic order (sort rows; the order of a query without an
 * explicit sort is not part of the contract). A scenario that throws on the reference fails as such;
 * one that throws only on an engine fails that engine's test with the error.
 */
export function onEveryEngine(
  engines: Engines,
  title: string,
  scenario: (backend: Backend) => Promise<unknown>,
  timeout = 120_000,
  /** Engines (by name) skipped for this scenario, each with the reason — a test engine's own bug. */
  skip: Record<string, string> = {}
): void {
  // The reference's answer, computed once and shared by every engine's test.
  let reference: Promise<unknown> | undefined;
  const expected = () => (reference ??= scenario(engines.reference()));
  for (const engine of engines.list) {
    // The engines run at the same time (their waits on the live servers overlap); one engine runs one
    // scenario at a time, since each opens a fresh store over the same tables (`Engines.exclusive`).
    it.concurrent(`${title} [${engine.name}]`, async (context) => {
      if (skip[engine.name]) return context.skip(skip[engine.name]);
      await engines.exclusive(engine.name, async () => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        try {
          const want = await expected();
          const actual = await scenario(backend);
          context.expect(actual).toEqual(want);
        } finally {
          (backend as Partial<{ close(): void }>).close?.();
        }
      });
    }, timeout);
  }
}
