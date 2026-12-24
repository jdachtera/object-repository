/**
 * Whose writes a client's request carries under an access policy: the client's own. A store has one write queue, on which
 * a job of the server's, or another caller's command, may have writes waiting. A client's request neither stores those,
 * nor is answered with them, nor drops them when it is refused; and a refused batch leaves nothing for the next one.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { HooksBackend, type Hooks } from "./decorators/HooksBackend.js";
import { observe } from "./decorators/ObservabilityBackend.js";
import { PolicyBackend, type AccessPolicy } from "./decorators/PolicyBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { flushAlone } from "../repository/storeQueue.js";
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
    // The application's own flush of the policy's queue takes along what is queued beneath, as it does over any layer.
    expect((await top.persist(system)).saved.map(({ record }) => record.uuid).sort()).toEqual(["draft", "report"]);
    expect((await store.persist(system)).saved).toEqual([]);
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

/**
 * A flush that is judged again because someone wrote in between is one flush to everybody else. The hook beneath runs once
 * more, and its first line goes with what it was for: where it asks what became of that (`asks`), it is told so.
 */
for (const [alone, asks] of [[true, false], [false, false], [true, true], [false, true]] as const) {
  const whose = alone ? "a client's, alone" : "the application's, with what is queued beneath";
  const how = whose + (asks ? ", and a hook that persists" : "");
  onEveryEngine(engines, `a flush that has to be judged again is told of as one: ${how}`, async (store) => {
    const define = (backend: Backend, context: Context) => {
      const orm = new RepositoryManager({ backend, context });
      return { orm, posts: orm.define({ name: model, properties: { tenant: text(), title: text(), note: text() } }) };
    };
    const job = define(store, system);
    await job.orm.ready();
    await job.posts.create({ uuid: "p", tenant: "b", title: "first", note: "0" });
    let lines = 0;
    const log = define(store, system);
    const told: Array<Promise<string>> = [];
    const beforeSave = (_model: string, record: JsonObject) => {
      if (record.uuid !== "p") return;
      const line = `line ${++lines}`;
      log.posts.save(log.posts.createInstance({ uuid: line, tenant: "a", title: "" }));
      if (asks) told.push(log.posts.persist().then(() => `${line} is stored`, () => `${line} isn't`));
    };
    // (A hidden value that has changed has a save of the whole record made again: it is to be kept.)
    const hide = (_model: string, ctx: Context) => (ctx === system ? null : ["note"]);
    const top = new PolicyBackend(new HooksBackend(store, { beforeSave }), { ...policy, hide });
    const { orm, posts } = define(top, tenant("b"));
    await orm.ready();
    // Another client writes after each read of the first two attempts (there are two reads in each).
    const query = store.query.bind(store);
    let between = 4;
    store.query = async (plan, ctx) => {
      const rows = await query(plan, ctx);
      if (rows.some((row) => row.uuid === "p") && between-- > 0) {
        const theirs = { uuid: "p", tenant: "b", title: "theirs", note: `${between}` };
        await flushAlone(store, () => store.save(model, theirs, system), system);
      }
      return rows;
    };
    job.posts.save(job.posts.createInstance({ uuid: "report", tenant: "a", title: "nightly" }));
    const mine = { uuid: "p", tenant: "b", title: "mine" };
    if (alone) {
      const adapter = new BackendAdapter({ backend: top, models: orm });
      const request = { method: "persist", params: { saves: [{ model, record: mine }], removes: [] } };
      expect(said(await adapter.handle(request as never, tenant("b")))).toEqual(["p"]);
    } else {
      posts.save(posts.createInstance(mine));
      await posts.persist();
    }
    store.query = query;
    const uuids = async () => (await job.posts.all().listUuids()).sort();
    const before = await uuids();
    expect([lines, before.filter((uuid) => uuid.startsWith("line"))]).toEqual([3, ["line 3"]]);
    expect(await Promise.all(told)).toEqual(asks ? ["line 1 isn't", "line 2 isn't", "line 3 is stored"] : []);
    expect(before.includes("report")).toBe(!alone);
    await job.posts.persist();
    await log.posts.persist(); // has nothing left
    expect(await uuids()).toEqual(["line 3", "p", "report"]);
    const [stored] = await query({ model, where: eq("uuid", "p").serialize(), order: [], paging: { start: 0 } }, system);
    expect(stored).toMatchObject({ title: "mine", note: "0" });
  });
}

onEveryEngine(engines, "what is refused as it is judged again is nobody else's affair, as what is refused at once", async (store) => {
  const define = (backend: Backend, context: Context) => {
    const orm = new RepositoryManager({ backend, context });
    return { orm, posts: orm.define({ name: model, properties: { tenant: text(), title: text() } }) };
  };
  const job = define(store, system);
  await job.orm.ready();
  await job.posts.create({ uuid: "p", tenant: "b", title: "first" });
  const top = new PolicyBackend(store, policy);
  // Handed to another tenant, once the policy has read it.
  const query = store.query.bind(store);
  let reads = 0;
  store.query = async (plan, ctx) => {
    const rows = await query(plan, ctx);
    if (ctx !== system && ++reads === 2) {
      await flushAlone(store, () => store.save(model, { uuid: "p", tenant: "a", title: "handed on" }, system), system);
    }
    return rows;
  };
  job.posts.save(job.posts.createInstance({ uuid: "report", tenant: "a", title: "nightly" }));
  top.save(model, { uuid: "p", tenant: "b", title: "mine" }, tenant("b"));
  await expect(top.persist(tenant("b"))).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(reads).toBeGreaterThan(2);
  await job.posts.persist();
  store.query = query;
  const every: QueryPlan = { model, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } };
  const stored = await query(every, system);
  expect(stored.map(({ uuid, title }) => [uuid, title])).toEqual([["p", "handed on"], ["report", "nightly"]]);
});

describe("two managers, one over the store and one over the policy", () => {
  it("a refusal of the one above isn't the other's, whose writes the next persist() above takes along", async () => {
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
    expect(await job.all().filter(eq("uuid", "report")).count()).toBe(1);
    await job.persist(); // told that it is stored
    expect((await job.all().listUuids()).sort()).toEqual(["b1", "report", "theirs"]);
  });
});
