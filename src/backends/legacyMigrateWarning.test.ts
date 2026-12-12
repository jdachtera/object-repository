import { describe, it, expect, vi } from "vitest";
import { newDb } from "pg-mem";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import type { Migration } from "./sql/migrate.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";

// The SQL-only flow is deprecated: calling it warns once per process, and a database it migrated
// moves to orm.migrate() without re-applying anything.
describe("SqlBackend.migrate() is deprecated", () => {
  it("warns once, and orm.migrate() adopts what it applied", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { Pool } = newDb().adapters.createPg();
      const backend = new PostgresBackend(new Pool());
      const migrations: Migration[] = [
        {
          name: "create_notes",
          up: (b) => {
            b.createTable("legacy_notes", [{ name: "title", type: "text" }]);
          }
        }
      ];
      await backend.migrate(migrations);
      await backend.migrate(migrations);
      const deprecations = warn.mock.calls.filter(([message]) => String(message).includes("deprecated"));
      expect(deprecations).toHaveLength(1);

      const report = await new RepositoryManager({ backend }).migrate(migrations);
      expect(report.applied).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});
