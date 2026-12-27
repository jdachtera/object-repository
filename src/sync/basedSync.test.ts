/**
 * Based mode: every pushed change names the server version it was made from, a compare-and-set target
 * takes it only while the record still stands there, and merges or refuses otherwise. No client
 * overwrites an edit it never saw; a refused edit stays on its client, held, until it saves again.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend, UniqueConstraintError } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import type { JsonObject } from "../core/types.js";
import { RESERVED_RECORD_FIELDS, SYSTEM_CONTEXT } from "../core/types.js";
import type { SyncChange, SyncTarget } from "../core/SyncTarget.js";
import { SyncBackend, type SyncConflict } from "./SyncBackend.js";
import { BackendSyncTarget, type BackendSyncTargetOptions, type SyncMerge } from "./BackendSyncTarget.js";
import { RemoteSyncTarget } from "./RemoteSyncTarget.js";
import { SyncTargetAdapter } from "../transport/SyncTargetAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { all } from "../expressions/index.js";
import type { QueryPlan } from "../core/QueryPlan.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const ctx = SYSTEM_CONTEXT;
const allNotes: QueryPlan = { model: "Note", where: all().serialize(), order: [], paging: { start: 0 } };

const data = (record: JsonObject | null | undefined): JsonObject =>
  Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => !RESERVED_RECORD_FIELDS.has(key)));

/** Three-way per field: a field one side left as it was takes the other's; both changed it differently: no merge. */
const byField: SyncMerge = ({ base, ours, theirs }) => {
  if (ours.kind === "removed" || theirs.kind === "removed") return null;
  const b = data(base), o = data(ours.record), t = data(theirs.record);
  const out: JsonObject = {};
  for (const field of new Set([...Object.keys(b), ...Object.keys(o), ...Object.keys(t)])) {
    const [bv, ov, tv] = [JSON.stringify(b[field]), JSON.stringify(o[field]), JSON.stringify(t[field])];
    if (ov === tv || ov === bv) { if (t[field] !== undefined) out[field] = t[field]!; }
    else if (tv === bv) { if (o[field] !== undefined) out[field] = o[field]!; }
    else return null;
  }
  return out;
};

function server(options: { merge?: SyncMerge; store?: Backend; wire?: boolean } = {}) {
  const target = new BackendSyncTarget(options.store ?? new InMemoryBackend(), { compareAndSet: true, merge: options.merge });
  const remote: SyncTarget = options.wire === false ? target : new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models: null })));
  return { target, remote };
}

function device(remote: SyncTarget, nodeId: string, conflicts: SyncConflict[] = []) {
  return new SyncBackend({ local: new InMemoryBackend(), remote, nodeId, based: true, onConflict: (c) => void conflicts.push(c) });
}

const note = async (d: SyncBackend, uuid = "n1") => data((await d.query(allNotes, ctx)).find((n) => n.uuid === uuid));
const write = async (d: SyncBackend, record: JsonObject) => {
  d.save("Note", { ...record }, ctx);
  await d.persist(ctx);
};

/** A and B both hold n1 = { title: "t", body: "b" } from the server. */
async function shared(remote: SyncTarget, conflicts: SyncConflict[] = []) {
  const a = device(remote, "A");
  const b = device(remote, "B", conflicts);
  await write(a, { uuid: "n1", title: "t", body: "b" });
  await a.reconcile(ctx);
  await b.reconcile(ctx);
  return { a, b };
}

