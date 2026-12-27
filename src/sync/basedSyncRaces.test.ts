/**
 * Based mode while things happen at once: edits made during a pull or a push, answers that get lost,
 * clocks set back, and hubs in several processes writing one log. None of it may overwrite an edit its
 * author never saw, lose a change on a pull, or make a conflict of a client's own edit.
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import { RESERVED_RECORD_FIELDS, SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { SyncChange, SyncPullResult, SyncTarget } from "../core/SyncTarget.js";
import { SyncBackend, type SyncConflict } from "./SyncBackend.js";
import { BackendSyncTarget, type BackendSyncTargetOptions, type SyncMerge } from "./BackendSyncTarget.js";
import { RemoteSyncTarget } from "./RemoteSyncTarget.js";
import { SyncTargetAdapter, type SyncTargetAdapterOptions } from "../transport/SyncTargetAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { all, eq } from "../expressions/index.js";
import { relationToOne, text } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const ctx = SYSTEM_CONTEXT;
const plan = (model: string) => ({ model, where: all().serialize(), order: [], paging: { start: 0 } });
const data = (record: JsonObject | null | undefined): JsonObject =>
  Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => !RESERVED_RECORD_FIELDS.has(key)));
const v = (n: number, node = "S"): string => `${String(n).padStart(15, "0")}:000000:${node}`;
const put = (uuid: string, title: string, version: string, base?: string | null, extra: JsonObject = {}): SyncChange => ({
  model: "Note", uuid, kind: "saved", record: { uuid, title, ...extra }, version, ...(base !== undefined ? { base } : {})
});

/** Three-way per field; `null` where both sides changed one differently. */
const byField: SyncMerge = ({ base, ours, theirs }) => {
  const b = data(base), o = data(ours.record), t = data(theirs.record);
  const out: JsonObject = {};
  for (const field of new Set([...Object.keys(b), ...Object.keys(o), ...Object.keys(t)])) {
    if (o[field] === t[field] || o[field] === b[field]) { if (t[field] !== undefined) out[field] = t[field]!; }
    else if (t[field] === b[field]) { if (o[field] !== undefined) out[field] = o[field]!; }
    else return null;
  }
  return out;
};

function hub(options: BackendSyncTargetOptions = {}, adapter: Partial<SyncTargetAdapterOptions> = {}) {
  const target = new BackendSyncTarget(new InMemoryBackend(), { compareAndSet: true, ...options });
  const remote: SyncTarget = new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models: null, ...adapter })));
  const title = async (uuid = "n1") => data((await target.latest("Note", uuid, ctx))?.record).title;
  return { target, remote, title };
}

function device(remote: SyncTarget, nodeId: string, options: { conflicts?: SyncConflict[]; local?: Backend } = {}) {
  return new SyncBackend({ local: options.local ?? new InMemoryBackend(), remote, nodeId, based: true, onConflict: (c) => void options.conflicts?.push(c) });
}
const edit = (d: SyncBackend, record: JsonObject) => d.save("Note", { ...record }, ctx);
const write = async (d: SyncBackend, record: JsonObject) => { edit(d, record); await d.persist(ctx); };
const note = async (d: SyncBackend) => data((await d.query(plan("Note"), ctx))[0]);

