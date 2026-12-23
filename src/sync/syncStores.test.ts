/**
 * Sync over every kind of store: as a replica's local one, in every mode (one a build up to 3.0.0-rc.9 kept
 * its bases in included), and as the one the server keeps its log in.
 */
import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend, SchemaAwareBackend } from "../core/Backend.js";
import type { SyncChange, SyncPullResult } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { eq } from "../expressions/index.js";
import { text } from "../properties/factories.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { BackendSyncTarget, type BackendSyncTargetOptions } from "./BackendSyncTarget.js";
import { MODES, open, serve, settle, type Replica } from "./replicas.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("sb_");
const model = "sb_note";
const plan = (name: string) => ({ model: name, where: { type: "all" as const }, order: [], paging: { start: 0 } });

for (const mode of MODES) {
  onEveryEngine(engines, `a replica's records follow the others' [${mode}]`, async (local) => {
    const { remote, target } = serve(mode, { model });
    const a = open(remote, "A", mode, { local, model });
    const b = open(remote, "B", mode, { model });
    await a.orm.ready();
    for (const uuid of ["n1", "n2", "n3", "n4"]) await a.notes.create({ uuid, title: "t0", body: "b0" });
    await settle([a, b], 1);
    await a.edit("n1", { title: "A's" });
    await b.edit("n2", { title: "B's", tag: "x" });
    await a.notes.patch("n3", { body: "patched" });
    await b.remove("n4");
    await settle([a, b]);
    await b.edit("n1", { title: "B's, later" });
    await settle([b, a]);
    // A reload, an edit both made, and the settling of it.
    const again = open(remote, "A", mode, { local, model });
    await again.orm.ready();
    await again.edit("n2", { title: "both, A" });
    await b.edit("n2", { title: "both, B" });
    await settle([again, b], 1);
    if (b.heard.length) await b.edit("n2", { title: "both, B" });
    await settle([again, b]);
    const rows = await again.rows();
    expect(rows).toEqual(await b.rows());
    return { rows, removed: (await target.latest(model, "n4", ctx))!.kind, heard: [...a.heard, ...again.heard, ...b.heard], uuids: await again.backend.queryUuids({ ...plan(model), order: [{ property: "uuid", descending: false }] }, ctx) };
  });
}

