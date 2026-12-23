/**
 * `and()` and `or()` with no terms, held to the in-memory reference on every engine
 * (src/testing/engines.testutil.ts).
 *
 * An empty `and()` matches every record and an empty `or()` none (the reference's `every`/`some`; SQL's
 * `1=1`/`0=1`). Mongo refuses `{ $and: [] }` and `{ $or: [] }` ("$or argument must be a non-empty array"),
 * so it gets `{}` for an empty `and()` and `{ _id: { $in: [] } }` (which its planner answers without
 * reading a document) for an empty `or()`, and `any()` over a predicate that holds for every element asks
 * for a non-empty array. The library builds an empty `or()` itself: a filter through a `relationToMany`
 * (`eq("tags.slug", x)`) becomes an `or()` of one `contains` per matching target, none when no target
 * matches (Ghost's `tag:podcast` before the tag exists).
 */
import { expect } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, integer, relationToMany, text } from "../properties/factories.js";
import { all, and, any, eq, includesText, inList, not, or, type Expression } from "../expressions/index.js";
import { allOf, anyOf, cond } from "../expressions/values.js";
import { PolicyBackend } from "./decorators/PolicyBackend.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("elg_");

async function site(backend: Backend) {
  type Tag = { uuid: string; slug: string };
  const orm = new RepositoryManager({ backend });
  const tags = orm.define({ name: "elg_tags", properties: { slug: text({ unique: true }) } });
  const posts = orm.define({
    name: "elg_posts",
    properties: { title: text(), n: integer(), labels: array<string>(), tags: relationToMany<Tag>({ model: "elg_tags" }) }
  });
  await orm.ready();
  const news = tags.createInstance({ uuid: "t1", slug: "news" });
  tags.save(news);
  posts.save(posts.createInstance({ uuid: "p1", title: "Hello", n: 1, labels: ["a"], tags: [news] }));
  posts.save(posts.createInstance({ uuid: "p2", title: "Bye", n: 2, labels: [], tags: [] }));
  posts.save(posts.createInstance({ uuid: "p3", title: "Other", n: 3, labels: ["b", "c"], tags: [] }));
  await posts.persist();
  return posts;
}

onEveryEngine(engines, "an empty and() matches every record and an empty or() none, alone and nested", async (backend) => {
  const posts = await site(backend);
  const titles = async (where: Expression) => (await posts.all().filter(where).list()).map((post) => post.title).sort();
  return {
    emptyOr: await titles(or()),
    emptyAnd: await titles(and()),
    notEmptyOr: await titles(not(or())),
    notEmptyAnd: await titles(not(and())),
    andWithEmptyOr: await titles(and(eq("title", "Hello"), or())),
    andWithEmptyAnd: await titles(and(eq("title", "Hello"), and())),
    orWithEmptyOr: await titles(or(eq("title", "Bye"), or())),
    orWithEmptyAnd: await titles(or(eq("title", "Bye"), and())),
    nested: await titles(or(and(or(), all()), not(or(and(), or())))),
    anyEmptyAnd: await titles(any("labels", and())),
    anyEmptyOr: await titles(any("labels", or())),
    countEmptyOr: await posts.all().filter(or()).count(),
    countEmptyAnd: await posts.all().filter(and()).count(),
    aggregate: await posts.all().filter(or()).aggregate((a) => ({ n: a.count(), total: a.sum("n") })),
    valueLogic: await posts.all().aggregate((a) => ({ allOfNone: a.sum(cond(allOf(), 1, 0)), anyOfNone: a.sum(cond(anyOf(), 1, 0)) })),
    patchedNone: await posts.patchWhere(or(), { title: "x" }),
    patchedAll: await posts.patchWhere(and(), { n: 9 }),
    after: (await posts.all().sort("title").list()).map((post) => [post.title, post.n])
  };
});

// A page in uuid order is read in batches under the part of the filter that the store can run, and held to the rest here.
onEveryEngine(engines, "an empty or() beside a condition the store can't run leaves nothing of a page", async (backend) => {
  const posts = await site(backend);
  const folded = includesText("title", "e", { fold: true });
  const page = async (where: Expression) => (await posts.all().filter(where).page({ limit: 10 })).items.map((post) => post.title);
  const unruled = new RepositoryManager({ backend: new PolicyBackend(backend, { read: () => or(...([] as string[]).map((name) => eq("title", name))) }) });
  const hidden = unruled.define({ name: "elg_posts", properties: { title: text() } });
  const result = {
    folded: await page(folded),
    andEmptyOr: await page(and(folded, or())),
    nested: await page(and(or(or(), and(or(), eq("n", 1))), folded)),
    missingTag: await page(and(folded, eq("tags.slug", "podcast"))),
    slice: (await posts.all().filter(and(or(), folded)).sort("uuid").slice(0, 5).list()).length,
    byPolicy: (await hidden.all().filter(folded).page({ limit: 10 })).items.length
  };
  expect(result).toEqual({ folded: ["Hello", "Bye", "Other"], andEmptyOr: [], nested: [], missingTag: [], slice: 0, byPolicy: 0 });
  return result;
});

onEveryEngine(engines, "a relationToMany filter whose target matches nothing matches no record", async (backend) => {
  const posts = await site(backend);
  const titles = async (where: Expression) => (await posts.all().filter(where).list()).map((post) => post.title).sort();
  return {
    existingTag: await titles(eq("tags.slug", "news")),
    missingTag: await titles(eq("tags.slug", "podcast")),
    missingTags: await posts.all().filter(inList("tags.slug", ["podcast", "video"])).count(),
    notMissingTag: await titles(not(eq("tags.slug", "podcast"))),
    orMissingTag: await titles(or(eq("tags.slug", "podcast"), eq("title", "Other"))),
    andMissingTag: await titles(and(eq("title", "Hello"), eq("tags.slug", "podcast"))),
    patched: await posts.patchWhere(eq("tags.slug", "podcast"), { title: "x" }),
    after: (await posts.all().list()).map((post) => post.title).sort()
  };
});