/** A backend that calls `before[method]` / `after[method]` once around the next call of it (`null`d first). */
type Hooks = Partial<Record<"query" | "queryUuids" | "persist", ((...args: never[]) => unknown) | null>>;
function around(inner: Backend, before: Hooks, after: Hooks = {}): Backend {
  return new Proxy(inner, {
    get(target, name) {
      const method = Reflect.get(target, name) as unknown;
      if (typeof method !== "function") return method;
      if (name !== "query" && name !== "queryUuids" && name !== "persist") return method.bind(target);
      return async (...args: never[]) => {
        await before[name]?.(...args);
        const result = await (method as (...args: never[]) => Promise<unknown>).apply(target, args);
        await after[name]?.(...args);
        return result;
      };
    }
  });
}
/** `store`, whose commits take their queue at once and store it when `open` is called, while `hold` is set. */
function lateCommits(store: InMemoryBackend) {
  const gate = { hold: null as Promise<void> | null, open: () => {} };
  const shut = (): void => void (gate.hold = new Promise((resolve) => (gate.open = () => { gate.hold = null; resolve(); })));
  const late = new Proxy(store, {
    get(target, name) {
      const method = Reflect.get(target, name) as unknown;
      if (typeof method !== "function") return method;
      if (name !== "persist") return method.bind(target);
      return async (...args: [typeof ctx]) => {
        if (gate.hold) {
          const mine = target.takePending();
          await gate.hold;
          target.restorePending(mine);
        }
        return target.persist(...args);
      };
    }
  });
  return { gate, shut, late: late as Backend };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** A remote that runs `during` once, after the server took a push and before the client hears its answer. */
function whilePushing(remote: SyncTarget) {
  const slow = { during: null as (() => unknown) | null, lose: false };
  const wrapped: SyncTarget = {
    pull: (c, x, o) => remote.pull(c, x, o),
    push: async (changes, x) => {
      const answer = await remote.push(changes, x);
      const during = slow.during;
      slow.during = null;
      await during?.();
      if (slow.lose) {
        slow.lose = false;
        throw new Error("connection lost");
      }
      return answer;
    }
  };
  return { slow, remote: wrapped };
}

/** A and B hold n1 = { title: "t", body: "b" }, then A's title moves on; B's local store is `local`, its pushes go through `slow`. */
async function aheadOfB(options: { merge?: SyncMerge; local?: Backend } = {}, adapter: Partial<SyncTargetAdapterOptions> = {}) {
  const { target, remote, title } = hub({ merge: options.merge }, adapter);
  const { slow, remote: slowRemote } = whilePushing(remote);
  const conflicts: SyncConflict[] = [];
  const a = device(remote, "A");
  const b = device(slowRemote, "B", { conflicts, local: options.local });
  await write(a, { uuid: "n1", title: "t", body: "b" });
  await a.reconcile(ctx);
  await b.reconcile(ctx);
  await write(a, { uuid: "n1", title: "A's title", body: "b" });
  await a.reconcile(ctx);
  return { target, title, a, b, slow, conflicts };
}

describe("an edit made while a push is under way", () => {
  it("a write that is refused on its way to the queue doesn't leave its record edited for good", async () => {
    const { remote } = hub();
    const conflicts: SyncConflict[] = [];
    // (Over IndexedDB, for time to go by where a pull waits for the edit to be over.)
    const a = device(remote, "A", { conflicts, local: new IndexedDBBackend({ name: "refused-edit", factory: indexedDB }) });
    const b = device(remote, "B");
    const beforeSave = (_model: string, { title }: JsonObject) => {
      if (title === "no") throw new Error("not that");
    };
    const orm = new RepositoryManager({ backend: new HooksBackend(a, { beforeSave }) });
    const notes = orm.define({ name: "Note", properties: { title: text() } });
    const note = relationToOne<{ uuid: string }>({ model: "Note", onDelete: "restrict" });
    const parts = orm.define({ name: "Part", properties: { note } });
    const note1 = notes.createInstance({ uuid: "n1", title: "one" });
    await notes.save(note1).persist();
    await parts.save(parts.createInstance({ uuid: "p1", note: note1 })).persist();
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    const refused: Record<string, () => Promise<unknown>> = {
      "by a relation": () => notes.remove(note1).persist(),
      "by a hook, with others of a transaction": () =>
        orm.transaction(async (tx) => {
          const mine = tx.repository<typeof notes>("Note");
          const held = (await mine.get("n1"))!;
          held.title = "two";
          mine.save(held).save(mine.createInstance({ uuid: "n2", title: "no" }));
        })
    };
    for (const [how, call] of Object.entries(refused)) {
      await expect(call()).rejects.toThrow();
      await write(b, { uuid: "n1", title: how });
      await b.reconcile(ctx);
      const isDone = await Promise.race([a.reconcile(ctx).then(() => true), new Promise((resolve) => setTimeout(resolve, 2000, false))]);
      expect([how, isDone, (await a.query(plan("Note"), ctx)).map((row) => row.title), conflicts]).toEqual([how, true, [how], []]);
    }
  });

  it("is merged with what the server merged into the pushed one", async () => {
    const { target, a, b, slow, conflicts } = await aheadOfB({ merge: byField });
    slow.during = () => write(b, { uuid: "n1", title: "t", body: "B's body, continued" });
    await write(b, { uuid: "n1", title: "t", body: "B's body" });
    await b.reconcile(ctx);
    expect(await note(b)).toEqual({ uuid: "n1", title: "t", body: "B's body, continued" }); // still being edited: left alone
    await b.reconcile(ctx);
    await a.reconcile(ctx);
    const both = { uuid: "n1", title: "A's title", body: "B's body, continued" };
    expect([await note(a), await note(b), data((await target.latest("Note", "n1", ctx))!.record)]).toEqual([both, both, both]);
    expect(conflicts).toEqual([]);
    // Nothing of the record it was merged from is stored.
    expect(Object.keys((await target.latest("Note", "n1", ctx))!)).not.toContain("baseRecord");
  });

  it("over and over: each push is merged from the one before", async () => {
    const { target, b, slow, conflicts } = await aheadOfB({ merge: byField });
    await write(b, { uuid: "n1", title: "t", body: "1" });
    for (const body of ["1 2", "1 2 3", "1 2 3 4"]) {
      slow.during = () => write(b, { uuid: "n1", title: "t", body });
      await b.reconcile(ctx);
    }
    await b.reconcile(ctx);
    expect(data((await target.latest("Note", "n1", ctx))!.record)).toEqual({ uuid: "n1", title: "A's title", body: "1 2 3 4" });
    expect(conflicts).toEqual([]);
  });

  it("belongs to the conflict when the push is refused, and doesn't settle it", async () => {
    const { title, b, slow, conflicts } = await aheadOfB();
    slow.during = () => write(b, { uuid: "n1", title: "B's title, continued", body: "b" });
    await write(b, { uuid: "n1", title: "B's title", body: "b" });
    await b.reconcile(ctx);
    await b.reconcile(ctx);
    expect(await title()).toBe("A's title");
    expect(conflicts.map((c) => [c.local?.title, data(c.theirs?.record).title])).toEqual([["B's title, continued", "A's title"]]);
    await write(b, { uuid: "n1", title: "settled", body: "b" }); // made knowing of it
    await b.reconcile(ctx);
    expect(await title()).toBe("settled");
    expect(conflicts).toHaveLength(1);
  });

  it("belongs to the conflict when it is saved but not yet persisted, or its commit is still under way", async () => {
    for (const committing of [false, true]) {
      const { late, gate, shut } = lateCommits(new InMemoryBackend());
      const { title, b, slow, conflicts } = await aheadOfB({ local: late });
      let commit: Promise<unknown> | null = null;
      slow.during = async () => {
        edit(b, { uuid: "n1", title: "just typed", body: "b" });
        if (!committing) return;
        shut();
        commit = b.persist(ctx);
        await settle();
        gate.hold = null; // the push's own commits go through meanwhile
        setTimeout(gate.open, 20);
      };
      await write(b, { uuid: "n1", title: "B's title", body: "b" });
      await b.reconcile(ctx);
      await commit;
      await b.reconcile(ctx);
      expect([committing, await title()]).toEqual([committing, "A's title"]);
      expect(conflicts.map((c) => c.local?.title)).toEqual(["just typed"]);
    }
  });

  it("is pushed on its own when the pushed one is refused for what it says", async () => {
    const { title, b, slow } = await aheadOfB({ merge: byField }, { policy: { write: (_model, record) => record.body !== "bad" } });
    slow.during = () => write(b, { uuid: "n1", title: "t", body: "good" });
    await write(b, { uuid: "n1", title: "t", body: "bad" });
    await b.reconcile(ctx);
    expect((await note(b)).body).toBe("good");
    await b.reconcile(ctx);
    expect(await note(b)).toEqual({ uuid: "n1", title: "A's title", body: "good" });
    expect(await title()).toBe("A's title");
  });
});

describe("an edit made while a push is under way, and discarded", () => {
  it("leaves the next one made from what is then here", async () => {
    // Typed before the push's answer is stored, or while it is; what the server made of the pushed edit.
    for (const when of ["before", "while"] as const) for (const how of ["merged", "refused"] as const) {
      const before: Hooks = {};
      const policy = { write: (_model: string, record: JsonObject) => record.body !== "bad" };
      const local = around(new InMemoryBackend(), before);
      const { title, b, slow, conflicts } = await aheadOfB({ local, merge: byField }, how === "refused" ? { policy } : {});
      const typing = () => edit(b, { uuid: "n1", title: "never mind", body: "b" });
      slow.during = () => {
        if (when === "before") typing();
        before.persist = () => { before.persist = null; if (when === "while") typing(); else b.discardPending(); };
      };
      await write(b, { uuid: "n1", title: "t", body: how === "refused" ? "bad" : "B's" });
      await b.reconcile(ctx);
      b.discardPending();
      const here = await note(b);
      await write(b, { ...here, body: "B's, continued" });
      await b.reconcile(ctx);
      await b.reconcile(ctx);
      const last = { uuid: "n1", title: "A's title", body: "B's, continued" };
      expect([when, how, await title(), await note(b), conflicts]).toEqual([when, how, "A's title", last, []]);
    }
  });

  it("is no edit to ask about where the server doesn't merge", async () => {
    const before: Hooks = {};
    const policy = { write: (_model: string, record: JsonObject) => record.body !== "bad" };
    const { title, b, slow, conflicts } = await aheadOfB({ local: around(new InMemoryBackend(), before) }, { policy });
    slow.during = () => { before.persist = () => { before.persist = null; edit(b, { uuid: "n1", title: "never mind", body: "b" }); }; };
    await write(b, { uuid: "n1", title: "t", body: "bad" });
    await b.reconcile(ctx);
    b.discardPending();
    expect(await note(b)).toEqual({ uuid: "n1", title: "A's title", body: "b" });
    await write(b, { uuid: "n1", title: "B's, knowing A's", body: "b" });
    await b.reconcile(ctx);
    expect([await title(), conflicts]).toEqual(["B's, knowing A's", []]);
  });
});

describe("a merge hook", () => {
  it("is told where the record was removed and made anew since the edit's base", async () => {
    const told: unknown[] = [];
    for (const refuses of [false, true]) {
      const merge: SyncMerge = (input) => {
        const { base, ours, theirs, removed } = input;
        const bodies = [base, ours.record, theirs.record].map((record) => data(record).body);
        told.push([...bodies, removed && [removed.kind, removed.version === removal]]);
        return refuses && removed ? null : { ...data(theirs.record), body: data(ours.record).body! };
      };
      let removal = "";
      const { target, a, b, conflicts } = await aheadOfB({ merge });
      await write(b, { uuid: "n1", title: "t", body: "B's" });
      await b.reconcile(ctx); // merged with A's title: no removal so far
      await write(b, { uuid: "n1", title: "A's title", body: "B's, continued" });
      await a.reconcile(ctx);
      a.remove("Note", { uuid: "n1" }, ctx);
      await a.persist(ctx);
      await a.reconcile(ctx);
      removal = (await target.latest("Note", "n1", ctx))!.version;
      await write(a, { uuid: "n1", title: "another", body: "a" });
      await a.reconcile(ctx);
      await b.reconcile(ctx);
      expect(told.splice(0)).toEqual([["b", "B's", "b", undefined], ["B's", "B's, continued", "a", ["removed", true]]]);
      expect(await note(b)).toEqual({ uuid: "n1", title: refuses ? "A's title" : "another", body: "B's, continued" });
      expect(conflicts.length).toBe(refuses ? 1 : 0);
    }
  });
});

describe("an edit made while a pull is under way", () => {
  it("keeps its base, whether made before the pulled change is stored or while it is", async () => {
    for (const when of ["before", "while"] as const) {
      const before: Hooks = {};
      const { title, b, conflicts } = await aheadOfB({ local: around(new InMemoryBackend(), before) });
      const typing = () => edit(b, { uuid: "n1", title: "B's title", body: "b" });
      if (when === "before") before.query = (q: { model: string }) => { if (q.model === "_sync_base") { before.query = null; typing(); } };
      // The first commit of the reconcile is the outbox's, the second the pulled change's.
      else { let commits = 0; before.persist = () => { if (++commits === 2) { before.persist = null; typing(); } }; }
      await b.reconcile(ctx);
      await b.reconcile(ctx);
      expect([when, await title(), (await note(b)).title, conflicts.length]).toEqual([when, "A's title", "B's title", 1]);
    }
  });

  it("keeps its base when its commit began before the sync and is still under way", async () => {
    const { late, gate, shut } = lateCommits(new InMemoryBackend());
    const { title, b, conflicts } = await aheadOfB({ local: late });
    shut();
    const commit = write(b, { uuid: "n1", title: "B's title", body: "b" });
    await settle();
    gate.hold = null;
    setTimeout(gate.open, 20);
    await b.reconcile(ctx);
    await commit;
    await b.reconcile(ctx);
    expect([await title(), (await note(b)).title, conflicts.length]).toEqual(["A's title", "B's title", 1]);
  });

  it("doesn't hide the pulled change when it is discarded", async () => {
    const before: Hooks = {};
    const { b, conflicts } = await aheadOfB({ local: around(new InMemoryBackend(), before) });
    before.query = (q: { model: string }) => {
      if (q.model !== "_sync_base") return;
      before.query = null;
      edit(b, { uuid: "n1", title: "never mind", body: "b" });
      queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => b.discardPending()))); // a rolled-back transaction
    };
    await b.reconcile(ctx);
    expect((await note(b)).title).toBe("A's title");
    expect(conflicts).toEqual([]);
  });

  it("leaves the pulled change's version as what the next edit is made from, where it comes to nothing", async () => {
    // Each made while the change is being stored: `typing` in the same turn, `after` once the pull is through.
    const create = (b: SyncBackend, record: JsonObject, insert: "ignore" | "fail") => b.save("Note", record, ctx, undefined, insert);
    const nothing: Record<string, { typing(b: SyncBackend): unknown; after?(b: SyncBackend): unknown }> = {
      "a default that gives way": {
        typing: (b) => {
          create(b, { uuid: "n1", title: "default" }, "ignore");
          return b.persist(ctx);
        }
      },
      "a transaction rolled back": { typing: (b) => edit(b, { uuid: "n1", title: "never mind" }), after: (b) => b.discardPending() },
      "a persist that fails": {
        typing: (b) => {
          edit(b, { uuid: "n1", title: "never mind" });
          create(b, { uuid: "n0", title: "there" }, "fail");
          return expect(b.persist(ctx)).rejects.toThrow(/Unique/);
        }
      }
    };
    for (const [what, { typing, after }] of Object.entries(nothing)) {
      const { target, remote, title } = hub();
      const before: Hooks = {};
      const conflicts: SyncConflict[] = [];
      const [a, b] = [device(remote, "A"), device(remote, "B", { conflicts, local: around(new InMemoryBackend(), before) })];
      await write(b, { uuid: "n0", title: "0" });
      await b.reconcile(ctx);
      await write(a, { uuid: "n1", title: "A's" });
      await a.reconcile(ctx);
      let commits = 0;
      let typed: unknown;
      before.persist = () => { if (++commits === 2) { before.persist = null; typed = typing(b); } };
      const syncing = b.reconcile(ctx);
      await syncing;
      await typed;
      await after?.(b);
      expect([what, commits]).toEqual([what, 2]);
      const row = (await b.query({ ...plan("Note"), where: eq("uuid", "n1").serialize() }, ctx))[0]!;
      expect(data(row)).toEqual({ uuid: "n1", title: "A's" });
      await write(b, { uuid: "n1", title: "B's, knowing A's" });
      await b.reconcile(ctx);
      expect([what, await title(), conflicts.map((c) => c.theirs?.version === row._version)]).toEqual([what, "B's, knowing A's", []]);
      expect((await target.history("Note", "n1")).length).toBe(2);
    }
  });

  it("isn't undone by an older change on the log's way to the client that made it", async () => {
    const { remote } = hub({ merge: byField }, { maxChanges: 1 });
    const a = device(remote, "A");
    let others: (() => Promise<void>) | null = null;
    const b = device({
      pull: (c, x, o) => remote.pull(c, x, o),
      push: async (changes, x) => { await others?.(); others = null; return remote.push(changes, x); }
    }, "B");
    await write(a, { uuid: "n1", title: "t", body: "b" });
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    others = async () => {
      for (const title of ["1", "2", "3"]) {
        await write(a, { uuid: "n1", title, body: "b" });
        await a.reconcile(ctx);
      }
    };
    await write(b, { uuid: "n1", title: "t", body: "B's body" });
    await b.reconcile(ctx); // answered with the merge of all that
    const seen: unknown[] = [];
    b.changes((event) => { if (event.model === "Note") seen.push(data(event.record)); }, ctx);
    await b.reconcile(ctx); // pulls A's three edits and the merge, a page each
    expect(seen).toEqual([]);
    expect(await note(b)).toEqual({ uuid: "n1", title: "3", body: "B's body" });
  });
});

