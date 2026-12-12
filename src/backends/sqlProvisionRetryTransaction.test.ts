/**
 * A model whose provisioning failed is provisioned again by its next operation (the retry). A
 * transaction must never be that operation's connection: on MySQL any DDL commits implicitly, so the
 * writes the transaction made before it would survive its rollback (SQL-1). transaction() retries
 * every failed model on the pool before BEGIN, and its scope refuses a model that still fails with
 * that failure instead of provisioning it. And a failing model the transaction never touches does not
 * fail it, even while that model's retry is in flight (SQL-7).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { newDb } from "pg-mem";
import { createPool, type Pool as MySqlPool } from "mysql2/promise";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { MySqlBackend } from "./sql/MySqlBackend.js";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";
import type { Backend } from "../core/Backend.js";

const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";

let release: () => Promise<void>;
let my: MySqlPool;
let pgPool: pg.Pool;
beforeAll(async () => {
  release = await exclusiveLiveDbs(PG_URL, MYSQL_URL);
  my = createPool({ uri: MYSQL_URL });
  pgPool = new pg.Pool({ connectionString: PG_URL });
}, 600_000);
afterAll(async () => {
  await my.query("DROP TABLE IF EXISTS zzsqpr_bad, zzsqpr_good").catch(() => {});
  await pgPool.query('DROP TABLE IF EXISTS "zzsqpr_bad", "zzsqpr_good"').catch(() => {});
  await my.end();
  await pgPool.end();
  await release();
});

/** A MySQL pool whose first CREATE INDEX on zzsqpr_bad fails, as a lock wait timeout would. */
function flakyMySql(): MySqlPool {
  let failed = false;
  return new Proxy(my, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "query" || prop === "execute")
        return (q: any, v: any) => {
          const sql = typeof q === "string" ? q : q.sql;
          if (!failed && /CREATE UNIQUE INDEX `zzsqpr_bad/.test(sql)) {
            failed = true;
            return Promise.reject(Object.assign(new Error("Lock wait timeout exceeded; try restarting transaction"), { errno: 1205 }));
          }
          return (value as Function).call(target, q, v);
        };
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

interface Engine {
  name: string;
  /** Backends over one database: each call is a fresh backend (a fresh process, as far as memos go). */
  fresh(): Promise<() => Backend>;
  goodCount(make: () => Backend): Promise<number>;
  /**
   * A real server: a rollback reverts, and a failed CREATE INDEX leaves nothing behind. pg-mem keeps
   * the writes on ROLLBACK, and keeps the index a failed CREATE UNIQUE INDEX began (so a retry finds it).
   */
  faithful: boolean;
}

const engines: Engine[] = [
  {
    name: "MySQL",
    async fresh() {
      await my.query("DROP TABLE IF EXISTS zzsqpr_bad, zzsqpr_good");
      return () => new MySqlBackend(my);
    },
    goodCount: async () => Number(((await my.query("SELECT COUNT(*) AS n FROM zzsqpr_good")) as any)[0][0].n),
    faithful: true
  },
  {
    name: "Postgres",
    async fresh() {
      await pgPool.query('DROP TABLE IF EXISTS "zzsqpr_bad", "zzsqpr_good"');
      return () => new PostgresBackend(pgPool);
    },
    goodCount: async () => Number((await pgPool.query('SELECT COUNT(*) AS n FROM "zzsqpr_good"')).rows[0].n),
    faithful: true
  },
  {
    name: "Postgres (pg-mem)",
    async fresh() {
      const pool = new (newDb().adapters.createPg().Pool)();
      return () => new PostgresBackend(pool);
    },
    goodCount: async (make) => {
      const orm = new RepositoryManager({ backend: make() });
      const good = orm.define({ name: "zzsqpr_good", properties: { name: text() } });
      await orm.ready();
      return good.all().count();
    },
    faithful: false
  }
];

async function seedDuplicates(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const bad = orm.define({ name: "zzsqpr_bad", properties: { e: text() } });
  await orm.ready();
  bad.save(bad.createInstance({ uuid: "b1", e: "dup" }));
  bad.save(bad.createInstance({ uuid: "b2", e: "dup" }));
  await bad.persist();
}

function defineUnique(backend: Backend) {
  const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
  const good = orm.define({ name: "zzsqpr_good", properties: { name: text() } });
  const bad = orm.define({ name: "zzsqpr_bad", properties: { e: text({ unique: true }) } });
  return { orm, good, bad };
}

describe("provisioning retries never run inside a transaction", () => {
  for (const engine of engines) {
    it.runIf(engine.faithful)(
      `[${engine.name}] a transaction that touches a model whose provisioning fails rejects with that failure and stores none of its writes`,
      async () => {
        const make = await engine.fresh();
        await seedDuplicates(make());
        const { orm, good, bad } = defineUnique(make());
        await expect(orm.ready()).rejects.toThrow(/could not be created/);
        const outcome = orm.transaction(async (tx) => {
          const g = tx.repository<typeof good>("zzsqpr_good");
          g.save(g.createInstance({ uuid: "g1", name: "x" }));
          await g.persist();
          await tx.repository<typeof bad>("zzsqpr_bad").all().count();
        });
        await expect(outcome).rejects.toThrow(/index "e" could not be created on "zzsqpr_bad"/);
        expect(await engine.goodCount(make)).toBe(0);
      },
      60_000
    );

    it(`[${engine.name}] a transaction over a healthy model is not failed by another model's provisioning failure or in-flight retry`, async () => {
      const make = await engine.fresh();
      await seedDuplicates(make());
      const { orm, good, bad } = defineUnique(make());
      await expect(orm.ready()).rejects.toThrow(/could not be created/);
      const retry = bad.all().count().catch((e) => e); // starts a provisioning retry of zzsqpr_bad
      let error: unknown = null;
      await orm
        .transaction(async (tx) => {
          const g = tx.repository<typeof good>("zzsqpr_good");
          g.save(g.createInstance({ uuid: "g2", name: "y" }));
        })
        .catch((e) => (error = e));
      if (engine.faithful) expect(String(await retry)).toMatch(/could not be created/); // still failing
      else await retry;
      expect(String(error)).toBe("null");
      expect(await engine.goodCount(make)).toBe(1);
    }, 60_000);
  }

  it("[MySQL] a passing provisioning failure heals before BEGIN, and a transaction that rolls back keeps none of its writes", async () => {
    await my.query("DROP TABLE IF EXISTS zzsqpr_bad, zzsqpr_good");
    const orm = new RepositoryManager({ backend: new MySqlBackend(flakyMySql()), onProvisionError: () => {} });
    const good = orm.define({ name: "zzsqpr_good", properties: { name: text() } });
    const bad = orm.define({ name: "zzsqpr_bad", properties: { e: text({ unique: true }) } });
    await expect(orm.ready()).rejects.toThrow(/Lock wait timeout/); // zzsqpr_bad's unique index failed once
    const outcome = orm.transaction(async (tx) => {
      const g = tx.repository<typeof good>("zzsqpr_good");
      g.save(g.createInstance({ uuid: "g3", name: "z" }));
      await g.persist();
      expect(await tx.repository<typeof bad>("zzsqpr_bad").all().count()).toBe(0); // provisioned before BEGIN
      throw new Error("the application aborts the transaction");
    });
    await expect(outcome).rejects.toThrow(/the application aborts/);
    expect(Number(((await my.query("SELECT COUNT(*) AS n FROM zzsqpr_good")) as any)[0][0].n)).toBe(0);
    const [indexes] = (await my.query("SHOW INDEX FROM zzsqpr_bad WHERE Key_name = 'zzsqpr_bad_e'")) as any;
    expect(indexes.length).toBeGreaterThan(0); // and the index the failure left out is there now
  }, 60_000);
});
