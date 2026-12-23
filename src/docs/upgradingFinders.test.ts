// The SQLite queries printed in docs/UPGRADING.md must find exactly the rows they claim to. They run on the
// tables a 2.x build left behind — the whole record as JSON in `data` — before the conversion to columns, and on
// those a migration of a 3.0 release candidate left.
import { it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const FIELDS = ["title", "tags", "addr"] as const;
const isJson = (f: string) => f !== "title";

const blobTable = (db: DatabaseSync, name: string) => db.exec(`CREATE TABLE "${name}" (uuid TEXT PRIMARY KEY, data TEXT NOT NULL)`);

it("UPGRADING SQLite NUL finders find text, array and embedded fields", () => {
  const db = new DatabaseSync(":memory:");
  blobTable(db, "zzdv3_posts");
  const stored = { title: "t", tags: ["x"], addr: { city: "c" } };
  db.prepare(`INSERT INTO "zzdv3_posts" (uuid, data) VALUES (?, ?)`).run("p", JSON.stringify(stored));
  const nul = { title: "a\u0000b", tags: ["x\u0000y"], addr: { city: "p\u0000q" } };
  const found: Record<string, number> = {};
  for (const field of FIELDS) {
    db.prepare(`UPDATE "zzdv3_posts" SET data = ?`).run(JSON.stringify({ ...stored, [field]: nul[field] }));
    const needle = isJson(field) ? `'\\u0000'` : "char(0)";
    found[field] = db.prepare(`SELECT uuid FROM "zzdv3_posts" WHERE instr(json_extract(data, '$.${field}'), ${needle}) > 0`).all().length;
  }
  expect(found).toEqual({ title: 1, tags: 1, addr: 1 });
  // and none in a clean row
  db.prepare(`UPDATE "zzdv3_posts" SET data = ?`).run(JSON.stringify(stored));
  for (const field of FIELDS) {
    const needle = isJson(field) ? `'\\u0000'` : "char(0)";
    expect(db.prepare(`SELECT uuid FROM "zzdv3_posts" WHERE instr(json_extract(data, '$.${field}'), ${needle}) > 0`).all()).toEqual([]);
  }
});

it("UPGRADING SQLite integer finder finds only values outside the safe range", () => {
  const db = new DatabaseSync(":memory:");
  blobTable(db, "zzdv3_counters");
  const insert = db.prepare(`INSERT INTO "zzdv3_counters" (uuid, data) VALUES (?, ?)`);
  for (const [uuid, n] of [["safe", "9007199254740991"], ["low", "-9007199254740991"], ["zero", "0"], ["big", "9007199254740993"]]) {
    insert.run(uuid!, `{"n":${n}}`);
  }
  const rows = db.prepare(`SELECT uuid FROM "zzdv3_counters" WHERE ABS(json_extract(data, '$.n')) > 9007199254740991`).all();
  expect(rows.map((r) => r.uuid)).toEqual(["big"]);
});

it("UPGRADING's finders of what a release candidate's retypeField left behind", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "Item" ("uuid" TEXT PRIMARY KEY, "price" INTEGER, "weight" REAL, "label" TEXT, "_extra" TEXT)`);
  const insert = db.prepare(`INSERT INTO "Item" ("uuid", "label") VALUES (?, ?)`);
  for (const [uuid, label] of [["amount", "d020999999999995"], ["word", "d20"], ["dated", "d2024-01"], ["text", "plain"], ["none", null]]) insert.run(uuid!, label!);
  const guide = readFileSync(new URL("../../docs/UPGRADING.md", import.meta.url), "utf8");
  const query = (comment: string) => guide.slice(guide.indexOf(comment) + comment.length).split(";")[0]!;
  expect(db.prepare(query("-- SQLite, D1: number columns")).all()).toEqual([
    { table: "Item", column: "price", type: "INTEGER" },
    { table: "Item", column: "weight", type: "REAL" }
  ]);
  expect(db.prepare(query("-- SQLite, D1: a decimal that became text (per text field)")).all().map((row) => row.uuid)).toEqual(["amount"]);
});
