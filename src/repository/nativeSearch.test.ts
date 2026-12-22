/**
 * `search(query, { index })`: through a declared `text` index, Postgres (`tsvector`) and Mongo (`$text`)
 * search with their own full-text search; every other engine runs the portable search over the same
 * fields. On words both match the same way, the results agree, so they are held to the reference on
 * every engine. What only the engine's search does — stemming by the index's language — is pinned on
 * the two engines that have it.
 */
import { describe, expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { gte } from "../expressions/index.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend, TextSearchingBackend } from "../core/Backend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const engines = useEngines("nts_");

async function setup(backend: Backend, language?: string) {
  const orm = new RepositoryManager({ backend });
  const posts = orm.define({
    name: "nts_posts",
    properties: { title: text(), body: text(), year: integer() },
    indexes: [{ name: "posts_text", fields: ["title", "body"], text: true, ...(language ? { language } : {}) }]
  });
  await orm.ready();
  for (const [uuid, title, body, year] of [
    ["p1", "cream soup", "a soup with cream and cream", 2020],
    ["p2", "bread", "fresh bread with cream cheese", 2021],
    ["p3", "tomato soup", "no dairy here", 2022],
    ["p4", "notes", "running every morning", 2023]
  ] as const) posts.save(posts.createInstance({ uuid, title, body, year }));
  await posts.persist();
  return posts;
}

const ids = (hits: Array<{ record: { uuid: string } }>) => hits.map((hit) => hit.record.uuid).sort();

onEveryEngine(engines, "search through a text index finds the same records as the portable search", async (backend) => {
  const posts = await setup(backend);
  const fields = ["title", "body"];
  return {
    cream: ids(await posts.all().search("cream", { fields, index: "posts_text" })),
    soup: ids(await posts.all().search("soup", { fields, index: "posts_text" })),
    both: ids(await posts.all().search("cream soup", { fields, index: "posts_text" })),
    excluded: ids(await posts.all().search("cream -bread", { fields, index: "posts_text" })),
    filtered: ids(await posts.all().filter(gte("year", 2021)).search("cream", { fields, index: "posts_text" })),
    limited: (await posts.all().search("cream", { fields, index: "posts_text", limit: 1 })).length
  };
});

describe("the engine's own full-text search", () => {
  for (const name of ["Postgres", "Mongo"]) {
    it(`stems by the index's language and ranks by the engine's score [${name}]`, async (ctx) => {
      const engine = engines.list.find((candidate) => candidate.name === name)!;
      await engines.exclusive(name, async () => {
        const backend = await engine.open();
        if (!backend) return ctx.skip();
        try {
          const posts = await setup(backend, "english");
          // "runs" finds "running" only by stemming, which the portable search doesn't do.
          expect(ids(await posts.all().search("runs", { fields: ["title", "body"], index: "posts_text" }))).toEqual(["p4"]);
          const ranked = await posts.all().search("cream", { fields: ["title", "body"], index: "posts_text" });
          expect(ranked[0]!.record.uuid).toBe("p1"); // three mentions beat one
          expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score);
        } finally {
          (backend as Partial<{ close(): void }>).close?.();
        }
      });
    });
  }

  for (const name of ["Postgres", "Mongo", "SQLite"]) {
    it(`answers a search for any of the words [${name}]`, async (ctx) => {
      const engine = engines.list.find((candidate) => candidate.name === name)!;
      await engines.exclusive(name, async () => {
        const backend = await engine.open();
        if (!backend) return ctx.skip();
        try {
          const posts = await setup(backend, "english");
          const plan = { model: "nts_posts", where: gte("year", 2020).serialize(), order: [], paging: { start: 0, end: 10 } };
          const native = async (query: string) => (await (backend as unknown as TextSearchingBackend).textSearch(plan, "posts_text", query, SYSTEM_CONTEXT, { match: "any" }))?.map((hit) => hit.row.uuid);
          const word = name === "SQLite" ? "running" : "runs"; // FTS5 doesn't stem
          expect((await native(`who ${word} for tomatoes? tomato`))!.sort()).toEqual(["p3", "p4"]);
          expect(await native("bread, -fresh")).toEqual([]);
          const hits = await posts.all().search("cream, dairy or tomato?", { fields: ["title", "body"], index: "posts_text", match: "any" });
          expect(ids(hits)).toEqual(["p1", "p2", "p3"]);
          if (name !== "Mongo") expect(hits[0]!.record.uuid).toBe("p3"); // two of the words beat one: Mongo's score counts mentions
        } finally {
          (backend as Partial<{ close(): void }>).close?.();
        }
      });
    });
  }

  it("is the portable search behind a PolicyBackend, its read rule applied", async () => {
    const posts = await setup(new PolicyBackend(new InMemoryBackend(), { read: () => gte("year", 2021) }));
    expect(ids(await posts.all().search("cream", { fields: ["title", "body"], index: "posts_text" }))).toEqual(["p2"]);
  });

  it("keeps SQLite's FTS5 table in step with writes, deletes and a migration step [SQLite]", async () => {
    const db = new DatabaseSync(":memory:");
    const before = new RepositoryManager({ backend: new SQLiteBackend(db) });
    const posts = before.define({
      name: "fts_posts",
      properties: { title: text(), body: text(), legacy: text() },
      indexes: [{ name: "posts_text", fields: ["title", "body"], text: true }]
    });
    await before.ready();
    await posts.create({ uuid: "p1", title: "Crème brûlée", body: "dessert" });
    await posts.create({ uuid: "p2", title: "bread", body: "with cream", legacy: "x" });
    type Searchable = { all(): { search: (typeof posts)["all"] extends () => infer C ? C extends { search: infer S } ? S : never : never } };
    const search = async (repo: Searchable, query: string) => ids(await repo.all().search(query, { fields: ["title", "body"], index: "posts_text" }));
    expect(await search(posts, "CREME")).toEqual(["p1"]); // case and accents folded
    expect(await search(posts, "rea")).toEqual([]); // whole words: the portable search would find "bread"
    await posts.patch("p1", { body: "now with cream" });
    expect(await search(posts, "cream")).toEqual(["p1", "p2"]);
    await posts.remove((await posts.get("p2"))!);
    await posts.persist();
    expect(await search(posts, "cream")).toEqual(["p1"]);

    // Build 2 drops a column, which SQLite does by rebuilding the table: the FTS5 table follows.
    const after = new RepositoryManager({ backend: new SQLiteBackend(db) });
    const migrated = after.define({ name: "fts_posts", properties: { title: text(), body: text() }, indexes: [{ name: "posts_text", fields: ["title", "body"], text: true }] });
    await after.migrate([{ name: "0001_drop_legacy", up: (m) => m.dropField("fts_posts", "legacy") }]);
    expect(await search(migrated as unknown as Searchable, "cream")).toEqual(["p1"]);
    await migrated.create({ uuid: "p3", title: "cream soup", body: "" });
    expect(await search(migrated as unknown as Searchable, "cream")).toEqual(["p1", "p3"]);
  });
});
