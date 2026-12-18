/**
 * Converting a database 3.0.0-rc.3 wrote — every table `(uuid, data)` with the record as JSON — to the
 * columnar layout. The fixture below is what the published rc.3 stored (rows, journal and indexes, copied
 * from a database it wrote); the conversion must read back the same records, keep the migration journal
 * (an applied migration stays applied), and build the indexes as provisioning would.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../../repository/RepositoryManager.js";
import { text, integer, float, boolean, date, json, array, embedded, scalar, nullable } from "../../properties/factories.js";
import { stringSchema } from "../../properties/schema.js";
import { eq, contains } from "../../expressions/index.js";
import { SQLiteBackend, D1Backend, sqliteColumnsSql, sqliteLibraryModels, SqliteBlobLayoutError } from "./index.js";
import type { D1Database, D1PreparedStatement } from "./index.js";
import type { Migration } from "../../migrations/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
type Db = InstanceType<typeof DatabaseSync>;

const RC3_SCHEMA = [
  `CREATE TABLE "_object_repository_migration_log" (uuid TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE "_object_repository_schema_state" (uuid TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE "items" (uuid TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE INDEX "items_by_n_idx" ON "items" (json_extract(data, '$.n'))`,
  `CREATE UNIQUE INDEX "items_by_title_idx" ON "items" (json_extract(data, '$.title'))`,
  `CREATE TABLE "notes" (uuid TEXT PRIMARY KEY, data TEXT NOT NULL)`
];

const RC3_ROWS: Record<string, Array<[string, string]>> = {
  items: [
    [
      "i1",
      `{"uuid":"i1","title":"Alpha","n":1,"x":1.5,"on":true,"at":1704164645000,"meta":"{\\"a\\":[1,\\"two\\"]}","tags":["a","b"],"addr":{"city":"Berlin","zip":10115},"code":"5","maybe":null}`
    ],
    [
      "i2",
      `{"uuid":"i2","title":"Beta","n":-9007199254740991,"x":0,"on":false,"at":-1000,"meta":"\\"just text\\"","tags":[],"addr":{"city":""},"code":"x\\"y","maybe":"set"}`
    ],
    ["i3", `{"uuid":"i3","title":"Gamma ünïcødé 😀","maybe":null}`]
  ],
  notes: [["n1", `{"uuid":"n1","body":"hello","extra":"x"}`]],
  _object_repository_migration_log: [
    [
      "eceee41ad515698414e29598-e",
      `{"uuid":"eceee41ad515698414e29598-e","name":"0001_seed","phase":"expand","status":"applied","version":0,"ops":"[{\\"kind\\":\\"addField\\",\\"model\\":\\"notes\\",\\"field\\":\\"extra\\",\\"type\\":\\"text\\",\\"fill\\":\\"x\\"}]","opsHash":"f0c6cebe","cursor":null,"appliedAt":1797611482290}`
    ],
    [
      "eceee41ad515698414e29598-c",
      `{"uuid":"eceee41ad515698414e29598-c","name":"0001_seed","phase":"contract","status":"applied","version":0,"ops":"[]","opsHash":"f0c6cebe","cursor":null,"appliedAt":1797611482290}`
    ]
  ],
  _object_repository_schema_state: [["__schema__", `{"uuid":"__schema__","schemaVersion":0,"minSupportedSchemaVersion":0}`]]
};

/** What rc.3 read back from those rows. */
const RC3_ITEMS = [
  {
    uuid: "i1",
    title: "Alpha",
    n: 1,
    x: 1.5,
    on: true,
    at: new Date("2024-01-02T03:04:05.000Z"),
    meta: { a: [1, "two"] },
    tags: ["a", "b"],
    addr: { city: "Berlin", zip: 10115 },
    code: "5",
    maybe: null
  },
  { uuid: "i2", title: "Beta", n: -9007199254740991, x: 0, on: false, at: new Date(-1000), meta: "just text", tags: [], addr: { city: "" }, code: 'x"y', maybe: "set" },
  { uuid: "i3", title: "Gamma ünïcødé 😀", maybe: null }
];

