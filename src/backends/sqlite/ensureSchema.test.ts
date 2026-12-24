/**
 * `ensureSchema: false` hands the schema to migrations: the backend must issue no DDL at all (a Worker would
 * otherwise pay `CREATE TABLE IF NOT EXISTS` per request), yet still map unique violations to the typed error.
 */
import { describe, it, expect, vi } from "vitest";
import { D1Backend, type D1Database, type D1PreparedStatement } from "./D1Backend.ts";
import { SQLiteBackend, type SqliteDatabase } from "./SQLiteBackend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { eq } from "../../expressions/index.ts";
import { text } from "../../properties/factories.ts";
import { UniqueConstraintError } from "../util/unique.js";
import type { Migration, MigrationBuilder } from "../../migrations/types.ts";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

function nodeDb(raw: InstanceType<typeof DatabaseSync>): SqliteDatabase {
  return {
    exec: (sql) => void raw.exec(sql),
    prepare: (sql) => ({
      all: (...p) => raw.prepare(sql).all(...(p as never[])),
      run: (...p) => raw.prepare(sql).run(...(p as never[]))
    })
  };
}

const DDL = /^\s*(CREATE|ALTER|DROP)\b/i;

describe("ensureSchema: false", () => {
  it("issues no DDL and does not reject when the table is missing from define()", async () => {
    const raw = new DatabaseSync(":memory:");
    const db = nodeDb(raw);
    const exec = vi.spyOn(db, "exec");
    const prepare = vi.spyOn(db, "prepare");
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);

    const orm = new RepositoryManager({ backend: new SQLiteBackend(db, { ensureSchema: false }) });
    const repo = orm.define({ name: "Gone", properties: { name: text() }, indexes: [{ name: "n", fields: ["name"], unique: true }] });
    await new Promise((r) => setTimeout(r, 0));

    expect(exec).not.toHaveBeenCalled();
    expect(prepare.mock.calls.filter(([sql]) => DDL.test(sql))).toEqual([]);
    // Migrations did not run: a query surfaces SQLite's own "no such table" instead of creating it.
    await expect(repo.all().count()).rejects.toThrow(/no such table/i);
    expect(exec).not.toHaveBeenCalled();
    expect(unhandled).not.toHaveBeenCalled();
    process.off("unhandledRejection", unhandled);
  });

  it("works against a migrated schema and still maps unique violations", async () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec(`CREATE TABLE "Acct" ("uuid" TEXT PRIMARY KEY, "email" TEXT, "_extra" TEXT)`);
    raw.exec(`CREATE UNIQUE INDEX "Acct_email" ON "Acct" ("email")`);
    const orm = new RepositoryManager({ backend: new SQLiteBackend(nodeDb(raw), { ensureSchema: false }) });
    const accts = orm.define({ name: "Acct", properties: { email: text() }, indexes: [{ name: "email", fields: ["email"], unique: true }] });

    accts.save(accts.createInstance({ email: "a@x" }));
    await accts.persist();
    accts.save(accts.createInstance({ email: "a@x" }));
    await expect(accts.persist()).rejects.toBeInstanceOf(UniqueConstraintError);
  });

  it("drops with a column the indexes over it, not those that only have its name in them", async () => {
    // In the table's name, and in a value of what it is over.
    const kinds = { name: "kind", fields: ["value"], unique: true, where: eq("kind", "email") };
    const raw = new DatabaseSync(":memory:");
    const orm = new RepositoryManager({ backend: new SQLiteBackend(nodeDb(raw), { ensureSchema: false }) });
    const contacts = orm.define({ name: "email", properties: { kind: text(), value: text() }, indexes: [kinds] });
    const fields = ["kind", "value", "email"].map((name) => ({ name, type: "text" }));
    const create: Migration = {
      name: "1",
      up: (m) => m.createModel("email", fields, [{ ...kinds, where: kinds.where.serialize() }, { name: "mail", fields: ["email"] }])
    };
    await orm.migrate([create]);
    raw.exec("CREATE INDEX by_hand ON email(email)");
    await orm.migrate([create, { name: "2", up: (m) => m.dropField("email", "email") }]);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all()).toEqual([{ name: "email_kind" }]);
    await contacts.create({ kind: "email", value: "x" });
    await contacts.create({ kind: "phone", value: "x" });
    await expect(contacts.create({ kind: "email", value: "x" })).rejects.toBeInstanceOf(UniqueConstraintError);
  });

  it("refuses a table still in the blob layout of 3.0.0-rc.3 and earlier, with or without ensureSchema", async () => {
    for (const ensureSchema of [true, false]) {
      const raw = new DatabaseSync(":memory:");
      raw.exec(`CREATE TABLE "Acct" (uuid TEXT PRIMARY KEY, data TEXT NOT NULL)`);
      raw.exec(`INSERT INTO "Acct" VALUES ('a1', '{"uuid":"a1","email":"a@x"}')`);
      const orm = new RepositoryManager({ backend: new SQLiteBackend(nodeDb(raw), { ensureSchema }), onProvisionError: () => {} });
      const accts = orm.define({ name: "Acct", properties: { email: text() } });
      await expect(accts.all().list()).rejects.toThrow(/blob layout.*convertBlobTables.*sqliteColumnsSql/);
      accts.save(accts.createInstance({ email: "b@x" }));
      await expect(accts.persist()).rejects.toMatchObject({ code: "SQLITE_BLOB_LAYOUT", model: "Acct" });
      expect(raw.prepare(`SELECT count(*) AS n FROM "Acct"`).get()).toEqual({ n: 1 }); // nothing written
    }
  });

  it("D1Backend forwards the option (spy on prepare: no DDL)", async () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec(`CREATE TABLE "Doc" ("uuid" TEXT PRIMARY KEY, "t" TEXT, "_extra" TEXT)`);
    const seen: string[] = [];
    const stmt = (sql: string): D1PreparedStatement => {
      let params: unknown[] = [];
      const s: D1PreparedStatement = {
        bind: (...p) => ((params = p), s),
        all: async <T,>() => ({ results: raw.prepare(sql).all(...(params as never[])) as T[] }),
        run: async () => ({ success: true, meta: { changes: Number(raw.prepare(sql).run(...(params as never[])).changes) } })
      };
      return s;
    };
    const d1: D1Database = {
      prepare: (sql) => (seen.push(sql), stmt(sql)),
      batch: async (list) => Promise.all(list.map((s) => s.run())),
      exec: async (sql) => (seen.push(sql), raw.exec(sql))
    };
    const orm = new RepositoryManager({ backend: new D1Backend(d1, { ensureSchema: false }) });
    const docs = orm.define({ name: "Doc", properties: { t: text() } });
    docs.save(docs.createInstance({ t: "x" }));
    await docs.persist();
    expect(await docs.all().count()).toBe(1);
    expect(seen.filter((s) => DDL.test(s))).toEqual([]);
  });
  it("migrate() still builds the schema on D1: journal, lease, createModel and addIndex", async () => {
    const raw = new DatabaseSync(":memory:");
    const stmt = (sql: string): D1PreparedStatement => {
      let params: unknown[] = [];
      const s: D1PreparedStatement = {
        bind: (...p) => ((params = p), s),
        all: async <T,>() => ({ results: raw.prepare(sql).all(...(params as never[])) as T[] }),
        run: async () => ({ success: true, meta: { changes: Number(raw.prepare(sql).run(...(params as never[])).changes) } })
      };
      return s;
    };
    const d1: D1Database = {
      prepare: (sql) => stmt(sql),
      batch: async (list) => Promise.all(list.map((s) => s.run())),
      exec: async (sql) => void raw.exec(sql)
    };
    const backend = new D1Backend(d1, { ensureSchema: false });
    const orm = new RepositoryManager({ backend });
    const migrations = [
      {
        name: "0001_acct",
        up: (m: MigrationBuilder) => {
          m.createModel("Acct", [{ name: "email", type: "text" }], [{ name: "email", fields: [{ path: "email" }], unique: true }]);
          m.addIndex("Acct", { name: "email2", fields: [{ path: "email" }] });
        }
      }
    ];
    const report = await orm.migrate(migrations);
    expect(report.applied).toEqual(["0001_acct"]);
    const tables = raw.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','index') ORDER BY name`).all().map((r) => r.name);
    expect(tables).toEqual(expect.arrayContaining(["Acct", "Acct_email", "Acct_email2", "_object_repository_migration_log"]));

    const accts = orm.define({ name: "Acct", properties: { email: text() }, indexes: [{ name: "email", fields: ["email"], unique: true }] });
    await orm.ready();
    await accts.create({ email: "a@x" });
    await expect(accts.create({ email: "a@x" })).rejects.toBeInstanceOf(UniqueConstraintError);
    expect((await orm.migrate(migrations)).applied).toEqual([]); // the journal remembers
  });
});
