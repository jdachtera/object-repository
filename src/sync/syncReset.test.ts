/**
 * What the protocol can grow by: features named in the handshake, and a pull answered "start over" by a log
 * that no longer has every removal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import type { SyncPullOptions, SyncPullResult, SyncTarget } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { BackendSyncTarget } from "./BackendSyncTarget.js";
import { RemoteSyncTarget } from "./RemoteSyncTarget.js";
import { MODES, open, serve, settle, withClock, type Mode, type Replica } from "./replicas.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const DAY = 86_400_000;
const START = Date.UTC(2030, 0, 1);

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: START }));
afterEach(() => void vi.useRealTimers());
const later = (days: number) => vi.setSystemTime(Date.now() + days * DAY);

/** A remote that records its pulls, and can fail one. */
function watched(remote: SyncTarget) {
  const pulls: Array<{ cursor: string | null; holds: string | undefined; answer: SyncPullResult }> = [];
  const how = { failAt: 0 };
  const target: SyncTarget = {
    push: (changes, c) => remote.push(changes, c),
    pull: async (cursor, c, options?: SyncPullOptions) => {
      const answer = await remote.pull(cursor, c, options);
      pulls.push({ cursor, holds: options?.holds, answer });
      if (how.failAt && --how.failAt === 0) throw new Error("connection lost");
      return answer;
    }
  };
  return { pulls, how, target };
}

describe("the sync handshake's features", () => {
  it("each end names its own, and passes over those it doesn't know", async () => {
    const { adapter } = serve("plain");
    const remote = new RemoteSyncTarget(new InProcessTransport(adapter));
    const verdict = await remote.handshake({ features: ["reset", "from-a-later-version"] }, ctx);
    expect(verdict).toMatchObject({ compatible: true, features: ["reset"] });
    // A server of before features names none.
    const older = new RemoteSyncTarget(new InProcessTransport({ handle: async () => ({ ok: true, result: { compatible: true, basis: "unchecked" } }) }));
    expect(await older.handshake({}, ctx)).toEqual({ compatible: true, basis: "unchecked", features: [] });
  });

  it("the client's are sent", async () => {
    const asked: unknown[] = [];
    const { remote } = serve("plain");
    const a = open({ pull: (c, x, o) => remote.pull(c, x, o), push: (c, x) => remote.push(c, x), handshake: async (client) => { asked.push(client); return { compatible: true, basis: "unchecked", features: ["something-new"] }; } }, "A", "plain");
    await a.sync();
    expect(asked).toEqual([{ features: ["reset"] }]);
  });
});

/** Two devices with n1, n2 and n3; then `away` stays away while the other removes n1, and the log forgets it. */
async function forgotten(mode: Mode, options: { local?: Backend; maxChanges?: number } = {}) {
  const server = serve(mode, { adapter: { maxChanges: options.maxChanges } });
  const { pulls, how, target } = watched(server.remote);
  const a = open(server.remote, "A", mode);
  const away = open(target, "B", mode, { local: options.local });
  for (const uuid of ["n1", "n2", "n3"]) await a.notes.create({ uuid, title: "t0", body: "b0" });
  await settle([a, away], 1);
  later(1);
  await a.remove("n1");
  await a.edit("n2", { title: "t1" });
  await a.sync();
  later(100);
  await a.edit("n3", { title: "t1" });
  await a.sync();
  const removed = await server.target.compact({ keepRemovalsMs: 30 * DAY });
  return { ...server, a, away, pulls, how, watched: target, removed };
}
/** The store as one process reaches it: before its `at`-th read or write from now, `work` of another goes in between. */
function interrupted(store: Backend) {
  const how = { at: 0, work: async (): Promise<void> => undefined };
  const waits = new Set(["query", "queryUuids", "count", "aggregate", "window", "persist", "patch", "patchMany", "removeMany"]);
  const seen = new Proxy(store, {
    get(target, name) {
      const own = Reflect.get(target, name) as unknown;
      if (typeof own !== "function") return own;
      const call = own.bind(target) as (...args: unknown[]) => unknown;
      if (!waits.has(String(name))) return call;
      return async (...args: unknown[]) => {
        if (how.at > 0 && --how.at === 0) await how.work();
        return call(...args);
      };
    }
  });
  return { how, store: seen };
}
const uuids = async (replica: Replica) => (await replica.rows()).map((row) => row.uuid);

