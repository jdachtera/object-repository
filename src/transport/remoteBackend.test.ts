import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { all } from "../expressions/builders.js";
import type { QueryPlan } from "../core/QueryPlan.js";
import type { Transport } from "../core/Transport.js";

const ctx = SYSTEM_CONTEXT;
const plan: QueryPlan = { model: "U", where: all().serialize(), order: [], paging: { start: 0 } };

describe("RemoteBackend", () => {
  it("round-trips queryUuids and remove through the in-process transport", async () => {
    const inner = new InMemoryBackend();
    const remote = new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend: inner, models: null })), inner.capabilities);
    remote.save("U", { uuid: "a", n: 1 }, ctx);
    remote.save("U", { uuid: "b", n: 2 }, ctx);
    await remote.persist(ctx);

    expect((await remote.queryUuids(plan, ctx)).sort()).toEqual(["a", "b"]);

    remote.remove("U", { uuid: "a", n: 1 }, ctx);
    await remote.persist(ctx);
    expect(await remote.query(plan, ctx)).toHaveLength(1);
  });

  it("create() over a transport honors onConflict instead of upserting", async () => {
    const inner = new InMemoryBackend();
    const remote = new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend: inner, models: null })), inner.capabilities);
    const orm = new RepositoryManager({ backend: remote });
    const counters = orm.define({ name: "Counter", properties: { label: text() } });
    await counters.create({ uuid: "x", label: "first" });

    await expect(counters.create({ uuid: "x", label: "second" }, { onConflict: "fail" })).rejects.toThrow();
    const ignored = await counters.create({ uuid: "x", label: "third" }, { onConflict: "ignore" });
    expect(ignored.inserted).toBe(false);
    const rows = await remote.query({ model: "Counter", where: all().serialize(), order: [], paging: { start: 0 } }, ctx);
    expect(rows.map((r) => r.label)).toEqual(["first"]);
  });

  it("changes() is a no-op unsubscribe when the transport has no subscribe channel", () => {
    const noSub: Transport = { request: async () => ({ ok: true, result: [] }) };
    const remote = new RemoteBackend(noSub, new InMemoryBackend().capabilities);
    const unsubscribe = remote.changes(() => {}, ctx);
    expect(typeof unsubscribe).toBe("function");
    expect(() => unsubscribe()).not.toThrow();
  });

  it("surfaces a remote error, with or without an error body", async () => {
    const withError: Transport = { request: async () => ({ ok: false, error: { code: "BOOM", message: "nope" } }) };
    await expect(new RemoteBackend(withError, new InMemoryBackend().capabilities).query(plan, ctx)).rejects.toThrow(
      /BOOM: nope/
    );
    const bare: Transport = { request: async () => ({ ok: false }) };
    await expect(new RemoteBackend(bare, new InMemoryBackend().capabilities).query(plan, ctx)).rejects.toThrow(/failed/);
  });

  it("over a transport without push, reports its own writes on changes() so the caches see them", async () => {
    // The Repository's query cache is invalidated by change events only. With no upstream feed, the
    // client's own persist must report its writes, or a list() after it serves the old result.
    const inner = new InMemoryBackend();
    const adapter = new BackendAdapter({ backend: inner, models: null });
    const requestOnly: Transport = { request: (op, requestCtx) => adapter.handle(op, requestCtx) };
    const orm = new RepositoryManager({ backend: new RemoteBackend(requestOnly, inner.capabilities) });
    const users = orm.define({ name: "U", properties: { name: text() } });
    expect(await users.all().list()).toEqual([]);
    users.save(users.createInstance({ uuid: "a", name: "Ada" }));
    await users.persist();
    expect((await users.all().list()).map((u) => u.name)).toEqual(["Ada"]);
    const ada = (await users.get("a"))!;
    users.remove(ada, { hard: true });
    await users.persist();
    expect(await users.all().list()).toEqual([]);
  });

  it("with a push feed open, leaves the reporting to the server (each event once)", async () => {
    const inner = new InMemoryBackend();
    const remote = new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend: inner, models: null })), inner.capabilities);
    const seen: string[] = [];
    const unsubscribe = remote.changes((event) => seen.push(`${event.kind}:${event.uuid}`), ctx);
    remote.save("U", { uuid: "a", n: 1 }, ctx);
    await remote.persist(ctx);
    expect(seen).toEqual(["saved:a"]);
    unsubscribe();
  });
});
