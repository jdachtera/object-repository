// The finder commands printed in docs/UPGRADING.md must work against the live databases and find exactly
// the rows they claim to: NUL text (text(), array(), embedded()) and duplicates a relation unique index
// would refuse.
import { it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { DatabaseSync } from "node:sqlite";
import { createPool, type Pool } from "mysql2/promise";
import { MongoClient } from "mongodb";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { text, array, embedded, relationToOne } from "../properties/factories.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";

const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";
const MONGO_URL = process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017";
let release: () => Promise<void> = async () => {};
beforeAll(async () => { release = await exclusiveLiveDbs(PG_URL, MYSQL_URL); }, 700_000);
afterAll(async () => { await release(); });

const define = (orm: RepositoryManager) =>
  orm.define({ name: "zzdv3_posts", properties: { title: text(), tags: array<string>(), addr: embedded<{ city: string }>() } });
const FIELDS = ["title", "tags", "addr"] as const;
const isJson = (f: string) => f !== "title";

it("UPGRADING SQLite NUL finders find text, array and embedded fields", async () => {
  const db = new DatabaseSync(":memory:");
  const orm = new RepositoryManager({ backend: new SQLiteBackend(db) });
  const posts = define(orm);
  await orm.ready();
  posts.save(posts.createInstance({ title: "t", tags: ["x"], addr: { city: "c" } }));
  await posts.persist();
  const nul = { title: "a\u0000b", tags: ["x\u0000y"], addr: { city: "p\u0000q" } };
  const stored = JSON.parse((db.prepare(`SELECT data FROM "zzdv3_posts"`).get() as { data: string }).data);
  const found: Record<string, number> = {};
  for (const field of FIELDS) {
    db.prepare(`UPDATE "zzdv3_posts" SET data = ?`).run(JSON.stringify({ ...stored, [field]: nul[field] }));
    const needle = isJson(field) ? `'\\u0000'` : "char(0)";
    found[field] = db.prepare(`SELECT uuid FROM "zzdv3_posts" WHERE instr(json_extract(data, '$.${field}'), ${needle}) > 0`).all().length;
  }
  expect(found).toEqual({ title: 1, tags: 1, addr: 1 });
});

it("UPGRADING MySQL NUL finders find text, array and embedded columns", async () => {
  const pool: Pool = createPool({ uri: MYSQL_URL });
  try {
    await pool.query("DROP TABLE IF EXISTS `zzdv3_posts`");
    const orm = new RepositoryManager({ backend: new MySqlBackend(pool) });
    const posts = define(orm);
    await orm.ready();
    posts.save(posts.createInstance({ title: "t", tags: ["x"], addr: { city: "c" } }));
    await posts.persist();
    const values: Record<string, string> = { title: "a\u0000b", tags: JSON.stringify(["x\u0000y"]), addr: JSON.stringify({ city: "p\u0000q" }) };
    const found: Record<string, number> = {};
    for (const field of FIELDS) {
      await pool.query(`UPDATE \`zzdv3_posts\` SET \`${field}\` = ?`, [values[field]]);
      const needle = isJson(field) ? `'\\\\u0000'` : "CHAR(0)";
      const [rows] = (await pool.query(`SELECT uuid FROM \`zzdv3_posts\` WHERE LOCATE(${needle}, \`${field}\`) > 0`)) as unknown as [unknown[]];
      found[field] = rows.length;
    }
    expect(found).toEqual({ title: 1, tags: 1, addr: 1 });
  } finally {
    await pool.query("DROP TABLE IF EXISTS `zzdv3_posts`").catch(() => {});
    await pool.end();
  }
});

it("UPGRADING Mongo NUL finder ($regex \\x00) finds text, array and embedded (dotted path) strings", async () => {
  const client = new MongoClient(MONGO_URL);
  await client.connect();
  const db = client.db("zzdv3_nul");
  try {
    await db.dropDatabase();
    await db.collection("posts").insertMany([
      { uuid: "1", title: "a\u0000b", tags: ["x\u0000y"], addr: { city: "p\u0000q" } },
      { uuid: "2", title: "plain", tags: ["z"], addr: { city: "c" } }
    ]);
    const run = async (field: string) =>
      (await db.collection("posts").find({ [field]: { $regex: "\\x00" } }).project({ _id: 0, uuid: 1 }).toArray()).map((d) => d.uuid);
    expect({ title: await run("title"), tags: await run("tags"), city: await run("addr.city") }).toEqual({ title: ["1"], tags: ["1"], city: ["1"] });
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});

const defineTt = (orm: RepositoryManager) => {
  orm.define({ name: "zzdv4_terms", properties: { name: text() } });
  return orm.define({
    name: "zzdv4_tt",
    properties: { taxonomy: text(), term: relationToOne({ model: "zzdv4_terms" }) },
    indexes: [{ name: "term_tax", fields: ["term", "taxonomy"], unique: true }]
  });
};

it("UPGRADING Postgres duplicate finder lists only rows the relation unique index refuses", async () => {
  const pool = new pg.Pool({ connectionString: PG_URL });
  try {
    await pool.query(`DROP TABLE IF EXISTS "zzdv4_tt", "zzdv4_terms" CASCADE`);
    const orm = new RepositoryManager({ backend: new PostgresBackend(pool) });
    const tt = defineTt(orm);
    await orm.ready();
    tt.save(tt.createInstance({ taxonomy: "category" }));
    tt.save(tt.createInstance({ taxonomy: "category" }));
    await tt.persist();
    await pool.query(`INSERT INTO "zzdv4_tt" (uuid, taxonomy, _extra) VALUES ('n1', 'category', '{"term":null}'), ('n2', 'category', '{"term":null}')`);
    const finder = `SELECT _extra::jsonb -> 'term' AS term, taxonomy, COUNT(*)::int AS n FROM "zzdv4_tt" WHERE _extra::jsonb ->> 'term' IS NOT NULL AND taxonomy IS NOT NULL GROUP BY 1, 2 HAVING COUNT(*) > 1`;
    expect((await pool.query(finder)).rows).toEqual([]);
    // a real duplicate (inserted past the index by dropping it first) is listed
    await pool.query(`DROP INDEX IF EXISTS "zzdv4_tt_term_tax_idx"`);
    const idx = (await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'zzdv4_tt' AND indexname LIKE '%term_tax%'`)).rows;
    for (const r of idx) await pool.query(`DROP INDEX "${r.indexname}"`);
    await pool.query(`INSERT INTO "zzdv4_tt" (uuid, taxonomy, _extra) VALUES ('d1', 'tag', '{"term":"t1"}'), ('d2', 'tag', '{"term":"t1"}')`);
    expect((await pool.query(finder)).rows).toEqual([{ term: "t1", taxonomy: "tag", n: 2 }]);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS "zzdv4_tt", "zzdv4_terms" CASCADE`).catch(() => {});
    await pool.end();
  }
});

it("UPGRADING MySQL duplicate finder lists only rows the relation unique index refuses", async () => {
  const pool: Pool = createPool({ uri: MYSQL_URL });
  try {
    await pool.query("DROP TABLE IF EXISTS `zzdv4_tt`, `zzdv4_terms`");
    const orm = new RepositoryManager({ backend: new MySqlBackend(pool) });
    const tt = defineTt(orm);
    await orm.ready();
    tt.save(tt.createInstance({ taxonomy: "category" }));
    tt.save(tt.createInstance({ taxonomy: "category" }));
    await tt.persist();
    await pool.query("INSERT INTO `zzdv4_tt` (uuid, taxonomy, _extra) VALUES ('n1', 'category', '{\"term\":null}'), ('n2', 'category', '{\"term\":null}')");
    const finder = "SELECT JSON_EXTRACT(_extra, '$.term') AS term, taxonomy, COUNT(*) AS n FROM `zzdv4_tt` WHERE JSON_EXTRACT(_extra, '$.term') IS NOT NULL AND JSON_TYPE(JSON_EXTRACT(_extra, '$.term')) <> 'NULL' AND taxonomy IS NOT NULL GROUP BY 1, 2 HAVING COUNT(*) > 1";
    const run = async () => ((await pool.query(finder)) as unknown as [unknown[]])[0];
    expect(await run()).toEqual([]);
    const [idx] = (await pool.query("SHOW INDEX FROM `zzdv4_tt` WHERE Non_unique = 0 AND Key_name <> 'PRIMARY'")) as unknown as [Array<{ Key_name: string }>];
    for (const name of new Set(idx.map((r) => r.Key_name))) await pool.query(`ALTER TABLE \`zzdv4_tt\` DROP INDEX \`${name}\``);
    await pool.query("INSERT INTO `zzdv4_tt` (uuid, taxonomy, _extra) VALUES ('d1', 'tag', '{\"term\":\"t1\"}'), ('d2', 'tag', '{\"term\":\"t1\"}')");
    const rows = (await run()) as Array<{ term: unknown; taxonomy: string; n: number }>;
    expect(rows.map((r) => [r.taxonomy, Number(r.n)])).toEqual([["tag", 2]]);
  } finally {
    await pool.query("DROP TABLE IF EXISTS `zzdv4_tt`, `zzdv4_terms`").catch(() => {});
    await pool.end();
  }
});
