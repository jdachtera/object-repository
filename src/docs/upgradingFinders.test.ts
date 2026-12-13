// The SQLite queries printed in docs/UPGRADING.md must find exactly the rows they claim to.
import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { text, array, embedded, integer } from "../properties/factories.js";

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

it("UPGRADING SQLite integer finder finds only values outside the safe range", async () => {
  const db = new DatabaseSync(":memory:");
  const orm = new RepositoryManager({ backend: new SQLiteBackend(db) });
  const counters = orm.define({ name: "zzdv3_counters", properties: { n: integer() } });
  await orm.ready();
  for (const [uuid, n] of [["safe", 9007199254740991], ["low", -9007199254740991], ["zero", 0]] as const) {
    counters.save(counters.createInstance({ uuid, n }));
  }
  await counters.persist();
  // A 2.x build could store an integer past 2^53 - 1; write one directly, as it would have.
  db.prepare(`INSERT INTO "zzdv3_counters" (uuid, data) VALUES (?, ?)`).run("big", '{"n":9007199254740993}');
  const rows = db.prepare(`SELECT uuid FROM "zzdv3_counters" WHERE ABS(json_extract(data, '$.n')) > 9007199254740991`).all();
  expect(rows.map((r) => r.uuid)).toEqual(["big"]);
});
