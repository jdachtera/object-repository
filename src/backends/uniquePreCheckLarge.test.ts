// uniquePreCheck binds one placeholder per record (2N for N records); over 32,767 records node-postgres
// overflows its 16-bit parameter count and the persist fails. Postgres only. MySQL has them all in the text of the
// statement, which may be no longer than `max_allowed_packet`.
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import pg from "pg";
import { createPool } from "mysql2/promise";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { MySqlBackend } from "./sql/MySqlBackend.js";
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

it.skipIf(!live)("[MySQL + uniquePreCheck] asks for long keys, and for many records, in statements the server takes", async () => {
  const mysql = createPool({ uri: process.env.MYSQL_URL! });
  const longest: number[] = [];
  const noted = async (sql: string, params: unknown[]) => {
    longest.push(sql.length + params.reduce((length: number, value) => length + String(value).length, 0));
    return mysql.query(sql, params);
  };
  try {
    await mysql.query("DROP TABLE IF EXISTS zzsqpc_long");
    const orm = new RepositoryManager({ backend: new MySqlBackend({ query: noted } as never, undefined, { uniquePreCheck: true }) });
    const rows = orm.define({ name: "zzsqpc_long", properties: { k: text({ unique: true }), n: integer() } });
    await orm.ready();
    const key = (i: number) => `${i}`.padEnd(300_000, "x");
    const save = (uuid: string, k: string, n: number) => void rows.save(rows.createInstance({ uuid, k, n }));
    for (let i = 0; i < 30; i++) save(`r${i}`, key(i), 0);
    await rows.persist();
    for (let i = 0; i < 30; i++) save(`r${i}`, key(i), 1); // each its own value: no conflict
    await rows.persist();
    for (let i = 30; i < 59; i++) save(`r${i}`, key(i), 1);
    save("twin", key(29), 1);
    await expect(rows.persist()).rejects.toThrow(/unique/i);
    expect([await rows.all().count(), await rows.all().filter(eq("n", 1)).count()]).toEqual([30, 30]);
    // More uuids than one statement holds beside the keys.
    const many = (from: number, twin?: string) => {
      for (let i = from; i < from + 9_000; i++) save(`${i}`.padEnd(200, "-"), twin && i === from + 8_999 ? twin : `k${i}`, 2);
    };
    many(0);
    await rows.persist();
    many(0);
    await rows.persist();
    many(9_000, "k1");
    await expect(rows.persist()).rejects.toThrow(/unique/i);
    expect(await rows.all().count()).toBe(9_030);
    expect(Math.max(...longest)).toBeLessThan(5_500_000);
  } finally {
    await mysql.query("DROP TABLE IF EXISTS zzsqpc_long");
    await mysql.end();
  }
}, 240_000);
