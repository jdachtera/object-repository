/**
 * What a search reads under a filter the store can't run itself, on every store that pages: each record once
 * and not once per page, a page at a time, and of a record only the fields the search and the filter need.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { seededRandom } from "../testing/random.testutil.js";
import { RepositoryManager, type IndexDecl } from "./RepositoryManager.js";
import { integer, text, vector } from "../properties/factories.js";
import { and, eq, gte, neq, notInList, textSearch } from "../expressions/index.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { ScanEvent } from "../backends/sql/SqlBackend.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("nr_");
const MODEL = "nr_docs";
const DIMENSIONS = 8;
const COMPACT: IndexDecl = { name: "near", fields: ["embedding"], vector: { portable: "compact" } };
const COUNT = 3000;

const random = seededRandom(31);
const vectorOf = () => Array.from({ length: DIMENSIONS }, () => random() - 0.5);
const DOCS = Array.from({ length: COUNT }, (_, n) => ({
  uuid: `d${String(n).padStart(5, "0")}`,
  n,
  title: n % 3 ? "Refund policy" : "Delivery",
  embedding: vectorOf()
}));
const QUERY = vectorOf();
/** Folded matching: no engine has it. */
const refund = () => textSearch(["title"], "refund");

async function open(backend: Backend, indexes: IndexDecl[] = [COMPACT], docs: typeof DOCS = DOCS) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: MODEL, properties: { n: integer(), title: text(), embedding: vector({ dimensions: DIMENSIONS }) }, indexes });
  await orm.ready();
  for (const doc of docs) repo.save(repo.createInstance(doc));
  await repo.persist();
  return repo;
}

/** Count the rows each read statement of a SQL or Mongo backend returns. */
function reads(backend: Backend): { rows: number[]; fields: Set<string> } {
  const seen = { rows: [] as number[], fields: new Set<string>() };
  const note = (rows: JsonObject[]) => {
    seen.rows.push(rows.length);
    for (const name of Object.keys(rows[0] ?? {})) seen.fields.add(name);
    return rows;
  };
  const inner = backend as unknown as { exec?: { run(sql: string, params: unknown[]): Promise<JsonObject[]> }; db?: { collection(name: string): { find(...args: unknown[]): object } } };
  if (inner.exec) {
    const run = inner.exec.run.bind(inner.exec);
    inner.exec.run = async (sql, params) => note(await run(sql, params));
  } else if (inner.db) {
    const collection = inner.db.collection.bind(inner.db);
    inner.db = new Proxy(inner.db, {
      get: (db, key) =>
        key !== "collection"
          ? Reflect.get(db, key)
          : (name: string) =>
              new Proxy(collection(name), {
                get: (target, member) => {
                  if (member !== "find") return Reflect.get(target, member);
                  return (...args: unknown[]) => {
                    const cursor = target.find(...args) as { toArray(): Promise<JsonObject[]> };
                    const toArray = cursor.toArray.bind(cursor);
                    cursor.toArray = async () => note(await toArray());
                    return cursor;
                  };
                }
              })
    });
  }
  return seen;
}

