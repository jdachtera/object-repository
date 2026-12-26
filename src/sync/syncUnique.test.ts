/**
 * Unique indexes on a replica. Two devices, offline, give the same value to different records, and the server takes
 * both: a change that doesn't fit an index here waits, and everything else is synced. The application hears of it, and
 * once the value is free the replica has what the server has. A value the changes hand on among themselves (a swap,
 * a shift) is no conflict at all, whichever order they come in.
 */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend, SchemaAwareBackend } from "../core/Backend.js";
import type { SyncChange, SyncTarget } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT as ctx, type Context, type JsonObject } from "../core/types.js";
import { eq } from "../expressions/index.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { MODES, breaksOff, interrupted, open, serve, settle, withClock, type Mode, type Replica } from "./replicas.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("su_");
const model = "su_note";
const unique = (...fields: string[]) => [{ name: fields.join("_"), fields, unique: true }];
const TITLE = unique("title");
const plan = (name: string) => ({ model: name, where: { type: "all" as const }, order: [], paging: { start: 0 } });
const titles = async (replica: Replica) => Object.fromEntries((await replica.rows()).map(({ uuid, title }) => [uuid, title]));
const waiting = async (local: Backend) => (await local.query(plan("_sync_state"), ctx)).map(({ uuid }) => String(uuid)).filter((uuid) => uuid.startsWith("aside:"));

/** Two devices whose stores keep titles unique, having made n1 and m1 with one title each while offline; A's are on the server. */
async function clash(mode: Mode, options: { local?: Backend; name?: string; maxChanges?: number } = {}) {
  const name = options.name ?? "Note";
  const server = serve(mode, { model: name, adapter: { maxChanges: options.maxChanges } });
  const a = open(server.remote, "A", mode, { model: name, indexes: TITLE });
  const b = open(server.remote, "B", mode, { model: name, indexes: TITLE, local: options.local });
  await Promise.all([a.orm.ready(), b.orm.ready()]);
  for (const [uuid, title] of [["n0", "zero"], ["n1", "same"], ["n2", "two"], ["n3", "three"]]) await a.notes.create({ uuid, title });
  await b.notes.create({ uuid: "m1", title: "same" });
  await b.notes.create({ uuid: "m2", title: "another" });
  await a.sync();
  return { ...server, a, b };
}

for (const mode of MODES) {
  onEveryEngine(engines, `a value two devices gave out holds up one record, not the sync, and is settled by renaming either [${mode}]`, async (local) => {
    const { a, b, remote } = await clash(mode, { local, name: model, maxChanges: 2 });
    await b.sync();
    const first = { b: await b.rows(), outbox: await b.outbox(), waiting: await waiting(b.local), heard: [...b.heard] };
    // Neither the next sync nor the next session says it again, or takes it for settled.
    await b.sync();
    const again = open(remote, "B", mode, { local, model, indexes: TITLE });
    await again.orm.ready();
    await again.sync();
    await a.sync();
    const second = { heard: [b.heard.length, again.heard], a: await a.rows(), heardByA: a.heard };
    await again.edit("m1", { title: "renamed" });
    await settle([again, a]);
    const fresh = open(remote, "C", mode, { model, indexes: TITLE });
    await fresh.sync();
    expect(await again.rows()).toEqual(await fresh.rows());
    expect(await a.rows()).toEqual(await fresh.rows());
    return { first, second, last: await again.rows(), waiting: await waiting(local), outbox: await again.outbox() };
  });

  onEveryEngine(engines, `values records hand on to each other arrive in any order [${mode}]`, async (local) => {
    const { remote } = serve(mode, { model });
    const a = open(remote, "A", mode, { model, indexes: TITLE });
    const b = open(remote, "B", mode, { local, model, indexes: TITLE });
    await Promise.all([a.orm.ready(), b.orm.ready()]);
    for (const n of [1, 2, 3, 4, 5, 6]) await a.notes.create({ uuid: `n${n}`, title: `${n}`, body: `b${n}` });
    await settle([a, b], 1);
    const seen: string[] = [];
    b.backend.changes((event) => void (event.kind === "removed" && seen.push(event.uuid)), ctx);
    // n1 and n2 swap; n3 to n5 move up one, and n6 to the front of them.
    await a.edit("n1", { title: "x" });
    await a.edit("n2", { title: "1" });
    await a.edit("n1", { title: "2" });
    await a.edit("n6", { title: "y" });
    for (const n of [5, 4, 3]) await a.edit(`n${n}`, { title: `${n + 1}` });
    await a.edit("n6", { title: "3" });
    await settle([a, b], 1);
    expect(await b.rows()).toEqual(await a.rows());
    return { rows: await b.rows(), heard: b.heard, waiting: await waiting(local), seen };
  });
}

