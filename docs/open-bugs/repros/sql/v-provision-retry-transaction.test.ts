// SQL-1 / SQL-7: since provisioning failures are retried (A1b), a model whose provisioning failed has no
// memo, so a transaction that touches it provisions it on the transaction's connection. On MySQL the DDL
// commits implicitly: writes the transaction made before it survive its rollback. And transaction() waits
// on every in-flight provisioning, so a retry of an unrelated model fails a transaction that never uses it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createPool, type Pool as MySqlPool } from "mysql2/promise";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";
import type { Backend } from "../core/Backend.js";

let release: () => Promise<void>;
let my: MySqlPool;
let pgPool: pg.Pool;
beforeAll(async () => {
  release = await exclusiveLiveDbs(process.env.PG_URL!, process.env.MYSQL_URL!);
  my = createPool({ uri: process.env.MYSQL_URL! });
  pgPool = new pg.Pool({ connectionString: process.env.PG_URL! });
}, 600_000);
afterAll(async () => {
  await my.query("DROP TABLE IF EXISTS zzsqvd_bad, zzsqvd_good");
  await pgPool.query('DROP TABLE IF EXISTS "zzsqvd_bad", "zzsqvd_good"');
  await my.end();
  await pgPool.end();
  await release();
});

/** A MySQL pool whose first CREATE INDEX on zzsqvd_bad fails, as a lock wait timeout would. */
function flakyMySql(): MySqlPool {
  let failed = false;
  return new Proxy(my, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "query" || prop === "execute")
        return (q: any, v: any) => {
          const sql = typeof q === "string" ? q : q.sql;
          if (!failed && /CREATE UNIQUE INDEX `zzsqvd_bad/.test(sql)) {
            failed = true;
            return Promise.reject(Object.assign(new Error("Lock wait timeout exceeded; try restarting transaction"), { errno: 1205 }));
          }
          return (value as Function).call(target, q, v);
        };
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

const engines: Array<[string, () => Backend, () => Promise<unknown>, () => Promise<number>]> = [
  [
    "MySQL",
    () => new MySqlBackend(my),
    () => my.query("DROP TABLE IF EXISTS zzsqvd_bad, zzsqvd_good"),
    async () => Number(((await my.query("SELECT COUNT(*) AS n FROM zzsqvd_good")) as any)[0][0].n)
  ],
  [
    "Postgres",
    () => new PostgresBackend(pgPool),
    () => pgPool.query('DROP TABLE IF EXISTS "zzsqvd_bad", "zzsqvd_good"'),
    async () => Number((await pgPool.query('SELECT COUNT(*) AS n FROM "zzsqvd_good"')).rows[0].n)
  ]
];

async function seedDuplicates(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const bad = orm.define({ name: "zzsqvd_bad", properties: { e: text() } });
  await orm.ready();
  bad.save(bad.createInstance({ uuid: "b1", e: "dup" }));
  bad.save(bad.createInstance({ uuid: "b2", e: "dup" }));
  await bad.persist();
}

function defineUnique(backend: Backend) {
  const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
  const good = orm.define({ name: "zzsqvd_good", properties: { name: text() } });
  const bad = orm.define({ name: "zzsqvd_bad", properties: { e: text({ unique: true }) } });
  return { orm, good, bad };
}

describe("provisioning retry and transactions", () => {
  for (const [name, make, reset, goodCount] of engines) {
    it(`[${name}] SQL-1: a failed transaction that touched a model whose provisioning failed stores none of its writes`, async () => {
      await reset();
      await seedDuplicates(make());
      const { orm, good, bad } = defineUnique(make());
      await expect(orm.ready()).rejects.toThrow(/could not be created/);
      await orm
        .transaction(async (tx) => {
          const g = tx.repository<typeof good>("zzsqvd_good");
          g.save(g.createInstance({ uuid: "g1", name: "x" }));
          await g.persist();
          await tx.repository<typeof bad>("zzsqvd_bad").all().count();
        })
        .catch(() => {});
      expect(await goodCount()).toBe(0);
    }, 60_000);

    it(`[${name}] SQL-7: a transaction over a healthy model is not failed by another model's in-flight provisioning retry`, async () => {
      await reset();
      await seedDuplicates(make());
      const { orm, good, bad } = defineUnique(make());
      await expect(orm.ready()).rejects.toThrow(/could not be created/);
      const retry = bad.all().count().catch((e) => e); // starts a provisioning retry of zzsqvd_bad
      let error: unknown = null;
      await orm
        .transaction(async (tx) => {
          const g = tx.repository<typeof good>("zzsqvd_good");
          g.save(g.createInstance({ uuid: "g2", name: "y" }));
        })
        .catch((e) => (error = e));
      await retry;
      expect(String(error)).toBe("null");
      expect(await goodCount()).toBe(1);
    }, 60_000);
  }

  it("[MySQL] SQL-1 after a passing failure: a transaction that rolls back keeps none of its writes", async () => {
    await my.query("DROP TABLE IF EXISTS zzsqvd_bad, zzsqvd_good");
    const orm = new RepositoryManager({ backend: new MySqlBackend(flakyMySql()), onProvisionError: () => {} });
    const good = orm.define({ name: "zzsqvd_good", properties: { name: text() } });
    const bad = orm.define({ name: "zzsqvd_bad", properties: { e: text({ unique: true }) } });
    await orm.ready().catch(() => {}); // zzsqvd_bad's unique index failed once (a lock wait timeout)
    await orm
      .transaction(async (tx) => {
        const g = tx.repository<typeof good>("zzsqvd_good");
        g.save(g.createInstance({ uuid: "g3", name: "z" }));
        await g.persist();
        await tx.repository<typeof bad>("zzsqvd_bad").all().count(); // provisions it now, inside the transaction
        throw new Error("the application aborts the transaction");
      })
      .catch(() => {});
    expect(Number(((await my.query("SELECT COUNT(*) AS n FROM zzsqvd_good")) as any)[0][0].n)).toBe(0);
  }, 60_000);
});