describe("a client's own edits are no conflict", () => {
  it("an edit whose answer was lost is taken once, also when another followed it", async () => {
    for (const stamp of [undefined, ({ record }: { record: JsonObject }) => ({ ...record, by: "server" })]) {
      const { target, remote, title } = hub({ stamp });
      const { slow, remote: flaky } = whilePushing(remote);
      const conflicts: SyncConflict[] = [];
      const a = device(flaky, "A", { conflicts });
      const b = device(remote, "B");
      await write(a, { uuid: "n1", title: "1" });
      await a.reconcile(ctx);
      slow.lose = true;
      await write(a, { uuid: "n1", title: "2" });
      await expect(a.reconcile(ctx)).rejects.toThrow("connection lost");
      await a.reconcile(ctx);
      expect((await target.history("Note", "n1")).map((c) => data(c.record).title)).toEqual(["2", "1"]);

      slow.lose = true;
      await write(a, { uuid: "n1", title: "3" });
      await expect(a.reconcile(ctx)).rejects.toThrow("connection lost");
      await b.reconcile(ctx);
      await write(b, { uuid: "n1", title: "4, by B" });
      await b.reconcile(ctx);
      await a.reconcile(ctx);
      expect([await title(), (await note(a)).title]).toEqual(["4, by B", "4, by B"]);
      expect((await note(a)).by).toBe(stamp && "server");
      expect(conflicts).toEqual([]);
    }
  });

  it("an edit made after one whose answer was lost goes on from it", async () => {
    const { target, remote } = hub({ merge: byField });
    const { slow, remote: flaky } = whilePushing(remote);
    const conflicts: SyncConflict[] = [];
    const a = device(flaky, "A", { conflicts });
    const b = device(remote, "B");
    await write(a, { uuid: "n1", title: "1", body: "b" });
    await a.reconcile(ctx);
    slow.lose = true;
    await write(a, { uuid: "n1", title: "2", body: "b" });
    await expect(a.reconcile(ctx)).rejects.toThrow("connection lost");
    await b.reconcile(ctx);
    await write(b, { uuid: "n1", title: "2", body: "by B" });
    await b.reconcile(ctx);
    await write(a, { uuid: "n1", title: "3", body: "b" });
    await a.reconcile(ctx);
    expect(data((await target.latest("Note", "n1", ctx))!.record)).toEqual({ uuid: "n1", title: "3", body: "by B" });
    expect(conflicts).toEqual([]);
  });

  it("a record made in place of a removed one is taken once, though the server stores it under a stamp of its own", async () => {
    // What happened since the push whose answer was lost: nothing, an edit of the client's own, one by another device, or both.
    const byServer = ({ record }: { record: JsonObject }) => ({ ...record, by: "server" });
    for (const stamp of [undefined, byServer]) for (const since of ["nothing", "own", "other", "both"] as const) {
      const [edited, others] = [since === "own" || since === "both", since === "other" || since === "both"];
      const { target, remote, title } = hub({ stamp, ...(since === "both" ? { merge: byField } : {}) });
      const { slow, remote: flaky } = whilePushing(remote);
      const conflicts: SyncConflict[] = [];
      const [a, b] = [device(flaky, "A", { conflicts }), device(remote, "B")];
      await write(b, { uuid: "n1", title: "0", body: "b" });
      await b.reconcile(ctx);
      b.remove("Note", { uuid: "n1" }, ctx);
      await b.persist(ctx);
      await b.reconcile(ctx);
      a.save("Note", { uuid: "n1", title: "1", body: "b" }, ctx, undefined, "fail"); // knows nothing of that
      await a.persist(ctx);
      slow.lose = true;
      await expect(a.reconcile(ctx)).rejects.toThrow("connection lost");
      if (others) {
        await b.reconcile(ctx);
        await write(b, { ...(await note(b)), body: "by B" });
        await b.reconcile(ctx);
      }
      if (edited) await write(a, { uuid: "n1", title: "2", body: "b" });
      await a.reconcile(ctx);
      await a.reconcile(ctx);
      const want = { uuid: "n1", title: edited ? "2" : "1", body: others ? "by B" : "b" };
      const { by: _by, ...here } = await note(a);
      expect([since, here, conflicts, await title()]).toEqual([since, want, [], want.title]);
      expect((await target.history("Note", "n1")).length).toBe({ nothing: 3, own: 4, other: 4, both: 5 }[since]);
    }
  });

  it("an edit the server merged is taken once, and doesn't undo what others did to it since", async () => {
    // Where both changed a field, the push's: so an edit merged again would win over a later one.
    const pushWins: SyncMerge = ({ base, ours, theirs }) => {
      const [b, o, t] = [data(base), data(ours.record), data(theirs.record)];
      return Object.fromEntries(Object.keys(o).map((field) => [field, o[field] === b[field] ? t[field]! : o[field]!]));
    };
    for (const merge of [byField, pushWins]) {
      const { target, a, b, slow, conflicts } = await aheadOfB({ merge });
      await write(b, { uuid: "n1", title: "t", body: "B's" });
      slow.lose = true;
      await expect(b.reconcile(ctx)).rejects.toThrow("connection lost");
      await a.reconcile(ctx);
      await write(a, { ...(await note(a)), body: "B's, and A's" });
      await a.reconcile(ctx);
      await b.reconcile(ctx);
      const both = { uuid: "n1", title: "A's title", body: "B's, and A's" };
      expect([await note(b), data((await target.latest("Note", "n1", ctx))!.record), conflicts]).toEqual([both, both, []]);
      expect((await target.history("Note", "n1")).length).toBe(4);
    }
  });

  it("an edit made after one the server merged, whose answer was lost, goes on from it", async () => {
    for (const lost of [1, 2]) {
      const { target, a, b, slow, conflicts } = await aheadOfB({ merge: byField });
      let body = "B's";
      for (let i = 0; i < lost; i++) {
        await write(b, { uuid: "n1", title: "t", body });
        slow.lose = true;
        await expect(b.reconcile(ctx)).rejects.toThrow("connection lost");
        body += ", continued";
      }
      await write(b, { uuid: "n1", title: "t", body });
      for (const d of [b, b, a]) await d.reconcile(ctx);
      const both = { uuid: "n1", title: "A's title", body };
      const stored = data((await target.latest("Note", "n1", ctx))!.record);
      expect([lost, await note(a), await note(b), stored, conflicts]).toEqual([lost, both, both, both, []]);
    }
  });

  it("the earlier of two unanswered edits isn't stored over the later one", async () => {
    const { target, remote } = hub({ merge: byField });
    let connection: "works" | "is down" | "loses the answer" = "works";
    const a = device({
      pull: (c, x, o) => target.pull(c, x, o),
      push: async (changes, x) => {
        const answer = connection === "is down" ? null : await target.push(changes, x);
        if (connection !== "works" || !answer) throw new Error(connection);
        return answer;
      }
    }, "A");
    await write(a, { uuid: "n1", title: "0", body: "b" });
    await a.reconcile(ctx);
    for (const how of ["is down", "loses the answer"] as const) {
      connection = how;
      await write(a, { uuid: "n1", title: how, body: "b" });
      await expect(a.reconcile(ctx)).rejects.toThrow(how);
    }
    const b = device(remote, "B");
    await b.reconcile(ctx);
    await write(b, { ...(await note(b)), body: "by B" });
    await b.reconcile(ctx);
    connection = "works";
    await write(a, { uuid: "n1", title: "last", body: "b" });
    await a.reconcile(ctx);
    const said = (await target.history("Note", "n1")).map(({ record }) => `${String(data(record).title)}, ${String(data(record).body)}`);
    // The first may have been on its way still as the second was made, so the server was asked for that one first.
    expect(said).toEqual(["last, by B", "is down, by B", "is down, b", "0, b"]);
  });

  it("nor is one the server stored only after the client had given up on that push", async () => {
    const { target, remote, title } = hub();
    let stuck: SyncChange[] | null = null;
    let giveUp = false;
    const conflicts: SyncConflict[] = [];
    const a = device({
      pull: (c, x, o) => remote.pull(c, x, o),
      push: async (changes, x) => {
        if (giveUp) {
          giveUp = false;
          stuck = changes;
          throw new Error("timed out");
        }
        if (stuck) await target.push(stuck, x);
        stuck = null;
        return remote.push(changes, x);
      }
    }, "A", { conflicts });
    await write(a, { uuid: "n1", title: "1" });
    await a.reconcile(ctx);
    giveUp = true;
    await write(a, { uuid: "n1", title: "2" });
    await expect(a.reconcile(ctx)).rejects.toThrow("timed out");
    await write(a, { uuid: "n1", title: "3" });
    await a.reconcile(ctx);
    await a.reconcile(ctx);
    expect([await title(), (await note(a)).title, conflicts]).toEqual(["3", "3", []]);
  });

  it("two reconciles at once push it once, and an onConflict hook may reconcile itself", async () => {
    const { target, remote, title } = hub();
    const conflicts: SyncConflict[] = [];
    const a = device(remote, "A", { conflicts });
    await write(a, { uuid: "n1", title: "1" });
    await Promise.all([a.reconcile(ctx), a.reconcile(ctx)]);
    expect(await target.history("Note", "n1")).toHaveLength(1);
    expect(conflicts).toEqual([]);

    const b: SyncBackend = new SyncBackend({
      local: new InMemoryBackend(), remote, nodeId: "B", based: true,
      onConflict: async ({ local, theirs }) => {
        await write(b, { uuid: "n1", title: `${String(data(theirs?.record).title)} + ${String(local?.title)}` });
        await b.reconcile(ctx);
      }
    });
    await b.reconcile(ctx);
    await write(a, { uuid: "n1", title: "A" });
    await a.reconcile(ctx);
    await write(b, { uuid: "n1", title: "B" });
    await b.reconcile(ctx);
    expect(await title()).toBe("A + B");
  });

  it("a clock set back between two sessions doesn't push the earlier of two queued edits", async () => {
    const { remote, title } = hub();
    const local = new InMemoryBackend();
    const now = Date.now;
    Date.now = () => now() + 120_000;
    try {
      await write(device(remote, "A", { local }), { uuid: "n1", title: "earlier" });
    } finally {
      Date.now = now;
    }
    const later = device(remote, "A", { local });
    await write(later, { uuid: "n1", title: "later" });
    await later.reconcile(ctx);
    expect([await title(), (await note(later)).title]).toEqual(["later", "later"]);
  });

  it("an edit refused for its stamp alone is pushed again from the same base", async () => {
    const { title, b, conflicts } = await aheadOfB();
    const now = Date.now;
    Date.now = () => now() + 3_600_000;
    try {
      await write(b, { uuid: "n1", title: "B's title", body: "b" });
    } finally {
      Date.now = now;
    }
    await b.reconcile(ctx); // VERSION_AHEAD: stamped anew
    await b.reconcile(ctx); // … and refused, as it missed A's edit
    expect([await title(), (await note(b)).title, conflicts.length]).toEqual(["A's title", "B's title", 1]);
  });
});

