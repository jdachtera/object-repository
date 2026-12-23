/**
 * The portable search by the word lists of a `portable` text index, as a retrieval uses it: a question typed in full
 * over records with an embedding each. It stays within what a statement can bind, reads the texts of what may
 * match and whole records only for its hits, and answers as the in-memory reference does. Here it runs behind a
 * read rule, under which SQLite and D1 don't search by themselves.
 */
import { describe, expect, it, vi } from "vitest";
import { onEveryEngine, useEngines, withD1 } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { mergeRanked } from "./mergeRanked.js";
import { integer, text, vector } from "../properties/factories.js";
import { eq, field, gte, lower } from "../expressions/index.js";
import { PolicyBackend, PolicyError } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("wos_");
withD1(engines);

const policed = (backend: Backend) => new PolicyBackend(backend, { read: () => eq("team", "a") });
/** Engines that search by themselves under a read rule too, in an order of their own. */
const NATIVE = { Postgres: "searches itself", Mongo: "searches itself" };

function define(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const chunks = orm.define({
    name: "wos_chunks",
    properties: { team: text(), title: text(), content: text(), n: integer(), embedding: vector({ dimensions: 3 }) },
    indexes: [{ name: "words", fields: ["title", "content"], text: true, portable: true, language: "english" }],
    softDelete: true
  });
  return { orm, chunks };
}

type Chunk = { uuid: string; title?: string; content: string; n?: number; team?: string };

async function open(backend: Backend, records: Chunk[]) {
  const { orm, chunks } = define(backend);
  await orm.ready();
  for (const { title = "", n = 0, team = "a", ...rest } of records) chunks.save(chunks.createInstance({ ...rest, title, n, team, embedding: [n, 1, 0] }));
  await chunks.persist();
  const all = () => chunks.all();
  const search = async (query: string, options: { match?: "all" | "any"; limit?: number; from?: ReturnType<typeof all> } = {}) =>
    (await (options.from ?? all()).search(query, { fields: ["title", "content"], index: "words", match: options.match, limit: options.limit })).map((hit) => hit.record.uuid as string);
  return { orm, chunks, search };
}

const QUESTION = `Hello, since yesterday evening I cannot log in to my account any more: after entering the correct password the page
only shows an empty white window, and when I try to reset it through the link in your email the browser tells me that this
token has already expired. Could somebody please check whether something was changed, or tell me how long such requests usually take?`;

const HELP: Chunk[] = [
  { uuid: "reset", title: "Expired reset link", content: "What to do when the token of a password reset has expired", n: 1 },
  { uuid: "invoices", title: "Invoices", content: "Where the invoices are" },
  { uuid: "other", title: "Expired reset link", content: "The token of a password reset has expired", team: "b" }
];

onEveryEngine(engines, "a question of any length is asked within what a statement binds", async (backend) => {
  const { chunks, search } = await open(backend, HELP.map((chunk) => ({ ...chunk })));
  const guarded = define(policed(backend)).chunks;
  const from = guarded.all() as unknown as ReturnType<(typeof chunks)["all"]>;
  const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
  for (const query of ["how do I reset my password", QUESTION, `password ${words(150)}`, `password ${words(1_200)}`]) {
    expect(await search(query, { match: "any", limit: 1, from })).toEqual(["reset"]);
  }
  // Every word required, more of them than a statement takes.
  expect(await search(QUESTION, { from })).toEqual([]);
  expect(await search(`password ${words(50)}`, { from })).toEqual([]);
  await chunks.create({ uuid: "long", title: "", content: `${words(120)} password`, n: 9, team: "a", embedding: [9, 1, 0] });
  expect(await search(`password ${words(120)}`, { from })).toEqual(["long"]);
  expect(await search(`password ${words(121)}`, { from })).toEqual([]);
  // The documented retrieval.
  const [byText, byVector] = await Promise.all([
    guarded.all().search(QUESTION, { fields: ["title", "content"], index: "words", match: "any", limit: 50 }),
    guarded.all().nearest("embedding", [1, 1, 0], { limit: 50 })
  ]);
  expect(byVector.map((hit) => hit.record.uuid)).toEqual(["reset", "long", "invoices"]);
  return mergeRanked([byText, byVector], { limit: 1 }).map(({ record }) => record.uuid);
});