describe.each(MODES)("a log that forgets old removals [%s]", (mode) => {
  it("drops a removal past its time, and only then", async () => {
    const { remote, target } = serve(mode);
    const a = open(remote, "A", mode);
    for (const uuid of ["n1", "n2"]) await a.notes.create({ uuid, title: "t0" });
    await a.sync();
    await a.remove("n1");
    await a.sync();
    later(20);
    await a.edit("n2", { title: "t1" });
    await a.sync();
    await target.compact({ keepRemovalsMs: 30 * DAY });
    expect((await target.latest("Note", "n1", ctx))?.kind).toBe("removed");
    later(20);
    await target.compact();
    expect((await target.latest("Note", "n1", ctx))?.kind).toBe("removed");
    await target.compact({ keepRemovalsMs: 30 * DAY });
    expect(await target.history("Note", "n1")).toEqual([]);
    expect((await target.pull(null, ctx)).changes.map((change) => change.uuid)).toEqual(["n2"]);
  });

  it("a removal an offline device brings in late has its full time", async () => {
    const { remote, target } = serve(mode);
    const [a, b] = [open(remote, "A", mode), open(remote, "B", mode)];
    for (const uuid of ["n1", "n2"]) await a.notes.create({ uuid, title: "t0" });
    await settle([a, b], 1);
    await b.remove("n1"); // offline, for long
    later(60);
    await a.edit("n2", { title: "t1" });
    await settle([a, b], 1);
    await target.compact({ keepRemovalsMs: 30 * DAY });
    expect((await target.latest("Note", "n1", ctx))?.kind).toBe("removed");
    later(31);
    await target.compact({ keepRemovalsMs: 30 * DAY });
    expect(await target.latest("Note", "n1", ctx)).toBeNull();
  });

  it("records created meanwhile tell the time as well", async () => {
    const { remote, target } = serve(mode);
    const [a, b] = [open(remote, "A", mode), open(remote, "B", mode)];
    await a.notes.create({ uuid: "n1", title: "t0" });
    await settle([a, b], 1);
    await b.remove("n1");
    later(60);
    await a.notes.create({ uuid: "n2", title: "t0" });
    await settle([a, b], 1);
    await target.compact({ keepRemovalsMs: 30 * DAY });
    expect((await target.latest("Note", "n1", ctx))?.kind).toBe("removed");
  });

  for (const restarted of [false, true]) {
    it(`a device that was away drops what was removed meanwhile, but no edit of its own${restarted ? ", after a restart" : ""}`, async () => {
      const setup = await forgotten(mode);
      const { a, target } = setup;
      const away = restarted ? open(setup.watched, "B", mode, { local: setup.away.local }) : setup.away;
      const events: string[] = [];
      away.backend.changes((event) => void (event.model === "Note" && events.push(`${event.kind} ${event.uuid}`)), ctx);
      await away.edit("n3", { body: "its own" }); // the server has n3 newer; made without that
      await away.notes.create({ uuid: "n4", title: "its own" });
      await away.sync();
      expect(await uuids(away)).toEqual(["n2", "n3", "n4"]);
      expect(events).toContain("removed n1");
      await settle([a, away], 2);
      expect(await uuids(a)).toEqual(["n2", "n3", "n4"]);
      expect((await target.latest("Note", "n1", ctx))).toBeNull();
      const n3 = (await a.rows()).find((row) => row.uuid === "n3");
      if (mode !== "based") expect(n3).toMatchObject({ body: "its own" });
      // It is up to date now: neither this session nor the next starts over again.
      setup.pulls.length = 0;
      await away.sync();
      const next = open(setup.watched, "B", mode, { local: away.local });
      await next.sync();
      expect(setup.pulls.filter(({ answer }) => answer.reset)).toEqual([]);
      expect(await uuids(next)).toEqual(["n2", "n3", "n4"]);
    });
  }

  it("an edit of a record removed that long ago brings it back, as it is its device's latest word", async () => {
    if (mode === "based") return; // refused as stale: the record was changed since
    const { a, away } = await forgotten(mode);
    await away.edit("n1", { title: "still mine" });
    await settle([away, a], 2);
    for (const replica of [a, away]) expect((await replica.rows())[0]).toEqual({ uuid: "n1", title: "still mine", body: "b0" });
  });

  it("what is pushed of a record it forgot counts on the devices that still know of the removal", async () => {
    for (const how of ["created", "edited before the removal"] as const) {
      const { remote, target } = serve(mode);
      const [a, b, c] = [open(remote, "A", mode), open(remote, "B", mode), open(remote, "C", mode)];
      await a.notes.create({ uuid: "n1", title: "t0", body: "b0" });
      await a.notes.create({ uuid: "n2", title: "t0" });
      await settle(how === "created" ? [a, b] : [a, b, c], 1);
      if (how !== "created") await c.edit("n1", { title: "C's" }); // and then C is away
      later(1);
      await a.remove("n1");
      await settle([a, b], 1);
      later(100);
      await a.edit("n2", { title: "t1" });
      await settle([a, b], 1);
      expect(await target.compact({ keepRemovalsMs: 30 * DAY })).toBeGreaterThan(0);
      if (how === "created") await c.notes.create({ uuid: "n1", title: "C's" });
      await settle([c, a, b], 2);
      if (mode === "based" && how !== "created") {
        expect(c.heard).toEqual(["conflict n1"]); // made from a version the server no longer has
        continue;
      }
      const fresh = open(remote, "F", mode);
      await fresh.sync();
      const n1 = { uuid: "n1", title: "C's", ...(how === "created" ? {} : { body: "b0" }) };
      for (const replica of [c, a, b, fresh]) expect([replica.nodeId, (await replica.rows())[0]]).toEqual([replica.nodeId, n1]);
      await c.edit("n1", { tag: "later" });
      await settle([c, a, b], 2);
      for (const replica of [c, a, b]) expect((await replica.rows())[0]).toEqual({ ...n1, tag: "later" });
    }
  });

  it("a late removal of a record it forgot doesn't leave an edit brought in after it to some devices only", async () => {
    if (mode === "based") return; // both are refused: made from a version the server no longer has
    const { remote, target } = serve(mode);
    const [a, b, c] = [open(remote, "A", mode), open(remote, "B", mode), open(remote, "C", mode)];
    for (const uuid of ["n1", "n2"]) await a.notes.create({ uuid, title: "t0", body: "b0" });
    await settle([a, b, c], 1);
    await b.remove("n1");
    await withClock(1_000, () => c.edit("n1", { title: "C's" }));
    later(1);
    await a.remove("n1");
    await a.sync();
    later(100);
    await a.edit("n2", { title: "t1" });
    await a.sync();
    await target.compact({ keepRemovalsMs: 30 * DAY });
    await settle([b, c, a], 2);
    const fresh = open(remote, "F", mode);
    await fresh.sync();
    for (const replica of [a, b, c, fresh]) expect([replica.nodeId, await uuids(replica)]).toEqual([replica.nodeId, ["n2"]]);
  });

  it("a push going on in another process while the log forgets counts everywhere or nowhere, wherever the two meet", async () => {
    for (const between of ["compact", "push"] as const) {
      for (let at = 1, met = true; met; at++) {
        const store = new InMemoryBackend();
        const meeting = interrupted(store);
        const compacting = serve(mode, { store: between === "compact" ? meeting.store : store });
        const pushed = serve(mode, { store: between === "push" ? meeting.store : store });
        const [a, b] = [open(compacting.remote, "A", mode), open(pushed.remote, "B", mode)];
        for (const uuid of ["n1", "n2"]) await a.notes.create({ uuid, title: "t0", body: "b0" });
        await settle([a, b], 1);
        await b.edit("n1", { title: "B's" });
        later(1);
        await a.remove("n1");
        await a.sync();
        later(100);
        await a.edit("n2", { title: "t1" });
        await a.sync();
        const forget = async (): Promise<void> => void (await compacting.target.compact({ keepRemovalsMs: 30 * DAY }));
        const [first, second] = between === "compact" ? [forget, b.sync] : [b.sync, forget];
        meeting.how.at = at;
        meeting.how.work = async () => void (await second());
        await first();
        met = meeting.how.at === 0;
        if (at === 1) expect(met).toBe(true);
        await settle([b, a], 2);
        const fresh = open(compacting.remote, "F", mode);
        await fresh.sync();
        const held = await a.rows();
        expect(held.length).toBeGreaterThan(0);
        // Based, B's edit was refused and is B's to settle.
        for (const replica of b.heard.length ? [fresh] : [b, fresh]) expect([between, at, replica.nodeId, await replica.rows()]).toEqual([between, at, replica.nodeId, held]);
      }
    }
  });

  it("starting over goes on after a pull that failed midway, also in another session", async () => {
    for (const restarted of [false, true]) {
      const setup = await forgotten(mode, { maxChanges: 1 });
      setup.how.failAt = 2;
      await expect(setup.away.sync()).rejects.toThrow("connection lost");
      expect(await uuids(setup.away)).toContain("n1"); // nothing goes before the pull is through
      const away = restarted ? open(setup.watched, "B", mode, { local: setup.away.local }) : setup.away;
      await away.sync();
      expect(await uuids(away)).toEqual(["n2", "n3"]);
      expect(await away.rows()).toEqual(await setup.a.rows());
    }
  });

  it("a device that kept up doesn't start over, and a new one gets what is there", async () => {
    const { a, watched: remote, pulls } = await forgotten(mode, { maxChanges: 1 });
    pulls.length = 0;
    const kept = open(remote, "A", mode, { local: a.local });
    await kept.sync();
    expect(pulls.some(({ answer }) => answer.reset)).toBe(false);
    const fresh = open(remote, "C", mode);
    await fresh.sync();
    expect(await fresh.rows()).toEqual(await a.rows());
    pulls.length = 0;
    await fresh.sync();
    expect(pulls.map(({ answer }) => answer.reset)).toEqual([undefined]);
  });

  it("leaves alone what never came from the server", async () => {
    const { away } = await forgotten(mode);
    away.local.save("Note", { uuid: "local", title: "from before there was sync" }, ctx);
    await away.local.persist(ctx);
    await away.sync();
    expect(await uuids(away)).toEqual(["local", "n2", "n3"]);
  });

  it("a pull without `holds`, as clients up to 3.0.0-rc.9 send it, is served as ever", async () => {
    const { target, adapter } = await forgotten(mode);
    expect((await target.pull(null, ctx)).reset).toBeUndefined();
    const transport = new InProcessTransport(adapter);
    const old = await transport.request({ method: "pull", params: { cursor: "3" } }, ctx);
    // Its cursor is from before the removal: told so, and given what follows all the same.
    expect(old.result).toMatchObject({ reset: true, changes: [{ uuid: "n2" }, { uuid: "n3" }] });
  });
});