describe("a migration of the client's store", () => {
  it("brings the record kept to merge from to the new shape with the queued changes", async () => {
    const { target, b, slow, conflicts } = await aheadOfB({
      merge: (input) => byField({ ...input, theirs: { ...input.theirs, record: renamed(input.theirs.record) } })
    });
    slow.during = () => write(b, { uuid: "n1", title: "t", body: "B's body, continued" });
    await write(b, { uuid: "n1", title: "t", body: "B's body" });
    await b.reconcile(ctx);
    await b.migrationApplied([{ kind: "renameField", model: "Note", from: "title", to: "name", type: "text" }], ctx);
    await b.reconcile(ctx);
    expect(data((await target.latest("Note", "n1", ctx))!.record)).toEqual({ uuid: "n1", name: "A's title", body: "B's body, continued" });
    expect(conflicts).toEqual([]);
    function renamed(record: JsonObject | undefined): JsonObject {
      const { title, ...rest } = record!;
      return title === undefined ? rest : { ...rest, name: title };
    }
  });
});

describe("many conflicts at once", () => {
  it("are settled without reading the outbox for each", async () => {
    const outboxReads = async (count: number): Promise<number> => {
      const { remote } = hub();
      let reads = 0;
      const store = around(new InMemoryBackend(), { query: ({ model }: { model: string }) => void (model === "_outbox" && reads++) } as never);
      const conflicts: SyncConflict[] = [];
      const [a, b] = [device(remote, "A", { local: store, conflicts }), device(remote, "B")];
      for (let i = 0; i < count; i++) edit(a, { uuid: `n${i}`, title: "0" });
      await a.persist(ctx);
      await a.reconcile(ctx);
      await b.reconcile(ctx);
      for (const d of [a, b]) {
        for (let i = 0; i < count; i++) edit(d, { uuid: `n${i}`, title: d === a ? "A" : "B" });
        await d.persist(ctx);
      }
      await b.reconcile(ctx);
      reads = 0;
      await a.reconcile(ctx);
      expect(conflicts.length).toBe(count);
      expect(await a.query(plan("_outbox"), ctx)).toEqual([]);
      return reads;
    };
    expect(await outboxReads(40)).toBe(await outboxReads(4));
  });
});

