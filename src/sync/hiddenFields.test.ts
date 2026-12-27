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
import type { Backend } from "../core/Backend.js";
import type { SyncChange, SyncTarget } from "../core/SyncTarget.js";
import type { MigrationBuilder } from "../migrations/types.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { text } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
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

  it("an answer that got lost names it again", async () => {
    const { device, ignored, meanwhile, hide } = await start(mode);
    await device.edit("n1", { tag: "mine", title: "edited" });
    hide();
    meanwhile.pushed = breaksOff;
    await expect(device.sync()).rejects.toThrow("connection lost");
    expect(ignored).toEqual([]);
    await device.sync();
    await device.sync();
    expect(device.heard).toEqual([]);
    expect(ignored.map(({ fields }) => fields)).toEqual([["tag"]]);
    expect(await device.rows()).toEqual([{ uuid: "n1", title: "edited", body: "b" }]);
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
});