describe.each(MODES)("a unique index on a replica [%s]", (mode) => {
  it("removing its own record makes room for the other's", async () => {
    const { a, b } = await clash(mode);
    await b.sync();
    expect(b.heard).toEqual(["n1 waits for m1 (title)"]);
    await b.remove("m1");
    await settle([b, a]);
    for (const each of [a, b]) expect(await titles(each)).toEqual({ m2: "another", n0: "zero", n1: "same", n2: "two", n3: "three" });
    expect(await waiting(b.local)).toEqual([]);
  });

  it("the other device renaming its record does as well, and nobody has to do anything here", async () => {
    const { a, b } = await clash(mode);
    await b.sync();
    await a.edit("n1", { title: "not the same" });
    await settle([a, b]);
    for (const each of [a, b]) expect(await titles(each)).toEqual({ m1: "same", m2: "another", n0: "zero", n1: "not the same", n2: "two", n3: "three" });
    expect(await waiting(b.local)).toEqual([]);
  });

  it("the other device removing it too", async () => {
    const { a, b } = await clash(mode);
    await b.sync();
    await a.remove("n1");
    await settle([a, b]);
    for (const each of [a, b]) expect(Object.keys(await titles(each))).toEqual(["m1", "m2", "n0", "n2", "n3"]);
    expect(await waiting(b.local)).toEqual([]);
  });

  it("a hook that renames and syncs again settles it", async () => {
    const { remote, b: old } = await clash(mode);
    const told: Array<Promise<unknown>> = [];
    const b = open(remote, "B", mode, {
      local: old.local,
      indexes: TITLE,
      sync: {
        onUniqueConflict: ({ model: name, uuid, fields, holder, theirs }) => {
          expect([name, uuid, fields, holder, theirs.record?.title]).toEqual(["Note", "n1", ["title"], "m1", "same"]);
          const settled = b.edit(holder!, { title: "same (2)" }).then(b.sync);
          told.push(settled);
          return settled;
        }
      }
    });
    await b.sync();
    expect(told).toHaveLength(1);
    expect(await titles(b)).toEqual({ m1: "same (2)", m2: "another", n0: "zero", n1: "same", n2: "two", n3: "three" });
    expect([await waiting(b.local), await b.outbox()]).toEqual([[], []]);
  });

  it("a hook that fails doesn't stop the sync, and none is asked for", async () => {
    for (const onUniqueConflict of [() => { throw new Error("no"); }, async () => { throw new Error("no"); }, undefined]) {
      const { remote, b: old } = await clash(mode);
      const b = open(remote, "B", mode, { local: old.local, indexes: TITLE, sync: { onUniqueConflict } });
      await b.sync();
      expect([await b.outbox(), (await waiting(b.local)).length]).toEqual([[], 1]);
    }
  });

  it("where the server refuses this device's record for it, the other's takes its place at once", async () => {
    const store = new InMemoryBackend();
    store.registerModel("Head", [{ name: "title", fields: [{ path: "title" }], unique: true }]);
    const { remote } = serve(mode, {
      store,
      target: { beforeCommit: (accepted) => accepted.forEach(({ uuid, record }) => store.save("Head", { uuid, title: record!.title ?? null }, ctx)) }
    });
    const [a, b] = [open(remote, "A", mode, { indexes: TITLE }), open(remote, "B", mode, { indexes: TITLE })];
    await a.notes.create({ uuid: "n1", title: "same" });
    await a.sync();
    await b.notes.create({ uuid: "m1", title: "same" });
    await b.notes.create({ uuid: "m2", title: "another" });
    await b.sync();
    expect(b.heard).toEqual(["rejected UNIQUE_CONSTRAINT m1"]);
    expect(await titles(b)).toEqual({ m2: "another", n1: "same" });
    expect([await waiting(b.local), await b.outbox()]).toEqual([[], []]);
  });

  it("a connection that breaks before the push leaves what waits for the next sync", async () => {
    const { remote, a, b: old } = await clash(mode);
    let cut = true;
    const flaky: SyncTarget = { pull: (c, x, o) => remote.pull(c, x, o), push: (c, x) => (cut ? Promise.reject(new Error("connection lost")) : remote.push(c, x)) };
    const b = open(flaky, "B", mode, { local: old.local, indexes: TITLE });
    await expect(b.sync()).rejects.toThrow("connection lost");
    expect(b.heard).toEqual(["n1 waits for m1 (title)"]);
    expect((await b.outbox()).length).toBe(2);
    await b.edit("m1", { title: "renamed" });
    await expect(b.sync()).rejects.toThrow("connection lost");
    expect((await titles(b)).n1).toBe("same"); // here at once, though the push has yet to go
    cut = false;
    await settle([b, a]);
    expect(await a.rows()).toEqual(await b.rows());
  });

  it("a record that is here already keeps its last state meanwhile, and an edit of it isn't lost", async () => {
    const { remote } = serve(mode, { target: { merge: ({ base, ours, theirs }) => ({ ...theirs.record, ...Object.fromEntries(Object.entries(ours.record!).filter(([name, value]) => base?.[name] !== value)) }) as JsonObject } });
    const [a, b] = [open(remote, "A", mode, { indexes: TITLE }), open(remote, "B", mode, { indexes: TITLE })];
    await a.notes.create({ uuid: "n1", title: "one", body: "b0" });
    await settle([a, b], 1);
    await a.edit("n1", { title: "taken" });
    await b.notes.create({ uuid: "m1", title: "taken" });
    await settle([a, b], 1);
    expect(await titles(b)).toEqual({ m1: "taken", n1: "one" });
    expect(b.heard).toEqual(["n1 waits for m1 (title)"]);
    await b.edit("n1", { body: "edited here" });
    await b.sync();
    if (mode === "plain") {
      // The later edit of a whole record counts, with the title it had here.
      expect(await titles(b)).toEqual({ m1: "taken", n1: "one" });
    } else {
      expect(await b.rows()).toEqual([{ uuid: "m1", title: "taken" }, { uuid: "n1", title: "one", body: "edited here" }]);
      await b.edit("m1", { title: "given up" });
    }
    await settle([b, a]);
    for (const each of [a, b]) expect((await each.rows())[1]).toEqual({ uuid: "n1", title: mode === "plain" ? "one" : "taken", body: "edited here" });
    expect([await waiting(b.local), b.heard.filter((word) => word.startsWith("conflict"))]).toEqual([[], []]);
  });

  it("an edit the server refuses gives way to the server's version once that fits", async () => {
    const { remote } = serve(mode, { adapter: { policy: { write: (_model, record) => record.tag !== "refused" } } });
    const [a, b] = [open(remote, "A", mode, { indexes: TITLE }), open(remote, "B", mode, { indexes: TITLE })];
    await a.notes.create({ uuid: "n1", title: "one" });
    await settle([a, b], 1);
    await a.edit("n1", { title: "taken" });
    await a.sync();
    await b.notes.create({ uuid: "m1", title: "taken" });
    await b.edit("n1", { tag: "refused" }); // later, and not to be had
    await b.sync();
    expect(b.heard).toContain("rejected FORBIDDEN n1");
    await b.edit("m1", { title: "given up" });
    await settle([b, a]);
    expect(await b.rows()).toEqual([{ uuid: "m1", title: "given up" }, { uuid: "n1", title: "taken" }]);
    expect(await a.rows()).toEqual(await b.rows());
    expect(await waiting(b.local)).toEqual([]);
  });

  it("nor does it take the ones before it along while that waits, whether or not their push gets through", async () => {
    if (mode === "based") return; // one change per record
    for (const [restarted, fitsAtOnce] of [[false, false], [true, false], [false, true]]) {
      const { remote } = serve(mode, { adapter: { policy: { write: (_model, record) => record.tag !== "refused" } } });
      const { meanwhile, target } = interrupted(remote);
      const a = open(remote, "A", mode, { indexes: TITLE });
      let b = open(target, "B", mode, { indexes: TITLE });
      await a.notes.create({ uuid: "n1", title: "one" });
      await settle([a, b], 1);
      await a.edit("n1", { title: "taken" });
      await a.sync();
      await b.notes.create({ uuid: "m1", title: "taken" });
      await b.edit("n1", { body: "fine" });
      await b.edit("n1", { tag: "refused" });
      meanwhile.pushed = () => void (meanwhile.push = breaksOff); // the one before is still to go
      await expect(b.sync()).rejects.toThrow("connection lost");
      expect([b.heard.slice(0, 1), await waiting(b.local)]).toEqual([["rejected FORBIDDEN n1"], mode === "field" ? ["aside:Note/n1"] : []]);
      const queued = (await b.outbox()).map(({ change }) => (change as unknown as SyncChange)).filter(({ uuid }) => uuid === "n1");
      expect(queued.map(({ record }) => record)).toMatchObject([{ body: "fine" }]);
      if (restarted) b = open(target, "B", mode, { local: b.local, indexes: TITLE });
      if (fitsAtOnce) {
        await b.edit("m1", { title: "given up" });
        meanwhile.pulled = breaksOff;
        await expect(b.sync()).rejects.toThrow("connection lost");
        // It is here with what is still to be pushed.
        expect((await b.rows())[1]).toEqual({ uuid: "n1", title: mode === "plain" ? "one" : "taken", body: "fine" });
      }
      await settle([b, a], 1);
      if (!fitsAtOnce) await b.edit("m1", { title: "given up" });
      await settle([b, a]);
      const fresh = open(remote, "C", mode);
      await fresh.sync();
      const last = [{ uuid: "m1", title: "given up" }, { uuid: "n1", title: mode === "plain" ? "one" : "taken", body: "fine" }];
      const where = { restarted, fitsAtOnce };
      for (const each of [a, b, fresh]) expect([where, each.nodeId, await each.rows()]).toEqual([where, each.nodeId, last]);
      expect(await b.outbox()).toEqual([]);
    }
  });

  it("nor does what the server refuses come back once that fits, whichever tab heard of the refusal", async () => {
    if (mode === "based") return;
    for (const tabs of [1, 2]) {
      const { remote } = serve(mode, { adapter: { policy: { write: (_model, record) => !String(record.body).startsWith("refused") } } });
      const { meanwhile, target } = interrupted(remote);
      const a = open(remote, "A", mode, { indexes: TITLE });
      const b = open(target, "B", mode, { indexes: TITLE });
      const other = tabs > 1 ? open(remote, "B", mode, { local: b.local, indexes: TITLE }) : null;
      const all = [a, b, ...(other ? [other] : [])];
      await a.notes.create({ uuid: "n1", title: "one", body: "0" });
      await a.notes.create({ uuid: "k1", title: "k" });
      await settle(all, 1);
      await b.edit("n1", { title: "taken", body: "refused 1" });
      await b.edit("n1", { title: "free", body: "refused 2" });
      await a.edit("k1", { title: "taken" });
      await a.sync();
      // The later one is refused, and with the one before the record doesn't fit: that one is refused in the other tab, or later.
      meanwhile.pushed = () => void (meanwhile.push = async () => {
        await other?.sync();
        breaksOff();
      });
      await expect(b.sync()).rejects.toThrow("connection lost");
      await settle([b], 1);
      await a.edit("n1", { tag: "A's" });
      await settle(all, 1);
      await a.edit("k1", { title: "given up" });
      await settle(all);
      const last = [{ uuid: "k1", title: "given up" }, { uuid: "n1", title: "one", body: "0", tag: "A's" }];
      const reloaded = open(remote, "B", mode, { local: b.local, indexes: TITLE });
      for (const each of [...all, reloaded]) expect([tabs, each.nodeId, await each.rows()]).toEqual([tabs, each.nodeId, last]);
      expect([await b.outbox(), await waiting(b.local)]).toEqual([[], []]);
    }
  });

  it("nor does a record the server never took, where another one is refused with it and waits", async () => {
    if (mode === "based") return;
    const { remote } = serve(mode, { adapter: { policy: { write: (_model, record) => record.body !== "refused" } } });
    const { meanwhile, target } = interrupted(remote);
    const [a, b] = [open(remote, "A", mode, { indexes: TITLE }), open(target, "B", mode, { indexes: TITLE })];
    await a.notes.create({ uuid: "k1", title: "k" });
    await settle([a, b], 1);
    await b.notes.create({ uuid: "n1", title: "taken", body: "refused" });
    await b.edit("n1", { title: "free" });
    await a.notes.create({ uuid: "a1", title: "taken" });
    await a.sync();
    meanwhile.pushed = () => void (meanwhile.push = breaksOff);
    await expect(b.sync()).rejects.toThrow("connection lost"); // n1 as it was made is still to go, and doesn't fit
    expect(await waiting(b.local)).toEqual(["aside:Note/n1"]);
    await b.notes.create({ uuid: "m1", title: "held" });
    await b.edit("k1", { body: "refused" });
    await a.edit("k1", { title: "held" });
    await a.sync();
    await b.sync(); // n1 and k1 in one answer
    expect(await waiting(b.local)).toEqual(["aside:Note/k1"]);
    await a.edit("a1", { title: "given up" });
    await b.edit("m1", { title: "given up, too" });
    await settle([a, b]);
    const last = [{ uuid: "a1", title: "given up" }, { uuid: "k1", title: "held" }, { uuid: "m1", title: "given up, too" }];
    for (const each of [a, b]) expect(await each.rows()).toEqual(last);
  });

  it("a refused edit goes from the device where another tab has the change that makes room", async () => {
    const { remote } = serve(mode, { adapter: { policy: { write: (_model, record) => record.body !== "refused" } } });
    const a = open(remote, "A", mode, { indexes: TITLE });
    const local = new InMemoryBackend();
    const tabs = [open(remote, "B", mode, { local, indexes: TITLE }), open(remote, "B", mode, { local, indexes: TITLE })];
    await a.notes.create({ uuid: "n1", title: "one", body: "0" });
    await settle([a, ...tabs], 1);
    await tabs[0]!.notes.create({ uuid: "m1", title: "taken" });
    await tabs[0]!.edit("n1", { body: "refused" });
    await a.edit("n1", { title: "taken" });
    await a.sync();
    await tabs[0]!.sync(); // knows by now that what is shown of n1 was refused, and that the server's doesn't fit
    expect(await tabs[1]!.rows()).toContainEqual({ uuid: "n1", title: "one", body: "refused" });
    await a.sync();
    await a.edit("n1", { title: "free" });
    await a.sync();
    await tabs[1]!.sync();
    const last = [{ uuid: "m1", title: "taken" }, { uuid: "n1", title: "free", body: "0" }];
    expect(await tabs[1]!.rows()).toEqual(last);
    await settle([...tabs, a]);
    for (const each of [a, ...tabs]) expect(await each.rows()).toEqual(last);
    expect(await waiting(local)).toEqual([]);
  });

  it("a record made here isn't the one of its uuid that waits, and stays when that is removed", async () => {
    for (const { owned, edited, late } of [
      { owned: false, edited: false, late: false },
      { owned: false, edited: false, late: true },
      { owned: true, edited: true, late: false },
      { owned: true, edited: true, late: true }
    ]) {
      if (owned && mode !== "field") continue; // whole records don't tell what of an edited one is whose
      const as = (id: string, remote: SyncTarget): SyncTarget => ({
        pull: (cursor, _c, options) => remote.pull(cursor, { identity: { id } }, options),
        push: (changes, _c, options) => remote.push(changes, { identity: { id } }, options)
      });
      const write = (_model: string, record: JsonObject, { identity }: Context) => !record.tag || record.tag === identity!.id;
      const policy = { read: () => null, write };
      const { remote } = serve(mode, { adapter: { maxChanges: 1, ...(owned ? { policy } : {}) } });
      const { meanwhile, target } = interrupted(as("b", remote));
      const [a, b] = [open(as("a", remote), "A", mode, { indexes: TITLE }), open(target, "B", mode, { indexes: TITLE })];
      await a.notes.create({ uuid: "n1", title: "taken", body: "A's", tag: "a" });
      await a.notes.create({ uuid: "z", title: "z" });
      await a.sync();
      await b.notes.create({ uuid: "m1", title: "taken" });
      await withClock(1_000, () => b.notes.create({ uuid: "n1", title: "B's", body: "B's", tag: "b" }));
      meanwhile.pulled = () => void (meanwhile.pulled = breaksOff); // after the page with A's n1
      await expect(b.sync()).rejects.toThrow("connection lost");
      expect(await waiting(b.local)).toEqual(mode === "based" ? [] : ["aside:Note/n1"]);
      if (edited) await withClock(2_000, () => b.edit("n1", { body: "B's, edited" }));
      const removal = async () => {
        await withClock(late ? 0 : 3_000, () => a.remove("n1"));
        await a.sync();
      };
      if (late) meanwhile.push = removal;
      else await removal();
      await settle([b, a]);
      const fresh = open(as("a", remote), "C", mode);
      await fresh.sync();
      const where = { owned, edited, late };
      const own = { uuid: "n1", title: "B's", body: edited ? "B's, edited" : "B's", tag: "b" };
      for (const each of [a, b, fresh]) expect([where, each.nodeId, (await each.rows())[1]]).toEqual([where, each.nodeId, own]);
      const heard = b.heard.filter((word) => !word.includes("waits"));
      expect([where, heard, await waiting(b.local), await b.outbox()]).toEqual([where, [], [], []]);
    }
  });

  it("one made here that doesn't fit any more, by the time the other of its uuid is removed, waits and is pushed all the same", async () => {
    if (mode === "based") return; // it is a conflict once the other is pulled
    for (const forgotten of [false, true]) {
      const { remote, target: log } = serve(mode, { adapter: { maxChanges: 1 } });
      const { meanwhile, target } = interrupted(remote);
      const [a, b] = [open(remote, "A", mode, { indexes: TITLE }), open(target, "B", mode, { indexes: TITLE })];
      await a.notes.create({ uuid: "a", title: "a" });
      await settle([a, b], 1);
      await a.notes.create({ uuid: "n1", title: "A's", body: "A's" });
      await a.notes.create({ uuid: "z", title: "z" });
      await a.sync();
      await withClock(1_000, () => b.notes.create({ uuid: "n1", title: "B's", tag: "B's" }));
      meanwhile.pulled = () => void (meanwhile.pulled = breaksOff);
      await expect(b.sync()).rejects.toThrow("connection lost");
      expect((await b.rows()).find(({ uuid }) => uuid === "n1")).toMatchObject({ title: "A's" }); // the first of the two stands
      await b.notes.create({ uuid: "m1", title: "B's" }); // which leaves this one free
      const real = Date.now;
      try {
        await withClock(2_000, () => a.remove("n1"));
        await a.sync();
        if (forgotten) {
          Date.now = () => real() + 100 * 86_400_000;
          await a.edit("z", { title: "z2" });
          await a.sync();
          await log.compact({ keepRemovalsMs: 30 * 86_400_000 });
        }
        meanwhile.push = breaksOff;
        await expect(b.sync()).rejects.toThrow("connection lost");
        expect([...new Set((await b.outbox()).map(({ change }) => (change as unknown as SyncChange).uuid))].sort()).toEqual(["m1", "n1"]);
        await b.sync();
        expect(b.heard).toEqual(["n1 waits for m1 (title)"]);
        await a.sync();
        await b.edit("m1", { title: "given up" });
        await settle([b, a]);
        const rows = await b.rows();
        const last = [{ uuid: "m1", title: "given up" }, { uuid: "n1", title: "B's", tag: "B's" }];
        expect([forgotten, rows.slice(1, 3)]).toEqual([forgotten, last]);
        expect([forgotten, await a.rows()]).toEqual([forgotten, rows]);
        expect([await waiting(b.local), await b.outbox()]).toEqual([[], []]);
      } finally {
        Date.now = real;
      }
    }
  });

  it("two records that wait, one for the other's old value, are told of once and settled together", async () => {
    const { remote } = serve(mode);
    const [a, b] = [open(remote, "A", mode, { indexes: TITLE }), open(remote, "B", mode, { indexes: TITLE })];
    await a.notes.create({ uuid: "n1", title: "one" });
    await settle([a, b], 1);
    await a.edit("n1", { title: "taken" });
    await a.notes.create({ uuid: "n2", title: "one" });
    await b.notes.create({ uuid: "m1", title: "taken" });
    await settle([a, b], 1);
    expect(b.heard).toEqual(["n1 waits for m1 (title)"]); // n2 only waits for n1 to go
    expect(await titles(b)).toEqual({ m1: "taken", n1: "one" });
    await b.edit("m1", { title: "given up" });
    await settle([b, a]);
    for (const each of [a, b]) expect(await titles(each)).toEqual({ m1: "given up", n1: "taken", n2: "one" });
  });

  it("compound, partial and case-insensitive keys are held and handed on by the same rule", async () => {
    const indexes = [
      { name: "both", fields: ["title", "body"], unique: true },
      { name: "open", fields: ["tag"], unique: true, where: eq("body", "open") },
      { name: "fold", fields: [{ path: "title", caseInsensitive: true }], unique: true, where: eq("body", "folded") }
    ];
    const { remote } = serve(mode);
    const [a, b] = [open(remote, "A", mode, { indexes: indexes as never }), open(remote, "B", mode, { indexes: indexes as never })];
    const put = async (replica: Replica, uuid: string, title: string, body: string, tag: string) => {
      const note = (await replica.notes.get(uuid)) ?? replica.notes.createInstance({ uuid });
      replica.notes.save(Object.assign(note, { title, body, tag }));
      await replica.notes.persist();
    };
    await put(a, "c1", "x", "1", "-");
    await put(a, "c2", "x", "2", "-");
    await put(a, "p1", "p", "open", "t1");
    await put(a, "p2", "q", "open", "t2");
    await put(a, "f1", "Ann", "folded", "-");
    await put(a, "f2", "Bob", "folded", "-");
    await settle([a, b], 1);
    for (const [one, two] of [["c1", "c2"], ["p1", "p2"], ["f1", "f2"]] as const) {
      const [first, second] = await Promise.all([a.notes.get(one), a.notes.get(two)]);
      const [x, y] = [first!, second!].map(({ title, body, tag }) => [title!, body!, tag!] as const) as [readonly [string, string, string], readonly [string, string, string]];
      await put(a, one, `${one}!`, `${one}!`, "-");
      await put(a, two, one === "f1" ? "ANN" : x[0], x[1], x[2]);
      await put(a, one, y[0], y[1], y[2]);
    }
    await b.sync();
    await a.sync();
    await b.sync();
    expect(await b.rows()).toEqual(await a.rows());
    expect(b.heard).toEqual([]);
    // And refused by the same rule: a closed one shares its tag, an open one waits.
    await put(b, "p3", "r", "open", "t9");
    await put(a, "p4", "s", "open", "t9");
    await put(a, "p5", "u", "closed", "t9");
    await put(b, "f3", "Carl", "folded", "-");
    await put(a, "f4", "CARL", "folded", "-");
    await settle([a, b], 1);
    expect(b.heard.sort()).toEqual(["f4 waits for f3 (title)", "p4 waits for p3 (tag)"]);
    expect(Object.keys(await titles(b))).toContain("p5");
  });

  it("a store that starts over keeps what waits only as long as the server has it", async () => {
    const { a, b, target } = await clash(mode);
    await b.sync();
    const day = 86_400_000;
    const real = Date.now;
    try {
      await a.remove("n1");
      await a.sync();
      Date.now = () => real() + 100 * day;
      await a.edit("n0", { body: "now" });
      await a.sync();
      expect(await target.compact({ keepRemovalsMs: 30 * day })).toBeGreaterThan(0);
      expect(await target.latest("Note", "n1", ctx)).toBeNull();
      await b.sync(); // told to start over: nothing names n1 any more
      expect(await waiting(b.local)).toEqual([]);
      await b.edit("m1", { title: "renamed" });
      await settle([b, a]);
      for (const each of [a, b]) expect(await titles(each)).toEqual({ m1: "renamed", m2: "another", n0: "zero", n2: "two", n3: "three" });
    } finally {
      Date.now = real;
    }
  });

  it("a rename migrated meanwhile renames the field of what waits too", async () => {
    const { b, remote } = await clash(mode);
    await b.sync();
    await b.backend.migrationApplied([{ kind: "renameField", model: "Note", from: "body", to: "tag" } as never, { kind: "dropModel", model: "Gone" } as never], ctx);
    const [row] = (await b.local.query(plan("_sync_state"), ctx)).filter(({ uuid }) => String(uuid).startsWith("aside:"));
    expect((row!.change as unknown as SyncChange).record).toMatchObject({ title: "same" });
    await b.backend.migrationApplied([{ kind: "renameField", model: "Note", from: "title", to: "tag" } as never], ctx);
    const [renamed] = (await b.local.query(plan("_sync_state"), ctx)).filter(({ uuid }) => String(uuid).startsWith("aside:"));
    expect((renamed!.change as unknown as SyncChange).record).toMatchObject({ tag: "same" });
    const next = open(remote, "B", mode, { local: b.local });
    await next.backend.migrationApplied([{ kind: "dropModel", model: "Note" } as never], ctx);
    expect(await waiting(b.local)).toEqual([]);
  });
});