describe("hubs in several processes", () => {
  /** Two hubs over one store; the first's commits can be held up. */
  function twoHubs(options: BackendSyncTargetOptions = {}) {
    const store = new InMemoryBackend();
    const { late, gate, shut } = lateCommits(store);
    return { gate, shut, one: new BackendSyncTarget(late, { compareAndSet: true, ...options }), two: new BackendSyncTarget(store, { compareAndSet: true, ...options }) };
  }

  it("a first pull doesn't miss a number another process commits late", async () => {
    const { gate, shut, one, two } = twoHubs();
    await one.push([put("n1", "1", v(1), null)], ctx);
    await two.push([put("n2", "2", v(1), null)], ctx);
    shut();
    const late = one.push([put("n3", "late", v(2), null)], ctx); // number 3
    await settle();
    await two.push([put("n4", "early", v(3), null)], ctx); // number 4, committed first
    const first = await two.pull(null, ctx);
    gate.open();
    await late;
    const next = await two.pull(first.cursor, ctx);
    expect([first, next].map((r) => r.changes.map((c) => c.uuid))).toEqual([["n1", "n2", "n4"], ["n3"]]);
  });

  it("nor any of several, at the edges of its pages", async () => {
    const { gate, shut, one, two } = twoHubs();
    await two.push([put("n1", "1", v(1), null)], ctx);
    shut();
    const late = one.push([put("n2", "late", v(1), null), put("n3", "late", v(1), null)], ctx);
    await settle();
    await two.push(["n4", "n5", "n6"].map((uuid) => put(uuid, "early", v(1), null)), ctx);
    const first = await two.pull(null, ctx, { limit: 2 });
    gate.open();
    await late;
    const { pages } = await drain(two, first.cursor, 1);
    expect([first.changes, ...pages].map((page) => page.map((c) => c.uuid))).toEqual([["n1", "n4"], ["n2"], ["n3"], ["n5"], ["n6"]]);
  });

  it("numbers never used far back don't crowd out one that is on its way", async () => {
    const { gate, shut, one, two } = twoHubs();
    const failing = new BackendSyncTarget((two as unknown as { backend: Backend }).backend, { compareAndSet: true, beforeCommit: () => { throw new Error("no"); } });
    await two.push([put("n1", "1", v(1), null)], ctx);
    const many = Array.from({ length: 1_100 }, (_, i) => put(`x${i}`, "x", v(1), null));
    await expect(failing.push(many, ctx)).rejects.toThrow("no");
    await two.push([put("n2", "2", v(1), null)], ctx);
    const { cursor } = await two.pull("0", ctx); // awaits as many of those as a cursor holds
    shut();
    const late = one.push([put("n3", "late", v(2), null)], ctx);
    await settle();
    await two.push([put("n4", "early", v(3), null)], ctx);
    const cursors = [(await two.pull("0", ctx)).cursor, (await two.pull(cursor, ctx)).cursor];
    gate.open();
    await late;
    for (const from of cursors) expect((await two.pull(from, ctx)).changes.map((c) => c.uuid)).toEqual(["n3"]);
  });

  it("a partition pull doesn't skip its own change committed while it reads", async () => {
    const before: Hooks = {};
    const after: Hooks = {};
    const target = new BackendSyncTarget(around(new InMemoryBackend(), before, after), {
      compareAndSet: true, partition: { of: (change) => String(change.record?.ad), scope: () => "x" }
    });
    for (const hooks of [before, after]) for (const method of ["query", "queryUuids"] as const) {
      const uuid = `${hooks === before ? "before" : "after"}-${method}`;
      await target.push([put(`${uuid}-y`, "y", v(1), null, { ad: "y" })], ctx);
      let { cursor } = await drain(target, null);
      hooks[method] = async () => { hooks[method] = null; await target.push([put(uuid, "x", v(2), null, { ad: "x" })], ctx); };
      const got: string[] = [];
      for (let i = 0; i < 3; i++) {
        const page: SyncPullResult = await target.pull(cursor, ctx);
        got.push(...page.changes.map((c) => c.uuid));
        cursor = page.cursor;
      }
      expect(got).toEqual([uuid]);
      expect(cursor).not.toContain("|");
    }
  });
});