describe("a replica that starts over", () => {
  const day = 86_400_000;
  const stores: Record<string, () => () => Backend> = {
    "IndexedDB": () => () => new IndexedDBBackend({ name: "starts over" }),
    "SQLite": () => {
      const db = new DatabaseSync(":memory:");
      return () => new SQLiteBackend(db);
    }
  };
  it.each(Object.keys(stores))("drops what is gone of models this session hasn't defined, or never will: %s", async (kind) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2030, 0, 1) });
    try {
      const { remote, target } = serve("plain", { adapter: { models: null } });
      const reopen = stores[kind]!();
      const models = ["sb_lazy", "sb_dropped", "sb_unused"];
      const define = (replica: Replica) => models.map((name) => replica.orm.define({ name, properties: { title: text() } }));
      const [a, first] = [open(remote, "A", "plain", { model }), open(remote, "B", "plain", { model, local: reopen() })];
      await a.notes.create({ uuid: "n1", title: "t0" });
      const theirs = define(a);
      for (const repo of theirs.slice(0, 2)) await repo.create({ uuid: "x1", title: "t0" });
      define(first);
      await settle([a, first], 1);
      for (const repo of theirs.slice(0, 2)) await repo.removeWhere(eq("uuid", "x1"));
      await a.sync();
      vi.setSystemTime(Date.now() + 100 * day);
      await a.edit("n1", { title: "t1" });
      await a.sync();
      await target.compact({ keepRemovalsMs: 30 * day });
      // A later version of the app has no use for one of them any more, and has dropped it.
      const local = reopen();
      const b = open(remote, "B", "plain", { model, local });
      await b.backend.migrationApplied([{ kind: "dropModel", model: "sb_dropped" }], ctx);
      await b.sync();
      expect(await b.rows()).toMatchObject([{ uuid: "n1", title: "t1" }]);
      expect(await local.query(plan("sb_lazy"), ctx)).toEqual([]);
      const state = (await local.query(plan("_sync_state"), ctx)).map((row) => String(row.uuid)).filter((row) => row.startsWith("model:"));
      expect(state.sort()).toEqual(["model:sb_lazy", "model:sb_note", "model:sb_unused"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a replica in IndexedDB", () => {
  it.each(MODES)("reads no more than the records an edit, its push and its pull are of [%s]", async (mode) => {
    const { remote } = serve(mode, { model });
    const [a, b] = ["A", "B"].map((id) => open(remote, id, mode, { model, local: new IndexedDBBackend({ name: `one edit ${mode} ${id}` }) })) as [Replica, Replica];
    for (let i = 0; i < 300; i++) a.notes.save(a.notes.createInstance({ uuid: `n${i}`, title: "t0" }));
    await a.notes.persist();
    await settle([a, b], 2);
    const read: string[] = [];
    const getAll = IDBObjectStore.prototype.getAll;
    const spy = vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, ...args) {
      read.push(this.name);
      return getAll.apply(this, args);
    });
    try {
      a.backend.save(model, { uuid: "n7", title: "t1" }, ctx, ["title"]);
      await a.backend.persist(ctx);
      await settle([a, b], 1);
      a.backend.remove(model, { uuid: "n8" }, ctx);
      await a.backend.persist(ctx);
      await settle([a, b], 1);
      expect(await b.backend.query({ ...plan(model), where: { type: "in", property: "uuid", values: ["n7", "n8"] } }, ctx)).toMatchObject([{ uuid: "n7", title: "t1" }]);
      expect(read.filter((store) => store !== "_outbox")).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

onEveryEngine(engines, "the server's log forgets removals, and tells who missed them", async (store) => {
  const day = 86_400_000;
  const now = Date.now();
  const at = (days: number) => `${String(now + days * day).padStart(15, "0")}:000000:A`;
  const target = new BackendSyncTarget(store, { changelogModel: "sb_changes" });
  const put = (uuid: string, days: number, kind: "saved" | "removed" = "saved") => {
    const record = { uuid, _version: at(days), ...(kind === "removed" ? { _deleted: true } : { title: String(days) }) };
    return target.push([{ model: "Note", uuid, kind, version: at(days), record }], ctx);
  };
  for (const uuid of ["n1", "n2", "n3"]) await put(uuid, -100);
  await put("n1", -90, "removed");
  await put("n2", -80, "removed");
  const { cursor } = await target.pull(null, ctx);
  await put("n2", -70); // made again
  await put("n3", -1);
  await put("n4", -80, "removed"); // brought in late
  const compacted = [await target.compact(), await target.compact({ keepRemovalsMs: 30 * day }), await target.compact({ keepRemovalsMs: 30 * day })];
  const reset = async (from: string | null, holds?: string) => (await target.pull(from, ctx, { holds })).reset ?? false;
  return {
    compacted,
    log: (await target.pull(null, ctx)).changes.map((change) => [change.uuid, change.kind]),
    resets: [await reset(null), await reset(null, ""), await reset("3"), await reset(null, "3"), await reset(cursor), await reset((await target.pull(null, ctx)).cursor)]
  };
});

onEveryEngine(engines, "the server's log tells what a record synced field by field stands at", async (store) => {
  const target = new BackendSyncTarget(store, { changelogModel: "sb_changes" });
  const v = (n: number) => `${String(n).padStart(15, "0")}:000000:A`;
  const put = (uuid: string, record: JsonObject, versions: Record<string, number>) => {
    const fieldVersions = Object.fromEntries(Object.entries(versions).map(([field, n]) => [field, v(n)]));
    return target.push([{ model, uuid, kind: "saved", version: v(Math.max(...Object.values(versions))), record: { uuid, ...record }, fieldVersions }], ctx);
  };
  await put("n1", { title: "t1", body: "b1" }, { title: 1, body: 1 });
  await put("n2", { title: "t1" }, { title: 1 });
  await put("n1", { title: "t6", body: "b1" }, { title: 6, body: 1 });
  await target.push([{ model, uuid: "n3", kind: "saved", version: v(3), record: { uuid: "n3", title: "whole" } }], ctx);
  await target.push([{ model, uuid: "n2", kind: "removed", version: v(4), record: { uuid: "n2", _deleted: true, _version: v(4) } }], ctx);
  await put("n1", { title: "t1", body: "b5" }, { title: 1, body: 5 }); // made before, stored after
  const shown = (changes: readonly SyncChange[]) => changes.map(({ uuid, kind, version, record, fieldVersions }) => [uuid, kind, version, record?.title ?? null, record?.body ?? null, fieldVersions ?? null]);
  const pages: unknown[] = [];
  for (let cursor: string | null = null; ; ) {
    const page: SyncPullResult = await target.pull(cursor, ctx, { limit: 2, merged: true });
    pages.push(shown(page.changes));
    cursor = page.cursor;
    if (!page.hasMore) break;
  }
  // Its three changes come as one, where the last of them does.
  const n1 = ["n1", "saved", v(6), "t6", "b5", { title: v(6), body: v(5) }];
  expect((pages.flat() as unknown[][]).filter(([uuid]) => uuid === "n1")).toEqual([n1]);
  return {
    standing: shown(await target.standing(["n1", "n2", "n3", "n4"].map((uuid) => ({ model, uuid })), ctx)).sort(),
    pages,
    whole: shown((await target.pull(null, ctx, { merged: true })).changes),
    asPushed: shown((await target.pull(null, ctx)).changes)
  };
});

/** Where pg-mem can't be held to what a store does with a write its unique index refuses. */
const PG_MEM_ROLLBACK = {
  "Postgres (pg-mem)":
    "pg-mem names the primary key for a violation an UPDATE raises on another unique index, and keeps the rows of a ROLLBACK"
};

/** A server that keeps a table of the current records beside its log, in which a title is unique. */
async function withHeads(store: Backend) {
  const heads = "sb_head";
  await (store as Partial<SchemaAwareBackend>).registerModel?.(heads, [{ name: "title", fields: [{ path: "title" }], unique: true }], [{ name: "title", type: "text" }]);
  const options: BackendSyncTargetOptions = {
    changelogModel: "sb_changes",
    beforeCommit: (accepted) => {
      for (const change of accepted) {
        if (change.kind === "removed") store.remove(heads, { uuid: change.uuid }, ctx);
        else store.save(heads, { uuid: change.uuid, title: change.record!.title! }, ctx);
      }
    }
  };
  const titles = async () => (await store.query({ ...plan(heads), order: [{ property: "uuid", descending: false }] }, ctx)).map((row) => [row.uuid, row.title]);
  return { options, titles };
}

for (const mode of MODES) {
  onEveryEngine(engines, `a record that doesn't fit a unique key of the server's own table is refused, and the rest of the push stored [${mode}]`, async (store) => {
    const { options, titles } = await withHeads(store);
    const { remote } = serve(mode, { store, model, target: options });
    const [a, b] = [open(remote, "A", mode, { model }), open(remote, "B", mode, { model })];
    await a.notes.create({ uuid: "n1", title: "one" });
    await a.notes.create({ uuid: "n2", title: "two" });
    await settle([a, b], 1);
    for (const [uuid, title] of [["n3", "one"], ["n4", "four"], ["n5", "five"]]) await b.notes.create({ uuid, title });
    await b.edit("n2", { title: "one", body: "not without the title" });
    await b.edit("n1", { body: "one more" });
    await b.sync();
    const outbox = await b.outbox();
    await settle([a, b]);
    expect(await b.rows()).toEqual(await a.rows());
    return { heard: b.heard.sort(), outbox, rows: await a.rows(), titles: await titles() };
  });
}

onEveryEngine(engines, "a push whose changes hand a unique value on is stored whole, whichever comes first", async (store) => {
  const { options, titles } = await withHeads(store);
  const target = new BackendSyncTarget(store, options);
  const put = (uuid: string, title: string, at: number) => ({ model, uuid, kind: "saved" as const, version: `${String(at).padStart(15, "0")}:000000:A`, record: { uuid, title } });
  await target.push([put("n1", "one", 1), put("n2", "two", 1)], ctx);
  const answer = await target.push([put("n3", "two", 2), put("n2", "one", 2), put("n1", "uno", 2)], ctx);
  const refused = await target.push([put("n1", "two", 3)], ctx);
  // One that is all or nothing isn't taken apart: it fails as before, and stores nothing.
  const whole = new BackendSyncTarget(store, { ...options, atomic: () => true });
  const failed = await whole.push([put("n4", "four", 4), put("n5", "two", 4)], ctx).then(() => "stored", (error: Error) => error.name);
  return { answer: { ...answer, acknowledged: answer.acknowledged.sort() }, refused, failed, titles: await titles() };
}, 120_000, PG_MEM_ROLLBACK);

for (const mode of MODES) {
  const partitioned = `a partition's clients get the removals a build up to 3.0.0-rc.9 logged without theirs [${mode}]`;
  onEveryEngine(engines, partitioned, async (store) => {
    const answers: unknown[] = [];
    // That build gave `of` the tombstone alone: null for one app, "undefined" for one that makes a text of it.
    for (const [at, none] of [null, "undefined"].entries()) {
      const changelogModel = `sb_changes_${at}`;
      const server = (project: string | null) => {
        const of = (change: SyncChange) => (change.record!.tag as string | undefined) ?? none;
        return serve(mode, { store, model, target: { changelogModel, partition: { of, scope: () => project } } });
      };
      const all = open(server(null).remote, "all", mode, { model });
      const red = open(server("red").remote, "red", mode, { model });
      const tags = { again: "red", b: "blue", none: undefined, r: "red" };
      for (const [uuid, tag] of Object.entries(tags)) await all.notes.create({ uuid, title: "t", ...(tag ? { tag } : {}) });
      await settle([all, red], 1);
      for (const uuid of Object.keys(tags)) await all.remove(uuid);
      await all.sync();
      await all.notes.create({ uuid: "again", title: "again", tag: "red" });
      await all.sync();
      const log = await store.query(plan(changelogModel), ctx);
      for (const row of log) if (row.kind === "removed") store.save(changelogModel, { ...row, part: none }, ctx);
      store.remove(changelogModel, { uuid: "-1" }, ctx); // nor did it note anything of its own there
      await store.persist(ctx);
      await red.sync();
      const uuids = async (rows: Promise<JsonObject[]>) => (await rows).map((row) => row.uuid);
      const kept = await uuids(red.rows());

      const later = open(server("red").remote, "red", mode, { model, local: red.local });
      const fresh = open(server("red").remote, "fresh", mode, { model });
      await settle([later, fresh], 1);
      expect([kept, await uuids(later.rows()), await uuids(fresh.rows())]).toEqual([["again", "r"], ["again"], ["again"]]);
      // No one else is told of them.
      const told = async (project: string) => {
        const { changes } = await server(project).target.pull("0", ctx);
        return [...new Set(changes.map((change) => change.uuid))].sort();
      };
      expect([await told("red"), await told("blue")]).toEqual([["again", "r"], ["b"]]);
      // Once each has its own, a start looks for no more than those logged since.
      const reads = async (): Promise<number> => {
        const { query } = store;
        let count = 0;
        store.query = (...args) => (count++, query.apply(store, args));
        await told("red");
        store.query = query;
        return count;
      };
      const before = await reads();
      await all.remove("again");
      await all.sync();
      expect(await reads()).toBe(before);
      const rows = await store.query({ ...plan(changelogModel), order: [{ property: "seq", descending: false }] }, ctx);
      answers.push(rows.map((row) => [row.srcUuid, row.kind, row.part ?? null]));
    }
    return answers;
  });

  const atomic = `a push that is all or nothing and doesn't fit such a key is refused, and its client goes on [${mode}]`;
  onEveryEngine(engines, atomic, async (store) => {
    const { options, titles } = await withHeads(store);
    const { remote, target } = serve(mode, { store, model, target: { ...options, atomic: () => true } });
    const [a, b] = [open(remote, "A", mode, { model }), open(remote, "B", mode, { model })];
    const c = open(target, "C", mode, { model }); // no wire in between
    await a.notes.create({ uuid: "n1", title: "one" });
    await a.notes.create({ uuid: "n2", title: "two" });
    await a.sync();
    const seen: unknown[] = [];
    for (const device of [b, c]) {
      await device.sync();
      await device.edit("n1", { body: "with the others" });
      await device.edit("n2", { title: "with the others" });
      await device.notes.create({ uuid: "n3", title: "one" });
      await device.sync();
      // The user hears of all of it, and can make it again.
      expect(device.heard.splice(0).sort()).toEqual(["n1", "n2", "n3"].map((uuid) => `rejected UNIQUE_CONSTRAINT ${uuid}`));
      expect(await titles()).toEqual([["n1", "one"], ["n2", "two"]]);
      seen.push(await device.outbox(), await device.rows());
      await device.edit("n1", { body: device.nodeId });
      await device.sync();
      expect([device.heard, (await target.latest(model, "n1", ctx))!.record!.body]).toEqual([[], device.nodeId]);
      await device.edit("n1", { title: "two" }); // by itself
      await device.sync();
      expect(device.heard.splice(0)).toEqual(["rejected UNIQUE_CONSTRAINT n1"]);
      seen.push(await device.outbox(), await device.rows());
    }
    await settle([a, b, c]);
    expect(await b.rows()).toEqual(await a.rows());
    expect(await titles()).toEqual([["n1", "one"], ["n2", "two"]]);
    return { seen, rows: await a.rows() };
  }, 120_000, PG_MEM_ROLLBACK);
}

onEveryEngine(engines, "a change the server stored under a version of its own is known when it is pushed again", async (store) => {
  const merge: BackendSyncTargetOptions["merge"] = ({ ours, theirs }) => ({ ...theirs.record, title: ours.record!.title! });
  const target = new BackendSyncTarget(store, { changelogModel: "sb_changes", compareAndSet: true, merge });
  const at = (n: number, node: string) => `${String(n).padStart(15, "0")}:000000:${node}`;
  const [early, now] = [1_000, 1_900_000_000_000];
  const put = (uuid: string, title: string, version: string, base: string | null, more: JsonObject = {}): SyncChange => {
    return { model, uuid, kind: "saved", version, base, record: { uuid, title, ...more } };
  };
  await target.push([put("n1", "old", at(now, "B"), null), put("n2", "0", at(now, "B"), null)], ctx);
  const removal: SyncChange = { model, uuid: "n1", kind: "removed", version: at(now + 1, "B"), base: at(now, "B") };
  await target.push([removal, put("n2", "0", at(now + 1, "B"), at(now, "B"), { body: "by B" })], ctx);
  // One made in place of a removed record, by a device that doesn't know of that one, and one merged with an edit it missed.
  const pushed = [put("n1", "new", at(early, "A"), null), put("n2", "A's", at(now + 2, "A"), at(now, "B"))];
  const [first, again] = [await target.push(pushed, ctx), await target.push(pushed, ctx)];
  expect(again).toEqual(first);
  // … by one that knew, and edited it before it heard of the answer.
  const since = await target.push([put("n1", "newer", at(now + 90_000_000_000, "A"), at(now + 1, "B"))], ctx);
  // What the log keeps for that stays in the log.
  const pulls = [await target.pull(null, ctx), await target.pull("0", ctx)];
  const pulled = pulls.map(({ changes }) => changes.map((change) => change.uuid).sort());
  expect(pulled).toEqual([["n1", "n2"], ["n1", "n1", "n1", "n1", "n2", "n2", "n2"]]);
  const said = (record?: JsonObject) => [record?.title ?? null, record?.body ?? null];
  const history = async (uuid: string) => (await target.history(model, uuid)).map(({ kind, record }) => [kind, ...said(record)]);
  const merged = first.merged!.map(({ uuid, record, base }) => [uuid, ...said(record), base]);
  return { merged, since: [since.acknowledged, since.rejected ?? []], n1: await history("n1"), n2: await history("n2") };
});

it("a server's log has the columns it had in 3.0.0-rc.9: a database whose schema the application keeps gets no other", async () => {
  const db = new DatabaseSync(":memory:");
  const partition = { of: () => "p", scope: () => "p" };
  await new BackendSyncTarget(new SQLiteBackend(db), { compareAndSet: true, partition }).pull(null, ctx);
  const columns = db.prepare(`SELECT name FROM pragma_table_info('__sync_changes__')`).all().map((row) => row.name);
  expect(columns).toEqual(["uuid", "seq", "srcModel", "srcUuid", "kind", "record", "version", "fieldVersions", "parent", "part", "_extra"]);
});

describe("two server processes over one SQLite file", () => {
  it("each pulls what the other took, asked the same again and again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-hubs-"));
    const open = () => new SQLiteBackend(new DatabaseSync(join(dir, "log.db")));
    try {
      const [one, two] = [new BackendSyncTarget(open()), new BackendSyncTarget(open())];
      const put = (hub: BackendSyncTarget, uuid: string, at: number) => {
        const version = `${String(at).padStart(15, "0")}:000000:A`;
        return hub.push([{ model: "Note", uuid, kind: "saved", version, record: { uuid, _version: version } }], ctx);
      };
      await put(one, "n1", 1);
      const { cursor } = await one.pull(null, ctx);
      expect((await one.pull(cursor, ctx)).changes).toEqual([]);
      await put(two, "n2", 2);
      expect((await one.pull(cursor, ctx)).changes.map((change) => change.uuid)).toEqual(["n2"]);
      // Beaten by what the other process stored.
      expect((await put(one, "n2", 1)).conflicts.map((change) => change.uuid)).toEqual(["n2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bases a build up to 3.0.0-rc.9 stored", () => {
  /** The store as that build left it: its bases under `model\0uuid`, and no word of the keys used now. */
  async function asBefore(local: Backend, key: (name: string, uuid: string) => string) {
    for (const row of await local.query(plan("_sync_state"), ctx)) local.remove("_sync_state", row, ctx);
    for (const row of await local.query(plan("_sync_base"), ctx)) {
      const [name, uuid] = String(row.uuid).split("/") as [string, string];
      local.remove("_sync_base", row, ctx);
      local.save("_sync_base", { ...row, uuid: key(name, uuid) } as JsonObject, ctx);
    }
    await local.persist(ctx);
  }

  let stores = 0;
  for (const [name, store] of [["InMemory", () => new InMemoryBackend()], ["IndexedDB", () => new IndexedDBBackend({ name: `sb_old_${stores++}` })]] as Array<[string, () => Backend]>) {
    it(`are still the versions its edits are made from [${name}]`, async () => {
      const { remote, target } = serve("based");
      const local = store();
      const before = open(remote, "A", "based", { local });
      const b = open(remote, "B", "based");
      await before.notes.create({ uuid: "n1", title: "t0" });
      await before.notes.create({ uuid: "n2", title: "t0" });
      await settle([before, b], 1);
      await before.edit("n1", { title: "edited before the upgrade" }); // not pushed yet
      await asBefore(local, (model, uuid) => `${model}\0${uuid}`);
      const a = open(remote, "A", "based", { local });
      await a.edit("n2", { title: "edited after it" });
      await settle([a, b]);
      expect(a.heard).toEqual([]);
      expect(await b.rows()).toEqual([{ uuid: "n1", title: "edited before the upgrade" }, { uuid: "n2", title: "edited after it" }]);
      expect((await target.history("Note", "n1")).length).toBe(2);
      expect((await local.query(plan("_sync_base"), ctx)).map((row) => row.uuid).sort()).toEqual(["Note/n1", "Note/n2"]);
    });
  }

  // A release rolled back, or a tab that is still open: such a build stores its bases under its own keys again.
  it("since this one has opened the store are taken over too: the edit a conflict holds is not lost", async () => {
    const { remote } = serve("based");
    const local = new IndexedDBBackend({ name: `sb_old_${stores++}` });
    const first = open(remote, "A", "based", { local });
    const b = open(remote, "B", "based");
    await first.notes.create({ uuid: "n1", title: "t0" });
    await settle([first, b], 1);
    await b.edit("n1", { title: "B's" });
    await b.sync();
    const [synced] = await local.query(plan("_sync_base"), ctx);
    await first.edit("n1", { title: "A's" });
    await first.sync();
    expect(first.heard).toHaveLength(1);
    // As if a build up to rc.9 had heard of it: the conflict in a row of its own, beside the one this build left.
    const [held] = await local.query(plan("_sync_base"), ctx);
    local.save("_sync_base", { ...held, uuid: "Note\0n1" } as JsonObject, ctx);
    local.save("_sync_base", synced!, ctx);
    await local.persist(ctx);
    const again = open(remote, "A", "based", { local });
    await again.sync();
    expect(await again.rows()).toEqual([{ uuid: "n1", title: "A's" }]);
    await again.edit("n1", { title: "A's, settled" });
    await settle([again, b]);
    expect([await again.rows(), await b.rows(), again.heard]).toEqual([[{ uuid: "n1", title: "A's, settled" }], [{ uuid: "n1", title: "A's, settled" }], []]);
  });

  it("cut short by SQLite are given up, and a pull gives the records theirs", async () => {
    const { remote } = serve("based");
    const local = new SQLiteBackend(new DatabaseSync(":memory:"));
    const before = open(remote, "A", "based", { local });
    const b = open(remote, "B", "based");
    for (const uuid of ["n1", "n2"]) await before.notes.create({ uuid, title: "t0" });
    await settle([before, b], 1);
    await asBefore(local, (model) => model); // what is left of the key: the model
    const a = open(remote, "A", "based", { local });
    await a.sync();
    await a.edit("n1", { title: "A's" });
    await settle([a, b]);
    expect(a.heard).toEqual([]);
    expect((await b.rows())[0]).toEqual({ uuid: "n1", title: "A's" });
  });
});
