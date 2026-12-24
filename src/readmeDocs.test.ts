import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// README ships with the package; docs/ does not. Public features must be discoverable from it.
describe("README documents public write features", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  for (const term of ["queueCreate", "onConflict", "ensureSchema", "insertOnly", "UniqueConstraintError", "{ where", "patchMany"]) {
    it(`mentions ${term}`, () => expect(readme).toContain(term));
  }
});

// What people copy to start from: a rule that compares two absent values lets an anonymous caller write.
describe("the server samples", () => {
  const files = { "README.md": "../README.md", "docs/sync.md": "../docs/sync.md" };
  for (const [name, path] of Object.entries(files)) {
    const text = readFileSync(new URL(path, import.meta.url), "utf8");

    it(`of ${name} refuse a caller without an identity, whatever the record says`, () => {
      const rule = /write:\s*(\(model, record, ctx\) =>.*?),\s*(\/\/.*)?$/m.exec(text)![1];
      const write = new Function(`return ${rule}`)() as (model: string, record: object, ctx: object) => boolean;
      for (const record of [{}, { owner: null }, { owner: "u1" }]) expect(write("Note", record, { identity: null })).toBe(false);
      expect(write("Note", { owner: "u1" }, { identity: { id: "u1" } })).toBe(true);
      expect(write("Note", {}, { identity: { id: "u1" } })).toBe(false);
    });

    it(`of ${name} say who a request is from`, () => {
      expect(/createRequestListener\([^;]*?\{\s*context:/s.test(text)).toBe(true);
    });
  }
});