describe("a SyncTargetAdapter over a compare-and-set target", () => {
  const policy: SyncTargetAdapterOptions["policy"] = { hide: () => ["secret"] };
  const push = async (remote: SyncTarget, change: SyncChange) => (await remote.push([change], ctx));

  it("checks the record a change is to be merged from like the change's own", async () => {
    const { target, remote } = hub({ merge: byField }, { policy });
    await target.push([put("n1", "t", v(1), null, { body: "b", secret: "s" })], ctx);
    await target.push([put("n1", "A's title", v(2), v(1), { body: "b", secret: "s2" })], ctx);
    // Not in the log: the version B pushed, and that was merged. Its hidden field is the stored one's, as in the change.
    const pushed = { ...put("n1", "t", v(4, "B"), v(3, "B"), { body: "B, continued" }), baseRecord: { uuid: "n1", title: "t", body: "B" } };
    for (const [baseRecord, code] of [["text", "VALIDATION_FAILED"], [{ uuid: "n2", title: "t" }, "VALIDATION_FAILED"], [{ uuid: "n1", secret: "guess" }, "STALE_BASE"]] as const) {
      expect((await push(remote, { ...pushed, baseRecord: baseRecord as never })).rejected?.[0]?.code).toBe(code);
    }
    await target.push([put("n1", "A's title", v(3), v(2), { body: "B", secret: "s2" })], ctx);
    // (A hidden field that it names says nothing there, either.)
    pushed.baseRecord = { ...pushed.baseRecord, secret: "guess" } as never;
    expect((await push(remote, pushed)).merged?.map((c) => data(c.record))).toEqual([{ uuid: "n1", title: "A's title", body: "B, continued" }]);
    expect((await target.latest("Note", "n1", ctx))!.record).toMatchObject({ secret: "s2" });
  });

  it("tells subscribers of a merged change where the target doesn't", async () => {
    const target = new BackendSyncTarget(new InMemoryBackend(), { compareAndSet: true, merge: byField });
    const quiet: SyncTarget = { pull: (c, x, o) => target.pull(c, x, o), push: (changes, x) => target.push(changes, x) };
    const adapter = new SyncTargetAdapter({ target: quiet, models: null });
    await target.push([put("n1", "t", v(1), null, { body: "b" })], ctx);
    await target.push([put("n1", "A", v(2), v(1), { body: "b" })], ctx);
    let notices = 0;
    const stop = new RemoteSyncTarget(new InProcessTransport(adapter)).subscribe(() => notices++, ctx);
    await settle();
    const before = notices;
    await adapter.handle({ method: "push", params: { changes: [put("n1", "t", v(3), v(1), { body: "B" })] } } as never, ctx);
    await settle();
    stop();
    expect(notices - before).toBe(1);
  });
});