/**
 * Three devices whose stores keep titles unique, under random histories: edits, swaps and shifts of titles, records
 * made and removed, reloads, clocks that are off, a second tab over the same store, pushes and answers that get lost, edits the
 * server refuses, and a server that keeps titles unique itself or doesn't. The applications settle what they are told of by
 * giving the holder another title.
 */
async function history(mode: Mode, seed: number): Promise<void> {
  let state = seed * 2_654_435_761;
  const random = (n: number): number => {
    state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 0x9e3779b9) | 0;
    return ((state ^ (state >>> 13)) >>> 0) % n;
  };
  const pick = <T,>(list: readonly T[]): T => list[random(list.length)]!;
  const trace: string[] = [];
  const enforced = seed % 4 === 0;
  const tabbed = seed % 3 === 1;
  const store = new InMemoryBackend();
  if (enforced) store.registerModel("Head", [{ name: "title", fields: [{ path: "title" }], unique: true }]);
  // (The table is made from the pushed records, which a merge field by field doesn't bring up to date.)
  const head = ({ uuid, kind, record }: SyncChange) => (kind === "removed" ? store.remove("Head", { uuid }, ctx) : store.save("Head", { uuid, title: record!.title ?? null }, ctx));
  const merge = ({ base, ours, theirs }: { base: JsonObject | null; ours: SyncChange; theirs: SyncChange }) =>
    ours.kind === "removed" || theirs.kind === "removed" ? null : ({ ...theirs.record, ...Object.fromEntries(Object.entries(ours.record!).filter(([name, value]) => base?.[name] !== value)) } as JsonObject);
  const { remote } = serve(mode, {
    store,
    target: { ...(enforced ? { beforeCommit: (accepted) => accepted.forEach(head) } : {}), ...(seed % 2 ? { merge } : {}) },
    adapter: { maxChanges: 1 + random(5), policy: { ...(seed % 3 ? {} : { read: () => null }), write: (_model, record) => record.tag !== "refused" } }
  });
  let calm = false;
  const flaky: SyncTarget = {
    pull: async (cursor, c, how) => remote.pull(cursor, c, how),
    push: async (changes, c) => {
      if (!calm && random(6) === 0) throw new Error("answer lost"); // it never got there
      const answer = await remote.push(changes, c);
      if (!calm && random(8) === 0) throw new Error("answer lost");
      return answer;
    }
  };
  let word = 0;
  const device = (nodeId: string) => {
    const local: Backend = seed % 5 ? new InMemoryBackend() : new SQLiteBackend(new DatabaseSync(":memory:"));
    const settling: string[] = []; // kept through a reload: a session isn't told again
    const tab = (): Replica => {
      const replica: Replica = open(flaky, nodeId, mode, {
        local,
        indexes: TITLE,
        sync: {
          onUniqueConflict: ({ uuid, holder }) => {
            trace.push(`${nodeId} told: ${uuid} waits for ${holder}`);
            settling.push(holder!);
          },
          // Theirs, whatever it is.
          onConflict: async ({ uuid, theirs }) => {
            if (theirs?.kind === "saved") replica.backend.save("Note", { ...theirs.record, uuid }, ctx);
            else replica.backend.remove("Note", { uuid }, ctx);
            await replica.backend.persist(ctx).catch(() => replica.backend.save("Note", { ...theirs!.record, uuid, title: `w${word++}` }, ctx));
            await replica.backend.persist(ctx);
          }
        }
      });
      return replica;
    };
    const start = () => ({ replica: tab(), hidden: tabbed ? tab() : null });
    return Object.assign({ nodeId, settling, skew: (random(5) - 2) * 40_000, start }, start());
  };
  const devices = ["A", "B", "C"].map(device);
  type Device = (typeof devices)[number];
  const real = Date.now;
  let time = real();
  const on = async <T,>(d: Device, fn: () => Promise<T>): Promise<T | undefined> => {
    Date.now = () => time + d.skew;
    try {
      return await fn();
    } catch (error) {
      // What the store or the network refuses, the application takes back.
      if (!/Unique constraint|answer lost/.test(String(error))) throw error;
      trace.push(`(${String((error as Error).message).slice(0, 30)})`);
      return undefined;
    } finally {
      Date.now = real;
    }
  };
  const sync = (d: Device) => on(d, () => d.replica.sync());
  /** The user goes on in the other tab, if there is one. */
  const change = (d: Device): void => {
    if (d.hidden) [d.replica, d.hidden] = [d.hidden, d.replica];
  };
  const uuids = ["u0", "u1", "u2", "u3", "u4"];
  const step = async (d: Device): Promise<void> => {
    if (random(2)) change(d);
    const op = random(12);
    if (op < 3) return void (trace.push(`${d.nodeId} sync`), await sync(d));
    if (op === 3) return void (trace.push(`${d.nodeId} reload`), Object.assign(d, d.start()));
    const notes = d.replica.notes;
    const [one, two] = [pick(uuids), pick(uuids)];
    const [first, second] = [await notes.get(one), await notes.get(two)];
    if (op < 6 && first && second && one !== two) {
      trace.push(`${d.nodeId} swap ${one} ${two}`);
      const [x, y] = [first.title, second.title];
      await on(d, async () => {
        for (const [uuid, title] of [[one, `w${word++}`], [two, x], [one, y]] as const) await d.replica.edit(uuid, { title: title ?? undefined });
      });
    } else if (!first) {
      const title = `t${random(4)}`;
      trace.push(`${d.nodeId} create ${one}=${title}`);
      await on(d, () => notes.create({ uuid: one, title, body: `w${word++}` }));
    } else if (op === 6) {
      trace.push(`${d.nodeId} remove ${one}`);
      await on(d, () => d.replica.remove(one));
    } else {
      const values = op < 9 ? { title: `t${random(6)}` } : random(6) ? { body: `w${word++}` } : { tag: "refused" };
      trace.push(`${d.nodeId} edit ${one} ${JSON.stringify(values)}`);
      // (A save the store refused is dropped from the instance as well.)
      if ((await on(d, async () => (await d.replica.edit(one, values), true))) === undefined) Object.assign(d, d.start());
    }
  };
  for (let i = 0; i < 30; i++) {
    time += 1 + random(20_000);
    await step(pick(devices));
  }
  calm = true;
  const where = () => `${mode} seed ${seed}: ${trace.join("; ")}`;
  for (let round = 0, quiet = 0; quiet < 3; round++) {
    time += 1_000;
    for (const d of devices) for (let i = 0; i < 4; i++) await sync(d).then(() => change(d));
    const told = devices.filter((d) => d.settling.length);
    quiet = told.length ? 0 : quiet + 1;
    expect(round, where()).toBeLessThan(40);
    // One of them settles what it was told of: two that did at once would do so with the same titles again.
    for (const d of told.slice(0, 1)) {
      for (const holder of new Set(d.settling.splice(0))) {
        trace.push(`${d.nodeId} renames ${holder}`);
        await on(d, async () => void ((await d.replica.notes.get(holder)) && (await d.replica.edit(holder, { title: `w${word++}` }))));
      }
    }
  }
  const fresh = device("fresh");
  await sync(fresh);
  const rows = await fresh.replica.rows();
  for (const d of [...devices, fresh]) {
    for (const replica of [d.replica, d.hidden ?? d.replica]) expect(await replica.rows(), `${d.nodeId}, ${where()}`).toEqual(rows);
    expect([await waiting(d.replica.local), await d.replica.outbox()], `${d.nodeId}, ${where()}`).toEqual([[], []]);
  }
}

