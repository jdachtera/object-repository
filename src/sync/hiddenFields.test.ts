/**
 * A field that the server's access policy hides from a client which has it already: the device sends it along with each edit of a
 * record, for that carries all of it. The edit goes through without the field, which goes from the device too; the application
 * hears of it where the user has changed that field.
 */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import type { Backend } from "../core/Backend.js";
import type { SyncChange, SyncTarget } from "../core/SyncTarget.js";
import type { MigrationBuilder } from "../migrations/types.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { isNull } from "../expressions/index.js";
import { text } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { SyncBackend } from "./SyncBackend.js";
import { MODES, breaksOff, interrupted, open, serve, withClock, type Mode, type Replica } from "./replicas.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
let databases = 0;
const STORES: Record<string, () => Backend> = {
  memory: () => new InMemoryBackend(),
  SQLite: () => new SQLiteBackend(new DatabaseSync(":memory:")),
  IndexedDB: () => new IndexedDBBackend({ name: `hidden fields ${databases++}` })
};
const NOTE = { uuid: "n1", title: "t", body: "b", tag: "internal" };

/** A server that hides `tag` once told to, and devices of a user and of an admin, who writes to the log directly. */
async function start(mode: Mode, local: Backend = new InMemoryBackend()) {
  let hidden = false;
  const { remote, target } = serve(mode, { adapter: { policy: { hide: () => (hidden ? ["tag"] : null) } } });
  const pushed: SyncChange[] = [];
  const watched: SyncTarget = {
    pull: (cursor, c, options) => remote.pull(cursor, c, options),
    push: (changes, c, options) => (pushed.push(...changes), remote.push(changes, c, options))
  };
  const between = interrupted(watched);
  const ignored: Array<{ uuid: string; fields: string[]; local: JsonObject }> = [];
  const onIgnored = ({ uuid, fields, local }: (typeof ignored)[number]) => void ignored.push({ uuid, fields, local });
  const device = open(between.target, "A", mode, { local, sync: { onIgnored } });
  const admin = open(target, "admin", mode);
  await admin.notes.create(NOTE);
  await admin.sync();
  await device.sync();
  return { device, admin, pushed, ignored, onIgnored, remote: between.target, meanwhile: between.meanwhile, hide: (on = true) => void (hidden = on) };
}
const isSent = (name: string, changes: readonly SyncChange[]) =>
  changes.some(({ record, fieldVersions }) => name in (record ?? {}) || name in (fieldVersions ?? {}));

