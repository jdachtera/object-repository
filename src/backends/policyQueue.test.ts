/**
 * Whose writes a flush under an access policy carries: the caller's own. A store has one write queue, on which a job of
 * the server's, or another caller's command, may have writes waiting. A client's request neither stores those, nor is
 * answered with them, nor drops them when it is refused; and a refused batch leaves nothing for the next one.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { HooksBackend, type Hooks } from "./decorators/HooksBackend.js";
import { observe } from "./decorators/ObservabilityBackend.js";
import { PolicyBackend, type AccessPolicy } from "./decorators/PolicyBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import type { Backend, PersistResult } from "../core/Backend.js";
import type { QueryPlan } from "../core/QueryPlan.js";
import { SYSTEM_CONTEXT as system, type Context, type JsonObject } from "../core/types.js";
import type { WireResponse } from "../core/Transport.js";

const engines = useEngines("pq_");
withD1(engines);
withReplicaSet(engines);

const model = "pq_post";
const tenant = (name: string): Context => ({ identity: { id: `user of ${name}` }, scope: { tenant: name } });
const policy: AccessPolicy = {
  read: (_model, ctx) => (ctx === system ? null : eq("tenant", String(ctx.scope?.tenant))),
  write: (_model, record, ctx) => ctx === system || record.tenant === ctx.scope?.tenant
};
/** A hook that holds the application to an invariant, as HooksBackend's documentation has it. */
const hooks: Hooks = {
  beforeSave: (_model, record) => {
    if (record.title === "") throw new Error("a post needs a title");
  },
  beforeRemove: (_model, record) => {
    if (record.uuid === "kept") throw new Error("this one stays");
  }
};
const stacks: Record<string, (store: Backend) => Backend> = {
  "the policy over the store": (store) => new PolicyBackend(store, policy),
  "the policy over hooks": (store) => new PolicyBackend(new HooksBackend(store, hooks), policy),
  "hooks over the policy": (store) => new HooksBackend(new PolicyBackend(store, policy), hooks),
  "observe() over and under the policy": (store) => observe(new PolicyBackend(observe(store), policy))
};

async function serve(store: Backend, wrap: (store: Backend) => Backend) {
  const top = wrap(store);
  const orm = new RepositoryManager({ backend: top });
  const posts = orm.define({ name: model, properties: { tenant: text(), title: text() } });
  await orm.ready();
  const adapter = new BackendAdapter({ backend: top, models: orm });
  const send = (method: string, params: object, as: string) => adapter.handle({ method, params } as never, tenant(as));
  const persist = (as: string, saves: JsonObject[] = [], removes: string[] = []) => {
    const changes = (records: JsonObject[]) => records.map((record) => ({ model, record }));
    return send("persist", { saves: changes(saves), removes: changes(removes.map((uuid) => ({ uuid }))) }, as);
  };
  const every: QueryPlan = { model, where: { type: "all" }, order: [], paging: { start: 0 } };
  const stored = async () => (await store.query(every, system)).map((row) => String(row.uuid)).sort();
  return { top, orm, posts, send, persist, stored };
}

/** What an answer says it stored, or why it didn't. */
const said = ({ ok, result, error }: WireResponse) =>
  ok ? (result as unknown as PersistResult).saved.map(({ record }) => record.uuid) : error!.code;

