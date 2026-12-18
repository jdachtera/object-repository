/**
 * A field written before it was declared lands in the `_extra` overflow; once its column exists, a save
 * writes the column and may leave the old copy in `_extra`. A read takes the column — never the stale copy.
 */
import { describe, it, expect } from "vitest";
import { newDb } from "pg-mem";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const ctx = SYSTEM_CONTEXT;
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const engines: Array<[string, () => { backend: Backend & { registerModel: PostgresBackend["registerModel"] }; raw: (sql: string) => Promise<unknown> }]> = [
  [
    "SQLite",
    () => {
      const db = new DatabaseSync(":memory:");
      return { backend: new SQLiteBackend(db), raw: async (sql) => db.exec(sql) };
    }
  ],
  [
    "Postgres (pg-mem)",
    () => {
      const { Pool } = newDb().adapters.createPg();
      const pool = new Pool();
      return { backend: new PostgresBackend(pool), raw: (sql) => pool.query(sql) };
    }
  ]
];

describe.each(engines)("stale overflow copies on %s", (_name, open) => {
  it("a column's value wins over the same field's copy in _extra", async () => {
    const { backend, raw } = open();
    await backend.registerModel("ovf", [], [{ name: "n", type: "integer" }]);
    backend.save("ovf", { uuid: "a", n: 2, note: "kept" }, ctx);
    await backend.persist(ctx);
    // What an earlier write leaves behind: `n` in the overflow from before its column existed.
    await raw(`UPDATE "ovf" SET "_extra" = '{"n":1,"note":"kept"}'`);
    const [row] = await backend.query({ model: "ovf", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx);
    expect(row).toEqual({ uuid: "a", n: 2, note: "kept" });
  });
});