/** Pull until nothing more follows. */
async function drain(target: SyncTarget, cursor: string | null, limit?: number) {
  const pages: SyncChange[][] = [];
  for (;;) {
    const page = await target.pull(cursor, ctx, limit === undefined ? undefined : { limit });
    pages.push(page.changes);
    cursor = page.cursor;
    if (!page.hasMore) return { pages, cursor };
  }
}

describe("a first pull of a compare-and-set log", () => {
  it("comes in the server's pages, each record's current change once, and goes on as an ordinary pull", async () => {
    const { target, remote } = hub({}, { maxChanges: 10 });
    await target.push(Array.from({ length: 35 }, (_, i) => put(`n${i}`, "1", v(1), null)), ctx);
    for (let round = 2; round <= 6; round++) await target.push(Array.from({ length: 20 }, (_, i) => put(`n${i}`, String(round), v(round), v(round - 1))), ctx);
    const { pages, cursor } = await drain(remote, null);
    expect(Math.max(...pages.map((page) => page.length))).toBeLessThanOrEqual(10);
    const got = pages.flat().map((c) => `${c.uuid}=${String(c.record?.title)}`);
    expect(got.sort()).toEqual(Array.from({ length: 35 }, (_, i) => `n${i}=${i < 20 ? 6 : 1}`).sort());
    // From there on every change comes, in order.
    await target.push([put("n0", "7", v(7), v(6))], ctx);
    await target.push([put("n0", "8", v(8), v(7))], ctx);
    expect((await remote.pull(cursor, ctx)).changes.map((c) => c.record?.title)).toEqual(["7", "8"]);
  });

  it("goes over a long history in few pages, awaiting no number that is taken or settled", async () => {
    const { target } = hub();
    await target.push(Array.from({ length: 10_500 }, (_, i) => put("n0", "x", v(i + 1), i ? v(i) : null)), ctx);
    await target.push(Array.from({ length: 30 }, (_, i) => put(`n${i + 1}`, "1", v(1), null)), ctx);
    const got: string[] = [];
    let pages = 0;
    for (let cursor: string | null = null; ; pages++) {
      const page: SyncPullResult = await target.pull(cursor, ctx, { limit: 8 });
      expect(page.changes.length).toBeLessThanOrEqual(8);
      expect(page.cursor).not.toContain("|");
      got.push(...page.changes.map((c) => c.uuid));
      cursor = page.cursor;
      if (!page.hasMore) break;
    }
    expect(got).toEqual(Array.from({ length: 31 }, (_, i) => `n${i}`));
    expect(pages).toBeLessThan(8);
  });

  it("comes in pages of a partition too, and so does its log", async () => {
    const { target } = hub({ partition: { of: (change) => String(change.record?.ad), scope: () => "x" } });
    for (let i = 0; i < 12; i++) await target.push([put(`n${i}`, "1", v(1), null, { ad: i % 3 ? "y" : "x" })], ctx);
    for (const from of [null, "0"]) {
      const { pages, cursor } = await drain(target, from, 2);
      expect(pages.map((page) => page.map((c) => c.uuid))).toEqual([["n0", "n3"], ["n6", "n9"]]);
      expect(cursor).toBe("12");
    }
  });

  it("of a partition has a record that moved to another as it last was there", async () => {
    const { target } = hub({ partition: { of: (change) => String(change.record?.ad), scope: (c) => String(c.scope?.ad) } });
    await target.push([put("n1", "1", v(1), null, { ad: "x" })], ctx);
    await target.push([put("n1", "2", v(2), v(1), { ad: "x" })], ctx);
    await target.push([put("n1", "3", v(3), v(2), { ad: "y" })], ctx);
    const titles = async (ad: string) => (await target.pull(null, { ...ctx, scope: { ad } })).changes.map((c) => c.record?.title);
    expect([await titles("x"), await titles("y")]).toEqual([["2"], ["3"]]);
  });

  it("gets a record changed between two of its pages in its new state", async () => {
    const { target } = hub();
    await target.push(Array.from({ length: 4 }, (_, i) => put(`n${i}`, "1", v(1), null)), ctx);
    const first = await target.pull(null, ctx, { limit: 2 });
    await target.push([put("n0", "2", v(2), v(1)), put("n3", "2", v(2), v(1))], ctx);
    const { pages } = await drain(target, first.cursor, 2);
    expect([...first.changes, ...pages.flat()].map((c) => `${c.uuid}=${String(c.record?.title)}`)).toEqual(["n0=1", "n1=1", "n2=1", "n0=2", "n3=2"]);
  });

  it("keeps the changes field-level clients still merge", async () => {
    const { target } = hub();
    const field = (title: string, body: string, version: string, fieldVersions: Record<string, string>): SyncChange => ({ ...put("n1", title, version, undefined, { body }), fieldVersions });
    await target.push([field("new", "old", v(2, "A"), { title: v(2, "A"), body: v(1) })], ctx);
    await target.push([field("old", "new", v(3, "B"), { title: v(1), body: v(3, "B") })], ctx);
    expect((await target.pull(null, ctx)).changes).toHaveLength(2);
  });
});

