/**
 * Unique-index violations on SQLite/D1 surface as the typed `UniqueConstraintError` from every write
 * path, and a failed batch leaves nothing behind on an interactive driver (node:sqlite rolls back).
 */
import { describe, it, expect } from "vitest";
import { SQLiteBackend } from "./SQLiteBackend.js";
import { D1Backend } from "./D1Backend.js";
import { UniqueConstraintError } from "../util/unique.js";
import { SYSTEM_CONTEXT } from "../../core/types.js";
import { eq } from "../../expressions/index.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const ctx = SYSTEM_CONTEXT;
const emailIdx = [{ name: "email", fields: [{ path: "email" }], unique: true }];

async function setup() {
  const backend = new SQLiteBackend(new DatabaseSync(":memory:"));
  await backend.registerModel("User", emailIdx);
  backend.save("User", { uuid: "u1", email: "a@x.io" }, ctx);
  await backend.persist(ctx);
  return backend;
}

describe("SQLite unique constraint mapping", () => {
  it("maps a persist violation and writes nothing from the batch", async () => {
    const backend = await setup();
    backend.save("User", { uuid: "u2", email: "b@x.io" }, ctx);
    backend.save("User", { uuid: "u3", email: "a@x.io" }, ctx);
    const error = await backend.persist(ctx).catch((e) => e);
    expect(error).toBeInstanceOf(UniqueConstraintError);
    expect(error.model).toBe("User");
    expect(error.fields).toEqual(["email"]);
    const rows = await backend.query({ model: "User", where: eq("email", "b@x.io").serialize(), order: [], paging: { start: 0 } }, ctx);
    expect(rows).toHaveLength(0);
  });

  it("maps patch and patchMany violations", async () => {
    const backend = await setup();
    backend.save("User", { uuid: "u2", email: "b@x.io" }, ctx);
    await backend.persist(ctx);
    await expect(backend.patch("User", "u2", { email: { kind: "set", value: "a@x.io" } } as never, ctx)).rejects.toBeInstanceOf(
      UniqueConstraintError
    );
    await expect(
      backend.patchMany("User", eq("uuid", "u2").serialize(), { email: { kind: "set", value: "a@x.io" } } as never, ctx)
    ).rejects.toBeInstanceOf(UniqueConstraintError);
  });

  it("maps a duplicate primary key (insert-only create)", async () => {
    const backend = await setup();
    backend.save("User", { uuid: "u1", email: "z@x.io" }, ctx, undefined, "fail");
    const error = await backend.persist(ctx).catch((e) => e);
    expect(error).toBeInstanceOf(UniqueConstraintError);
    expect(error.fields).toEqual(["uuid"]);
  });

  it("maps a D1-style error message", async () => {
    const database = new DatabaseSync(":memory:");
    // Minimal D1 over node:sqlite: same statement shape, errors prefixed the way D1 reports them.
    const d1Error = (e: unknown) => new Error(`D1_ERROR: ${(e as Error).message}: SQLITE_CONSTRAINT`);
    const bound = (sql: string, params: unknown[]) => ({
      all: async () => ({ results: database.prepare(sql).all(...(params as never[])) }),
      run: async () => {
        try {
          return { success: true, meta: { changes: Number(database.prepare(sql).run(...(params as never[])).changes) } };
        } catch (e) {
          throw d1Error(e);
        }
      }
    });
    const d1 = {
      prepare: (sql: string) => ({ ...bound(sql, []), bind: (...p: unknown[]) => bound(sql, p) }),
      batch: async (stmts: { run: () => Promise<unknown> }[]) => {
        database.exec("BEGIN");
        try {
          const out = [];
          for (const s of stmts) out.push(await s.run());
          database.exec("COMMIT");
          return out;
        } catch (e) {
          database.exec("ROLLBACK");
          throw e;
        }
      }
    };
    const backend = new D1Backend(d1 as never);
    await backend.registerModel("User", emailIdx);
    backend.save("User", { uuid: "u1", email: "a@x.io" }, ctx);
    await backend.persist(ctx);
    backend.save("User", { uuid: "u2", email: "a@x.io" }, ctx);
    await expect(backend.persist(ctx)).rejects.toBeInstanceOf(UniqueConstraintError);
  });
});
