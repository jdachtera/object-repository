/**
 * `search(…, { match: "any" })`: a record holding any word or phrase of the query matches, the best first — for
 * a question as a person types it, whose words no single text holds all of. And a query of exclusions alone,
 * which has nothing to rank by.
 */
import { describe, expect, it, vi } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "./RepositoryManager.js";
import { mergeRanked } from "./mergeRanked.js";
import { json, text, integer, vector } from "../properties/factories.js";
import { gte, textSearch } from "../expressions/index.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import type { Context } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("aws_");

const CHUNKS = [
  ["refunds", "Refunds", "Refunds are paid within ten days. It does not matter how long you had the item."],
  ["shipping", "Shipping", "Express shipping cost is 12 euros. How it is packed depends on the item."],
  ["password", "Account", "Reset a password in the account settings. It takes a minute."],
  ["returns", "Returns", "How do I return an item? Put it in the box it came in. How long that takes is up to you."],
  ["cream", "Soup", "A soup with cream cheese, from the creamery."],
  ["about", "Who we are", "I am Ann. We do what we can, and how we do it is up to me."]
] as const;

type Variant = "portable" | "plain" | "none";

/** `backend` through a layer written for 3.0.0-rc.9, whose `textSearch` takes a query and no options, and which passes on no more than it knows. */
function older(backend: Backend): Backend {
  return new Proxy(backend, {
    get(target, key) {
      if (key === "textScoresSpanTable" || key === "textMatchesAny") return undefined;
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      if (key === "textSearch") return (...args: unknown[]) => value.apply(target, args.slice(0, 4));
      return value.bind(target);
    }
  });
}

async function open(backend: Backend, variant: Variant, language?: string) {
  const orm = new RepositoryManager({ backend });
  const index: IndexDecl = { name: "content", fields: ["title", "body"], text: true, ...(language ? { language } : {}), ...(variant === "portable" ? { portable: true } : {}) };
  const chunks = orm.define({ name: "aws_chunks", properties: { title: text(), body: text(), n: integer(), embedding: vector({ dimensions: 2 }) }, indexes: variant === "none" ? [] : [index] });
  await orm.ready();
  CHUNKS.forEach(([uuid, title, body], n) => chunks.save(chunks.createInstance({ uuid, title, body, n, embedding: [n, 1] })));
  await chunks.persist();
  const search = async (query: string, options: { match?: "all" | "any"; limit?: number; from?: number } = {}) =>
    (await chunks.all().filter(gte("n", options.from ?? 0)).search(query, { fields: ["title", "body"], ...(variant === "none" ? {} : { index: "content" }), match: options.match, limit: options.limit })).map((hit) => hit.record.uuid as string);
  return { chunks, search };
}

const QUESTIONS = { "How long does it take until refunds are paid?": "refunds", "What does express shipping cost?": "shipping", "How do I reset my password?": "password" };