describe("based sync (compare and set)", () => {
  it("merges two edits of one record made from the same base; both clients end on the merge", async () => {
    const { remote } = server({ merge: byField });
    const { a, b } = await shared(remote);
    await write(a, { uuid: "n1", title: "A's title", body: "b" });
    await write(b, { uuid: "n1", title: "t", body: "B's body" });
    await a.reconcile(ctx);
    await b.reconcile(ctx); // B's push missed A's: the server merges them and answers the merge
    expect(await note(b)).toEqual({ uuid: "n1", title: "A's title", body: "B's body" });
    await a.reconcile(ctx);
    expect(await note(a)).toEqual({ uuid: "n1", title: "A's title", body: "B's body" });
  });

  it("refuses an edit that missed one and does not merge; it stays on its client, held, until saved again", async () => {
    const conflicts: SyncConflict[] = [];
    const { remote } = server({ merge: byField });
    const { a, b } = await shared(remote, conflicts);
    await write(a, { uuid: "n1", title: "A", body: "b" });
    await write(b, { uuid: "n1", title: "B", body: "b" });
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    expect(await note(b)).toEqual({ uuid: "n1", title: "B", body: "b" }); // kept, not overwritten
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.local?.title).toBe("B");
    expect(data(conflicts[0]!.theirs?.record).title).toBe("A");
    expect(await note(a)).toEqual({ uuid: "n1", title: "A", body: "b" }); // A's edit stands on the server

    // A edits again: B's held copy is left alone by the pull.
    await write(a, { uuid: "n1", title: "A2", body: "b" });
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    expect((await note(b)).title).toBe("B");

    // B resolves and saves: pushed from the server's version it last heard of (A), which moved on to A2 —
    // the per-field merge of base A, ours, theirs A2 still conflicts on the title.
    await write(b, { uuid: "n1", title: "B resolved", body: "b" });
    await b.reconcile(ctx);
    expect(conflicts).toHaveLength(2);
    expect(data(conflicts[1]!.theirs?.record).title).toBe("A2");

    // Saved again from A2: taken.
    await write(b, { uuid: "n1", title: "B final", body: "b" });
    await b.reconcile(ctx);
    await a.reconcile(ctx);
    expect((await note(a)).title).toBe("B final");
    expect((await note(b)).title).toBe("B final");
    expect(conflicts).toHaveLength(2);
  });

  it("without a merge hook, every edit that missed one is refused", async () => {
    const conflicts: SyncConflict[] = [];
    const { remote } = server();
    const { a, b } = await shared(remote, conflicts);
    await write(a, { uuid: "n1", title: "A", body: "b" });
    await write(b, { uuid: "n1", title: "t", body: "B" });
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    expect(conflicts).toHaveLength(1);
    expect(await note(b)).toEqual({ uuid: "n1", title: "t", body: "B" });
  });

  it("a pull never replaces a record with local changes still to push", async () => {
    const { remote } = server();
    const { a, b } = await shared(remote);
    await write(a, { uuid: "n1", title: "A", body: "b" });
    await a.reconcile(ctx);
    await write(b, { uuid: "n1", title: "t", body: "B" });
    await b.reconcile(ctx); // pulls A's change first, then pushes (refused: no merge hook)
    expect((await note(b)).body).toBe("B");
  });

  it("takes an edit from the current version even when its client's clock is behind, restamped past the stored one", async () => {
    const { remote } = server();
    const { a, b } = await shared(remote);
    await write(a, { uuid: "n1", title: "A", body: "b" });
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    // A clock far in the past on B: its version sorts below A's, but its base is A's version.
    const slow = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "S", based: true });
    await slow.reconcile(ctx);
    const realNow = Date.now;
    Date.now = () => realNow() - 3_600_000;
    try {
      (slow as unknown as { hlc: { reset(): void } }).hlc.reset();
      await write(slow, { uuid: "n1", title: "slow", body: "b" });
    } finally {
      Date.now = realNow;
    }
    await slow.reconcile(ctx);
    await a.reconcile(ctx);
    expect((await note(a)).title).toBe("slow");
    expect((await note(slow)).title).toBe("slow");
  });

  it("refuses a removal that missed an edit, and an edit that missed a removal", async () => {
    const conflicts: SyncConflict[] = [];
    const { remote } = server({ merge: byField });
    const { a, b } = await shared(remote, conflicts);
    a.remove("Note", { uuid: "n1" }, ctx);
    await a.persist(ctx);
    await write(b, { uuid: "n1", title: "B", body: "b" });
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.theirs?.kind).toBe("removed");
    expect((await note(b)).title).toBe("B");
    expect(await a.query(allNotes, ctx)).toHaveLength(0);
  });

  it("pushes the latest of several queued changes of one record, from its base", async () => {
    const pushed: SyncChange[][] = [];
    const { target } = server({ wire: false });
    const spy: SyncTarget = {
      pull: (c, x, o) => target.pull(c, x, o),
      push: (changes, x) => { pushed.push(changes); return target.push(changes, x); },
    };
    const a = device(spy, "A");
    await write(a, { uuid: "n1", title: "1" });
    await write(a, { uuid: "n1", title: "2" });
    await write(a, { uuid: "n1", title: "3" });
    await a.reconcile(ctx);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.map((c) => [data(c.record).title, c.base])).toEqual([["3", null]]);
    await write(a, { uuid: "n1", title: "4" });
    await a.reconcile(ctx);
    expect(pushed[1]![0]!.base).toBe(pushed[0]![0]!.version);
  });

  it("keeps a client without bases last-write-wins on the same target", async () => {
    const { remote } = server();
    const { a } = await shared(remote);
    const lww = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "L" });
    await lww.reconcile(ctx);
    lww.save("Note", { uuid: "n1", title: "lww", body: "b" }, ctx);
    await lww.persist(ctx);
    await lww.reconcile(ctx);
    await a.reconcile(ctx);
    expect((await note(a)).title).toBe("lww");
  });

  it("works over a durable SQLite store, and a fresh target over it still merges from the logged base", async () => {
    const db = new DatabaseSync(":memory:");
    const first = server({ merge: byField, store: new SQLiteBackend(db) });
    const { a, b } = await shared(first.remote);
    await write(a, { uuid: "n1", title: "A", body: "b" });
    await write(b, { uuid: "n1", title: "t", body: "B" });
    await a.reconcile(ctx);
    // The server restarts between A's push and B's.
    const second = server({ merge: byField, store: new SQLiteBackend(db) });
    const b2 = b as unknown as { remote: SyncTarget };
    b2.remote = second.remote;
    await b.reconcile(ctx);
    expect(await note(b)).toEqual({ uuid: "n1", title: "A", body: "B" });
  });

  it("stamps what only the server sets, and the client holds the stamped record", async () => {
    const target = new BackendSyncTarget(new InMemoryBackend(), {
      compareAndSet: true,
      stamp: ({ record, current, ctx: c }) => ({ ...record, rev: Number(current?.record?.rev ?? 0) + 1, by: String(c.identity?.id ?? "?") }),
    });
    const who = { ...ctx, identity: { id: "otto", roles: [] } };
    const a = new SyncBackend({ local: new InMemoryBackend(), remote: target, nodeId: "A", based: true });
    await write(a, { uuid: "n1", title: "1", rev: 99, by: "me" });
    await a.reconcile(who);
    expect(await note(a)).toMatchObject({ title: "1", rev: 1, by: "otto" });
    await write(a, { uuid: "n1", title: "2" });
    await a.reconcile(who);
    expect(await note(a)).toMatchObject({ title: "2", rev: 2 });
  });

  describe("a change that names no base", () => {
    const by = { ...ctx, identity: { id: "otto" } };
    const stamp: BackendSyncTargetOptions["stamp"] = ({ record, current, ctx: c }) => ({
      ...record,
      rev: Number(current?.record?.rev ?? 0) + 1,
      by: String(c.identity?.id ?? "?")
    });
    const devices = (fieldLevel: boolean, options: BackendSyncTargetOptions = { compareAndSet: true }) => {
      const target = new BackendSyncTarget(new InMemoryBackend(), { stamp, ...options });
      const remote = new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models: null })));
      const [a, b] = ["A", "B"].map(
        (nodeId) => new SyncBackend({ local: new InMemoryBackend(), remote, nodeId, fieldLevel })
      ) as [SyncBackend, SyncBackend];
      const standing = async () => (await target.standing([{ model: "Note", uuid: "n1" }], ctx)).at(-1)!.record!;
      return { target, a, b, standing };
    };

    it.each([
      ["as a whole", false],
      ["field by field", true]
    ])("is stamped as well, synced %s, and its device holds what is stored", async (_how, fieldLevel) => {
      for (const options of [{ compareAndSet: true }, {}]) {
        const { a, b, standing } = devices(fieldLevel, options);
        await write(a, { uuid: "n1", title: "1", rev: 99, by: "me" });
        await a.reconcile(by);
        expect(await note(a)).toEqual({ uuid: "n1", title: "1", rev: 1, by: "otto" });
        await b.reconcile(ctx);
        await write(b, { ...(await note(b)), title: "2", by: "nobody" });
        await b.reconcile({ ...ctx, identity: { id: "ida" } });
        await a.reconcile(by);
        const second = { uuid: "n1", title: "2", rev: 2, by: "ida" };
        for (const held of [await note(a), await note(b), data(await standing())]) expect(held).toEqual(second);
        // Two at once: what each set stays, and who wrote last.
        await write(a, { ...(await note(a)), title: "3" });
        await new Promise((resolve) => setTimeout(resolve, 5));
        await write(b, { ...(await note(b)), body: "3" });
        await a.reconcile(by);
        await b.reconcile({ ...ctx, identity: { id: "ida" } });
        await a.reconcile(by);
        const last = { uuid: "n1", title: fieldLevel ? "3" : "2", body: "3", rev: 4, by: "ida" };
        for (const held of [await note(a), await note(b), data(await standing())]) expect(held).toEqual(last);
      }
    });

    it("can't say what the server says by a version of its own choosing", async () => {
      const { target, standing } = devices(true);
      const adapter = new SyncTargetAdapter({ target, models: null });
      const from = Date.now(); // a change's own stamp isn't to be a millisecond before that of a field
      const at = (offset: number) => `${String(from + offset).padStart(15, "0")}:000000:x`;
      const push = async (version: string, record: JsonObject, fieldVersions: Record<string, string>, more: Partial<SyncChange> = {}) => {
        const change = { model: "Note", uuid: "n1", kind: "saved", version, record: { uuid: "n1", ...record }, fieldVersions, ...more };
        const answer = await adapter.handle({ method: "push", params: { changes: [change] } as never }, by);
        expect(answer).toMatchObject({ ok: true, result: { acknowledged: ["n1"] } });
      };
      const [now, soon] = [at(0), at(200_000)];
      await push(soon, { title: "1", by: "forged", rev: 7 }, { title: now, by: soon, rev: soon });
      expect(await standing()).toMatchObject({ title: "1", by: "otto", rev: 1 });
      await push(soon, { title: "1", by: "forged", rev: 7 }, { title: now, by: soon, rev: soon }); // the same again
      expect(await standing()).toMatchObject({ rev: 1 });
      await push(at(250_000), { by: "forged" }, { by: at(250_000) }, { base: null });
      expect(await standing()).toMatchObject({ title: "1", by: "otto" });
      await push(at(260_000), { title: "2" }, { title: at(1), by: at(260_000) }); // left out, it isn't unset
      expect(await standing()).toMatchObject({ title: "2", by: "otto" });
      expect(String((await standing())._version) < at(300_000)).toBe(true);
    });

    it("is stored under a version its device's next edit goes over, also one of the same millisecond", async () => {
      const { target } = devices(false);
      const version = "001700000000001:000000:A";
      const changes = [{ model: "Note", uuid: "n1", kind: "saved" as const, version, record: { uuid: "n1", by: "forged" } }];
      const { acknowledged, conflicts } = await target.push(changes, by);
      expect([acknowledged, conflicts.map(({ record }) => data(record))]).toEqual([["n1"], [{ uuid: "n1", by: "otto", rev: 1 }]]);
      const inTurn = [version, conflicts[0]!.version, "001700000000001:000001:A"];
      expect(inTurn).toEqual([...inTurn].sort());
      // Pushed again after a lost answer, it is what is stored; beside others in an all-or-nothing push too.
      expect(await target.push(changes, by)).toEqual({ acknowledged: ["n1"], conflicts });
      const whole = devices(false, { compareAndSet: true, atomic: () => true }).target;
      await whole.push(changes, by);
      const both = await whole.push([...changes, { ...changes[0]!, uuid: "n2", record: { uuid: "n2" } }], by);
      expect(both).toMatchObject({ acknowledged: ["n1", "n2"], conflicts: [{ uuid: "n1" }, { uuid: "n2" }] });
      expect((await target.history("Note", "n1")).length).toBe(1);
    });
  });

  it("commits writes queued by beforeCommit with the log, and none of them when the push fails", async () => {
    const db = new DatabaseSync(":memory:");
    const store = new SQLiteBackend(db);
    store.registerModel("Head", [{ name: "title", fields: [{ path: "title" }], unique: true }]);
    let fail: string | bigint | null = null;
    const target = new BackendSyncTarget(store, {
      compareAndSet: true,
      beforeCommit: (accepted, c) => {
        if (fail !== null) store.save("Head", { uuid: "other", title: fail as string }, c);
        for (const change of accepted) store.save("Head", { uuid: change.uuid, title: change.record?.title ?? null }, c);
      },
    });
    const refused: string[] = [];
    const a = new SyncBackend({ local: new InMemoryBackend(), remote: target, nodeId: "A", based: true, onRejected: ({ code }) => void refused.push(code) });
    await write(a, { uuid: "n1", title: "kept" });
    await a.reconcile(ctx);
    const heads = () => store.query({ model: "Head", where: all().serialize(), order: [], paging: { start: 0 } }, ctx);
    expect((await heads()).map((h) => h.title)).toEqual(["kept"]);
    fail = 1n; // a write that breaks the commit: neither the log nor the head moves
    await write(a, { uuid: "n1", title: "lost" });
    await expect(a.reconcile(ctx)).rejects.toThrow();
    expect((await heads()).map((h) => h.title)).toEqual(["kept"]);
    fail = "kept"; // a unique title that is taken: nor do they, and the change is refused
    await a.reconcile(ctx);
    expect(refused).toEqual(["UNIQUE_CONSTRAINT"]);
    expect((await heads()).map((h) => h.title)).toEqual(["kept"]);
    expect(await target.history("Note", "n1")).toHaveLength(1);
  });

  it("a small push doesn't become a large one by what it is merged with", async () => {
    const { target } = server({ merge: byField, wire: false });
    const v = (at: number) => `${String(1_700_000_000_000 + at).padStart(15, "0")}:000000:d${at}`;
    const change = (at: number, base: number | null, record: JsonObject): SyncChange => ({
      model: "Note", uuid: "n1", kind: "saved", version: v(at), base: base === null ? null : v(base), record: { uuid: "n1", ...record }
    });
    await target.push([change(1, null, {})], ctx);
    await target.push([change(2, 1, { body: "x".repeat(8 * 1024 * 1024) })], ctx);
    // Each is the whole record once it is merged: forty of them, of a hundred bytes, came to 320 MB, stored and in memory.
    const pushed = await target.push(Array.from({ length: 40 }, (_, i) => change(10 + i, 1, { [`f${i}`]: i })), ctx);
    expect(pushed.merged!.length).toBeLessThan(10);
    expect(new Set(pushed.rejected!.map(({ code }) => code))).toEqual(new Set(["TOO_MANY_CHANGES"]));
    expect(pushed.merged!.length + pushed.rejected!.length).toBe(40);
    // What wasn't merged is pushed again.
    const again = await target.push([change(49, 1, { f39: 39 })], ctx);
    expect(again.merged![0]!.record).toMatchObject({ f0: 0, f39: 39 });
  });

  it("nor one a stamp hook looks at a large record for with each change", async () => {
    let calls = 0;
    const target = new BackendSyncTarget(new InMemoryBackend(), { stamp: ({ record }) => (calls++, { ...record, who: "server" }) });
    const v = (at: number) => `${String(1_700_000_000_000 + at).padStart(15, "0")}:000000:d`;
    const change = (at: number, record: JsonObject): SyncChange => ({
      model: "Note", uuid: "n1", kind: "saved", version: v(at), record: { uuid: "n1", ...record },
      fieldVersions: Object.fromEntries(Object.keys(record).map((name) => [name, v(at)]))
    });
    await target.push([change(1, { body: "x".repeat(8 * 1024 * 1024) })], ctx);
    const pushed = await target.push(Array.from({ length: 40 }, (_, i) => change(10 + i, { [`f${i}`]: i, who: "me" })), ctx);
    expect(calls).toBeLessThan(10);
    expect(pushed.acknowledged.length + pushed.rejected!.length).toBe(40);
    expect(new Set(pushed.rejected!.map(({ code }) => code))).toEqual(new Set(["TOO_MANY_CHANGES"]));
    const [stands] = await target.standing([{ model: "Note", uuid: "n1" }], ctx);
    expect(stands!.record).toMatchObject({ f0: 0, who: "server" });
    // One of each record is looked at whatever it holds.
    const each = Array.from({ length: 5 }, (_, i) => ({ ...change(60, { body: "x".repeat(4 * 1024 * 1024) }), uuid: `m${i}` }));
    expect((await target.push(each, ctx)).rejected).toBeUndefined();
  });

  it("a push of records that hand a unique value on to each other takes no commit for each pair of them", async () => {
    const store = new InMemoryBackend();
    store.registerModel("Current", [{ name: "name", fields: [{ path: "name" }], unique: true }]);
    let commits = 0;
    const beforeCommit = (accepted: readonly SyncChange[]): void => {
      commits++;
      for (const { uuid, record } of accepted) store.save("Current", { uuid, name: record!.name! }, ctx);
    };
    const target = new BackendSyncTarget(store, { beforeCommit });
    const names = async () => (await store.query({ ...allNotes, model: "Current" }, ctx)).map(({ name }) => Number(name)).sort((a, b) => a - b);
    const all = Array.from({ length: 80 }, (_, i) => i);
    const push = (order: readonly number[], by: number) =>
      target.push(order.map((i) => ({ model: "Note", uuid: `n${i}`, kind: "saved", version: `v${by}`, record: { uuid: `n${i}`, name: i + by } })), ctx);
    await push(all, 0);
    for (const [by, order] of [[1, all], [2, [...all].reverse()]] as const) {
      commits = 0;
      const { acknowledged, rejected } = await push(order, by);
      expect([acknowledged.length, rejected, await names()]).toEqual([80, undefined, all.map((i) => i + by)]);
      expect(commits).toBeLessThan(400); // (6,400: with the last of them first, one more fits each time round)
    }
    // In an order made for it that still goes on for long: it ends all the same, and says what isn't stored.
    const from = Date.now();
    const zigzag = all.map((i) => (i % 2 ? (79 - i) / 2 : 79 - (79 - 1 - i) / 2));
    const { acknowledged, rejected } = await push(zigzag, 3);
    expect(acknowledged.length + (rejected?.length ?? 0)).toBe(80);
    expect(Date.now() - from).toBeLessThan(15_000);
  });

  it("a push that fails for good fails at once, and holds up no other", async () => {
    const store = new InMemoryBackend();
    const persist = store.persist.bind(store);
    store.persist = (context) => (blocked ? Promise.reject(new UniqueConstraintError("__sync_changes__", ["parent"])) : persist(context));
    let blocked = false;
    const { target } = server({ store, wire: false });
    await target.push([{ model: "Note", uuid: "n1", kind: "saved", version: "1", record: { uuid: "n1" } }], ctx);
    blocked = true;
    const began = Date.now();
    await expect(target.push([{ model: "Note", uuid: "n1", kind: "saved", version: "2", record: { uuid: "n1" } }], ctx)).rejects.toThrow("Unique constraint");
    expect(Date.now() - began).toBeLessThan(5_000); // (it was tried for ten seconds)
  });

  it("compares and sets across processes: two hubs over one store never both take a change from one version", async () => {
    const store = new InMemoryBackend();
    // Both hubs read the record before either commits: the second commit must fail and be tried again.
    let waiting: (() => void) | null = null;
    let gate = false;
    const barrier = async () => {
      if (!gate) return;
      if (waiting) { const release = waiting; waiting = null; gate = false; release(); }
      else await new Promise<void>((resolve) => (waiting = resolve));
    };
    const one = new BackendSyncTarget(store, { compareAndSet: true, beforeCommit: barrier });
    const two = new BackendSyncTarget(store, { compareAndSet: true, beforeCommit: barrier });
    const first = await one.push([{ model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", title: "t" }, version: "000000000000010:000000:A", base: null }], ctx);
    expect(first.acknowledged).toEqual(["n1"]);
    const from = "000000000000010:000000:A";
    gate = true;
    const [x, y] = await Promise.all([
      one.push([{ model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", title: "A" }, version: "000000000000020:000000:A", base: from }], ctx),
      two.push([{ model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", title: "B" }, version: "000000000000021:000000:B", base: from }], ctx),
    ]);
    const taken = [x, y].filter((r) => r.acknowledged.length);
    const refused = [x, y].filter((r) => r.rejected?.length);
    expect(taken).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.rejected![0]!.code).toBe("STALE_BASE");
    const log = await one.pull("0", ctx);
    expect(log.changes.map((c) => data(c.record).title)).toEqual(["t", taken[0] === x ? "A" : "B"]);
  });

  it("a first pull gets each record's current change; a partition pulls only its own, without stalling on the others' numbers", async () => {
    const target = new BackendSyncTarget(new InMemoryBackend(), {
      compareAndSet: true,
      partition: { of: (change) => String(change.record?.ad ?? ""), scope: (c) => (c.scope?.ad as string | undefined) ?? null },
    });
    const inAd = (ad: string) => ({ ...ctx, scope: { ad } });
    const x = new SyncBackend({ local: new InMemoryBackend(), remote: target, nodeId: "X", based: true });
    for (const title of ["1", "2", "3"]) {
      await write(x, { uuid: "x1", ad: "x", title });
      await x.reconcile(inAd("x"));
    }
    const y = new SyncBackend({ local: new InMemoryBackend(), remote: target, nodeId: "Y", based: true });
    await write(y, { uuid: "y1", ad: "y", title: "y" });
    await y.reconcile(inAd("y"));

    const first = await target.pull(null, inAd("x"), {});
    expect(first.changes.map((c) => [c.uuid, data(c.record).title])).toEqual([["x1", "3"]]);
    await write(x, { uuid: "x1", ad: "x", title: "4" });
    await x.reconcile(inAd("x"));
    await write(y, { uuid: "y1", ad: "y", title: "y2" });
    await y.reconcile(inAd("y"));
    const next = await target.pull(first.cursor, inAd("x"), {});
    expect(next.changes.map((c) => data(c.record).title)).toEqual(["4"]);
    expect(next.cursor).not.toContain("|"); // the other partition's numbers are no gaps
    const fresh = new SyncBackend({ local: new InMemoryBackend(), remote: target, nodeId: "F", based: true });
    await fresh.reconcile(inAd("y"));
    expect((await fresh.query(allNotes, ctx)).map((n) => n.title)).toEqual(["y2"]);
  });

  it("stores nothing of an atomic push when one of its changes is refused, and keeps every record's history", async () => {
    const target = new BackendSyncTarget(new InMemoryBackend(), { compareAndSet: true, atomic: (c) => c.scope?.atomic === true });
    const v = (n: number, node = "S") => `${String(n).padStart(15, "0")}:000000:${node}`;
    const put = (uuid: string, title: string, version: string, base: string | null): SyncChange => ({ model: "Note", uuid, kind: "saved", record: { uuid, title }, version, base });
    await target.push([put("n1", "1", v(1), null), put("n2", "1", v(1), null)], ctx);
    const atomic = { ...ctx, scope: { atomic: true } };
    const r = await target.push([put("n1", "2", v(2), v(1)), put("n2", "2", v(2), v(0))], atomic);
    expect(r.acknowledged).toEqual([]);
    expect(r.rejected!.map((x) => [x.uuid, x.code])).toEqual([["n2", "STALE_BASE"], ["n1", "NOT_APPLIED"]]);
    expect((await target.history("Note", "n1")).map((c) => data(c.record).title)).toEqual(["1"]);
    await target.push([put("n1", "2", v(2), v(1))], atomic);
    await target.push([put("n1", "3", v(3), v(2))], ctx);
    expect((await target.history("Note", "n1")).map((c) => data(c.record).title)).toEqual(["3", "2", "1"]);
    expect((await target.history("Note", "n1", { limit: 2 })).map((c) => data(c.record).title)).toEqual(["3", "2"]);
  });

  it("a record pushed into the target in-process (no adapter) reaches a client with its version", async () => {
    const target = new BackendSyncTarget(new InMemoryBackend(), { compareAndSet: true });
    const version = "000000000000005:000000:imp";
    await target.push([{ model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", title: "old" }, version, base: null }], ctx);
    expect((await target.history("Note", "n1"))[0]!.record?._version).toBe(version);
    const a = device(target, "A");
    await a.reconcile(ctx);
    expect((await a.query(allNotes, ctx))[0]!._version).toBe(version);
  });

  it("refuses based mode with field-level sync", () => {
    const { remote } = server();
    expect(() => new SyncBackend({ local: new InMemoryBackend(), remote, based: true, fieldLevel: true })).toThrow(/based/);
  });
});