describe("beforeCommit", () => {
  const heads = async (store: Backend) => (await store.query(plan("Head"), ctx)).map((head) => head.uuid);
  function withHead(hook: (store: Backend, change: SyncChange) => void | Promise<void>) {
    const store = new SQLiteBackend(new DatabaseSync(":memory:"));
    void store.registerModel("Head", [], [{ name: "title", type: "text" }]);
    const target = new BackendSyncTarget(store, { compareAndSet: true, beforeCommit: (accepted) => hook(store, accepted[0]!) });
    return { store, target };
  }
  const head = (store: Backend, uuid: string) => store.save("Head", { uuid, title: "t" }, ctx);

  it("leaves nothing behind when it throws, at once or later, and drops no one else's writes", async () => {
    const { store, target } = withHead((s, change) => {
      head(s, change.uuid);
      if (change.uuid === "bad") throw new Error("no");
      if (change.uuid === "late") return Promise.resolve().then(() => { head(s, "late-too"); throw new Error("no"); });
      return undefined;
    });
    head(store, "another caller's");
    await expect(target.push([put("bad", "1", v(1), null)], ctx)).rejects.toThrow("no");
    await store.persist(ctx);
    expect(await heads(store)).toEqual(["another caller's"]);
    await expect(target.push([put("late", "1", v(1), null)], ctx)).rejects.toThrow("no");
    await target.push([put("good", "1", v(1), null)], ctx);
    await store.persist(ctx);
    expect((await heads(store)).sort()).toEqual(["another caller's", "good"]);
    expect((await target.pull("0", ctx)).changes.map((c) => c.uuid)).toEqual(["good"]);
  });

  it("another caller's commit meanwhile doesn't store its writes ahead of the log's", async () => {
    const seen: unknown[] = [];
    const { store, target } = withHead(async (s, change) => {
      head(s, change.uuid);
      head(s, `${change.uuid}-2`);
      await Promise.resolve();
      await s.persist(ctx); // someone else's, on the same backend
      seen.push(await heads(s));
    });
    await target.push([put("n1", "1", v(1), null)], ctx);
    expect(seen).toEqual([[]]);
    expect((await heads(store)).sort()).toEqual(["n1", "n1-2"]);
  });

  it("another caller's failing commit on the same backend never takes a push's changes with it", async () => {
    for (let at = 0; at < 80; at++) {
      const turns = at >> 1;
      // Persisted at once, or left queued for a while: then the push may not flush it with its own.
      const settle0 = async () => { if (at % 2) await settle(); };
      const store = new InMemoryBackend();
      void store.registerModel("Tag", [{ name: "label", fields: [{ path: "label" }], unique: true }]);
      store.save("Tag", { uuid: "t1", label: "taken" }, ctx);
      await store.persist(ctx);
      const target = new BackendSyncTarget(store, { compareAndSet: true });
      await target.push([put("n1", "1", v(1), null)], ctx);
      const pushing = target.push([put("n1", "2", v(2), v(1))], ctx);
      for (let i = 0; i < turns; i++) await Promise.resolve();
      store.save("Tag", { uuid: "t2", label: "taken" }, ctx); // … nor is stored, or refused, with one
      await settle0();
      await expect(store.persist(ctx)).rejects.toThrow();
      expect((await pushing).acknowledged).toEqual(["n1"]);
      expect([turns, (await target.history("Note", "n1")).length]).toEqual([turns, 2]);
    }
  });

  it("its writes are committed once when another process was first and the push is tried again", async () => {
    const db = new DatabaseSync(":memory:");
    const [s1, s2] = [new SQLiteBackend(db), new SQLiteBackend(db)];
    void s1.registerModel("Head", [], [{ name: "title", type: "text" }]);
    const two = new BackendSyncTarget(s2, { compareAndSet: true });
    let tries = 0;
    const one = new BackendSyncTarget(s1, {
      compareAndSet: true, merge: byField,
      beforeCommit: async () => {
        head(s1, `try-${++tries}`);
        if (tries === 1) await two.push([put("n1", "A", v(2), v(1), { body: "b" })], ctx);
      }
    });
    await two.push([put("n1", "t", v(1), null, { body: "b" })], ctx);
    const answer = await one.push([put("n1", "t", v(3), v(1), { body: "B" })], ctx);
    expect(data(answer.merged![0]!.record)).toEqual({ uuid: "n1", title: "A", body: "B" });
    expect(await heads(s1)).toEqual(["try-2"]);
  });
});
