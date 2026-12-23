/** Two stored values are the same where their JSON is, whichever way that is found out. */
import { describe, it, expect, vi, afterEach } from "vitest";
import fc from "fast-check";
import { sameValue } from "./patch.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { array, embedded, text } from "../properties/factories.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { JsonValue } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

afterEach(() => vi.restoreAllMocks());

describe("sameValue", () => {
  const byJson = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
  const leaf = fc.oneof(
    fc.constantFrom<unknown>(null, undefined, NaN, Infinity, -0, 0, 1, "1", "", "null", true, false, "\ud83c"),
    fc.constantFrom<unknown>(new Date(0), new Date(NaN), new Date(0).toISOString()),
    fc.string(),
    fc.double()
  );
  const value = fc.letrec((tie) => ({
    any: fc.oneof(
      { depthSize: "small" },
      leaf,
      fc.array(tie("any"), { maxLength: 3 }),
      fc.dictionary(fc.constantFrom("a", "b", "0", "toJSON", "__proto__"), tie("any"), { maxKeys: 3 })
    )
  })).any;

  it("says of any two values what their JSON says", () => {
    fc.assert(
      fc.property(value, value, (a, b) => {
        expect(sameValue(a as JsonValue, b as JsonValue)).toBe(byJson(a, b));
      }),
      { numRuns: 3000 }
    );
  });

  it("says so of a value and a copy of it with one place changed", () => {
    const changed = (whole: unknown, at: number, to: unknown): unknown => {
      let left = at;
      const go = (part: unknown): unknown => {
        if (left-- === 0) return to;
        if (Array.isArray(part)) return part.map(go);
        if (typeof part !== "object" || part === null || part instanceof Date) return part;
        return Object.fromEntries(Object.entries(part).map(([name, item]) => [name, go(item)]));
      };
      return go(whole);
    };
    fc.assert(
      fc.property(value, fc.nat(12), leaf, (a, at, to) => {
        const b = changed(a, at, to);
        expect(sameValue(a as JsonValue, b as JsonValue)).toBe(byJson(a, b));
      }),
      { numRuns: 3000 }
    );
  });

  it("goes as deep as JSON does", () => {
    const deep = (end: string) => Array.from({ length: 2_000 }).reduce<JsonValue>((inner) => [inner], end);
    expect(sameValue(deep("a"), deep("a"))).toBe(true);
    expect(sameValue(deep("a"), deep("b"))).toBe(false);
  });

  it("takes an array with a hole for one with a null there", () => {
    const hole: JsonValue[] = [1, 2, 3];
    delete hole[1];
    expect(sameValue(hole, [1, 2, 3])).toBe(false);
    expect(sameValue(hole, [1, null, 3])).toBe(true);
  });
});

// Each field is compared with what was read, what was sent, and what is told to be stored: with a document in one of them,
// writing it out for each comparison took most of the time of a save.
describe.each([
  ["in memory", () => new InMemoryBackend()],
  ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))]
] as const)("a save, %s", (name, open) => {
  it("of a record's title doesn't write out its large document again and again", async () => {
    const backend = open();
    const properties = { title: text(), body: embedded<{ blocks: string[] }>(), tags: array<string>() };
    const define = () => new RepositoryManager({ backend }).define({ name: "Doc", properties });
    const docs = define();
    const blocks = Array.from({ length: 200 }, (_, i) => `paragraph ${i}`);
    const doc = docs.createInstance({ uuid: "d", title: "one", body: { blocks }, tags: ["a"] });
    docs.save(doc);
    await docs.persist();
    const written = vi.spyOn(JSON, "stringify");
    doc.title = "two";
    docs.save(doc);
    await docs.persist();
    const times = written.mock.results.filter((result) => String(result.value).includes("paragraph 199")).length;
    expect(times).toBeLessThanOrEqual(name === "SQLite" ? 1 : 0); // (the row's column)
    doc.body.blocks[7] = "changed";
    docs.save(doc);
    await docs.persist();
    const changed = blocks.map((paragraph, i) => (i === 7 ? "changed" : paragraph));
    expect(await define().get("d")).toMatchObject({ title: "two", body: { blocks: changed }, tags: ["a"] });
  });
});