function rc3Database(): Db {
  const db = new DatabaseSync(":memory:");
  for (const sql of RC3_SCHEMA) db.exec(sql);
  for (const [table, rows] of Object.entries(RC3_ROWS)) {
    const insert = db.prepare(`INSERT INTO "${table}" (uuid, data) VALUES (?, ?)`);
    for (const [uuid, data] of rows) insert.run(uuid, data);
  }
  return db;
}

const codec = { encode: (v: string) => v, decode: (v: unknown) => String(v) };
function defineModels(orm: RepositoryManager) {
  const items = orm.define({
    name: "items",
    properties: {
      title: text(),
      n: integer(),
      x: float(),
      on: boolean(),
      at: date(),
      meta: json(),
      tags: array<string>(),
      addr: embedded<{ city: string; zip?: number }>(),
      code: scalar(stringSchema(), codec),
      maybe: nullable(text())
    },
    indexes: [
      { name: "by_title", fields: ["title"], unique: true },
      { name: "by_n", fields: ["n"] }
    ]
  });
  const notes = orm.define({ name: "notes", properties: { body: text() } });
  return { items, notes };
}
const migrations: Migration[] = [{ name: "0001_seed", up: (m) => m.addField("notes", "extra", "text", { fill: "x" }) }];

const indexNames = (db: Db) =>
  db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()
    .map((row) => row.name);

/** The converted database serves what rc.3 stored, under the new layout. */
async function expectConverted(db: Db, orm: RepositoryManager, models: ReturnType<typeof defineModels>) {
  const { items, notes } = models;
  await orm.ready();
  const report = await orm.migrate(migrations);
  expect([report.applied, report.skipped]).toEqual([[], ["0001_seed"]]); // the journal survived
  expect((await items.all().sort("uuid").list()).map((r) => ({ ...r }))).toEqual(RC3_ITEMS);
  // `extra` is not declared: kept in `_extra`, and not read back (rc.3 didn't either).
  expect((await notes.all().list()).map((r) => ({ ...r }))).toEqual([{ uuid: "n1", body: "hello" }]);
  expect(db.prepare(`SELECT "_extra" FROM "notes"`).get()).toEqual({ _extra: '{"extra":"x"}' });
  expect((await items.all().filter(eq("on", true)).list()).map((r) => r.uuid)).toEqual(["i1"]);
  expect((await items.all().filter(eq("code", 'x"y')).list()).map((r) => r.uuid)).toEqual(["i2"]);
  expect((await items.all().filter(contains("tags", "b")).list()).map((r) => r.uuid)).toEqual(["i1"]);
  expect(indexNames(db)).toEqual(["items_by_n", "items_by_title"]);
  expect(db.prepare(`SELECT name FROM pragma_table_info('items') ORDER BY cid`).all().map((r) => r.name)).toEqual([
    "uuid", "title", "n", "x", "on", "at", "meta", "tags", "addr", "code", "maybe", "_extra"
  ]);
  items.save(items.createInstance({ title: "Alpha" }));
  await expect(items.persist()).rejects.toThrow(/unique/i);
}

