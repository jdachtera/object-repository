/**
 * `ensureSchema: false` hands the schema to migrations: the backend must issue no DDL at all (a Worker would
 * otherwise pay `CREATE TABLE IF NOT EXISTS` per request), yet still map unique violations to the typed error.
 */
import { describe, it, expect, vi } from "vitest";
import { D1Backend, type D1Database, type D1PreparedStatement } from "./D1Backend.ts";
import { SQLiteBackend, type SqliteDatabase } from "./SQLiteBackend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { text } from "../../properties/factories.ts";
import { UniqueConstraintError } from "../util/unique.js";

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
    raw.exec(`CREATE TABLE "Acct" (uuid TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    raw.exec(`CREATE UNIQUE INDEX "Acct_email_idx" ON "Acct" (json_extract(data, '$.email'))`);
    const orm = new RepositoryManager({ backend: new SQLiteBackend(nodeDb(raw), { ensureSchema: false }) });
    const accts = orm.define({ name: "Acct", properties: { email: text() }, indexes: [{ name: "email", fields: ["email"], unique: true }] });

    accts.save(accts.createInstance({ email: "a@x" }));
    await accts.persist();
    accts.save(accts.createInstance({ email: "a@x" }));
    await expect(accts.persist()).rejects.toBeInstanceOf(UniqueConstraintError);
  });

  it("D1Backend forwards the option (spy on prepare: no DDL)", async () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec(`CREATE TABLE "Doc" (uuid TEXT PRIMARY KEY, data TEXT NOT NULL)`);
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
});
