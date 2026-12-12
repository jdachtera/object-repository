/**
 * `patch` / `patchWhere` on Postgres and MySQL are atomic per record: the rows are locked
 * (`SELECT … FOR UPDATE`) and patched in one transaction, so concurrent increments all count and an
 * optimistic-lock guard lets exactly one writer through. Before, both engines read, computed and wrote
 * back, and concurrent writers lost updates.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import pg from "pg";
import { createPool, type Pool as MySqlPool } from "mysql2/promise";
import { exclusiveLiveDbs, requireLiveDb } from "../testing/liveDb.testutil.js";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { MySqlBackend } from "./sql/MySqlBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { eq, gte } from "../expressions/index.js";
import { inc, set } from "../repository/patch.js";
import type { Backend } from "../core/Backend.js";

const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";

let releaseLiveDbs: () => Promise<void> = async () => {};
beforeAll(async () => {
  releaseLiveDbs = await exclusiveLiveDbs(PG_URL, MYSQL_URL);
}, 700_000);
afterAll(async () => {
  await releaseLiveDbs();
});

type Engine = { name: string; open(): Promise<{ backend: () => Backend; drop(table: string): Promise<void>; close(): Promise<void> } | null> };

const ENGINES: Engine[] = [
  {
    name: "Postgres",
    async open() {
      try {
        const pool = new pg.Pool({ connectionString: PG_URL, max: 12 });
        await pool.query("SELECT 1");
        return {
          backend: () => new PostgresBackend(pool),
          drop: async (table) => void (await pool.query(`DROP TABLE IF EXISTS "${table}"`)),
          close: () => pool.end()
        };
      } catch (error) {
        requireLiveDb(error);
        return null;
      }
    }
  },
  {
    name: "MySQL",
    async open() {
      try {
        const pool: MySqlPool = createPool({ uri: MYSQL_URL, connectionLimit: 12 });
        await pool.query("SELECT 1");
        return {
          backend: () => new MySqlBackend(pool),
          drop: async (table) => void (await pool.query(`DROP TABLE IF EXISTS \`${table}\``)),
          close: () => pool.end()
        };
      } catch (error) {
        requireLiveDb(error);
        return null;
      }
    }
  }
];

for (const engine of ENGINES) {
  describe(`atomic patch on ${engine.name}`, () => {
    let db: Awaited<ReturnType<Engine["open"]>> = null;
    beforeAll(async () => {
      db = await engine.open();
      await db?.drop("atomic_counter");
    });
    afterAll(async () => {
      await db?.drop("atomic_counter");
      await db?.close();
    });

    /** `n` managers, each with its own backend over the shared pool: separate processes, in effect. */
    async function counters(n: number) {
      const repos = [];
      for (let i = 0; i < n; i++) {
        const orm = new RepositoryManager({ backend: db!.backend() });
        repos.push(orm.define({ name: "atomic_counter", properties: { label: text(), n: integer(), version: integer() } }));
        await orm.ready();
      }
      return repos;
    }

    it("concurrent inc()s through patch and patchWhere all count", async () => {
      if (!db) return;
      const repos = await counters(10);
      const row = repos[0]!.createInstance({ label: "c", n: 0, version: 0 });
      repos[0]!.save(row);
      await repos[0]!.persist();
      await Promise.all(repos.map((repo) => repo.patch(row.uuid, { n: inc(1) })));
      await Promise.all(repos.map((repo) => repo.patchWhere(eq("label", "c"), { n: inc(2) })));
      const [fresh] = await counters(1);
      expect((await fresh!.get(row.uuid))!.n).toBe(30);
    });

    it("an optimistic lock lets exactly one of several concurrent writers through", async () => {
      if (!db) return;
      const repos = await counters(6);
      const row = repos[0]!.createInstance({ label: "lock", n: 0, version: 0 });
      repos[0]!.save(row);
      await repos[0]!.persist();
      const results = await Promise.all(
        repos.map((repo, i) => repo.patch(row.uuid, { version: inc(1), label: set(`writer ${i}`) }, { where: eq("version", 0) }))
      );
      expect(results.filter((result) => result !== null)).toHaveLength(1);
      const [fresh] = await counters(1);
      expect((await fresh!.get(row.uuid))!.version).toBe(1);
    });

    it("a guard that stops holding under a concurrent write leaves the row alone", async () => {
      if (!db) return;
      const repos = await counters(8);
      const row = repos[0]!.createInstance({ label: "stock", n: 3, version: 0 });
      repos[0]!.save(row);
      await repos[0]!.persist();
      // eight buyers, three in stock: decrement only while n ≥ 1
      const sold = await Promise.all(repos.map((repo) => repo.patch(row.uuid, { n: inc(-1) }, { where: gte("n", 1) })));
      expect(sold.filter((result) => result !== null)).toHaveLength(3);
      const [fresh] = await counters(1);
      expect((await fresh!.get(row.uuid))!.n).toBe(0);
    });
  });
}