describe("nearest() under a filter the store can't run", () => {
  for (const name of ["SQLite", "Postgres (pg-mem)", "Postgres", "MySQL", "Mongo"]) {
    it(`reads each record once, a page at a time [${name}]`, async (ctx) => {
      await engines.exclusive(name, async () => {
        const backend = await engines.list.find((engine) => engine.name === name)!.open();
        if (!backend) return ctx.skip();
        const reference = await open(engines.reference());
        const docs = await open(backend);
        for (const exact of [true, false]) {
          const seen = reads(backend);
          const hits = await docs.all().filter(refund()).nearest("embedding", QUERY, { exact, limit: 5 });
          const want = await reference.all().filter(refund()).nearest("embedding", QUERY, { exact, limit: 5 });
          expect(hits.map((hit) => [hit.record.uuid, hit.score])).toEqual(want.map((hit) => [hit.record.uuid, hit.score]));
          // The pages, and the candidates of the last step.
          expect(seen.rows.reduce((sum, rows) => sum + rows, 0)).toBeLessThan(COUNT * 1.3);
          if (exact) expect(Math.max(...seen.rows)).toBeLessThanOrEqual(1000);
        }
        (backend as Partial<{ close(): void }>).close?.();
      });
    }, 120_000);
  }

  it("reads the copies, not the vectors, and the filter's own fields [SQLite]", async () => {
    const backend = new SQLiteBackend(new DatabaseSync(":memory:"));
    const docs = await open(backend);
    const seen = reads(backend);
    await docs.all().filter(refund()).nearest("embedding", QUERY, { limit: 5 });
    // The candidates are read whole, once chosen: only after them does the vector appear.
    expect([...seen.fields]).toEqual(["uuid", "title", "__vec_embedding", "_extra", "n", "embedding"]);
  });
});

it("a synced SQLite replica runs its searches in the database", async () => {
  const scans: ScanEvent[] = [];
  const local = new SQLiteBackend(new DatabaseSync(":memory:"), { onScan: (event) => scans.push(event) });
  const docs = await open(new SyncBackend({ local, remote: new InMemorySyncTarget(), nodeId: "a" }), [COMPACT], DOCS.slice(0, 700));
  await docs.remove((await docs.get("d00001"))!);
  await docs.persist();
  const near = async (limit: number) => (await docs.all().filter(gte("n", 0)).nearest("embedding", DOCS[1]!.embedding, { limit })).map((hit) => hit.record.uuid);
  expect(await near(3)).not.toContain("d00001");
  expect(await docs.all().count()).toBe(699);
  expect(scans).toEqual([]);
});

const rowsOf = (backend: Backend, where: object, paging: { start: number; end?: number }, project?: string[]) =>
  backend.query({ model: MODEL, where: where as never, order: [{ property: "uuid", descending: false }], paging, ...(project ? { project } : {}) }, SYSTEM_CONTEXT);

onEveryEngine(engines, "a page in uuid order under such a filter is the reference's", async (backend) => {
  await open(backend, [], DOCS.slice(0, 1500));
  const rare = textSearch(["title"], "refund").serialize();
  const none = textSearch(["title"], "warranty").serialize();
  const few = and(gte("n", 1200), textSearch(["title"], "delivery")).serialize();
  const out = [];
  for (const where of [rare, none, few]) {
    for (const paging of [{ start: 0, end: 7 }, { start: 5, end: 640 }, { start: 990, end: 1100 }, { start: 3, end: 3 }, { start: 0 }]) {
      out.push((await rowsOf(backend, where, paging, ["n"])).map((row) => [row.uuid, row.n]));
    }
  }
  out.push(await rowsOf(backend, rare, { start: 0, end: 2 }));
  return out;
});

onEveryEngine(engines, "a field that isn't declared can be unequal", async (backend) => {
  await open(backend, [], []);
  const values = [true, false, null, undefined, "true", "x", 1, 0, { a: 1 }, { a: "x" }];
  for (const [i, value] of values.entries()) {
    const record = { uuid: `u${String(i).padStart(2, "0")}`, n: i, ...(value === undefined ? {} : { flag: value }) };
    backend.save(MODEL, record as JsonObject, SYSTEM_CONTEXT);
  }
  await backend.persist(SYSTEM_CONTEXT);
  const uuids = async (where: { serialize(): object }) => (await rowsOf(backend, where.serialize(), { start: 0 })).map((row) => row.uuid);
  return [
    await uuids(neq("flag", true)),
    await uuids(neq("flag", "x")),
    await uuids(neq("flag", 1)),
    await uuids(neq("flag.a", 1)),
    await uuids(notInList("flag", [true, "x"])),
    await uuids(notInList("flag", [])),
    await uuids(and(neq("flag", true), eq("n", 5)))
  ];
});