describe("a record the server refused without a word on what it holds", () => {
  it("stays when its device starts over", async () => {
    const { a, away, target } = await forgotten("plain");
    // A model the server doesn't serve: refused, and the copy here is all there is.
    away.backend.save("Private", { uuid: "p1", text: "mine" }, ctx);
    await away.backend.persist(ctx);
    await away.sync();
    expect(away.heard).toEqual(["rejected FORBIDDEN p1"]);
    later(100);
    await a.remove("n2");
    await a.sync();
    later(100);
    await a.edit("n3", { title: "t9" });
    await a.sync();
    await target.compact({ keepRemovalsMs: 30 * DAY });
    await away.sync();
    expect(await uuids(away)).toEqual(["n3"]);
    expect(await away.backend.query({ model: "Private", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx)).toHaveLength(1);
  });
});

describe("compacting a field-level log", () => {
  it("drops a change each field of which later ones have at least as new, and brings nobody apart", async () => {
    const { remote, target } = serve("field");
    const [a, b] = [open(remote, "A", "field"), open(remote, "B", "field")];
    await a.notes.create({ uuid: "n1", title: "t0", body: "b0" });
    await settle([a, b], 1);
    for (let i = 1; i <= 5; i++) {
      await a.edit("n1", { title: `t${i}` });
      await a.sync();
    }
    await b.edit("n1", { body: "from B" }); // without A's titles
    await settle([b, a], 1);
    expect(await target.history("Note", "n1")).toHaveLength(7);
    expect(await target.compact()).toBe(5);
    const fresh = open(remote, "C", "field");
    await fresh.sync();
    for (const replica of [a, b, fresh]) expect(await replica.rows()).toEqual([{ uuid: "n1", title: "t5", body: "from B" }]);
  });
});

describe("numbers after a log's end was forgotten", () => {
  it("aren't given out again to a build without a sequence yet", async () => {
    const store = new SQLiteBackend(new DatabaseSync(":memory:"));
    const v = (day: number) => `${String(START + day * DAY).padStart(15, "0")}:000000:A`;
    const target = new BackendSyncTarget(store);
    const push = (uuid: string, kind: "saved" | "removed", version: string) =>
      target.push([{ model: "Note", uuid, kind, version, record: { uuid, _version: version, ...(kind === "removed" ? { _deleted: true } : {}) } }], ctx);
    await push("n1", "saved", v(-100));
    await push("n1", "removed", v(-99));
    const { cursor } = await target.pull(null, ctx);
    expect(await target.compact({ keepRemovalsMs: 30 * DAY })).toBe(2);
    // The log is empty; as if the sequence had never been stored.
    store.remove("_object_repository_sequences", { uuid: "__sync_changes__.seq" }, ctx);
    await store.persist(ctx);
    const again = new BackendSyncTarget(store);
    await again.push([{ model: "Note", uuid: "n2", kind: "saved", version: v(0), record: { uuid: "n2", _version: v(0) } }], ctx);
    expect((await again.pull(cursor, ctx)).changes.map((change) => change.uuid)).toEqual(["n2"]);
  });
});
