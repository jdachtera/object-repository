/**
 * `nearest()` and `search()` over a transport: one request that the server answers with its hits, by the
 * store's own search or by the portable one run there. The answers are those of a repository on the server,
 * under the same read rules, and no more records cross the wire than there are hits. A client and a server
 * of which one doesn't know the methods search by reads, as before.
 */
import { describe, expect, it, vi } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { seededRandom } from "../testing/random.testutil.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { PolicyBackend, PolicyError, type AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { BackendAdapter, type BackendAdapterOptions } from "./BackendAdapter.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { ScanLimitError } from "../core/errors.js";
import { date, integer, text, vector } from "../properties/factories.js";
import { eq, gte } from "../expressions/index.js";
import { SYSTEM_CONTEXT, type Context } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { Transport } from "../core/Transport.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("rs_");
const MODEL = "rs_chunks";
const DIMENSIONS = 12;
const TEXT: IndexDecl = { name: "words", fields: ["title", "body"], text: true, portable: true };
const VECTORS: IndexDecl[] = [
  { name: "near", fields: ["embedding"], vector: { metric: "cosine", portable: "compact" } },
  { name: "far", fields: ["embedding"], vector: { metric: "euclidean" } }
];
const WORDS = ["cream", "creamery", "soup", "bread", "tomato", "Crème", "handling"];

const random = seededRandom(5);
const someVector = () => Array.from({ length: DIMENSIONS }, () => Math.round((random() - 0.5) * 1000) / 1000);
const QUERY = someVector();
const RECORDS = Array.from({ length: 60 }, (_, n) => ({
  uuid: `c${String(n).padStart(2, "0")}`,
  tenant: n % 3 ? "a" : "b",
  title: `${WORDS[n % 7]} ${WORDS[(n * 5) % 7]}`,
  body: `part ${n} of the ${WORDS[(n * 3) % 7]}`,
  secret: `s${n}`,
  n,
  madeAt: new Date(86_400_000 * n),
  ...(n % 10 === 9 ? {} : { embedding: someVector() })
}));

const define = (backend: Backend, context: Context = SYSTEM_CONTEXT, indexes: IndexDecl[] = [TEXT, ...VECTORS]) => {
  const orm = new RepositoryManager({ backend, context });
  const chunks = orm.define({
    name: MODEL,
    properties: { tenant: text(), title: text(), body: text(), secret: text(), n: integer(), madeAt: date(), embedding: vector({ dimensions: DIMENSIONS }) },
    softDelete: true,
    indexes
  });
  return { orm, chunks };
};
type Chunks = ReturnType<typeof define>["chunks"];

/** A server over `served` (what the clients reach of `store`), and a client that counts what it is sent. */
async function serve(store: Backend, options: { policy?: AccessPolicy; adapter?: Partial<BackendAdapterOptions>; without?: string[]; indexes?: IndexDecl[] } = {}) {
  const system = define(store, SYSTEM_CONTEXT, options.indexes);
  await system.orm.ready();
  for (const record of RECORDS) system.chunks.save(system.chunks.createInstance(record));
  await system.chunks.persist();
  system.chunks.remove((await system.chunks.get("c04"))!); // soft-deleted
  await system.chunks.persist();
  const served = options.policy ? new PolicyBackend(store, options.policy) : store;
  const server = define(served, SYSTEM_CONTEXT, options.indexes);
  await server.orm.ready();
  const adapter = new BackendAdapter({ backend: observe(served), models: server.orm, ...options.adapter });
  const inner = new InProcessTransport(adapter);
  const wire: Array<{ method: string; rows: number }> = [];
  const transport: Transport = {
    request: async (request, ctx) => {
      const response = await inner.request(request, ctx);
      if (request.method === "handshake" && options.without) {
        const reply = response.result as { methods: string[] };
        reply.methods = reply.methods.filter((name) => !options.without!.includes(name));
      } else if (request.method !== "handshake") wire.push({ method: request.method, rows: Array.isArray(response.result) ? response.result.length : -1 });
      return response;
    }
  };
  const client = async (context: Context = SYSTEM_CONTEXT, indexes = options.indexes) => {
    const remote = new RemoteBackend(transport, store.capabilities);
    const { orm, chunks } = define(remote, context, indexes);
    await remote.handshake(orm.fingerprint(), context);
    wire.length = 0;
    return { remote, chunks };
  };
  return { system, server, client, wire, adapter, on: (context: Context) => define(served, context, options.indexes).chunks };
}

