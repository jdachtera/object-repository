// SQL-2: Postgres provisioning takes index A to be "already built under its legacy 63-character name"
// when A's first 63 characters are another declared index's whole physical name (B). A's unique index is
// never built on a fresh database, and dropIndex(A) drops B. Model "zzsqvr_m" + "_" = 9 characters, so
// B = 54 characters gives a 63-character physical name.
import { afterAll, beforeAll, expect, it } from "vitest";
import pg from "pg";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

let release: () => Promise<void>;
let pool: pg.Pool;
beforeAll(async () => {
  release = await exclusiveLiveDbs(process.env.PG_URL!, process.env.MYSQL_URL!);
  pool = new pg.Pool({ connectionString: process.env.PG_URL! });
}, 600_000);
afterAll(async () => {
  await pool.query('DROP TABLE IF EXISTS "zzsqvr_m"');
  await pool.end();
  await release();
});

const B = "b".repeat(54);
const A = `${B}_uniq`;
const indexdefs = async () => (await pool.query("SELECT indexdef FROM pg_indexes WHERE tablename = 'zzsqvr_m' ORDER BY 1")).rows.map((r) => String(r.indexdef));

function define(backend: PostgresBackend) {
  const orm = new RepositoryManager({ backend });
  const m = orm.define({
    name: "zzsqvr_m",
    properties: { a: text(), b: text() },
    indexes: [
      { name: B, fields: ["b"] },
      { name: A, fields: ["a"], unique: true }
    ]
  });
  return { orm, m };
}

it("[Postgres] a unique index whose first 63 characters are another index's whole name is built and enforced", async () => {
  await pool.query('DROP TABLE IF EXISTS "zzsqvr_m"');
  const { orm, m } = define(new PostgresBackend(pool));
  await orm.ready();
  m.save(m.createInstance({ uuid: "1", a: "same", b: "x" }));
  await m.persist();
  let second = "accepted";
  try {
    m.save(m.createInstance({ uuid: "2", a: "same", b: "y" }));
    await m.persist();
  } catch {
    second = "rejected";
  }
  expect({ second, uniqueOnA: (await indexdefs()).some((d) => /UNIQUE INDEX .* \(a\)/.test(d)) }).toEqual({ second: "rejected", uniqueOnA: true });
}, 60_000);

it("[Postgres] dropIndex of that unique index leaves the other index alone", async () => {
  await pool.query('DROP TABLE IF EXISTS "zzsqvr_m"');
  const backend = new PostgresBackend(pool);
  const { orm } = define(backend);
  await orm.ready();
  await backend.lowerMigrationOp({ kind: "dropIndex", model: "zzsqvr_m", index: A }, SYSTEM_CONTEXT);
  expect((await indexdefs()).some((d) => d.includes(`zzsqvr_m_${B} `) && d.endsWith("(b)"))).toBe(true);
}, 60_000);