for (const [stack, wrap] of Object.entries(stacks)) {
  onEveryEngine(engines, `a client's request neither stores nor tells of what others have queued: ${stack}`, async (store) => {
    const { top, send, persist, stored } = await serve(store, wrap);
    store.save(model, { uuid: "report", tenant: "a", title: "nightly" }, system); // a job's, over the store itself
    top.save(model, { uuid: "draft", tenant: "a", title: "a's" }, tenant("a")); // a command's, half done
    const upsert = { model, where: eq("uuid", "u1").serialize(), set: { title: "b's" }, setOnInsert: { uuid: "u1", tenant: "b" } };
    const answers = [await persist("b"), await persist("b", [{ uuid: "b1", tenant: "b", title: "b's" }], ["nothing"])];
    expect(answers.map(said)).toEqual([[], ["b1"]]);
    // (A layer without patches of its own has no upsert.)
    expect(said(await send("upsert", upsert, "b"))).toEqual(stack.includes("hooks") ? "UNSUPPORTED_METHOD" : ["u1"]);
    const before = await stored();
    expect(before.filter((uuid) => uuid !== "u1")).toEqual(["b1"]);
    expect((await top.persist(system)).saved.map(({ record }) => record.uuid)).toEqual(["draft"]);
    expect((await store.persist(system)).saved.map(({ record }) => record.uuid)).toEqual(["report"]);
    return [before, await stored()];
  });

  onEveryEngine(engines, `a refused request drops its own writes and no one else's: ${stack}`, async (store) => {
    const { top, orm, posts, persist, stored } = await serve(store, wrap);
    store.save(model, { uuid: "theirs", tenant: "a", title: "a's" }, system);
    await store.persist(system);
    store.save(model, { uuid: "report", tenant: "a", title: "nightly" }, system);
    top.save(model, { uuid: "draft", tenant: "a", title: "a's" }, tenant("a"));
    const good = { uuid: "b1", tenant: "b", title: "b's" };
    const refused = [
      await persist("b", [good, { uuid: "b2", tenant: "a", title: "as another" }]), // as it is queued
      await persist("b", [good, { uuid: "theirs", tenant: "b", title: "taken over" }]), // by the stored record
      await persist("b", [good], ["theirs"])
    ];
    expect(refused.map(said)).toEqual(["FORBIDDEN", "FORBIDDEN", "FORBIDDEN"]);
    // A transaction of the server's own that is refused at its commit.
    await expect(orm.transaction(async (tx) => {
      const mine = tx.repository<typeof posts>(model);
      mine.save(mine.createInstance({ uuid: "t1", tenant: "a", title: "fine" }));
      throw new Error("rolled back");
    })).rejects.toThrow("rolled back");
    expect(await stored()).toEqual(["theirs"]);
    await top.persist(system);
    await store.persist(system);
    expect(await stored()).toEqual(["draft", "report", "theirs"]);
  });
}

for (const stack of ["the policy over hooks", "hooks over the policy"]) {
  onEveryEngine(engines, `a batch a hook refuses half-way leaves nothing for the next caller: ${stack}`, async (store) => {
    const { persist, stored } = await serve(store, stacks[stack]!);
    store.save(model, { uuid: "report", tenant: "a", title: "nightly" }, system);
    const draft = { uuid: "p1", tenant: "a", title: "a's draft, private" };
    const refused = [
      await persist("a", [draft, { uuid: "p2", tenant: "a", title: "" }]),
      await persist("a", [draft, { uuid: "kept", tenant: "a", title: "k" }], ["kept"])
    ];
    expect(refused.map(said)).toEqual(["BACKEND_ERROR", "BACKEND_ERROR"]);
    expect(said(await persist("b"))).toEqual([]);
    expect(await stored()).toEqual([]);
    expect((await store.persist(system)).saved.map(({ record }) => record.uuid)).toEqual(["report"]);
    return await stored();
  });
}

describe("two managers, one over the store and one over the policy", () => {
  it("each answers for its own writes: one's refusal is not the other's", async () => {
    const store = new InMemoryBackend();
    const define = (backend: Backend, context: Context) =>
      new RepositoryManager({ backend, context }).define({ name: model, properties: { tenant: text(), title: text() } });
    const [job, client] = [define(store, system), define(new PolicyBackend(store, policy), tenant("b"))];
    await job.create({ uuid: "theirs", tenant: "a", title: "a's" });
    job.save(job.createInstance({ uuid: "report", tenant: "a", title: "nightly" }));
    client.remove({ uuid: "theirs" } as never);
    await expect(client.persist()).rejects.toMatchObject({ code: "FORBIDDEN" });
    client.save(client.createInstance({ uuid: "b1", tenant: "b", title: "b's" }));
    await client.persist();
    expect(await job.all().filter(eq("uuid", "report")).count()).toBe(0);
    await job.persist();
    expect((await job.all().listUuids()).sort()).toEqual(["b1", "report", "theirs"]);
  });
});
