// The SQLite queries printed in docs/UPGRADING.md must find exactly the rows they claim to. They run on the
// tables a 2.x build left behind — the whole record as JSON in `data` — before the conversion to columns.
import { it, expect } from "vitest";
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