describe.each(MODES)("replicas with a unique index converge [%s]", (mode) => {
  it("under random histories", async () => {
    const [seeds, from] = [Number(process.env.SYNC_UNIQUE_SEEDS ?? 100), Number(process.env.SYNC_UNIQUE_FROM ?? 1)];
    for (let seed = from; seed < from + seeds; seed++) await history(mode, seed);
  }, 600_000);
});

it("an index only the store knows of holds up one record as well", async () => {
  for (const mode of MODES) {
    const { remote } = serve(mode);
    const local = new InMemoryBackend();
    const a = open(remote, "A", mode);
    const b = open(remote, "B", mode, { local });
    await b.orm.ready();
    (local as SchemaAwareBackend).registerModel("Note", [{ name: "title", fields: [{ path: "title" }], unique: true }]);
    for (const [uuid, title] of [["n1", "same"], ["n2", "two"], ["n3", "same"], ["n4", "four"]]) await a.notes.create({ uuid, title });
    await b.notes.create({ uuid: "m1", title: "same" });
    await settle([a, b], 1);
    expect([mode, await titles(b), await b.outbox()]).toEqual([mode, { m1: "same", n2: "two", n4: "four" }, []]);
    expect(b.heard.sort()).toEqual(["n1 waits for null (title)", "n3 waits for null (title)"]);
  }
});