describe.each(MODES)("a field hidden from a device that has it, in %s mode", (mode) => {
  it.each(Object.entries(STORES))("doesn't hold up its edits, and goes with the first one, on %s", async (_name, make) => {
    const { device, admin, pushed, ignored, hide } = await start(mode, make());
    const note = (await device.notes.get("n1"))!;
    hide();
    await device.edit("n1", { title: "edited" });
    await device.sync();
    expect(isSent("tag", pushed)).toBe(true);
    expect([device.heard, ignored]).toEqual([[], []]);
    expect(await device.rows()).toEqual([{ uuid: "n1", title: "edited", body: "b" }]);
    expect(note.tag ?? null).toBeNull();
    await admin.sync();
    expect(await admin.rows()).toEqual([{ ...NOTE, title: "edited" }]);

    pushed.length = 0;
    note.body = "more";
    device.notes.save(note);
    await device.notes.persist();
    await device.sync();
    await admin.sync();
    expect(pushed).toHaveLength(1);
    expect(isSent("tag", pushed)).toBe(false);
    expect([device.heard, ignored, await device.outbox()]).toEqual([[], [], []]);
    expect(await admin.rows()).toEqual([{ ...NOTE, title: "edited", body: "more" }]);
  });

  it("keeps the server's value where the user has changed it, and the application hears of that", async () => {
    const { device, admin, ignored, hide } = await start(mode);
    await device.edit("n1", { tag: "mine", title: "edited" });
    await device.edit("n1", { body: "more" });
    hide();
    await device.sync();
    await device.sync();
    expect(device.heard).toEqual([]);
    expect(ignored).toEqual([{ uuid: "n1", fields: ["tag"], local: expect.objectContaining({ tag: "mine", title: "edited", body: "more" }) }]);
    expect(await device.rows()).toEqual([{ uuid: "n1", title: "edited", body: "more" }]);
    await admin.sync();
    expect(await admin.rows()).toEqual([{ ...NOTE, title: "edited", body: "more" }]);
  });

  it("is told of where a new record sets it", async () => {
    const { device, admin, ignored, hide } = await start(mode);
    hide();
    await device.notes.create({ uuid: "n2", title: "new", tag: "mine" });
    await device.sync();
    expect(device.heard).toEqual([]);
    expect(ignored.map(({ uuid, fields }) => [uuid, fields])).toEqual([["n2", ["tag"]]]);
    await admin.sync();
    for (const { rows } of [device, admin]) expect((await rows()).at(-1)).toEqual({ uuid: "n2", title: "new" });
  });

  it("goes where a user has cleared it, too, and stays on the server", async () => {
    const { device, admin, hide } = await start(mode);
    await device.edit("n1", { tag: undefined, title: "edited" });
    hide();
    await device.sync();
    await admin.sync();
    expect(device.heard).toEqual([]);
    expect(await admin.rows()).toEqual([{ ...NOTE, title: "edited" }]);
  });

  it("comes back with what the server has, once it is shown again", async () => {
    const { device, admin, hide } = await start(mode);
    await admin.edit("n1", { tag: "the admin's" }); // earlier than the user's
    await admin.sync();
    await device.sync();
    await device.edit("n1", { tag: "mine", title: "edited" });
    hide();
    await device.sync();
    await device.sync();
    expect((await device.rows())[0]).not.toHaveProperty("tag");
    hide(false);
    await admin.sync();
    await admin.edit("n1", { body: "more" });
    await admin.sync();
    await device.sync();
    expect(await admin.rows()).toEqual([expect.objectContaining({ tag: "the admin's", body: "more" })]);
    expect(await device.rows()).toEqual(await admin.rows());
  });

  it("an edit made while the first is on its way is kept, and the field goes with that one", async () => {
    const { device, admin, ignored, meanwhile, hide } = await start(mode);
    await device.edit("n1", { tag: "mine" });
    hide();
    meanwhile.pushed = () => device.edit("n1", { title: "edited" });
    await device.sync();
    await device.sync();
    expect(device.heard).toEqual([]);
    expect(ignored.map(({ fields }) => fields)).toEqual([["tag"]]);
    expect(await device.rows()).toEqual([{ uuid: "n1", title: "edited", body: "b" }]);
    await admin.sync();
    expect(await admin.rows()).toEqual([{ ...NOTE, title: "edited" }]);
  });

  it("which one the user has changed is known after a restart, and not of an edit an older build has queued", async () => {
    for (const isOld of [false, true]) {
      const { device, ignored, onIgnored, remote, hide } = await start(mode);
      await device.edit("n1", { title: "edited" });
      for (const { fields, ...entry } of await device.outbox()) {
        expect(fields).toEqual(["title"]);
        if (isOld) device.local.save("_outbox", entry as JsonObject, ctx);
      }
      await device.local.persist(ctx);
      device.orm.dispose();
      hide();
      const again = open(remote, "A", mode, { local: device.local, sync: { onIgnored } });
      await again.sync();
      expect(again.heard).toEqual([]);
      expect(ignored.map(({ fields }) => fields)).toEqual(isOld ? [["tag"]] : []);
      expect(await again.rows()).toEqual([{ uuid: "n1", title: "edited", body: "b" }]);
    }
  });

  it("goes where an answer got lost, too", async () => {
    const { device, ignored, meanwhile, hide } = await start(mode);
    await device.edit("n1", { tag: "mine", title: "edited" });
    hide();
    meanwhile.pushed = breaksOff;
    await expect(device.sync()).rejects.toThrow("connection lost");
    expect(ignored).toEqual([]);
    await device.sync();
    // Of whole records, the log says that the server has the edit, so it doesn't go again. What was left out of it, the log doesn't say.
    const isTold = mode !== "plain";
    expect([device.heard, ignored.map(({ fields }) => fields), await device.outbox()]).toEqual([[], isTold ? [["tag"]] : [], []]);
    expect((await device.rows())[0]!.tag).toBe(isTold ? undefined : "mine");
    await device.edit("n1", { body: "more" });
    await device.sync();
    expect([device.heard, ignored.length]).toEqual([[], isTold ? 1 : 0]);
    expect(await device.rows()).toEqual([{ uuid: "n1", title: "edited", body: "more" }]);
  });

  it("an edit the server has isn't pushed again after a lost answer, to be refused for what became of the record since", async () => {
    for (const atomic of [false, true]) {
      let hidden = false;
      const policy: AccessPolicy = { hide: () => (hidden ? ["tag"] : null), write: (_model, record) => record.body !== "locked" };
      const { remote, target } = serve("plain", { adapter: { policy }, target: { atomic: () => atomic } });
      const { target: flaky, meanwhile } = interrupted(remote);
      const [device, admin] = [open(flaky, "A", "plain"), open(target, "admin", "plain")];
      for (const uuid of ["n1", "n2"]) await admin.notes.create({ ...NOTE, uuid });
      await admin.sync();
      await device.sync();
      await device.edit("n1", { title: "edited" });
      meanwhile.pushed = breaksOff;
      await expect(device.sync()).rejects.toThrow("connection lost");
      hidden = true;
      await admin.sync();
      await admin.edit("n1", { body: "locked" });
      await admin.sync();
      await device.edit("n2", { title: "an hour of work" });
      await device.sync();
      await admin.sync();
      expect(device.heard).toEqual([]);
      expect((await admin.rows()).map(({ title, body }) => [title, body])).toEqual([["edited", "locked"], ["an hour of work", "b"]]);
    }
  });

  it("isn't told of with a value that came from another device", async () => {
    const { device, admin, ignored, meanwhile, hide } = await start(mode);
    await admin.edit("n1", { tag: "the admin's" });
    await admin.sync();
    await device.sync();
    await device.edit("n1", { title: "edited" });
    await device.notes.create({ uuid: "n2", title: "new" });
    meanwhile.pushed = breaksOff;
    await expect(device.sync()).rejects.toThrow("connection lost");
    hide();
    await device.edit("n1", { body: "more" });
    await device.sync();
    await device.sync();
    expect([device.heard, ignored]).toEqual([[], []]);
    expect(await device.rows()).toEqual([{ uuid: "n1", title: "edited", body: "more" }, { uuid: "n2", title: "new" }]);
  });

  it("which one the user has changed is still known once the edit had to be stamped again", async () => {
    const { device, admin, ignored, hide } = await start(mode);
    hide();
    await withClock(3_600_000, () => device.edit("n1", { title: "edited" }));
    for (let i = 0; i < 3; i++) await device.sync();
    expect([device.heard.filter((news) => !news.includes("VERSION_AHEAD")), ignored]).toEqual([[], []]);
    expect(await device.rows()).toEqual([{ uuid: "n1", title: "edited", body: "b" }]);
    await admin.sync();
    expect(await admin.rows()).toEqual([{ ...NOTE, title: "edited" }]);
  });

  it("which ones the user has changed go by their new names after a migration", async () => {
    const { device } = await start(mode);
    await device.edit("n1", { tag: "mine", body: "more" });
    device.orm.dispose();
    const migrated = new RepositoryManager({ backend: device.backend });
    migrated.define({ name: "Note", properties: { title: text(), text: text(), tag: text(), label: text() } });
    const up = (m: MigrationBuilder) => {
      m.renameField("Note", "body", "text", "text");
      m.copyField("Note", "tag", "label", "text");
    };
    await migrated.migrate([{ name: "0001_names", up }]);
    expect((await device.outbox()).map(({ fields }) => [...(fields as string[])].sort())).toEqual([["label", "tag", "text"]]);
    migrated.dispose();
  });

  it("goes with what an index on the device keeps of it", async () => {
    const { device, remote, hide } = await start(mode);
    const indexes = [{ name: "tags", fields: ["tag"], text: true, portable: true }];
    device.orm.dispose();
    const indexed = open(remote, "A", mode, { local: device.local, indexes });
    await indexed.edit("n1", { tag: "confidential" });
    const stored = async () => JSON.stringify(await indexed.local.query({ model: "Note", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx));
    expect(await stored()).toContain("confidential");
    hide();
    await indexed.sync();
    expect(await stored()).not.toContain("confidential");
    expect((await indexed.notes.all().search("confidential", { fields: ["tag"], index: "tags" })).length).toBe(0);
  });

  it("an application that puts it elsewhere at once, as it hears of it, does so", async () => {
    const { device, admin, remote, hide } = await start(mode);
    device.orm.dispose();
    const saved: Array<Promise<void>> = [];
    const again: Replica = open(remote, "A", mode, {
      local: device.local,
      sync: { onIgnored: ({ uuid, local }) => void saved.push(again.edit(uuid, { body: `b (${String(local.tag)})` })) }
    });
    await again.edit("n1", { tag: "mine" });
    hide();
    await again.sync();
    await Promise.all(saved);
    await again.sync();
    await admin.sync();
    expect([again.heard, saved.length]).toEqual([[], 1]);
    expect(await again.rows()).toEqual([{ uuid: "n1", title: "t", body: "b (mine)" }]);
    expect(await admin.rows()).toEqual([{ ...NOTE, body: "b (mine)" }]);
  });

  it.each(["renameField", "addField", "transform"] as const)("nothing goes that a migration (%s) has made while an answer was lost", async (kind) => {
    const { device, remote, ignored, meanwhile, onIgnored } = await start(mode);
    await device.edit("n1", { body: "an hour of writing" });
    meanwhile.pushed = breaksOff;
    await expect(device.sync()).rejects.toThrow("connection lost");
    device.orm.dispose();
    const backend = new SyncBackend({ local: device.local, remote, nodeId: "A", fieldLevel: mode === "field", based: mode === "based", onIgnored });
    const orm = new RepositoryManager({ backend });
    const notes = orm.define({ name: "Note", properties: { title: text(), body: text(), tag: text(), more: text() } });
    const up = (m: MigrationBuilder): void => {
      if (kind === "renameField") m.renameField("Note", "body", "more", "text");
      else if (kind === "addField") m.addField("Note", "more", "text", { fill: "filled" });
      else m.transform("Note", "more", ["more"]);
    };
    const transforms = { more: (record: JsonObject): JsonObject => ({ ...record, more: `from ${String(record.body)}` }) };
    await orm.migrate([{ name: "0001_more", up, transforms }]);
    const before = structuredClone(await notes.get("n1"));
    expect(before!.more).toBeTruthy();
    for (let i = 0; i < 3; i++) await backend.reconcile(ctx);
    expect(structuredClone(await notes.get("n1"))).toEqual(before);
    expect(ignored).toEqual([]);
    orm.dispose();
  });

  it("stays where a unique index of the device leaves out the records that have it, and holds nothing up", async () => {
    const { device, admin, remote, ignored, onIgnored, hide } = await start(mode);
    device.orm.dispose();
    const indexes = [{ name: "live", fields: ["title"], unique: true, where: isNull("tag") }];
    const indexed = open(remote, "A", mode, { local: device.local, indexes, sync: { onIgnored } });
    await indexed.notes.create({ uuid: "n2", title: "t" });
    await indexed.edit("n1", { tag: "mine", body: "edited" });
    hide();
    await indexed.notes.create({ uuid: "n3", title: "other" });
    for (let i = 0; i < 3; i++) await indexed.sync();
    expect([indexed.heard, ignored.map(({ fields }) => fields), await indexed.outbox()]).toEqual([[], [["tag"]], []]);
    expect(await indexed.rows()).toEqual([{ uuid: "n1", title: "t", body: "edited", tag: "mine" }, { uuid: "n2", title: "t" }, { uuid: "n3", title: "other" }]);
    await admin.sync();
    expect((await admin.rows())[0]).toEqual({ ...NOTE, body: "edited" });
    // Once the other is out of the way, it goes with the next edit.
    await indexed.edit("n2", { title: "t2" });
    await indexed.edit("n1", { body: "more" });
    await indexed.sync();
    expect((await indexed.rows())[0]).toEqual({ uuid: "n1", title: "t", body: "more" });
    expect(ignored).toHaveLength(1);
  });

  it("is told of as a whole new record's where the device had that before it synced", async () => {
    const local = new InMemoryBackend();
    local.save("Note", { uuid: "n9", title: "old", tag: "only here" }, ctx);
    await local.persist(ctx);
    const { device, ignored, hide } = await start(mode, local);
    hide();
    await device.edit("n9", { title: "edited" });
    await device.sync();
    expect(ignored).toEqual([{ uuid: "n9", fields: ["tag"], local: expect.objectContaining({ title: "edited", tag: "only here" }) }]);
  });

  it("goes along with the answer in one flush, and is tried again by itself where the store fails for a moment", async () => {
    const { device, ignored, meanwhile, hide } = await start(mode);
    for (const uuid of ["n2", "n3"]) await device.notes.create({ uuid, tag: "t" });
    await device.sync();
    for (const uuid of ["n1", "n2", "n3"]) await device.edit(uuid, { tag: "mine" });
    const persist = device.local.persist.bind(device.local);
    let [flushes, isBroken] = [0, false];
    device.local.persist = async (c) => {
      flushes++;
      if (!isBroken) return persist(c);
      isBroken = false;
      device.local.discardPending!();
      throw new Error("the disk is full");
    };
    hide();
    meanwhile.pushed = () => void (flushes = 0);
    await device.sync();
    expect([ignored.length, (await device.rows()).some((row) => "tag" in row)]).toEqual([3, false]);
    expect(flushes).toBeLessThan(6); // the answer, the bases in based mode, and what is noted of the pull
    hide(false);
    await device.edit("n1", { tag: "again" });
    hide();
    meanwhile.pushed = () => void (isBroken = true);
    await device.sync();
    expect([ignored.length, (await device.rows()).some((row) => "tag" in row), await device.outbox()]).toEqual([4, false, []]);
  });

  it("is told of once, after the answer is stored", async () => {
    const { device, ignored, meanwhile, hide } = await start(mode);
    await device.edit("n1", { tag: "mine", title: "edited" });
    hide();
    const persist = device.local.persist.bind(device.local);
    let isBroken = false;
    device.local.persist = async (c) => {
      if (!isBroken) return persist(c);
      device.local.discardPending!(); // as a store does with a flush that failed
      throw new Error("disk I/O error");
    };
    meanwhile.pushed = () => void (isBroken = true);
    await expect(device.sync()).rejects.toThrow("disk I/O error");
    expect(ignored).toEqual([]);
    isBroken = false;
    await device.sync();
    await device.sync();
    expect(ignored.map(({ fields }) => fields)).toEqual([["tag"]]);
    expect(await device.rows()).toEqual([{ uuid: "n1", title: "edited", body: "b" }]);
  });

  it("an answer that doesn't say which fields, or names others than were sent, changes nothing", async () => {
    const { device, remote, ignored, onIgnored } = await start(mode);
    device.orm.dispose();
    const odd: SyncTarget = {
      pull: (cursor, c, options) => remote.pull(cursor, c, options),
      push: async (changes, c, options) => {
        const answer = await remote.push(changes, c, options);
        return { ...answer, ignored: [{ model: "Note", uuid: "n1" }, { model: "Note", uuid: "n2", fields: ["uuid", "_version", "toString", "tag"] }] as never };
      }
    };
    const again = open(odd, "A", mode, { local: device.local, sync: { onIgnored } });
    await again.edit("n1", { title: "edited" });
    await again.notes.create({ uuid: "n2", title: "new" });
    await again.sync();
    expect([ignored, await again.outbox()]).toEqual([[], []]);
    expect(await again.rows()).toEqual([{ ...NOTE, title: "edited" }, { uuid: "n2", title: "new" }]);
  });
});

it("a hidden field the user has changed is told of after a conflict that the application settled", async () => {
  const { device, admin, ignored, hide } = await start("based");
  await device.edit("n1", { tag: "mine", title: "edited" });
  await admin.edit("n1", { body: "the admin's" });
  await admin.sync();
  hide();
  await device.sync();
  expect([device.heard, ignored]).toEqual([["conflict n1"], []]);
  await device.edit("n1", { body: "the admin's" });
  await device.sync();
  expect(ignored).toEqual([{ uuid: "n1", fields: ["tag"], local: expect.objectContaining({ tag: "mine", title: "edited" }) }]);
  expect(await device.rows()).toEqual([{ uuid: "n1", title: "edited", body: "the admin's" }]);
  await admin.sync();
  expect(await admin.rows()).toEqual([{ ...NOTE, title: "edited", body: "the admin's" }]);
});

it.each(MODES)("what a server sets on an edit that has a hidden field waits for a unique value, and comes once that is free, in %s mode", async (mode) => {
  for (const hidden of [true, false]) {
    const stamp = ({ record }: { record: JsonObject }): JsonObject => ({ ...record, title: String(record.title).trim() });
    const { remote, target } = serve(mode, { target: { stamp }, adapter: { policy: { hide: () => (hidden ? ["tag"] : null) } } });
    const admin = open(target, "admin", mode);
    await admin.notes.create(NOTE);
    await admin.sync();
    const device = open(remote, "A", mode, { indexes: [{ name: "title", fields: ["title"], unique: true }] });
    await device.sync();
    await device.notes.create({ uuid: "n2", title: "X" });
    await device.edit("n1", { title: " X" });
    await device.sync();
    await device.sync();
    expect(device.heard).toEqual(["n1 waits for n2 (title)"]);
    await device.edit("n2", { title: "Y" });
    for (let i = 0; i < 2; i++) await device.sync();
    expect((await device.rows()).map(({ title }) => title)).toEqual(["X", "Y"]);
  }
});