describe("a question", () => {
  for (const variant of ["portable", "plain", "none"] as const) {
    onEveryEngine(engines, `finds its chunk first [index: ${variant}]`, async (backend) => {
      const { search } = await open(backend, variant, "english");
      for (const [question, chunk] of Object.entries(QUESTIONS)) {
        expect((await search(question, { match: "any" }))[0]).toBe(chunk);
        expect(await search(question, { match: "any", limit: 1 })).toEqual([chunk]);
      }
      return null;
    });

    onEveryEngine(engines, `finds its chunk first through a layer from before 3.0.0 too [index: ${variant}]`, async (backend) => {
      const { search } = await open(older(backend), variant, "english");
      for (const [question, chunk] of Object.entries(QUESTIONS)) expect((await search(question, { match: "any" }))[0]).toBe(chunk);
      expect((await search("refunds paid"))[0]).toBe("refunds");
      return null;
    });

    // Words every engine reads alike: no stop word, no other form of one.
    onEveryEngine(engines, `matches any word or phrase, and none that is excluded [index: ${variant}]`, async (backend) => {
      const { search } = await open(backend, variant);
      const sorted = async (query: string, from?: number) => (await search(query, { match: "any", from })).sort();
      const out = {
        words: await sorted("password shipping nowhere"),
        one: await sorted("cream"),
        phrase: await sorted('"cream cheese" "ten euros" password'),
        excluded: await sorted("item password -express"),
        excludedPhrase: await sorted('item -"put it" -"no such words"'),
        filtered: await sorted("password shipping refunds", 1),
        punctuation: await sorted("(password), shipping!"),
        syntax: await sorted("password' | shipping:* & ) \\ \"soup\" \"!!\" OR"),
        nothing: await sorted("nowhere absent"),
        all: (await search("password account")).sort()
      };
      expect(out).toEqual({
        words: ["password", "shipping"],
        one: ["cream"],
        phrase: ["cream", "password"],
        excluded: ["password", "refunds", "returns"],
        excludedPhrase: ["refunds", "shipping"],
        filtered: ["password", "shipping"],
        punctuation: ["password", "shipping"],
        syntax: ["cream", "password", "shipping"],
        nothing: [],
        all: ["password"]
      });
      return null;
    });
  }

  it("ranks a rare word above common ones, whatever keeps the words", async () => {
    const { chunks, search } = await open(new InMemoryBackend(), "portable");
    // "item" is in three chunks, "packed" in one of them.
    expect((await search("item packed", { match: "any" }))[0]).toBe("shipping");
    const hits = async (index?: string) => chunks.all().search("item packed long", { fields: { title: 2, body: 1 }, index, match: "any" });
    const order = async (index?: string) => (await hits(index)).map((hit) => hit.record.uuid);
    expect(await order("content")).toEqual(await order());
    expect((await hits()).every(({ score }) => score > 0)).toBe(true);
  });

  it("reads only the records holding one of the words", async () => {
    const backend = new InMemoryBackend();
    const { search } = await open(backend, "portable");
    const query = vi.spyOn(backend, "query");
    await search("password soup", { match: "any" });
    expect(((await query.mock.results[0]!.value) as Array<{ uuid: string }>).map((row) => row.uuid).sort()).toEqual(["cream", "password"]);
  });

  it("is the portable search under a read rule on SQLite, the engine's own without one", async () => {
    const store = new SQLiteBackend(new DatabaseSync(":memory:"));
    const { search } = await open(store, "portable");
    const native = vi.spyOn(store, "textSearch");
    expect((await search("password soup", { match: "any" })).sort()).toEqual(["cream", "password"]);
    expect(await native.mock.results[0]!.value).toHaveLength(2);
    const orm = new RepositoryManager({ backend: new PolicyBackend(store, { read: () => gte("n", 3) }) });
    const chunks = orm.define({ name: "aws_chunks", properties: { title: text(), body: text(), n: integer() }, indexes: [{ name: "content", fields: ["title", "body"], text: true, portable: true }] });
    expect((await chunks.all().search("password soup", { fields: ["title", "body"], index: "content", match: "any" })).map((hit) => hit.record.uuid)).toEqual(["cream"]);
  });

  it("nor does a layer from before 3.0.0 over SQLite tell a caller how common a word is among the records it can't read", async () => {
    const scores = async (elsewhere: string) => {
      const secured = new PolicyBackend(older(new SQLiteBackend(new DatabaseSync(":memory:"))), { read: (_model, ctx) => (ctx.identity ? gte("n", 100) : null) });
      const define = (context?: Context) =>
        new RepositoryManager({ backend: secured, context }).define({ name: "aws_notes", properties: { body: text(), n: integer() }, indexes: [{ name: "body", fields: ["body"], text: true }] });
      const [notes, mine] = [define(), define({ identity: { id: "me" } })];
      for (let i = 0; i < 20; i++) notes.save(notes.createInstance({ body: elsewhere, n: i }));
      for (const [uuid, body] of [["a", "merger soup"], ["b", "bread"]] as const) notes.save(notes.createInstance({ uuid, body, n: 100 }));
      await notes.persist();
      return (await mine.all().search("merger", { fields: ["body"], index: "body" })).map((hit) => [hit.record.uuid, hit.score]);
    };
    expect(await scores("the merger")).toEqual(await scores("the lunch"));
  });

  it("keeps a record found in a field its instance holds in another form", async () => {
    const notes = new RepositoryManager({ backend: new InMemoryBackend() }).define({ name: "aws_notes", properties: { data: json<{ topic: string }>() } });
    await notes.create({ uuid: "n", data: { topic: "soup" } });
    for (const match of ["all", "any"] as const) expect(await notes.all().search("soup", { fields: ["data"], match })).toHaveLength(1);
  });

  it("is a filter too", async () => {
    const { chunks } = await open(new InMemoryBackend(), "none");
    expect((await chunks.all().filter(textSearch(["title", "body"], "password, soup? -minute", { match: "any" })).list()).map((chunk) => chunk.uuid)).toEqual(["cream"]);
  });
});

describe("a query of exclusions alone", () => {
  onEveryEngine(engines, "leaves out whole words through a portable index, as a query with other words does", async (backend) => {
    const { chunks, search } = await open(backend, "portable");
    await chunks.create({ uuid: "creamery", title: "The creamery", body: "makes no soup", n: 9 });
    const out = { alone: (await search("-cream")).sort(), beside: (await search("soup -cream")).sort(), phrase: (await search('-"cream cheese" -item')).sort(), any: (await search("-cream", { match: "any" })).sort() };
    expect(out).toEqual({
      alone: ["about", "creamery", "password", "refunds", "returns", "shipping"],
      beside: ["creamery"],
      phrase: ["about", "creamery", "password"],
      any: ["about", "creamery", "password", "refunds", "returns", "shipping"]
    });
    return null;
  });
});

describe("mergeRanked", () => {
  const list = (...uuids: string[]) => uuids.map((uuid, i) => ({ record: { uuid }, score: 100 - i }));

  it("ranks what several lists agree on first, and cuts to the limit", () => {
    const merged = mergeRanked([list("a", "b", "c"), list("c", "d", "a")]);
    expect(merged.map((hit) => hit.record.uuid)).toEqual(["a", "c", "b", "d"]);
    expect(merged[0]!.score).toBeCloseTo(1 / 61 + 1 / 63);
    expect(mergeRanked([list("a", "b"), list("b")], { limit: 1 }).map((hit) => hit.record.uuid)).toEqual(["b"]);
    expect(mergeRanked([])).toEqual([]);
  });

  onEveryEngine(engines, "joins the text and vector hits of one repository", async (backend) => {
    const { chunks } = await open(backend, "portable", "english");
    const question = "What does express shipping cost?";
    const [byText, byVector] = await Promise.all([
      chunks.all().search(question, { fields: ["title", "body"], index: "content", match: "any", limit: 50 }),
      chunks.all().nearest("embedding", [1, 1], { limit: 50 })
    ]);
    const [best] = mergeRanked([byText, byVector], { limit: 3 });
    return [best!.record.uuid, best!.record.title];
  });
});
