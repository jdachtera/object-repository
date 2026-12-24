/**
 * `search(query, { index })`: through a declared `text` index, Postgres (`tsvector`) and Mongo (`$text`)
 * search with their own full-text search; every other engine runs the portable search over the same
 * fields. On words both match the same way, the results agree, so they are held to the reference on
 * every engine. What only the engine's search does — stemming by the index's language — is pinned on
 * the two engines that have it.
 */
import { describe, expect, it, vi } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text, vector } from "../properties/factories.js";
import { gte } from "../expressions/index.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend, TextSearchingBackend } from "../core/Backend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { SqlExecutor } from "../backends/sql/SqlBackend.js";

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

describe("a search through an index", () => {
  type Search = { match?: "all" | "any"; limit?: number };
  /** Records stored in the order given; the answer in the order found. */
  async function open(backend: Backend, texts: Record<string, string>, index: { portable?: true; language?: string } = {}) {
    const orm = new RepositoryManager({ backend });
    const docs = orm.define({ name: "nts_docs", properties: { title: text(), body: text() }, indexes: [{ name: "words", fields: ["title", "body"], text: true, ...index }] });
    await orm.ready();
    for (const [uuid, body] of Object.entries(texts)) docs.save(docs.createInstance({ uuid, title: "", body }));
    await docs.persist();
    // Sorted: where the search isn't the engine's own, equal scores keep the collection's order.
    const search = async (query: string, options: Search = {}) =>
      (await docs.all().sort("uuid").search(query, { fields: ["title", "body"], index: "words", ...options })).map((hit) => hit.record.uuid as string);
    return { docs, search };
  }
  const on = (names: string[], title: string, run: (backend: Backend) => Promise<void>) => {
    for (const name of names) {
      it(`${title} [${name}]`, async (ctx) => {
        await engines.exclusive(name, async () => {
          const backend = await engines.list.find((engine) => engine.name === name)!.open();
          if (!backend) return ctx.skip();
          await run(backend);
        });
      });
    }
  };

  // No word in them is another's form or a stop word: what an index leaves out or takes for one is up to its language.
  const DISHES = { both: "cream soup", apart: "soup, then cream", parts: "creamery soupy", half: "creamery soup", third: "cream soup, bread", wide: "ice-cream soup!", one: "cream" };

  onEveryEngine(engines, "for several words finds each as a whole word", async (backend) => {
    const { docs, search } = await open(backend, DISHES, { portable: true });
    const out: Record<string, string[]> = {};
    for (const query of ["soup cream", '"cream soup" bread', "cream bread soup", "cream soup -bread", 'cream soup -"cream soup"', "cream, !! soup?", "cream absent"]) {
      out[query] = (await search(query)).sort();
    }
    await docs.create({ uuid: "split", title: "Cream", body: "SOUP" });
    out["cream soup"] = (await search("cream soup")).sort();
    expect(out["cream soup"]).toEqual(["apart", "both", "split", "third", "wide"]);
    return out;
  });

  for (const index of [{}, { portable: true } as const]) {
    onEveryEngine(engines, `gives an empty query every record, and one of punctuation none [${JSON.stringify(index)}]`, async (backend) => {
      const { docs, search } = await open(backend, { c: "cream", a: "soup !!", b: "bread -", d: "" }, index);
      const out: Record<string, unknown> = {};
      for (const match of ["all", "any"] as const) {
        for (const query of ["", "  ", '""', "-", '-"', '"!!"', '"-"']) {
          out[`${match} ${query}`] = [await search(query, { match }), await search(query, { match, limit: 2 }), await search(query, { match, limit: 0 })];
        }
      }
      out.punctuation = [await search("!!"), await search("? !!"), await search("!!", { limit: 1 })];
      const page = docs.all().sort("uuid", true).slice(1, 3);
      out.page = [];
      for (const limit of [undefined, 1, 5]) (out.page as unknown[]).push((await page.search("", { fields: ["title", "body"], index: "words", limit })).map((hit) => [hit.record.uuid, hit.score]));
      return out;
    });
  }

  onEveryEngine(engines, "orders equal scores by uuid, under a limit too", async (backend) => {
    const { search } = await open(backend, Object.fromEntries(["f", "b", "e", "a", "d", "c"].map((uuid) => [uuid, "cream soup"])), { portable: true });
    const out: Record<string, string[][]> = {};
    for (const query of ["cream", "cream soup", '"cream soup"', "cream -bread"]) out[query] = [await search(query), await search(query, { limit: 3 })];
    out.any = [await search("cream soup", { match: "any" }), await search("cream soup", { match: "any", limit: 3 })];
    expect(out["cream soup"]).toEqual([["a", "b", "c", "d", "e", "f"], ["a", "b", "c"]]);
    return out;
  });

  onEveryEngine(engines, "finds a phrase within one field, never across the end of one and the start of the next", async (backend) => {
    const { docs, search } = await open(backend, { inBody: "a cream soup" }, { portable: true });
    for (const [uuid, title, body] of [["inTitle", "Cream soup", "bread"], ["across", "Cream", "SOUP"], ["both", "Ice cream", "soup of ice-cream soup"], ["none", "soup", "cream"]] as const) {
      await docs.create({ uuid, title, body });
    }
    const out: Record<string, string[]> = {};
    for (const match of ["all", "any"] as const) {
      for (const query of ['"cream soup"', "cream-soup", '"cream soup" bread', '"cream soup" "ice cream"', 'cream -"cream soup"', '-"cream soup"', 'soup -"cream soup" -bread', '"cream soup" -bread', '-"cream soup" -bread', 'absent "cream soup"']) {
        out[`${match} ${query}`] = (await search(query, { match })).sort();
      }
    }
    expect(out['all "cream soup"']).toEqual(["both", "inBody", "inTitle"]);
    expect(out['all cream -"cream soup"']).toEqual(["across", "none"]);
    return out;
  });

  // The same, asked of the engine itself: it goes on finding the records by the index it has.
  on(["Postgres"], "finds a phrase within one field by the index over the fields together", async (backend) => {
    const { docs } = await open(backend, { inBody: "the cream soups" }, { language: "english" });
    for (const [uuid, title, body] of [["across", "Cream", "SOUP"], ["inTitle", "creamed soup", ""]] as const) await docs.create({ uuid, title, body });
    const native = async (query: string, match: "all" | "any" = "all") => {
      const plan = { model: "nts_docs", where: gte("uuid", "").serialize(), order: [], paging: { start: 0, end: 10 } };
      return (await (backend as unknown as TextSearchingBackend).textSearch(plan, "words", query, SYSTEM_CONTEXT, { match }))?.map((hit) => hit.row.uuid).sort();
    };
    expect(await native('"cream soup"')).toEqual(["inBody", "inTitle"]);
    expect(await native('cream -"cream soup"')).toEqual(["across"]);
    expect(await native('-"cream soup"')).toEqual(["across"]);
    expect(await native('"cream soup" the', "any")).toEqual(["inBody", "inTitle"]);
    expect(await native('"cream soup" soup', "any")).toEqual(["across", "inBody", "inTitle"]);
    // A phrase of stop words alone asks for nothing, and excludes nothing.
    expect(await native('cream "of the"')).toEqual(["across", "inBody", "inTitle"]);
    expect(await native('cream -"of the"')).toEqual(["across", "inBody", "inTitle"]);
    expect(await native('"of the"')).toEqual([]);
    const { exec } = backend as unknown as { exec: SqlExecutor };
    const asked = vi.spyOn(exec, "run");
    await native('"cream soup" -"soup cream"');
    const [sql, params] = asked.mock.lastCall!;
    const plan = await exec.runWith!({ enable_seqscan: "off" }, `EXPLAIN ${sql}`, params);
    expect(plan.map((line) => line["QUERY PLAN"]).join("\n")).toContain("Bitmap Index Scan on nts_docs_words");
  });

  on(["Postgres", "Mongo"], "takes each of several words in any form of the index's language, without its stop words", async (backend) => {
    const texts = { runner: "running every morning", soups: "the creams and the soups", creamery: "a creamery, and soup", phrase: "the soup of the day", chef: "the chef's table at 5 o'clock" };
    const { search } = await open(backend, texts, { language: "english" });
    expect(await search("morning runs")).toEqual(["runner"]);
    expect(await search("cream soup")).toEqual(["soups"]);
    expect(await search("the cream")).toEqual(["soups"]);
    expect((await search("the soup -days")).sort()).toEqual(["creamery", "soups"]);
    expect(await search("chef's tables")).toEqual(["chef"]);
    expect(await search("o'clock table")).toEqual(["chef"]);
    for (const match of ["all", "any"] as const) expect(await search('"soup of the day"', { match })).toEqual(["phrase"]);
    expect(await search("the of")).toEqual([]);
    expect(await search("the")).toEqual([]);
  });

  on(["Mongo"], "asks for the words as phrases where the server doesn't say how it reads a query", async (backend) => {
    const { search } = await open(backend, DISHES);
    const store = backend as unknown as { db: { collection(name: string): unknown } };
    const { db } = store;
    store.db = { collection: (name) => db.collection(name) }; // as a service would that has no such explain
    expect((await search("cream soup")).sort()).toEqual(["apart", "both", "half", "third", "wide"]);
  });
});

