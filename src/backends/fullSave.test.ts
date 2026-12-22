/**
 * `Backend.save` without a `dirty` hint: `record` is the whole record, and replaces what is stored. A field
 * it doesn't hold is gone, declared or not — for a save of a new instance over an existing uuid, a second
 * copy into the same store, and a replica writing what it received.
 */
import { describe, expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { date, embedded, integer, text } from "../properties/factories.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { copyBackend } from "./util/copy.js";
import { UniqueConstraintError } from "./util/unique.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("fsv_");
const ctx = SYSTEM_CONTEXT;
const MODEL = "fsv_docs";

const define = (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const docs = orm.define({
    name: MODEL,
    properties: { title: text(), body: text(), n: integer(), meta: embedded<{ a?: number; b?: number }>(), email: text({ unique: true }) },
    indexes: [{ name: "words", fields: ["title", "body"], text: true, portable: true }]
  });
  return { orm, docs };
};

/** The stored records, without what is absent (a SQL store reads NULL back as absent or null). */
const rows = async (backend: Backend, model = MODEL) =>
  (await backend.query({ model, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx)).map(
    (row) => Object.fromEntries(Object.entries(row).filter(([key, value]) => value !== null && !key.startsWith("_")).sort(([a], [b]) => (a < b ? -1 : 1))) as JsonObject
  );

describe("a whole-record save replaces the stored record", () => {
  onEveryEngine(engines, "from the backend and from a new instance", async (backend) => {
    const { orm, docs } = define(backend);
    await orm.ready();
    backend.save(MODEL, { uuid: "a", title: "old", body: "kept?", n: 1, meta: { a: 1, b: 2 }, extra: "undeclared" }, ctx);
    backend.save(MODEL, { uuid: "b", title: "other", body: "marble", email: "b@x" }, ctx);
    await backend.persist(ctx);
    backend.save(MODEL, { uuid: "a", title: "new", meta: { a: 3 } }, ctx);
    await backend.persist(ctx);
    const out: unknown[] = [await rows(backend)];
    expect((out[0] as JsonObject[])[0]).toEqual({ uuid: "a", title: "new", meta: { a: 3 } });

    docs.save(docs.createInstance({ uuid: "b", title: "granite" }));
    await docs.persist();
    out.push(await rows(backend), (await docs.all().search("marble", { fields: ["title", "body"], index: "words" })).length);
    // The unique value it held is free again.
    await docs.create({ uuid: "c", email: "b@x" });
    // One that is taken refuses the whole batch, and the record stays as it was.
    docs.save(docs.createInstance({ uuid: "a", title: "refused", email: "b@x" }));
    await expect(docs.persist()).rejects.toBeInstanceOf(UniqueConstraintError);
    out.push(await rows(backend));
    return out;
  });

  onEveryEngine(engines, "in a second copy", async (backend) => {
    await define(backend).orm.ready();
    const source = new InMemoryBackend();
    const { docs } = define(source);
    await docs.create({ uuid: "a", title: "t", body: "b", n: 1 });
    await copyBackend(source, backend, { models: [MODEL] });
    const doc = (await docs.get("a"))!;
    delete (doc as { body?: string }).body;
    await docs.save(doc).persist();
    await copyBackend(source, backend, { models: [MODEL] });
    return rows(backend);
  });

  onEveryEngine(engines, "in a replica that receives a cleared field", async (backend) => {
    const remote = new InMemorySyncTarget();
    const [mine, theirs] = [new SyncBackend({ local: backend, remote, nodeId: "a" }), new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "b" })];
    const [a, b] = [define(mine).docs, define(theirs).docs];
    await a.create({ uuid: "a", title: "t", body: "b", n: 1 });
    await mine.reconcile(ctx);
    await theirs.reconcile(ctx);
    const doc = (await b.get("a"))!;
    delete (doc as { body?: string }).body;
    await b.save(doc).persist();
    await theirs.reconcile(ctx);
    await mine.reconcile(ctx);
    return (await rows(backend)).map(({ title, body, n }) => ({ title, body: body ?? null, n }));
  });

  it("keeps Mongo's own _id, and its copies in step with the record [Mongo]", async (context) => {
    await engines.exclusive("Mongo", async () => {
      const backend = await engines.list.find((engine) => engine.name === "Mongo")!.open();
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const sessions = orm.define({
        name: "fsv_sessions",
        properties: { login: text(), expires: date(), meta: embedded<{ until?: number }>() },
        indexes: [
          { name: "ttl", fields: ["expires"], ttlSeconds: 3600 },
          { name: "until", fields: ["meta.until"], ttlSeconds: 3600 },
          { name: "login", fields: [{ path: "login", caseInsensitive: true }], unique: true }
        ]
      });
      await orm.ready();
      const collection = (backend as unknown as { db: { collection(name: string): { findOne(filter: object): Promise<Record<string, unknown>> } } }).db.collection("fsv_sessions");
      const at = Date.UTC(2100, 0, 1);
      await sessions.create({ uuid: "s", login: "Ann", expires: new Date(at), meta: { until: at } });
      const before = await collection.findOne({ uuid: "s" });
      expect(before).toMatchObject({ __ttl: { expires: new Date(at), meta: { until: new Date(at) } }, __ci: { login: "ann" } });
      backend.save("fsv_sessions", { uuid: "s", login: "Bob", meta: { until: at + 1000 } }, ctx);
      await backend.persist(ctx);
      const after = await collection.findOne({ uuid: "s" });
      expect(after).toEqual({ _id: before._id, uuid: "s", login: "Bob", meta: { until: at + 1000 }, __ttl: { meta: { until: new Date(at + 1000) } }, __ci: { login: "bob" } });
      await expect(sessions.create({ uuid: "s2", login: "BOB" })).rejects.toBeInstanceOf(UniqueConstraintError);
      await sessions.create({ uuid: "s3", login: "ANN" });
    });
  });
});
