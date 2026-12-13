/**
 * Versioned migrations: `orm.migrate` applies each not-yet-applied migration once, and `orm.rollback`
 * reverts via `down`. The full lifecycle runs on pg-mem.
 */
import { describe, it, expect } from "vitest";
import { newDb } from "pg-mem";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { PolicyBackend } from "./decorators/PolicyBackend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import type { Migration } from "../migrations/types.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import type { SqlExecutor } from "./sql/SqlBackend.js";
import type { MigrationBuilder } from "../migrations/types.js";
import { text } from "../properties/factories.js";
import { all } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

function pgManager() {
  const { Pool } = newDb().adapters.createPg();
  return new RepositoryManager({ backend: new PostgresBackend(new Pool()) });
}

describe("migrations — lifecycle (pg-mem)", () => {
  it("applies pending migrations in order, and is a no-op on re-run", async () => {
    const orm = pgManager();
    const migrations: Migration[] = [
      { name: "0001_create", up: (m) => m.createModel("widgets", [{ name: "size", type: "integer" }]) },
      { name: "0002_add_color", up: (m) => m.addField("widgets", "color", "text") }
    ];

    expect(await orm.migrate(migrations)).toMatchObject({ applied: ["0001_create", "0002_add_color"], skipped: [] });
    // both columns exist now — a raw insert/select round-trips through them
    await orm.raw({ sql: `INSERT INTO "widgets" ("uuid", "size", "color", "_extra") VALUES ($1, $2, $3, $4)`, params: ["w1", 5, "red", null] });
    expect(await orm.raw<{ color: string }>({ sql: `SELECT "color" FROM "widgets"` })).toEqual([{ color: "red" }]);

    // second run applies nothing
    expect(await orm.migrate(migrations)).toMatchObject({ applied: [], skipped: ["0001_create", "0002_add_color"] });
  });

  it("only applies the newly-added migration when the set grows", async () => {
    const orm = pgManager();
    const first: Migration = { name: "0001", up: (m) => m.createModel("t", [{ name: "n", type: "integer" }]) };
    const second: Migration = { name: "0002", up: (m) => m.addField("t", "extra_flag", "boolean") };
    await orm.migrate([first]);
    expect(await orm.migrate([first, second])).toMatchObject({ applied: ["0002"], skipped: ["0001"] });
  });

  it("renames, retypes, and backfills through the sql() escape hatch", async () => {
    const orm = pgManager();
    await orm.migrate([{ name: "init", up: (m) => m.createModel("people", [{ name: "years", type: "integer" }]) }]);
    await orm.raw({ sql: `INSERT INTO "people" ("uuid", "years", "_extra") VALUES ($1, $2, $3)`, params: ["p1", 30, null] });

    const report = await orm.migrate([
      // Re-declared with its original body: an already-applied migration is skipped, but changing one
      // after the fact is a CHECKSUM_DRIFT blocker, so it can't be stubbed out to `() => {}`.
      { name: "init", up: (m) => m.createModel("people", [{ name: "years", type: "integer" }]) },
      { name: "rename_years", up: (m) => m.renameField("people", "years", "age", "integer") },
      { name: "widen_age", up: (m) => m.retypeField("people", "age", "integer", "float") },
      { name: "add_and_backfill", up: (m) => { m.addField("people", "status", "text"); m.sql(`UPDATE "people" SET "status" = 'legacy'`); } }
    ]);

    expect(report.applied).toEqual(["rename_years", "widen_age", "add_and_backfill"]);
    expect(report.skipped).toEqual(["init"]);
    expect(await orm.raw<{ age: number; status: string }>({ sql: `SELECT "age", "status" FROM "people"` })).toEqual([
      { age: 30, status: "legacy" }
    ]);
  });

  it("rolls back the most recent migrations via down(), and re-applies afterwards", async () => {
    const orm = pgManager();
    const migrations: Migration[] = [
      { name: "base", up: (m) => m.createModel("g", [{ name: "n", type: "integer" }]) },
      {
        name: "add_col",
        up: (m) => m.addField("g", "note", "text"),
        down: (m) => m.dropField("g", "note")
      }
    ];
    await orm.migrate(migrations);

    // rollback the last one — the column is dropped and the tracking row removed
    expect(await orm.rollback(migrations)).toMatchObject({ applied: ["add_col"], skipped: [] });
    await expect(orm.raw({ sql: `SELECT "note" FROM "g"` })).rejects.toThrow();

    // it's pending again, so a migrate re-applies just that one
    expect(await orm.migrate(migrations)).toMatchObject({ applied: ["add_col"], skipped: ["base"] });
  });

  it("refuses rollback of a migration without a down()", async () => {
    const orm = pgManager();
    const migrations: Migration[] = [{ name: "irreversible", up: (m) => m.createModel("z", [{ name: "n", type: "integer" }]) }];
    await orm.migrate(migrations);
    await expect(orm.rollback(migrations)).rejects.toThrow(/declares no `down`/);
  });

  it("forwards through a PolicyBackend to the inner store", async () => {
    const { Pool } = newDb().adapters.createPg();
    const orm = new RepositoryManager({ backend: new PolicyBackend(new PostgresBackend(new Pool()), {}) });
    expect(await orm.migrate([{ name: "m1", up: (m) => m.createModel("p", [{ name: "n", type: "integer" }]) }])).toMatchObject({
      applied: ["m1"],
      skipped: []
    });
  });
});

describe("migrations — errors and non-SQL backends", () => {
  it("runs on a backend with no DDL at all, rewriting records instead", async () => {
    // A store without DDL still holds data that needs changing, so a migration neither throws nor
    // silently does nothing there.
    const backend = new InMemoryBackend();
    const orm = new RepositoryManager({ backend });
    const users = orm.define({ name: "User", properties: { name: text() } });
    users.save(users.createInstance({ uuid: "u1", name: "Ann" }));
    await users.persist();

    const report = await orm.migrate([
      { name: "0001_rename", up: (m) => m.renameField("User", "name", "fullName", "text") }
    ]);
    expect(report.applied).toEqual(["0001_rename"]);

    const rows = await backend.query(
      { model: "User", where: all().serialize(), order: [], paging: { start: 0 } },
      SYSTEM_CONTEXT
    );
    expect(rows).toEqual([{ uuid: "u1", fullName: "Ann" }]);
  });

  it("is idempotent there too", async () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    orm.define({ name: "User", properties: { name: text() } });
    const migrations = [{ name: "0001", up: (m: MigrationBuilder) => m.addField("User", "tier", "text", { fill: "free" }) }];

    await orm.migrate(migrations);
    expect((await orm.migrate(migrations)).skipped).toEqual(["0001"]);
  });

  it("rejects a duplicate migration name", async () => {
    const orm = pgManager();
    await expect(
      orm.migrate([
        { name: "dup", up: () => {} },
        { name: "dup", up: () => {} }
      ])
    ).rejects.toThrow(/Duplicate migration name/);
  });
});
