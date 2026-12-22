/**
 * Sync over every kind of store: as a replica's local one, in every mode (one a build up to 3.0.0-rc.9 kept
 * its bases in included), and as the one the server keeps its log in.
 */
import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { BackendSyncTarget } from "./BackendSyncTarget.js";
import { MODES, open, serve, settle } from "./replicas.testutil.js";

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
