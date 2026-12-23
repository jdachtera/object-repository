/**
 * Reads of a synced replica run in its local store: the tombstones are left out by the store's own query, and
 * the store's text and vector search answer through the sync layer. The answers are those of the store itself
 * holding only the live records.
 */
import { describe, expect, it } from "vitest";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { isTextSearching, isVectorSearching, type Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import { and, contains, eq, gt, gte, not, startsWith } from "../expressions/index.js";
import { array, integer, text, vector } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { SyncBackend } from "./SyncBackend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("sq_");
const PROPERTIES = { title: text(), body: text(), year: integer(), tags: array<string>(), near: vector({ dimensions: 3 }) };
const NATIVE = [
  { name: "words", fields: ["title", "body"], text: true },
  { name: "near", fields: ["near"], vector: { metric: "cosine" as const } }
];
const PORTABLE = [
  { name: "words", fields: ["title", "body"], text: true, portable: true },
  { name: "near", fields: ["near"], vector: { metric: "cosine" as const, portable: "compact" as const } }
];
const all = (model: string) => ({ model, where: { type: "all" as const }, order: [], paging: { start: 0 } });

/** Twelve records written through the sync layer over `local`, four of them removed since: two here, two on another device. */
async function replica(local: Backend, indexes: typeof NATIVE | typeof PORTABLE = NATIVE, fieldLevel = false) {
  const remote = new InMemorySyncTarget();
  const make = (store: Backend, nodeId: string) => {
    const backend = new SyncBackend({ local: store, remote, nodeId, fieldLevel });
    const orm = new RepositoryManager({ backend });
    return { backend, orm, docs: orm.define({ name: "sq_docs", properties: PROPERTIES, indexes }) };
  };
  const here = make(local, "A");
  const other = make(new InMemoryBackend(), "B");
  await here.orm.ready();
  for (let i = 0; i < 12; i++) {
    here.docs.save(here.docs.createInstance({ uuid: `d${String(i).padStart(2, "0")}`, title: i % 2 ? "cream soup" : "bread", body: `with cream ${i}`, year: 2010 + i, tags: [i % 3 ? "a" : "b"], near: [Math.cos(i / 5), Math.sin(i / 5), 0.1] }));
  }
  await here.docs.persist();
  await here.backend.reconcile(ctx);
  await other.backend.reconcile(ctx);
  for (const [device, uuids] of [[here, ["d01", "d04"]], [other, ["d00", "d07"]]] as const) {
    for (const uuid of uuids) device.docs.remove((await device.docs.get(uuid))!);
    await device.docs.persist();
    await device.backend.reconcile(ctx);
  }
  await here.backend.reconcile(ctx);
  return here;
}
const ids = (hits: Array<{ record: { uuid: string } }>) => hits.map((hit) => hit.record.uuid);

for (const [title, indexes] of [["the store's own", NATIVE], ["portable", PORTABLE]] as const) {
  for (const fieldLevel of [false, true]) {
    onEveryEngine(engines, `reads and searches leave out what was removed, with ${title} indexes${fieldLevel ? ", field-level" : ""}`, async (local) => {
      const { docs, backend } = await replica(local, indexes, fieldLevel);
      const fields = ["title", "body"];
      return {
        list: (await docs.all().filter(gt("year", 2011)).sort("year", true).page({ limit: 4 })).items.map((doc) => doc.uuid),
        filtered: (await docs.all().filter(and(contains("tags", "a"), not(eq("title", "bread")))).sort("uuid").list()).map((doc) => doc.uuid),
        prefixed: (await docs.all().filter(startsWith("title", "cream")).sort("uuid").list()).map((doc) => doc.uuid),
        uuids: (await backend.queryUuids(all("sq_docs"), ctx)).sort(),
        count: await docs.all().filter(gte("year", 2010)).count(),
        grouped: (await docs.all().groupBy("title", (a) => ({ n: a.count(), last: a.max("year") }))).sort((x, y) => x.key.localeCompare(y.key)),
        ranked: (await docs.all().sort("year").windowed({ partitionBy: "title" }, (w) => ({ n: w.rowNumber() }))).map(({ uuid, n }) => [uuid, n]).sort(),
        soup: ids(await docs.all().search("soup", { fields, index: "words" })).sort(),
        cream: ids(await docs.all().filter(gte("year", 2015)).search("cream -bread", { fields, index: "words" })).sort(),
        nearest: ids(await docs.all().nearest("near", [1, 0, 0.1], { limit: 4 })),
        exact: ids(await docs.all().filter(gte("year", 2013)).nearest("near", [1, 0, 0.1], { limit: 3, exact: true }))
      };
    });
  }
}

describe("a replica's store answers itself", () => {
  /** A SQLite database that counts the rows its statements return. */
  function counting() {
    const read = { rows: 0, statements: 0 };
    const db = new Proxy(new DatabaseSync(":memory:"), {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        if (key !== "prepare") return value.bind(target);
        return (sql: string) =>
          new Proxy(target.prepare(sql), {
            get(statement, name) {
              const method = Reflect.get(statement, name) as unknown;
              if (typeof method !== "function") return method;
              if (name !== "all") return method.bind(statement);
              return (...args: never[]) => {
                const rows = (method as (...args: never[]) => unknown[]).apply(statement, args);
                read.rows += rows.length;
                read.statements += 1;
                return rows;
              };
            }
          });
      }
    });
    return { read, store: new SQLiteBackend(db) };
  }

  it("reading only the rows a page or a search returns [SQLite]", async () => {
    const { read, store } = counting();
    const { docs } = await replica(store, PORTABLE);
    for (let i = 0; i < 1_500; i++) docs.save(docs.createInstance({ uuid: `m${i}`, title: "more", body: "of them", year: 1, tags: [], near: [i / 1_500, 1, -1] }));
    await docs.persist();
    const reading = async (fn: () => Promise<unknown>) => {
      read.rows = 0;
      await fn();
      return read.rows;
    };
    expect(await reading(() => docs.all().sort("year", true).page({ limit: 5 }))).toBeLessThan(10);
    expect(await reading(() => docs.all().filter(gt("year", 2018)).list())).toBeLessThan(10);
    expect(await reading(() => docs.all().aggregate((a) => ({ n: a.count(), last: a.max("year") })))).toBe(1);
    expect(await reading(() => docs.all().search("soup", { fields: ["title", "body"], index: "words" }))).toBeLessThan(15);
    // Every record's compact copy once, and the candidates.
    expect(await reading(() => docs.all().nearest("near", [1, 0, 0]))).toBeLessThan(1_900);
    // Every vector once, in pages, not again for each page.
    expect(await reading(() => docs.all().nearest("near", [1, 0, 0], { exact: true }))).toBeLessThan(1_600);
  });

  it("with FTS5, and only where no rule of a policy would show in its scores [SQLite]", async () => {
    const store = new SQLiteBackend(new DatabaseSync(":memory:"));
    const { backend } = await replica(store);
    expect(isTextSearching(backend) && backend.textScoresSpanTable).toBe(true);
    const hits = await backend.textSearch!(all("sq_docs"), "words", "soup", ctx);
    expect(hits!.map((hit) => hit.row.uuid).sort()).toEqual(["d03", "d05", "d09", "d11"]);
    expect(await backend.textSearch!(all("sq_docs"), "words", "soup", ctx, { match: "a-later-one" as never })).toBeNull();
    const secured = new PolicyBackend(backend, { read: () => gte("year", 2015) });
    expect(await secured.textSearch!(all("sq_docs"), "words", "soup", ctx)).toBeNull();
    expect(isTextSearching(new SyncBackend({ local: new InMemoryBackend(), remote: new InMemorySyncTarget() }))).toBe(false);
  });

  it("with pgvector and its text search [Postgres]", async (test) => {
    const engine = engines.list.find(({ name }) => name === "Postgres")!;
    await engines.exclusive(engine.name, async () => {
      const store = await engine.open();
      if (!store) return test.skip();
      const raw = (store as unknown as { raw(query: unknown, ctx: unknown): Promise<unknown[]> }).raw.bind(store);
      if (!(await raw({ sql: "SELECT 1 FROM pg_available_extensions WHERE name = 'vector'", params: [] }, ctx)).length) return test.skip("the server has no pgvector");
      const { backend } = await replica(store);
      expect(isVectorSearching(backend)).toBe(true);
      const search = { field: "near", vector: [1, 0, 0.1], metric: "cosine" as const, limit: 3 };
      for (const exact of [false, true]) {
        const hits = await backend.vectorSearch!(all("sq_docs"), { ...search, exact }, ctx);
        expect(hits!.map((hit) => hit.row.uuid)).toEqual(["d02", "d03", "d05"]);
      }
      const hits = await backend.textSearch!(all("sq_docs"), "words", "soup", ctx);
      expect(hits!.map((hit) => hit.row.uuid).sort()).toEqual(["d03", "d05", "d09", "d11"]);
    });
  });
});
