// uniquePreCheck binds one placeholder per record (2N for N records); over 32,767 records node-postgres
// overflows its 16-bit parameter count and the persist fails. Postgres only.
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import pg from "pg";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";

// Live Postgres only: skipped without PG_URL (the pre-commit run), unless REQUIRE_LIVE_DBS asks for it.
const live = !!process.env.PG_URL || !!process.env.REQUIRE_LIVE_DBS;

let release: () => Promise<void>;
let pool: pg.Pool;
beforeAll(async () => {
  if (!live) return;
  release = await exclusiveLiveDbs(process.env.PG_URL!, process.env.MYSQL_URL!);
  pool = new pg.Pool({ connectionString: process.env.PG_URL! });
  await pool.query('DROP TABLE IF EXISTS "zzsqpc_users"');
}, 600_000);
beforeEach(async () => {
  if (!live) return;
  await pool.query('DROP TABLE IF EXISTS "zzsqpc_users"');
  await pool.query('DROP TABLE IF EXISTS "zzsqpc_pairs"');
});
afterAll(async () => {
  if (!live) return;
  await pool.query('DROP TABLE IF EXISTS "zzsqpc_users"');
  await pool.query('DROP TABLE IF EXISTS "zzsqpc_pairs"');
  await pool.end();
  await release();
});

it.skipIf(!live)("[Postgres + uniquePreCheck] persists 40,000 new records with a unique email", async () => {
  const orm = new RepositoryManager({ backend: new PostgresBackend(pool, undefined, { uniquePreCheck: true }) });
  const users = orm.define({ name: "zzsqpc_users", properties: { email: text({ unique: true }) } });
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

it.skipIf(!live)("[Postgres + uniquePreCheck] still refuses a duplicate of an existing row in a 40,000-record persist", async () => {
  const orm = new RepositoryManager({ backend: new PostgresBackend(pool, undefined, { uniquePreCheck: true }) });
  const users = orm.define({ name: "zzsqpc_users", properties: { email: text({ unique: true }) } });
  await orm.ready();
  users.save(users.createInstance({ uuid: "first", email: "user39999@example.com" }));
  await users.persist();
  for (let i = 0; i < 40_000; i++) users.save(users.createInstance({ uuid: `u${i}`, email: `user${i}@example.com` }));
  await expect(users.persist()).rejects.toThrow(/unique/i);
  expect(await users.all().count()).toBe(1);
}, 120_000);

it.skipIf(!live)("[Postgres + uniquePreCheck] persists 40,000 records under a compound unique key", async () => {
  const orm = new RepositoryManager({ backend: new PostgresBackend(pool, undefined, { uniquePreCheck: true }) });
  const rows = orm.define({
    name: "zzsqpc_pairs",
    properties: { a: text(), b: text() },
    indexes: [{ name: "zzsqpc_pairs_ab", fields: ["a", "b"], unique: true }]
  });
  await orm.ready();
  for (let i = 0; i < 40_000; i++) rows.save(rows.createInstance({ uuid: `p${i}`, a: `a${i % 7}`, b: `b${i}` }));
  await rows.persist();
  expect(await rows.all().count()).toBe(40_000);
  rows.save(rows.createInstance({ uuid: "dup", a: "a0", b: "b0" }));
  await expect(rows.persist()).rejects.toThrow(/unique/i);
}, 120_000);