describe("what is read", () => {
  const COUNT = 2_500;
  const many: Chunk[] = Array.from({ length: COUNT }, (_, n) => ({ uuid: `c${String(n).padStart(5, "0")}`, n, content: n % 500 === 7 ? "how a password is reset" : `how item ${n} is made` }));

  for (const name of ["SQLite", "D1", "MySQL"]) {
    it(`is the texts of what may match, a page at a time, and whole records for the hits alone [${name}]`, async (ctx) => {
      await engines.exclusive(name, async () => {
        const backend = await engines.list.find((engine) => engine.name === name)!.open();
        if (!backend) return ctx.skip();
        await open(backend, many);
        const { chunks } = define(policed(backend));
        await chunks.all().count();
        const reads: JsonObject[][] = [];
        const { exec } = backend as unknown as { exec: { run(sql: string, params: unknown[]): Promise<JsonObject[]> } };
        const run = exec.run.bind(exec);
        exec.run = async (sql, params) => {
          const rows = await run(sql, params);
          reads.push(rows);
          return rows;
        };
        const search = async (query: string, match: "all" | "any") => {
          reads.length = 0;
          const hits = await chunks.all().search(query, { fields: ["title", "content"], index: "words", match, limit: 3 });
          const rows = reads.flat();
          return { hits: hits.map((hit) => hit.record.n % 500), rows: rows.length, whole: rows.filter((row) => "embedding" in row).length, page: Math.max(...reads.map((page) => page.length)) };
        };
        expect(await search("how do I reset my password", "any")).toEqual({ hits: [7, 7, 7], rows: COUNT + 3, whole: 3, page: 1_000 });
        expect(await search("password reset", "any")).toEqual({ hits: [7, 7, 7], rows: 5 + 3, whole: 3, page: 5 });
        expect(await search("password reset", "all")).toEqual({ hits: [7, 7, 7], rows: 5 + 3, whole: 3, page: 5 });
      });
    }, 120_000);
  }

  it("is once whole, from a store that sorts in memory", async () => {
    const backend = new InMemoryBackend();
    const { search } = await open(backend, HELP);
    const query = vi.spyOn(backend, "query");
    expect(await search("password reset", { limit: 1 })).toEqual(["other"]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("is looked at again: a record changed meanwhile is a hit only if it still is one", async () => {
    const store = new SQLiteBackend(new DatabaseSync(":memory:"));
    await open(store, ["a", "b", "c", "d"].map((uuid) => ({ uuid, content: "cream soup" })));
    const { search } = await open(policed(store), []);
    const query = store.query.bind(store);
    let edits: Array<[string, JsonObject]> = [["a", { content: "bread" }], ["b", { team: "b" }], ["c", { n: 5 }]];
    vi.spyOn(store, "query").mockImplementation(async (plan, ctx) => {
      const rows = await query(plan, ctx);
      for (const [uuid, values] of edits.splice(0)) await store.patch("wos_chunks", uuid, Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { kind: "set", value }])), SYSTEM_CONTEXT);
      return rows;
    });
    expect(await search("cream")).toEqual(["c", "d"]);
    edits = [];
  });
});

onEveryEngine(engines, "hits come by score, equal ones in the collection's order, from its page alone", async (backend) => {
  const bodies = ["cream soup", "cream", "soup, cream and cream", "bread", "creamery", "Soup with a cream soup"];
  const records = Array.from({ length: 48 }, (_, i): Chunk => ({ uuid: `r${String((i * 7) % 48).padStart(2, "0")}`, n: i % 5, title: ["b", "A", "c", ""][i % 4]!, content: bodies[i % bodies.length]!, team: i % 11 === 3 ? "b" : "a" }));
  await open(backend, records);
  const { chunks } = define(policed(backend));
  const search = async (from: ReturnType<(typeof chunks)["all"]>, query: string, match: "all" | "any", limit?: number) =>
    (await from.search(query, { fields: { title: 3, content: 1 }, index: "words", match, limit })).map((hit) => [hit.record.uuid, Number(hit.score.toFixed(6))]);
  const out: Record<string, unknown> = {};
  for (const [name, from] of Object.entries({
    uuid: chunks.all(),
    down: chunks.all().sort("n", true),
    computed: chunks.all().sort(lower(field("title"))).sort("n"),
    page: chunks.all().sort("n").slice(4, 20),
    filtered: chunks.all().filter(gte("n", 2)).sort("uuid", true)
  })) {
    for (const [query, match] of [["cream", "all"], ["cream soup", "all"], ["cream soup", "any"], ['"cream soup" bread', "any"], ["cream -soup", "any"], ["-soup", "all"], ["cream -&", "all"]] as const) {
      const [all, some] = [await search(from, query, match), await search(from, query, match, 5)];
      expect(some).toEqual(all.slice(0, 5));
      out[`${name} ${query} ${match}`] = all;
    }
  }
  return out;
}, undefined, NATIVE);

describe("a search by the word lists", () => {
  it("is refused where a policy hides a field of the index, whatever is asked", async () => {
    for (const store of [new InMemoryBackend(), new SQLiteBackend(new DatabaseSync(":memory:"))]) {
      await open(store, HELP);
      const { chunks } = define(new PolicyBackend(store, { hide: () => ["content"] }));
      for (const query of ["password", "password reset", `password ${Array.from({ length: 300 }, (_, i) => `w${i}`).join(" ")}`, "-password", "-&"]) {
        for (const match of ["all", "any"] as const) {
          await expect(chunks.all().search(query, { fields: ["title", "content"], index: "words", match })).rejects.toBeInstanceOf(PolicyError);
        }
      }
    }
  });

  it("leaves out a record removed here and not persisted yet, as a list does [MySQL]", async (ctx) => {
    await engines.exclusive("MySQL", async () => {
      const backend = await engines.list.find((engine) => engine.name === "MySQL")!.open();
      if (!backend) return ctx.skip();
      const { chunks, search } = await open(backend, HELP);
      await chunks.remove((await chunks.get("reset"))!);
      expect((await chunks.all().list()).map((chunk) => chunk.uuid).sort()).toEqual(["invoices", "other"]);
      expect(await search("password")).toEqual(["other"]);
      expect((await search("password", { from: chunks.all().includeDeleted() })).sort()).toEqual(["other", "reset"]);
    });
  });
});
