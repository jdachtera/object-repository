/**
 * A server refuses a query for more than its `maxRows` rows. A read that says how many rows it takes (a
 * page, records by uuid) then comes in smaller parts, from an older server too: `nearest()`, a relation's
 * records and a copy each choose a page size without knowing the server's cap. A read without a bound
 * stays refused, since nobody said they want the whole table.
 */
import { describe, expect, it } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { copyBackend } from "../backends/util/copy.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { integer, relationToMany, relationToOne, text, vector } from "../properties/factories.js";
import { eq, gte } from "../expressions/index.js";
import { seededRandom } from "../testing/random.testutil.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { Transport, WireRequest } from "../core/Transport.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const STORES: Array<[string, () => Backend]> = [["in memory", () => new InMemoryBackend()], ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))]];
const COUNT = 70;

const random = seededRandom(11);
const vectors = Array.from({ length: COUNT }, () => Array.from({ length: 8 }, () => Math.round((random() - 0.5) * 1000) / 1000));

/** `COUNT` records behind a server of `maxRows`; `old`: one that knows no search and says no cap apart from its message. */
async function serve(store: Backend, options: { maxRows: number; indexes?: IndexDecl[]; old?: boolean }) {
  const define = (orm: RepositoryManager) => {
    const chunks = orm.define({ name: "chunk", properties: { n: integer(), embedding: vector({ dimensions: 8 }), doc: relationToOne({ model: "doc" }) }, indexes: options.indexes ?? [] });
    const docs = orm.define({ name: "doc", properties: { title: text(), chunks: relationToMany({ model: "chunk" }) } });
    return { orm, chunks, docs };
  };
  const server = define(new RepositoryManager({ backend: store }));
  await server.orm.ready();
  const all = vectors.map((embedding, n) => server.chunks.createInstance({ uuid: `c${String(n).padStart(3, "0")}`, n, embedding }));
  for (const chunk of all) server.chunks.save(chunk);
  server.docs.save(server.docs.createInstance({ uuid: "d", title: "all of them", chunks: all }));
  await server.docs.persist();
  const inner = new InProcessTransport(new BackendAdapter({ backend: store, models: server.orm, maxRows: options.maxRows }));
  const sent: WireRequest[] = [];
  const transport: Transport = {
    request: async (request, ctx) => {
      sent.push(request);
      const response = await inner.request(request, ctx);
      if (options.old && request.method === "handshake") delete (response.result as { methods?: unknown }).methods;
      if (options.old && response.error) delete response.error.details;
      return response;
    }
  };
  const remote = new RemoteBackend(transport, store.capabilities);
  const client = define(new RepositoryManager({ backend: remote }));
  await remote.handshake(server.orm.fingerprint(), SYSTEM_CONTEXT);
  sent.length = 0;
  return { server, client, remote, sent };
}

describe.each(STORES)("a server whose maxRows is below what a client reads at once [%s]", (_name, makeStore) => {
  const portable: IndexDecl[] = [{ name: "near", fields: ["embedding"], vector: { metric: "cosine", portable: "compact" } }];

  for (const old of [true, false]) {
    it(`answers nearest(), through compact copies and without${old ? ", also where the server is an older one" : ""}`, async () => {
      for (const indexes of [undefined, portable]) {
        for (const maxRows of [10, 7]) {
          const { server, client } = await serve(makeStore(), { maxRows, indexes, old });
          const nearest = async ({ chunks }: typeof client) =>
            (await chunks.all().filter(gte("n", 3)).nearest("embedding", vectors[1]!, { limit: 5 })).map(({ record, score }) => [record.uuid, score]);
          expect(await nearest(client)).toEqual(await nearest(server));
        }
      }
    });
  }

  it("answers a read of many records by uuid, and a page without an order, whole", async () => {
    const { client } = await serve(makeStore(), { maxRows: 10 });
    expect((await client.chunks.getMany(vectors.map((_vector, n) => `c${String(n).padStart(3, "0")}`))).map((row) => row.n)).toEqual(vectors.map((_vector, n) => n));
    expect((await client.docs.get("d"))!.chunks).toHaveLength(COUNT);
    expect((await client.chunks.all().filter(gte("n", 5)).slice(0, 33).list()).map((row) => row.n)).toHaveLength(33);
    expect((await client.chunks.all().sort("uuid").slice(0, 1000).list()).map((row) => row.n)).toEqual(vectors.map((_vector, n) => n));
  });

  it("still refuses a read without a bound, and one in an order that can't be taken up again", async () => {
    const { client } = await serve(makeStore(), { maxRows: 10 });
    await expect(client.chunks.all().list()).rejects.toThrow(/TOO_MANY_ROWS/);
    await expect(client.chunks.all().sort("n").slice(0, 33).list()).rejects.toThrow(/TOO_MANY_ROWS/);
  });

  it("learns the cap from the refusal, and is refused once only", async () => {
    const { client, sent } = await serve(makeStore(), { maxRows: 10 });
    await client.chunks.all().slice(0, 33).list();
    expect(sent.map((request) => (request.params as { plan: { paging: { end: number } } }).plan.paging.end)).toEqual([33, 10, 10, 10, 3]);
    sent.length = 0;
    expect(await client.chunks.all().filter(eq("n", 4)).slice(0, 33).list()).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("copies from it", async () => {
    const { remote } = await serve(makeStore(), { maxRows: 10 });
    const target = new InMemoryBackend();
    expect((await copyBackend(remote, target, { models: ["chunk"] })).total).toBe(COUNT);
  });
});

it("a server that doesn't say its cap is asked for half as much, until it answers", async () => {
  const { client, sent } = await serve(new InMemoryBackend(), { maxRows: 10 });
  const transport = (client.chunks as unknown as { backend: { transport: Transport } }).backend.transport;
  const request = transport.request;
  transport.request = async (op, ctx) => {
    const response = await request(op, ctx);
    return response.error ? { ok: false, error: { code: response.error.code, message: "too many" } } : response;
  };
  expect(await client.chunks.all().slice(0, 33).list()).toHaveLength(33);
  expect(sent.map((op) => (op.params as { plan: { paging: { end: number } } }).plan.paging.end)).toEqual([33, 16, 8, 8, 8, 8, 1]);
});
