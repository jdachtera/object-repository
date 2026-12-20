/**
 * Non-numeric aggregates and top-N per group on every engine, the in-memory reference as the spec:
 * `minText`/`maxText` (code-point order, text only, null for none), `collect` (distinct values in a fixed
 * order) and `topPerGroup(n)` (the first n records of each group in the collection's order, ties by uuid).
 */
import { describe, it, expect, vi } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer, boolean } from "../properties/factories.js";
import { gt } from "../expressions/builders.js";
import { field, lower } from "../expressions/values.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("tagg_");

const POSTS = [
  { uuid: "p1", author: "ann", title: "Zebra", score: 5, tag: "x", pinned: true },
  { uuid: "p2", author: "ann", title: "apple", score: 9, tag: "y" },
  { uuid: "p3", author: "ann", title: "Mango", score: 9, tag: "x", pinned: false },
  { uuid: "p4", author: "ann", title: "🙂 emoji", score: 1 },
  { uuid: "p5", author: "bob", title: "ｆullwidth", score: 3, tag: "z" },
  { uuid: "p6", author: "bob", score: 7, tag: "z" },
  { uuid: "p7", author: "cy", title: "Only", score: 2, tag: "x" }
];

function define(orm: RepositoryManager) {
  return orm.define({ name: "tagg_posts", properties: { author: text(), title: text(), score: integer(), tag: text(), pinned: boolean() } });
}

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const posts = define(orm);
  await orm.ready();
  for (const post of POSTS) posts.save(posts.createInstance(post as never));
  await posts.persist();
  return posts;
}

async function scenario(backend: Backend) {
  const posts = await seed(backend);
  const all = await posts.all().aggregate((a) => ({ first: a.minText("title"), last: a.maxText("title"), tags: a.collect("tag"), scores: a.collect("score"), flags: a.collect("pinned") }));
  const none = await posts.all().filter(gt("score", 100)).aggregate((a) => ({ first: a.minText("title"), tags: a.collect("tag"), n: a.count() }));
  const byAuthor = await posts.all().groupBy("author", (a) => ({ first: a.minText("title"), last: a.maxText("title"), tags: a.collect("tag") }));
  const folded = await posts.all().aggregate((a) => ({ first: a.minText(lower(field("title"))) }));
  const top = await posts.all().sort("score", true).topPerGroup(2, { partitionBy: "author" });
  const topOne = await posts.all().filter(gt("score", 2)).sort("title").topPerGroup(1, { partitionBy: ["author"] });
  return {
    all,
    none,
    byAuthor: byAuthor.sort((x, y) => String(x.key).localeCompare(String(y.key))),
    folded,
    top: top.map((post) => post.uuid).sort(),
    topOne: topOne.map((post) => post.uuid).sort(),
    clean: top.every((post) => !("__topPerGroup" in post))
  };
}

describe("text aggregates and top-N per group", () => {
  it("the reference's answers", async () => {
    expect(await scenario(engines.reference())).toEqual({
      // Code-point order: uppercase before lowercase, U+FF46 (fullwidth f) before an emoji (U+1F642).
      all: { first: "Mango", last: "🙂 emoji", tags: ["x", "y", "z"], scores: [1, 2, 3, 5, 7, 9], flags: [false, true] },
      none: { first: null, tags: [], n: 0 },
      byAuthor: [
        { key: "ann", first: "Mango", last: "🙂 emoji", tags: ["x", "y"] },
        { key: "bob", first: "ｆullwidth", last: "ｆullwidth", tags: ["z"] },
        { key: "cy", first: "Only", last: "Only", tags: ["x"] }
      ],
      folded: { first: "apple" },
      // ann: p2 and p3 tie on 9 (uuid breaks it, both kept); bob: p6, p5; cy: p7.
      top: ["p2", "p3", "p5", "p6", "p7"],
      // Score > 2, first by title, where no title sorts first (ascending): ann's "Mango" (p3), bob's untitled p6.
      topOne: ["p3", "p6"],
      clean: true
    });
  });

  onEveryEngine(engines, "the same on every engine", scenario);

  it("SQL cuts the groups in the store", async () => {
    const backend = new SQLiteBackend(new DatabaseSync(":memory:"));
    const posts = await seed(backend);
    const window = vi.spyOn(backend, "window");
    const top = await posts.all().sort("score", true).topPerGroup(1, { partitionBy: "author" });
    expect(top.map((post) => post.uuid).sort()).toEqual(["p2", "p6", "p7"]);
    expect((await window.mock.results[0]!.value)!.length).toBe(3); // only the kept rows came back
  });

  it("refuses a count that isn't a positive integer", async () => {
    const posts = await seed(engines.reference());
    await expect(posts.all().topPerGroup(0, { partitionBy: "author" })).rejects.toThrow(RangeError);
  });
});