const plain = (hits: Array<{ record: object; score: number }>) => hits.map(({ record, score }) => ({ ...record, deletedAt: "deletedAt" in record && !!record.deletedAt, score }));

/** Mongo returns equal scores in any order. */
const byUuid = <T extends object>(hits: T[]) => hits.sort((a, b) => ((a as { uuid: string }).uuid < (b as { uuid: string }).uuid ? -1 : 1));

/** Each search, as an application would write it. */
const SEARCHES: Array<[string, (chunks: Chunks) => Promise<unknown>]> = [
  ["nearest by cosine", async (chunks) => plain(await chunks.all().nearest("embedding", QUERY, { limit: 5 }))],
  ["nearest by euclidean", async (chunks) => plain(await chunks.all().nearest("embedding", QUERY, { limit: 5, metric: "euclidean" }))],
  ["nearest exactly, filtered", async (chunks) => plain(await chunks.all().filter(gte("n", 20)).nearest("embedding", QUERY, { limit: 5, metric: "dot", exact: true }))],
  ["nearest among the deleted, too", async (chunks) => plain(await chunks.all().includeDeleted().nearest("embedding", RECORDS[4]!.embedding!, { limit: 1 }))],
  ["search", async (chunks) => byUuid(plain(await chunks.all().search("cream", { fields: ["title", "body"], index: "words" })))],
  ["search, filtered", async (chunks) => byUuid(plain(await chunks.all().filter(eq("tenant", "b")).search("cream soup", { fields: ["title", "body"], index: "words" })))]
];

onEveryEngine(engines, "a remote search answers what one on the server does, in one request where it can", async (store) => {
  const { system, client, wire } = await serve(store);
  const { chunks, remote } = await client();
  const out: Record<string, unknown> = {};
  for (const [name, run] of SEARCHES) {
    wire.length = 0;
    const answer = await run(chunks);
    expect([name, answer]).toEqual([name, await run(system.chunks)]);
    if (name.startsWith("nearest")) {
      expect(wire).toEqual([{ method: "vectorSearch", rows: (answer as unknown[]).length }]);
      out[name] = answer; // the text search's hits and scores are the engine's own
    } else expect(wire[0]?.method ?? "query").toBe(remote.textSearch ? "textSearch" : "query");
  }
  return out;
});

