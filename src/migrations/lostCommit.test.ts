/**
 * A commit that gets no answer: the server has it, and the connection is gone before it says so. A backend with
 * the `resilience` option runs the transaction again, so a migration's has to find out that it committed: each
 * step runs once, whichever commit of the run it was. Postgres (a phase is one transaction) and MySQL (a page,
 * or a statement with its journal row, is).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createPool, type Pool as MySqlPool } from "mysql2/promise";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, json, text } from "../properties/factories.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import type { Backend } from "../core/Backend.js";
import type { Migration } from "./types.js";
import { exclusiveLiveDbs, requireLiveDb } from "../testing/liveDb.testutil.js";

const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";
const MODEL = "lost_commit";
const TABLES = [MODEL, "_object_repository_migration_log", "_object_repository_schema_state"];

let release: () => Promise<void> = async () => {};
let pgPool: pg.Pool | undefined;
let myPool: MySqlPool | undefined;
beforeAll(async () => {
  release = await exclusiveLiveDbs(PG_URL, MYSQL_URL);
  try {
    const pool = new pg.Pool({ connectionString: PG_URL, connectionTimeoutMillis: 5000 });
    await pool.query("SELECT 1");
    pgPool = pool;
  } catch (error) {
    requireLiveDb(error);
  }
  try {
    const pool = createPool({ uri: MYSQL_URL, connectTimeout: 5000 });
    await pool.query("SELECT 1");
    myPool = pool;
  } catch (error) {
    requireLiveDb(error);
  }
}, 700_000);
afterAll(async () => {
  await pgPool?.end().catch(() => {});
  await myPool?.end().catch(() => {});
  await release();
});

/** Counts the commits of the migrations; the one numbered `lost` gets no answer. */
class Commits {
  count = 0;
  migrating = false;
  constructor(readonly lost: number) {}
  async answer<T>(commit: Promise<T>): Promise<T> {
    const result = await commit;
    if (this.migrating && ++this.count === this.lost) throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    return result;
  }
}

const resilience = { backoffMs: 1 };
const ENGINES: Array<[string, (commits: Commits) => Promise<Backend | null>]> = [
  [
    "Postgres",
    async (commits) => {
      const pool = pgPool;
      if (!pool) return null;
      await pool.query(`DROP TABLE IF EXISTS ${TABLES.map((table) => `"${table}"`).join(", ")} CASCADE`);
      const connect = async () => {
        const client = await pool.connect();
        const query = (sql: string, params: unknown[]) => (sql === "COMMIT" ? commits.answer(client.query(sql, params)) : client.query(sql, params));
        return { query, release: () => client.release() };
      };
      return new PostgresBackend({ query: (sql: string, params: unknown[]) => pool.query(sql, params), connect } as never, resilience);
    }
  ],
  [
    "MySQL",
    async (commits) => {
      const pool = myPool;
      if (!pool) return null;
      await pool.query(`DROP TABLE IF EXISTS ${TABLES.map((table) => `\`${table}\``).join(", ")}`);
      const getConnection = async () => {
        const connection = await pool.getConnection();
        const calls = { query: connection.query.bind(connection), beginTransaction: () => connection.beginTransaction(), rollback: () => connection.rollback(), release: () => connection.release() };
        return { connection: {}, ...calls, commit: () => commits.answer(connection.commit()) };
      };
      return new MySqlBackend({ pool: {}, query: pool.query.bind(pool), getConnection } as never, resilience);
    }
  ]
];

// Each step changes what it finds, so that one run twice shows.
const first: Migration = {
  name: "0001",
  up: (m) => {
    m.transform(MODEL, "tenfold", ["n"]);
    m.retypeField(MODEL, "note", "text", "json");
    m.renameField(MODEL, "a", "b", "text");
    m.addField(MODEL, "tier", "text", { fill: "free" });
  },
  transforms: { tenfold: (row) => ({ ...row, n: Number(row.n) * 10 }) }
};
const second: Migration = {
  name: "0002",
  up: (m) => m.transform(MODEL, "more", ["n"]),
  down: (m) => m.transform(MODEL, "less", ["n"]),
  transforms: { more: (row) => ({ ...row, n: Number(row.n) + 1 }), less: (row) => ({ ...row, n: Number(row.n) - 1 }) }
};

/** Migrate and roll the last migration back, write on, and what a process that starts then reads. */
async function run(backend: Backend, commits = new Commits(0)): Promise<unknown> {
  const old = new RepositoryManager({ backend });
  const before = old.define({ name: MODEL, properties: { n: integer(), note: text(), a: text() } }) as any;
  await old.ready();
  for (const uuid of ["x", "y", "z"]) await before.create({ uuid, n: uuid.charCodeAt(0) - 119, note: `say "${uuid}"`, a: uuid });
  const orm = new RepositoryManager({ backend });
  const properties = () => ({ n: integer(), note: json<string>(), b: text(), tier: text() });
  const docs = orm.define({ name: MODEL, properties: properties() }) as any;
  await orm.ready();
  commits.migrating = true;
  await orm.migrate([first, second], { batchSize: 2 });
  const between = (await docs.all().sort("uuid").list()).map(({ n }: any) => n);
  await orm.rollback([first, second], 1, { batchSize: 2 });
  commits.migrating = false;
  await docs.create({ uuid: "zz", n: 7, note: "new", b: "b", tier: "paid" });
  const seen = new RepositoryManager({ backend }).define({ name: MODEL, properties: properties() }) as any;
  return { between, after: (await seen.all().sort("uuid").list()).map(({ n, note, b, tier }: any) => [n, note, b, tier]) };
}

describe("a commit without an answer", () => {
  for (const [engine, open] of ENGINES) {
    it(`is found in the journal, and its steps don't run again [${engine}]`, async (context) => {
      const want = await run(new InMemoryBackend());
      expect(want).toEqual({ between: [11, 21, 31], after: [[10, 'say "x"', "x", "free"], [20, 'say "y"', "y", "free"], [30, 'say "z"', "z", "free"], [7, "new", "b", "paid"]] });
      for (let lost = 1; ; lost++) {
        const commits = new Commits(lost);
        const backend = await open(commits);
        if (!backend) return context.skip();
        const left = await run(backend, commits).catch((error: Error) => `${error.name}: ${error.message}`);
        expect({ lost, left }).toEqual({ lost, left: want });
        if (commits.count < lost) break;
      }
    }, 600_000);
  }
});
