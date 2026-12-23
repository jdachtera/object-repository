/**
 * `nearest()`: the records closest to a vector. An exact search returns the reference's records in the
 * reference's order on every engine, whichever path answers it (pgvector, compact copies, a scan).
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { seededRandom } from "../testing/random.testutil.js";
import { RepositoryManager, type IndexDecl } from "./RepositoryManager.js";
import { compactName } from "./derived.js";
import { integer, text, vector } from "../properties/factories.js";
import { unset } from "./patch.js";
import { eq, gte } from "../expressions/index.js";
import { PolicyBackend, PolicyError } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { ScanLimitError } from "../core/errors.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { VectorMetric } from "../core/vector.js";

const engines = useEngines("nv_");
const DIMENSIONS = 24;
const METRICS: VectorMetric[] = ["cosine", "dot", "euclidean"];

function vectors(count: number, seed = 7): number[][] {
  const random = seededRandom(seed);
  return Array.from({ length: count }, () => Array.from({ length: DIMENSIONS }, () => Math.round((random() - 0.5) * 1000) / 1000));
}

async function setup(backend: Backend, indexes: IndexDecl[] = [], count = 60, onProvisionError?: (model: string, error: unknown) => void) {
  const orm = new RepositoryManager({ backend, ...(onProvisionError ? { onProvisionError } : {}) });
  const chunks = orm.define({
    name: "nv_chunks",
    properties: { tenant: text(), n: integer(), embedding: vector({ dimensions: DIMENSIONS }) },
    softDelete: true,
    indexes
  });
  await orm.ready();
  for (const [n, embedding] of vectors(count).entries()) {
    chunks.save(chunks.createInstance({ uuid: `c${String(n).padStart(4, "0")}`, tenant: n % 3 ? "a" : "b", n, embedding }));
  }
  chunks.save(chunks.createInstance({ uuid: "none", tenant: "a", n: -1 }));
  chunks.save(chunks.createInstance({ uuid: "zero", tenant: "a", n: -2, embedding: new Array(DIMENSIONS).fill(0) }));
  // Two records with one vector: ties go by uuid.
  for (const uuid of ["tie-b", "tie-a"]) chunks.save(chunks.createInstance({ uuid, tenant: "b", n: 1000, embedding: vectors(1, 99)[0]! }));
  await chunks.persist();
  return { orm, chunks };
}

const plain = (hits: Array<{ record: { uuid: string }; score: number }>) => hits.map(({ record, score }) => [record.uuid, score]);
const portable = (metric: VectorMetric): IndexDecl => ({ name: `by_${metric}`, fields: ["embedding"], vector: { metric, portable: "compact" } });

onEveryEngine(engines, "an exact search gives the same records, scores and order", async (backend) => {
  const { chunks } = await setup(backend);
  const query = vectors(1, 99)[0]!;
  const out: Record<string, unknown> = {};
  for (const metric of METRICS) {
    out[metric] = plain(await chunks.all().nearest("embedding", query, { metric, limit: 12 }));
    out[`${metric} filtered`] = plain(await chunks.all().filter(eq("tenant", "b")).filter(gte("n", 30)).nearest("embedding", query, { metric, limit: 100 }));
  }
  await chunks.remove((await chunks.get("tie-a"))!);
  await chunks.persist();
  out.softDeleted = plain(await chunks.all().nearest("embedding", query, { limit: 2 }));
  out.read = (await chunks.get("c0001"))!.embedding!.map((value) => Number(value.toFixed(3)));
  return out;
});

onEveryEngine(engines, "through a portable index, with every match a candidate, too", async (backend) => {
  const { chunks } = await setup(backend, METRICS.map(portable));
  const query = vectors(1, 3)[0]!;
  const out: Record<string, unknown> = {};
  for (const metric of METRICS) out[metric] = plain(await chunks.all().filter(eq("tenant", "a")).nearest("embedding", query, { metric, limit: 5 }));
  return out;
});

describe("nearest()", () => {
  it("finds nearly all of the true nearest through compact copies, scored exactly", async () => {
    const { chunks } = await setup(new InMemoryBackend(), [portable("cosine")], 3000);
    let found = 0;
    for (const query of vectors(20, 5)) {
      const exact = await chunks.all().nearest("embedding", query, { exact: true });
      const fast = await chunks.all().nearest("embedding", query);
      const scores = new Map(exact.map((hit) => [hit.record.uuid, hit.score]));
      for (const hit of fast) if (scores.has(hit.record.uuid)) (found++, expect(hit.score).toBe(scores.get(hit.record.uuid)));
    }
    expect(found / 200).toBeGreaterThan(0.9); // 24 dimensions is far fewer than a model's hundreds
  });

  it("does so for vectors without negative values, of any length, by every metric", async () => {
    const random = seededRandom(21);
    const positive = (scale: number) => Array.from({ length: DIMENSIONS }, () => scale * random());
    const { chunks } = await setup(new InMemoryBackend(), METRICS.map(portable), 0);
    for (let n = 0; n < 3000; n++) chunks.save(chunks.createInstance({ uuid: `p${n}`, n, embedding: positive(1 + 3 * random()) }));
    await chunks.persist();
    for (const metric of METRICS) {
      let found = 0;
      for (let q = 0; q < 20; q++) {
        const query = positive(2);
        const exact = new Set((await chunks.all().nearest("embedding", query, { metric, exact: true })).map((hit) => hit.record.uuid));
        for (const hit of await chunks.all().nearest("embedding", query, { metric })) if (exact.has(hit.record.uuid)) found++;
      }
      expect([metric, found / 200]).toEqual([metric, expect.toSatisfy((recall: number) => recall > 0.9)]);
    }
  });

  it("isn't crowded out by all-zero and constant vectors, by any metric", async () => {
    const { chunks } = await setup(new InMemoryBackend(), METRICS.map(portable), 0);
    const query = vectors(1, 13)[0]!.map((value) => value - 0.2); // its sum is below zero, where a copy of no bits scores high
    for (const [n, embedding] of vectors(15, 17).entries()) chunks.save(chunks.createInstance({ uuid: `r${n}`, n, embedding }));
    for (let n = 0; n < 300; n++) {
      chunks.save(chunks.createInstance({ uuid: `a-zero${n}`, n, embedding: new Array(DIMENSIONS).fill(0) }));
      chunks.save(chunks.createInstance({ uuid: `b-constant${n}`, n, embedding: new Array(DIMENSIONS).fill(0.01 * (n + 1)) }));
    }
    await chunks.persist();
    for (const metric of METRICS) {
      const through = await chunks.all().nearest("embedding", query, { metric });
      expect([metric, plain(through)]).toEqual([metric, plain(await chunks.all().nearest("embedding", query, { metric, exact: true }))]);
    }
  });

  it("still finds a record whose compact copy is missing", async () => {
    const backend = new InMemoryBackend();
    const { chunks } = await setup(backend, [portable("cosine")]);
    const query = vectors(60)[41]!;
    const field = compactName("embedding");
    const [row] = await stored(backend, "c0041");
    delete row![field];
    backend.save("nv_chunks", row!, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    expect((await chunks.all().nearest("embedding", query, { limit: 1, candidates: 1 }))[0]!.record.uuid).toBe("c0041");
  });

  it("refuses to read more than maxScan, saying what to do", async () => {
    for (const indexes of [[], [portable("cosine")]]) {
      const { chunks } = await setup(new InMemoryBackend(), indexes);
      const query = vectors(1)[0]!;
      const failure = await chunks.all().nearest("embedding", query, { maxScan: 20 }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ScanLimitError);
      expect((failure as ScanLimitError).code).toBe("SCAN_LIMIT");
      expect(await chunks.all().filter(gte("n", 50)).nearest("embedding", query, { maxScan: 20 })).toHaveLength(10);
    }
  });

  it("refuses what it can't answer", async () => {
    const { chunks } = await setup(new InMemoryBackend(), [portable("cosine")]);
    const query = vectors(1)[0]!;
    await expect(chunks.all().nearest("embedding", [1, 2])).rejects.toThrow(/24 dimensions/);
    await expect(chunks.all().nearest("n" as never, query)).rejects.toThrow(/not a vector/);
    await expect(chunks.all().nearest("embedding", new Array(DIMENSIONS).fill(0))).rejects.toThrow(/no direction/);
    await expect(chunks.all().nearest("embedding", query, { limit: 0 })).rejects.toThrow(/limit/);
    await expect(chunks.all().nearest("embedding", query, { index: "nope" })).rejects.toThrow(/no vector index/);
    await expect(chunks.all().nearest("embedding", query, { index: "by_cosine", metric: "dot" })).rejects.toThrow(/compares by cosine/);
    await expect(chunks.all().slice(0, 5).nearest("embedding", query)).rejects.toThrow(/page/);
  });

  it("refuses a wrong vector on save, and a wrong index on define", async () => {
    const { orm, chunks } = await setup(new InMemoryBackend());
    expect(() => chunks.createInstance({ embedding: [1] })).toThrow(/24 dimensions/);
    const define = (indexes: IndexDecl[]) => () => orm.define({ name: "nv_bad", properties: { a: text(), v: vector({ dimensions: 3 }) }, indexes });
    expect(define([{ fields: ["a"], vector: {} }])).toThrow(/one vector\(\) field/);
    expect(define([{ fields: ["v"], vector: {}, unique: true }])).toThrow(/unique/);
    expect(define([{ fields: ["a"], portable: true }])).toThrow(/text index/);
    expect(() => vector({ dimensions: 0 })).toThrow();
    expect(() => orm.define({ name: "nv_reserved", properties: { __vec_x: text() } })).toThrow(/reserved/);
  });

  it("keeps the compact copy off instances, and in step with every kind of write", async () => {
    const backend = new InMemoryBackend();
    const { chunks } = await setup(backend, [portable("cosine")]);
    const [a, b, c] = vectors(3, 11) as [number[], number[], number[]];
    const first = async (query: number[]) => (await chunks.all().nearest("embedding", query, { limit: 1, candidates: 1 }))[0]?.record.uuid;
    const record = (await chunks.get("c0005"))!;
    expect(Object.keys(record).filter((key) => key.startsWith("__"))).toEqual([]);
    record.embedding = a;
    chunks.save(record);
    await chunks.persist();
    expect(await first(a)).toBe("c0005");
    await chunks.patch("c0005", { embedding: b });
    expect(await first(b)).toBe("c0005");
    await chunks.patchWhere(eq("n", 5), { embedding: c });
    expect(await first(c)).toBe("c0005");
    const before = await stored(backend, "c0005");
    await chunks.patch("c0005", { embedding: unset() });
    expect(before[0]).toHaveProperty("__vec_embedding");
    expect((await stored(backend, "c0005"))[0]).not.toHaveProperty("__vec_embedding");
    for (const embedding of [a, b]) {
      const { uuid } = await chunks.upsert(eq("tenant", "upserted"), { set: { embedding } }); // inserts, then updates
      expect(await first(embedding)).toBe(uuid);
    }
  });
});

function stored(backend: Backend, uuid: string): Promise<JsonObject[]> {
  return backend.query({ model: "nv_chunks", where: eq("uuid", uuid).serialize(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
}

describe("under an access policy", () => {
  for (const name of ["reference", "SQLite", "Postgres"]) {
    it(`fills the result from the readable records only [${name}]`, async (ctx) => {
      await engines.exclusive(name, async () => {
        const inner = name === "reference" ? engines.reference() : await engines.list.find((engine) => engine.name === name)!.open();
        if (!inner) return ctx.skip();
        await setup(inner, [portable("cosine")], 300);
        const { chunks } = await (async () => {
          const orm = new RepositoryManager({ backend: new PolicyBackend(inner, { read: () => eq("tenant", "b") }) });
          const chunks = orm.define({ name: "nv_chunks", properties: { tenant: text(), n: integer(), embedding: vector({ dimensions: DIMENSIONS }) }, softDelete: true, indexes: [portable("cosine")] });
          await orm.ready();
          return { chunks };
        })();
        const hits = await chunks.all().nearest("embedding", vectors(1, 4)[0]!, { limit: 50 });
        expect(hits).toHaveLength(50);
        expect(hits.every((hit) => hit.record.tenant === "b")).toBe(true);
        (inner as Partial<{ close(): void }>).close?.();
      });
    });
  }

  it("refuses a search through a hidden vector", async () => {
    const orm = new RepositoryManager({ backend: new PolicyBackend(new InMemoryBackend(), { hide: () => ["embedding"] }) });
    const chunks = orm.define({ name: "nv_chunks", properties: { n: integer(), embedding: vector({ dimensions: 2 }) }, indexes: [portable("cosine")] });
    await orm.ready();
    await expect(chunks.all().nearest("embedding", [1, 2])).rejects.toBeInstanceOf(PolicyError);
  });
});

describe("pgvector", () => {
  const live = (title: string, run: (backend: Backend, sql: (text: string) => Promise<Array<Record<string, unknown>>>) => Promise<void>) =>
    it(title, async (ctx) => {
      await engines.exclusive("Postgres", async () => {
        const backend = await engines.list.find((engine) => engine.name === "Postgres")!.open();
        if (!backend) return ctx.skip();
        const sql = (text: string) => (backend as unknown as { raw(query: unknown, ctx: unknown): Promise<unknown> }).raw({ sql: text, params: [] }, SYSTEM_CONTEXT) as Promise<Array<Record<string, unknown>>>;
        const available = await sql("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'");
        if (available.length === 0) return ctx.skip("the server has no pgvector");
        await run(backend, sql);
      });
    }, 120_000);

  live("builds one HNSW index per metric and searches through it", async (backend, sql) => {
    const { chunks } = await setup(backend, METRICS.map((metric) => ({ name: `by_${metric}`, fields: ["embedding"], vector: { metric } })), 2000);
    const defs = (await sql("SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'nv_chunks' AND indexdef LIKE '%hnsw%'")).map((row) => String(row.indexdef));
    expect(defs).toHaveLength(3);
    let found = 0;
    for (const query of vectors(10, 5)) {
      for (const metric of METRICS) {
        const exact = new Map((await chunks.all().nearest("embedding", query, { metric, exact: true })).map((hit) => [hit.record.uuid, hit.score]));
        for (const hit of await chunks.all().nearest("embedding", query, { metric })) if (exact.has(hit.record.uuid)) (found++, expect(hit.score).toBe(exact.get(hit.record.uuid)));
      }
    }
    expect(found / 300).toBeGreaterThan(0.95);
    // A filter HNSW would starve: few match, and every one of them is found.
    expect(await chunks.all().filter(gte("n", 1995)).nearest("embedding", vectors(1)[0]!, { limit: 5 })).toHaveLength(5);
  });

  live("reports an index whose definition differs from the one in place", async (backend) => {
    const reported: unknown[] = [];
    await setup(backend, [{ name: "v", fields: ["embedding"], vector: { metric: "cosine" } }], 5, (_model, error) => reported.push(error));
    expect(reported).toEqual([]);
    await setup(backend, [{ name: "v", fields: ["embedding"], vector: { metric: "dot" } }], 5, (_model, error) => reported.push(error));
    expect(String(reported[0])).toMatch(/another metric/);
  });

  it("is reported missing, unless the index is portable", async () => {
    for (const [portableIndex, count] of [[false, 1], [true, 0]] as const) {
      const backend = (await engines.list.find((engine) => engine.name === "Postgres (pg-mem)")!.open())!;
      const reported: unknown[] = [];
      const index: IndexDecl = { name: "v", fields: ["embedding"], vector: portableIndex ? { portable: "compact" } : {} };
      const { chunks } = await setup(backend, [index], 5, (_model, error) => reported.push(error));
      expect(reported).toHaveLength(count);
      expect(await chunks.all().nearest("embedding", vectors(1)[0]!, { limit: 3 })).toHaveLength(3);
    }
  });
});