describe("a remote search", () => {
  const anns: Context = { identity: { id: "ann" }, scope: { tenant: "a" } };
  const policy: AccessPolicy = { read: (_model, ctx) => (ctx.scope ? eq("tenant", String(ctx.scope.tenant)) : null), hide: (_model, ctx) => (ctx.scope ? ["secret"] : null) };
  const sqlite = () => new SQLiteBackend(new DatabaseSync(":memory:"));

  it("is run under the caller's read rule, and keeps hidden fields", async () => {
    for (const store of [new InMemoryBackend(), sqlite()]) {
      const { client, on, wire } = await serve(store, { policy });
      const { chunks } = await client(anns);
      for (const [name, run] of SEARCHES) {
        const answer = (await run(chunks)) as Array<{ tenant: string; secret?: string }>;
        expect([name, answer]).toEqual([name, await run(on(anns))]);
        expect([...new Set(answer.map((row) => row.tenant))].filter((tenant) => tenant !== "a")).toEqual([]);
        expect(answer.filter((row) => row.secret !== undefined)).toEqual([]);
      }
      expect(wire.filter(({ method }) => method === "vectorSearch")).toHaveLength(4);
    }
  });

  it("through a hidden field is refused as a policy refuses it", async () => {
    for (const store of [new InMemoryBackend(), sqlite()]) {
      const { client } = await serve(store, { policy: { hide: () => ["embedding", "body"] } });
      const { chunks } = await client(anns);
      await expect(chunks.all().nearest("embedding", QUERY)).rejects.toBeInstanceOf(PolicyError);
      await expect(chunks.all().search("cream", { fields: ["title", "body"], index: "words" })).rejects.toBeInstanceOf(PolicyError);
      // An index the client declares differently, or not at all, opens nothing.
      const { chunks: other } = await client(anns, []);
      await expect(other.all().nearest("embedding", QUERY, { exact: true })).rejects.toBeInstanceOf(PolicyError);
    }
  });

  it("goes by reads where the client or the server doesn't know the methods, to the same answers", async () => {
    for (const store of [new InMemoryBackend(), sqlite()]) {
      const { client, system, wire } = await serve(store, { without: ["textSearch", "vectorSearch"] });
      const { chunks, remote } = await client();
      expect([remote.textSearch, remote.vectorSearch]).toEqual([undefined, undefined]);
      for (const [name, run] of SEARCHES.slice(0, 4)) expect([name, await run(chunks)]).toEqual([name, await run(system.chunks)]);
      expect((await chunks.all().search("creamery", { fields: ["title", "body"], index: "words" })).length).toBeGreaterThan(0);
      expect(new Set(wire.map(({ method }) => method))).toEqual(new Set(["query"]));
    }
  });

  it("is offered as the store can: a vector search always, a text search where the store has one", async () => {
    const methods = async (store: Backend) => ((await (await serve(store)).adapter.handle({ method: "handshake", params: { fingerprint: "" } } as never, SYSTEM_CONTEXT)).result as { methods: string[] }).methods;
    expect(await methods(new InMemoryBackend())).toEqual(["patchMany", "upsert", "vectorSearch"]);
    expect(await methods(sqlite())).toEqual(["patchMany", "upsert", "vectorSearch", "textSearch"]);
  });

  it("stops at the server's scan limit, as a ScanLimitError", async () => {
    const { client } = await serve(new InMemoryBackend(), { adapter: { maxScan: 20 } });
    const { chunks } = await client();
    const refused = await chunks.all().nearest("embedding", QUERY, { exact: true }).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(ScanLimitError);
    expect(refused).toMatchObject({ code: "SCAN_LIMIT", model: MODEL, maxScan: 20, message: expect.stringContaining("would read more than 20 records") });
    expect(await chunks.all().filter(gte("n", 45)).nearest("embedding", QUERY, { exact: true, limit: 3 })).toHaveLength(3);
  });

  it("returns no more than maxRows rows, and says so", async () => {
    for (const store of [new InMemoryBackend(), sqlite()]) {
      const { client } = await serve(store, { adapter: { maxRows: 4 } });
      const { chunks } = await client();
      expect(await chunks.all().nearest("embedding", QUERY, { limit: 4 })).toHaveLength(4);
      await expect(chunks.all().nearest("embedding", QUERY, { limit: 5 })).rejects.toThrow(/TOO_MANY_ROWS/);
      expect(await chunks.all().filter(gte("n", 57)).nearest("embedding", QUERY, { limit: 5 })).toHaveLength(2);
    }
    const { client } = await serve(sqlite(), { adapter: { maxRows: 4 } });
    const { chunks } = await client();
    expect(await chunks.all().search("cream", { fields: ["title", "body"], index: "words", limit: 4 })).toHaveLength(4);
    await expect(chunks.all().search("cream", { fields: ["title", "body"], index: "words" })).rejects.toThrow(/TOO_MANY_ROWS/);
  });

  it("carries what the backend interfaces have, and nothing else reaches the store", async () => {
    const store = sqlite();
    const { client } = await serve(store);
    const { remote } = await client();
    const native = vi.spyOn(store, "textSearch");
    const plan = { model: MODEL, where: { type: "all" }, order: [{ property: "n", descending: true }], paging: { start: 1, end: 3 }, project: ["n"] } as never;
    await remote.textSearch!(plan, "words", "cream", SYSTEM_CONTEXT, { match: "any" });
    expect(native).toHaveBeenLastCalledWith({ model: MODEL, where: { type: "all" }, order: [], paging: { start: 1, end: 3 } }, "words", "cream", SYSTEM_CONTEXT, { match: "any" });
    expect(await remote.textSearch!(plan, "words", "cream", SYSTEM_CONTEXT, { match: "some" as never })).toBeNull();
    expect(await remote.textSearch!(plan, "no such index", "cream", SYSTEM_CONTEXT)).toBeNull();
    const vectors = Object.assign(store as Backend, { vectorSearch: vi.fn(async () => []) });
    await remote.vectorSearch!(plan, { field: "embedding", vector: QUERY, metric: "dot", limit: 7, candidates: 50, exact: false }, SYSTEM_CONTEXT);
    expect(vectors.vectorSearch).toHaveBeenCalledWith(
      { model: MODEL, where: { type: "all" }, order: [], paging: { start: 0 } },
      { field: "embedding", vector: QUERY, metric: "dot", limit: 7, candidates: 50, exact: false },
      SYSTEM_CONTEXT
    );
  });

  it("is checked in every field, before anything is read", async () => {
    const store = sqlite();
    const { adapter } = await serve(store, { adapter: { expose: [MODEL] } });
    const [query, native] = [vi.spyOn(store, "query"), vi.spyOn(store, "textSearch")];
    const plan = { model: MODEL, where: { type: "all" }, order: [], paging: { start: 0 } };
    const search = { field: "embedding", vector: QUERY, metric: "cosine", limit: 3, exact: false };
    const semijoin = { type: "related", model: "other", local: "n", remote: "n", where: { type: "all" } };
    const bad: Array<[string, string, Record<string, unknown>]> = [
      ...["_object_repository_migration_log", "other", undefined].flatMap((model): Array<[string, string, Record<string, unknown>]> => [
        ["vectorSearch", "FORBIDDEN_MODEL", { plan: { ...plan, model }, search }],
        ["textSearch", "FORBIDDEN_MODEL", { plan: { ...plan, model }, index: "words", query: "x" }]
      ]),
      ...[undefined, { type: "nonsense" }, semijoin].flatMap((where): Array<[string, string, Record<string, unknown>]> => [
        ["vectorSearch", "INVALID_REQUEST", { plan: { ...plan, where }, search }],
        ["textSearch", "INVALID_REQUEST", { plan: { ...plan, where }, index: "words", query: "x" }]
      ]),
      ...[
        { field: "title" }, { field: "secret" }, { field: "__vec_embedding" }, { field: "constructor" }, { field: "nope" }, { field: 5 }, { field: ["embedding"] },
        { vector: QUERY.slice(1) }, { vector: [...QUERY, 1] }, { vector: "[1]" }, { vector: undefined }, { vector: QUERY.map(() => null) }, { vector: QUERY.map(() => 1e39) },
        { vector: QUERY.map(() => 0) }, { vector: QUERY.map(String) }, { vector: { length: DIMENSIONS } },
        { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: "3" }, { limit: undefined }, { limit: null },
        { candidates: 0 }, { candidates: "all" }, { candidates: null }, { metric: 1 }, { metric: undefined }, { exact: "yes" }
      ].map((change): [string, string, Record<string, unknown>] => ["vectorSearch", "INVALID_REQUEST", { plan, search: { ...search, ...change } }]),
      ...[undefined, null, 1, []].map((value): [string, string, Record<string, unknown>] => ["vectorSearch", "INVALID_REQUEST", { plan, search: value }]),
      ...[{ index: 1 }, { query: undefined }, { query: ["x"] }, { match: 1 }, { plan: { ...plan, paging: { start: -1 } } }, { plan: { ...plan, paging: undefined } }].map(
        (change): [string, string, Record<string, unknown>] => ["textSearch", "INVALID_REQUEST", { plan, index: "words", query: "x", ...change }]
      )
    ];
    for (const [method, code, params] of bad) expect([params, await adapter.handle({ method, params } as never, SYSTEM_CONTEXT)]).toEqual([params, { ok: false, error: { code, message: expect.any(String) } }]);
    expect(query).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
    // A metric from a later release: the client is told to do it by itself.
    expect(await adapter.handle({ method: "vectorSearch", params: { plan, search: { ...search, metric: "hamming" } } } as never, SYSTEM_CONTEXT)).toEqual({ ok: true, result: null });
  });
});
