/**
 * Removals under the access policy as README and docs/deployment.md give it: `write` judges the stored
 * record, since all that names one to a backend is its uuid. A caller removes its own records by every
 * way there is, never another's, and hears of a removal exactly where it could read the record.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { PolicyBackend, PolicyError, type AccessPolicy } from "./decorators/PolicyBackend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { relationToOne, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import type { Backend, ChangeEvent } from "../core/Backend.js";
import type { Context, JsonObject } from "../core/types.js";

const engines = useEngines("pr_");
const tenant = (name: string): Context => ({ identity: { id: `user of ${name}` }, scope: { tenant: name } });

const tenantOf = (ctx: Context) => String(ctx.scope?.tenant ?? "none");

/** The policy of docs/deployment.md, keeping what `write` is asked. */
function documented(asked: JsonObject[] = []): AccessPolicy {
  return {
    read: (_model, ctx) => eq("tenant", tenantOf(ctx)),
    write: (_model, record, ctx) => {
      asked.push(record);
      return record.tenant === tenantOf(ctx);
    }
  };
}

function define(orm: RepositoryManager) {
  const docs = orm.define({ name: "pr_doc", properties: { tenant: text(), title: text() } });
  const chunks = orm.define({
    name: "pr_chunk",
    properties: { tenant: text(), body: text(), doc: relationToOne({ model: "pr_doc", onDelete: "cascade" }) }
  });
  return { orm, docs, chunks };
}

/** Three documents of three chunks each, the last one another tenant's; the callers, in process and over the wire. */
async function world(store: Backend, asked: JsonObject[] = []) {
  const system = define(new RepositoryManager({ backend: store }));
  await system.orm.ready();
  for (const [uuid, owner] of [["d1", "a"], ["d2", "a"], ["d3", "b"]] as const) {
    const doc = system.docs.createInstance({ uuid, tenant: owner, title: uuid });
    system.docs.save(doc);
    for (const n of [1, 2, 3]) system.chunks.save(system.chunks.createInstance({ uuid: `${uuid}c${n}`, tenant: owner, body: `part ${n}`, doc }));
  }
  await system.docs.persist();
  const secured = new PolicyBackend(store, documented(asked));
  const local = (ctx: Context) => define(new RepositoryManager({ backend: secured, context: ctx }));
  const server = define(new RepositoryManager({ backend: secured }));
  const adapter = new BackendAdapter({ backend: secured, models: server.orm });
  const remote = (ctx: Context) => define(new RepositoryManager({ backend: new RemoteBackend(new InProcessTransport(adapter), store.capabilities), context: ctx }));
  const left = async () => [...(await system.docs.all().listUuids()), ...(await system.chunks.all().listUuids())].sort();
  return { system, secured, local, remote, left };
}

const outcome = (run: Promise<unknown>) => run.then(() => "done", (error: Error) => (error instanceof PolicyError ? "refused" : String(error)));

for (const via of ["local", "remote"] as const) {
  onEveryEngine(engines, `a caller removes its own records, and only those [${via}]`, async (store) => {
    const { left, ...callers } = await world(store);
    const { orm, docs, chunks } = callers[via](tenant("a"));
    await orm.ready();
    const out: Record<string, unknown> = {};

    const chunk = (await chunks.get("d1c1"))!;
    chunks.remove(chunk);
    await chunks.persist();
    out.removed = [await chunks.get("d1c1"), await left()];

    out.where = [await chunks.removeWhere(eq("body", "part 2")), await left()];

    await orm.transaction(async (tx) => {
      await tx.repository<typeof chunks>("pr_chunk").removeWhere(eq("body", "part 3"));
    });
    out.transaction = await left();

    chunks.save(chunks.createInstance({ uuid: "d2c9", tenant: "a", body: "new", doc: (await docs.get("d2"))! }));
    await chunks.persist();
    docs.remove((await docs.get("d2"))!);
    await docs.persist();
    out.cascade = [await docs.get("d2"), await chunks.get("d2c9"), await left()];

    // Named by its uuid alone, as a hostile client would.
    docs.remove({ uuid: "d3" } as never);
    out.foreign = await outcome(docs.persist());
    docs.remove({ uuid: "nothing" } as never);
    out.missing = await outcome(docs.persist());
    out.last = await left();
    return out;
  });
}

describe("a removal under a policy", () => {
  it("has `write` judge the stored record, never the uuid it was named by", async () => {
    const asked: JsonObject[] = [];
    const { local } = await world(new InMemoryBackend(), asked);
    const { chunks } = local(tenant("a"));
    chunks.remove({ uuid: "d1c1" } as never);
    await chunks.persist();
    expect(asked).toEqual([{ uuid: "d1c1", tenant: "a", body: "part 1", doc: "d1" }]);
  });

  it("is refused where the caller may read the record but not write it, with all that was queued with it", async () => {
    const store = new InMemoryBackend();
    const { left } = await world(store);
    const readOnly = new PolicyBackend(store, { write: (_model, record, ctx) => record.tenant === tenantOf(ctx) });
    const { chunks } = define(new RepositoryManager({ backend: readOnly, context: tenant("a") }));
    const before = await left();
    await expect(chunks.removeWhere(eq("body", "part 1"))).rejects.toBeInstanceOf(PolicyError);
    expect(await left()).toEqual(before);
  });

  it("is told to those who could read the record, and to no one else", async () => {
    const { secured, local } = await world(new InMemoryBackend());
    const heard: Record<string, string[]> = { a: [], b: [] };
    for (const name of ["a", "b"]) secured.changes((event: ChangeEvent) => heard[name]!.push(`${event.kind} ${event.uuid}`), tenant(name));
    const { chunks } = local(tenant("a"));
    const other = local(tenant("a")).chunks;
    expect(await other.get("d1c1")).not.toBeNull();
    chunks.remove((await chunks.get("d1c1"))!);
    await chunks.persist();
    expect(heard).toEqual({ a: ["removed d1c1"], b: [] });
    expect(await other.get("d1c1")).toBeNull(); // another manager's cache, by the feed
  });

  it("of a record someone else removed first does nothing, and drops the caller's cached copy", async () => {
    const { system, local } = await world(new InMemoryBackend());
    const { chunks } = local(tenant("a"));
    const held = (await chunks.get("d1c1"))!;
    system.chunks.remove((await system.chunks.get("d1c1"))!);
    await system.chunks.persist();
    chunks.remove(held);
    await chunks.persist();
    expect(await chunks.get("d1c1")).toBeNull();
  });

  it("of a record saved in the same persist leaves nothing", async () => {
    const { local, left } = await world(new InMemoryBackend());
    const before = await left();
    const { chunks } = local(tenant("a"));
    const chunk = chunks.createInstance({ uuid: "n1", tenant: "a", body: "x" });
    chunks.save(chunk);
    chunks.remove(chunk);
    await chunks.persist();
    expect(await left()).toEqual(before);
  });
});