describe("an index over a field its table still holds as numbers", () => {
  const MODEL = "nts_retyped";
  /** The build before stored numbers in both fields; this one declares a text and a vector, and an index on each. */
  async function deploy(backend: Backend) {
    const before = new RepositoryManager({ backend }).define({ name: MODEL, properties: { code: integer(), place: integer() } });
    for (const n of [7, 42]) before.save(before.createInstance({ uuid: `r${n}`, code: n }));
    await before.persist();
    const reported: string[] = [];
    const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => reported.push((error as Error).message) });
    const records = orm.define({
      name: MODEL,
      properties: { code: text(), place: vector({ dimensions: 2 }) },
      indexes: [{ name: "words", fields: ["code"], text: true }, { name: "near", fields: ["place"], vector: {} }]
    });
    return { orm, records, reported };
  }

  onEveryEngine(engines, "leaves the model at work, and is built once a migration has changed the column", async (backend) => {
    const { orm, records } = await deploy(backend);
    await orm.ready();
    const search = async () => [
      (await records.all().search("42", { fields: ["code"], index: "words" })).map((hit) => hit.record.uuid),
      (await records.all().nearest("place", [1, 0], { limit: 1 })).map((hit) => hit.record.uuid)
    ];
    expect(await records.all().count()).toBe(2);
    expect((await search())[1]).toEqual([]);
    await orm.migrate([{ name: "0001_text", up: (m) => (m.retypeField(MODEL, "code", "integer", "text"), m.dropField(MODEL, "place"), m.addField(MODEL, "place", "vector(2)")) }]);
    await records.create({ uuid: "new", code: "gate 42", place: [1, 1] });
    return (await search()).map((found) => found.sort());
  });

  it("says which index, which field and what to do [Postgres]", async (ctx) => {
    await engines.exclusive("Postgres", async () => {
      const backend = await engines.list.find((engine) => engine.name === "Postgres")!.open();
      if (!backend) return ctx.skip();
      const { orm, reported } = await deploy(backend);
      await orm.ready();
      expect(reported).toEqual([expect.stringMatching(/text index "words" on "nts_retyped" wasn't built: "code" .* bigint.*retypeField.*vector index "near" on "nts_retyped" wasn't built: "place" .* bigint/s)]);
    });
  });
});
