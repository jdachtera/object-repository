// SQL-9: uniquePreCheck binds one placeholder per record (2N for N records); over 32,767 records node-postgres
// overflows its 16-bit parameter count and the persist fails. Postgres only.
import { afterAll, beforeAll, expect, it } from "vitest";
import pg from "pg";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";

let release: () => Promise<void>;
let pool: pg.Pool;
beforeAll(async () => {
  release = await exclusiveLiveDbs(process.env.PG_URL!, process.env.MYSQL_URL!);
  pool = new pg.Pool({ connectionString: process.env.PG_URL! });
  await pool.query('DROP TABLE IF EXISTS "zzsqvi_users"');
}, 600_000);
afterAll(async () => {
  await pool.query('DROP TABLE IF EXISTS "zzsqvi_users"');
  await pool.end();
  await release();
});

it("[Postgres + uniquePreCheck] persists 40,000 new records with a unique email", async () => {
  const orm = new RepositoryManager({ backend: new PostgresBackend(pool, undefined, { uniquePreCheck: true }) });
  const users = orm.define({ name: "zzsqvi_users", properties: { email: text({ unique: true }) } });
  await orm.ready();
  for (let i = 0; i < 40_000; i++) users.save(users.createInstance({ uuid: `u${i}`, email: `user${i}@example.com` }));
  let error: unknown = null;
  try {
    await users.persist();
  } catch (e) {
    error = e;
  }
  expect(String(error)).toBe("null");
  expect(await users.all().count()).toBe(40_000);
}, 120_000);
