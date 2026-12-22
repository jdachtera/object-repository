/** Each index of a model has a name of its own: two that shared one would be built as the first alone. */
import { describe, expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "./RepositoryManager.js";
import { integer, text, vector } from "../properties/factories.js";
import { gt } from "../expressions/index.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("ixn_");

const define = (indexes: IndexDecl[], backend: Backend = new InMemoryBackend()) => {
  const orm = new RepositoryManager({ backend });
  const docs = orm.define({ name: "ixn_docs", properties: { title: text({ index: true }), n: integer(), embedding: vector({ dimensions: 2 }) }, indexes });
  return { orm, docs };
};

describe("index names", () => {
  it("tell unnamed vector indexes over one field apart by their metric", () => {
    const { docs } = define([{ fields: ["embedding"], vector: {} }, { fields: ["embedding"], vector: { metric: "dot" } }, { fields: ["embedding"], vector: { metric: "euclidean" } }]);
    expect(docs.indexes.map((index) => index.name)).toEqual(["embedding_cosine_idx", "embedding_dot_idx", "embedding_euclidean_idx"]);
  });

  it("so that each of them is built [Postgres]", async (context) => {
    await engines.exclusive("Postgres", async () => {
      const backend = await engines.list.find((engine) => engine.name === "Postgres")!.open();
      if (!backend) return context.skip();
      const sql = (query: string) => (backend as unknown as { raw(query: unknown, ctx: unknown): Promise<Array<Record<string, unknown>>> }).raw({ sql: query, params: [] }, SYSTEM_CONTEXT);
      if ((await sql("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'")).length === 0) return context.skip("the server has no pgvector");
      const { orm } = define([{ fields: ["embedding"], vector: { metric: "cosine" } }, { fields: ["embedding"], vector: { metric: "dot" } }], backend);
      await orm.ready();
      const built = (await sql("SELECT indexdef FROM pg_indexes WHERE tablename = 'ixn_docs' AND indexdef LIKE '%hnsw%'")).map((row) => /vector_(\w+)_ops/.exec(String(row.indexdef))?.[1]);
      expect(built.sort()).toEqual(["cosine", "ip"]);
    });
  });

  it("can't be shared by two different indexes of a model", () => {
    for (const indexes of [
      [{ name: "by", fields: ["title"] }, { name: "by", fields: ["n"] }],
      [{ fields: ["title", "n"] }, { fields: ["title", "n"], unique: true }],
      [{ name: "by", fields: ["n"], where: gt("n", 1) }, { name: "by", fields: ["n"], where: gt("n", 2) }],
      [{ name: "title", fields: ["title"], text: true }], // the name of the `index: true` one
      [{ name: "v", fields: ["embedding"], vector: {} }, { name: "v", fields: ["embedding"], vector: { metric: "dot" } }]
    ] as IndexDecl[][]) {
      expect(() => define(indexes)).toThrow(/Two different indexes are named "\w+"/);
    }
  });

  onEveryEngine(engines, "of a property's `index: true` may name the index declared in detail, which is the one built", async (backend) => {
    const { docs } = define([{ name: "title", fields: ["title"], unique: true }], backend);
    expect(docs.indexes).toEqual([]); // (the repository itself acts on search indexes only)
    await docs.create({ uuid: "a", title: "same" });
    await expect(docs.create({ uuid: "b", title: "same" })).rejects.toBeInstanceOf(UniqueConstraintError);
    return docs.all().count();
  });

  it("may be declared twice for the same index, which is one", () => {
    const { orm } = define([{ name: "title", fields: ["title"] }, { name: "by", fields: ["n"], unique: true }, { name: "by", fields: [{ path: "n" }], unique: true, sparse: false }]);
    expect(orm.layouts().ixn_docs!.indexes.map((index) => index.name)).toEqual(["title", "by"]);
  });
});