describe("an rc.3 blob-layout SQLite database", () => {
  it("is refused until it is converted", async () => {
    const db = rc3Database();
    const errors: unknown[] = [];
    const orm = new RepositoryManager({ backend: new SQLiteBackend(db), onProvisionError: (_model, error) => errors.push(error) });
    defineModels(orm);
    await expect(orm.ready()).rejects.toBeInstanceOf(SqliteBlobLayoutError);
    expect(errors.map((e) => (e as SqliteBlobLayoutError).code)).toEqual(["SQLITE_BLOB_LAYOUT", "SQLITE_BLOB_LAYOUT"]);
    expect(db.prepare(`SELECT count(*) AS n FROM "items"`).get()).toEqual({ n: 3 }); // untouched
  });

  it("converts on provisioning with convertBlobTables, and only once", async () => {
    const db = rc3Database();
    const orm = new RepositoryManager({ backend: new SQLiteBackend(db, { convertBlobTables: true }) });
    await expectConverted(db, orm, defineModels(orm));
    // A second process opening it later finds columns, and converts nothing.
    const again = new RepositoryManager({ backend: new SQLiteBackend(db, { convertBlobTables: true }) });
    const { items } = defineModels(again);
    await again.ready();
    expect(await items.all().count()).toBe(3);
  });

  it("converts on D1 with convertBlobTables, each table in one batch", async () => {
    const db = rc3Database();
    const d1 = new FakeD1(db);
    const orm = new RepositoryManager({ backend: new D1Backend(d1, { convertBlobTables: true }) });
    await expectConverted(db, orm, defineModels(orm));
    // Each conversion (rename, create, copy, drop) went out as one batch.
    expect(d1.batches.filter((batch) => batch.some((sql) => sql.includes("__rc3_blob"))).map((batch) => batch.length)).toEqual([4, 4, 4, 4]);
  });

  it("converts with the statements sqliteColumnsSql prints, for a schema the application owns", async () => {
    const db = rc3Database();
    const layout = new RepositoryManager({ backend: new SQLiteBackend(new DatabaseSync(":memory:")) });
    defineModels(layout);
    const script = sqliteColumnsSql({ ...layout.layouts(), ...sqliteLibraryModels });
    db.exec(`BEGIN; ${script} COMMIT;`);
    const orm = new RepositoryManager({ backend: new SQLiteBackend(db, { ensureSchema: false }) });
    await expectConverted(db, orm, defineModels(orm));
  });

  it("leaves a table as it was when its conversion fails part-way", async () => {
    const db = rc3Database();
    // A row no JSON function can read: the copy fails after the table was renamed and its successor created.
    db.exec(`DROP INDEX "items_by_n_idx"; DROP INDEX "items_by_title_idx"`);
    db.prepare(`INSERT INTO "items" (uuid, data) VALUES ('bad', 'not json')`).run();
    const orm = new RepositoryManager({ backend: new SQLiteBackend(db, { convertBlobTables: true }), onProvisionError: () => {} });
    defineModels(orm);
    await expect(orm.ready()).rejects.toThrow(/JSON/i);
    expect(db.prepare(`SELECT name FROM pragma_table_info('items') ORDER BY cid`).all().map((r) => r.name)).toEqual(["uuid", "data"]);
    expect(db.prepare(`SELECT count(*) AS n FROM "items"`).get()).toEqual({ n: 4 });
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE name LIKE '%rc3_blob%'`).all()).toEqual([]);
  });
});

/** A minimal async D1 over node:sqlite that records each batch's statements. */
class FakeD1 implements D1Database {
  readonly batches: string[][] = [];
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly db: Db) {}
  prepare(sql: string): D1PreparedStatement {
    return new FakeStmt(this.db, sql);
  }
  // D1 runs one batch at a time; this fake's statements yield between each other, so it queues them.
  batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
    const run = this.queue.then(() => this.runBatch(statements));
    this.queue = run.catch(() => {});
    return run;
  }
  private async runBatch(statements: D1PreparedStatement[]): Promise<unknown[]> {
    this.batches.push(statements.map((s) => (s as FakeStmt).sql));
    this.db.exec("BEGIN");
    try {
      const out: unknown[] = [];
      for (const s of statements) out.push(await s.run());
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  async exec(sql: string): Promise<unknown> {
    this.db.exec(sql);
    return { count: 0 };
  }
}

class FakeStmt implements D1PreparedStatement {
  private params: unknown[] = [];
  constructor(private readonly db: Db, readonly sql: string) {}
  bind(...params: unknown[]): D1PreparedStatement {
    this.params = params;
    return this;
  }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[] };
  }
  async run(): Promise<unknown> {
    const { changes } = this.db.prepare(this.sql).run(...(this.params as never[]));
    return { success: true, meta: { changes: Number(changes) } };
  }
}
