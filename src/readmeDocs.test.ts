import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// README ships with the package; docs/ does not. Public features must be discoverable from it.
describe("README documents public write features", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  for (const term of ["queueCreate", "onConflict", "ensureSchema", "insertOnly", "UniqueConstraintError", "{ where", "patchMany"]) {
    it(`mentions ${term}`, () => expect(readme).toContain(term));
  }
});
