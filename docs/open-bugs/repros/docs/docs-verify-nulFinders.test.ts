// DOCS-3 verify: UPGRADING.md "text() refuses U+0000" gives finders for rows still holding NUL.
// The section says strings inside array()/embedded() values are refused too, so the finders should find
// those rows as well. Mongo: the documented `{ <field>: { $regex: "\u0000" } }` (a real NUL in the pattern).
import { it, expect, beforeAll, afterAll } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createPool, type Pool } from "mysql2/promise";
import { MongoClient } from "mongodb";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { text, array, embedded } from "../properties/factories.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";

const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";
const MONGO_URL = process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017";
let release: () => Promise<void> = async () => {};
beforeAll(async () => { release = await exclusiveLiveDbs(PG_URL, MYSQL_URL); }, 700_000);
afterAll(async () => { await release(); });

const define = (orm: RepositoryManager) =>
  orm.define({ name: "zzdv3_posts", properties: { title: text(), tags: array<string>(), addr: embedded<{ city: string }>() } });

it("DOCS-3 SQLite: the documented instr(json_extract(...), char(0)) finds NUL in text, array and embedded fields", async () => {
  const db = new DatabaseSync(":memory:");
  const orm = new RepositoryManager({ backend: new SQLiteBackend(db) });
  const posts = define(orm);
  await orm.ready();
  posts.save(posts.createInstance({ title: "t", tags: ["x"], addr: { city: "c" } }));
  await posts.persist();
  const cols = db.prepare(`PRAGMA table_info("zzdv3_posts")`).all().map((r) => (r as { name: string }).name);
  console.log("sqlite cols", cols);
  // what an earlier release stored: JSON.stringify escapes NUL as \u0000
  const nul = { title: "a\u0000b", tags: ["x\u0000y"], addr: { city: "p\u0000q" } };
  const row = db.prepare(`SELECT data FROM "zzdv3_posts"`).get() as { data: string };
  const stored = { ...JSON.parse(row.data) };
  const found: Record<string, number> = {};
  for (const field of ["title", "tags", "addr"] as const) {
    db.prepare(`UPDATE "zzdv3_posts" SET data = ?`).run(JSON.stringify({ ...stored, [field]: nul[field] }));
    found[field] = (db.prepare(`SELECT uuid FROM "zzdv3_posts" WHERE instr(json_extract(data, '$.${field}'), char(0)) > 0`).all()).length;
  }
  console.log("DOCS-3 sqlite", found);
  expect(found).toEqual({ title: 1, tags: 1, addr: 1 });
});

it("DOCS-3 MySQL: the documented LOCATE(CHAR(0), col) finds NUL in text, array and embedded fields", async () => {
  const pool: Pool = createPool({ uri: MYSQL_URL });
  try {
    await pool.query("DROP TABLE IF EXISTS `zzdv3_posts`");
    const orm = new RepositoryManager({ backend: new MySqlBackend(pool) });
    const posts = define(orm);
    await orm.ready();
    posts.save(posts.createInstance({ title: "t", tags: ["x"], addr: { city: "c" } }));
    await posts.persist();
    const [ddl] = (await pool.query("SHOW CREATE TABLE `zzdv3_posts`")) as unknown as [Array<Record<string, string>>];
    console.log("mysql ddl", ddl[0]!["Create Table"]);
    const found: Record<string, number> = {};
    const values: Record<string, string> = { title: "a\u0000b", tags: JSON.stringify(["x\u0000y"]), addr: JSON.stringify({ city: "p\u0000q" }) };
    for (const field of ["title", "tags", "addr"]) {
      await pool.query(`UPDATE \`zzdv3_posts\` SET \`${field}\` = ?`, [values[field]]);
      const [rows] = (await pool.query(`SELECT uuid FROM \`zzdv3_posts\` WHERE LOCATE(CHAR(0), \`${field}\`) > 0`)) as unknown as [unknown[]];
      found[field] = rows.length;
    }
    console.log("DOCS-3 mysql", found);
    expect(found).toEqual({ title: 1, tags: 1, addr: 1 });
  } finally {
    await pool.query("DROP TABLE IF EXISTS `zzdv3_posts`").catch(() => {});
    await pool.end();
  }
});

it("DOCS-3 Mongo: the documented { field: { $regex: \"\\u0000\" } } finds the rows", async () => {
  const client = new MongoClient(MONGO_URL);
  await client.connect();
  const db = client.db("zzdv3_nul");
  try {
    await db.dropDatabase();
    await db.collection("posts").insertMany([{ uuid: "1", title: "a\u0000b", tags: ["x\u0000y"] }, { uuid: "2", title: "plain" }]);
    const run = async (filter: object) =>
      db.collection("posts").find(filter).project({ _id: 0, uuid: 1 }).toArray().then((r) => r.map((d) => d.uuid).join(","), (e: { code?: number; message: string }) => `ERR ${e.code} ${e.message}`);
    const documented = await run({ title: { $regex: "\u0000" } });
    const escaped = await run({ title: { $regex: "\\x00" } });
    const escapedArray = await run({ tags: { $regex: "\\x00" } });
    console.log("DOCS-3 mongo", { documented, escaped, escapedArray });
    expect(documented).toBe("1");
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});
