/**
 * What the server has and this device's store can't take: a value of a kind it has no place for, a model whose name is
 * no table's. It is one record, or one model, that is missing here. The device goes on pulling the others and pushing
 * its own edits, and the application is told what isn't stored.
 */
import { describe, expect, it } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import type { SyncChange, SyncTarget } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT as ctx, type Context, type JsonObject } from "../core/types.js";
import { integer, text } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { MODES, serve, type Mode } from "./replicas.testutil.js";
import { SyncBackend } from "./SyncBackend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const plan = (model: string) => ({ model, where: { type: "all" as const }, order: [], paging: { start: 0 } });

/** A store that takes no object in `n`, as one with a column of numbers for it. (The library's own keep such a value beside theirs.) */
class Picky extends SQLiteBackend {
  private refuses = false;

  override save(...args: Parameters<SQLiteBackend["save"]>): void {
    super.save(...args);
    const [model, { n }] = args;
    if (model === "Note" && typeof n === "object" && n !== null) this.refuses = true;
  }

  override async persist(context: Context) {
    if (!this.refuses) return super.persist(context);
    this.refuses = false;
    this.discardPending();
    throw new Error("datatype mismatch");
  }
}

/** A device whose build declares `n`, which the server's doesn't yet. */
function device(remote: SyncTarget, mode: Mode, local: Backend = new Picky(new DatabaseSync(":memory:"))) {
  const backend = new SyncBackend({ local, remote, nodeId: "B", fieldLevel: mode === "field", based: mode === "based" });
  const notes = new RepositoryManager({ backend }).define({ name: "Note", properties: { title: text(), n: integer() } });
  const rows = async () => Object.fromEntries((await backend.query(plan("Note"), ctx)).map(({ uuid, title, n }) => [uuid, n == null ? title : [title, n]]));
  const sync = () => backend.reconcile(ctx).then(() => "synced", (error: { code?: string; message: string }) => `${error.code}: ${error.message}`);
  return { local, backend, notes, rows, sync };
}

let last = 0;
/** Another user's change, pushed as it is. */
function other(mode: Mode, uuid: string, record: JsonObject, base: string | null = null): SyncChange {
  const version = `${String((last = Math.max(Date.now(), last + 1))).padStart(15, "0")}:000000:A`;
  const change: SyncChange = { model: "Note", uuid, kind: "saved", version, record: { uuid, ...record } };
  if (mode === "based") return { ...change, base };
  return mode === "field" ? { ...change, fieldVersions: Object.fromEntries(Object.keys(record).map((name) => [name, version])) } : change;
}

describe.each(MODES)("a record this device's store refuses [%s]", (mode) => {
  it("is missing by itself, until the server has one that fits", async () => {
    const { target, adapter, remote } = serve(mode, { adapter: { maxChanges: 2 } });
    const push = async (...changes: SyncChange[]) => expect(await adapter.handle({ method: "push", params: { changes } }, ctx)).toMatchObject({ ok: true, result: { conflicts: [] } });
    const refused = other(mode, "n2", { title: "two", n: { not: "a number" } });
    await push(other(mode, "n1", { title: "one", n: 1 }), refused, other(mode, "n3", { title: "three" }));
    const b = device(remote, mode);
    await b.notes.create({ uuid: "m1", title: "mine" });
    expect(await b.sync()).toMatch(/^NOT_STORED: .* Note "n2" \(.+\)\. All else is synced\.$/);
    expect(await b.rows()).toEqual({ n1: ["one", 1], n3: "three", m1: "mine" });
    expect((await target.latest("Note", "m1", ctx))!.record).toMatchObject({ title: "mine" });
    // Told once a session, and nobody's changes wait for it in the next one either.
    await push(other(mode, "n4", { title: "four" }));
    expect(await b.sync()).toBe("synced");
    const again = device(remote, mode, b.local);
    await push(other(mode, "n5", { title: "five" }));
    expect(await again.sync()).toMatch(/^NOT_STORED: .* Note "n2" /);
    expect(await again.rows()).toEqual({ n1: ["one", 1], n3: "three", n4: "four", n5: "five", m1: "mine" });
    await push(other(mode, "n2", { title: "two", n: 2 }, refused.version));
    expect(await again.sync()).toBe("synced");
    expect(await again.rows()).toMatchObject({ n2: ["two", 2] });
  });

  it("is missing by itself also as what a push is answered with", async () => {
    const { target, remote } = serve(mode);
    await target.push([other(mode, "n1", { title: "one" }), other(mode, "n2", { title: "two" })], ctx);
    let meanwhile: (() => Promise<unknown>) | undefined;
    const b = device({ ...bound(remote), push: async (...sent) => (await meanwhile?.(), remote.push(...sent)) }, mode);
    expect(await b.sync()).toBe("synced");
    await b.notes.patch("n1", { title: "here" });
    await b.notes.patch("n2", { title: "here too" });
    const base = (await target.latest("Note", "n1", ctx))!.version;
    meanwhile = () => ((meanwhile = undefined), target.push([other(mode, "n1", { title: "there", n: { not: "a number" } }, base)], ctx));
    await b.sync();
    await b.sync();
    expect(await b.sync()).toBe("synced");
    expect(await b.rows()).toMatchObject({ n2: "here too" });
    expect((await target.latest("Note", "n2", ctx))!.record).toMatchObject({ title: "here too" });
    if (mode !== "based") expect(await b.local.query(plan("_outbox"), ctx)).toEqual([]);
  });

  it("isn't taken for one where the store takes nothing: all of it comes once it does", async () => {
    const { target, remote } = serve(mode);
    await target.push([other(mode, "n1", { title: "one" }), other(mode, "n2", { title: "two" })], ctx);
    const local = new InMemoryBackend();
    const persist = local.persist.bind(local);
    let full = true;
    local.persist = (context: Context) => (full ? Promise.reject(new Error("the disk is full")) : persist(context));
    const b = device(remote, mode, local);
    expect(await b.sync()).toBe("undefined: the disk is full");
    full = false;
    expect(await b.sync()).toBe("synced");
    expect(await b.rows()).toEqual({ n1: "one", n2: "two" });
  });

  it("isn't taken for one where the store has room for little: all of it comes once there is more", async () => {
    const { target, remote } = serve(mode);
    await target.push([other(mode, "n1", { title: "one" }), other(mode, "n2", { title: "x".repeat(5_000) }), other(mode, "n3", { title: "three" })], ctx);
    const local = new InMemoryBackend();
    const [save, persist] = [local.save.bind(local), local.persist.bind(local)];
    let [room, size] = [4_000, 0];
    local.save = (...args) => ((size += JSON.stringify(args[1]).length), save(...args));
    local.persist = (context: Context) => {
      const fits = size <= room;
      size = 0;
      if (fits) return persist(context);
      local.discardPending!();
      return Promise.reject(new Error("the disk is full"));
    };
    const b = device(remote, mode, local);
    expect([await b.sync(), await b.sync()]).toEqual(["undefined: the disk is full", "undefined: the disk is full"]);
    room = Infinity;
    expect(await b.sync()).toBe("synced");
    expect(Object.keys(await b.rows()).sort()).toEqual(["n1", "n2", "n3"]);
    expect((await local.query(plan("_sync_state"), ctx)).map(({ uuid }) => uuid)).not.toContain("tried");
  });
});

describe.each(MODES)("a model this device's store has no place for [%s]", (mode) => {
  it("keeps none of the others from it", async () => {
    const { target, remote } = serve(mode, { adapter: { models: null } });
    await target.push([{ ...other(mode, "x1", { title: "?" }), model: 'a"; --' }, other(mode, "n1", { title: "one" })], ctx);
    const b = device(remote, mode);
    expect(await b.sync()).toMatch(/^NOT_STORED: .* the records of /);
    expect(await b.sync()).toBe("synced");
    expect(await b.rows()).toEqual({ n1: "one" });
  });

  it("nor do the records of one whose name is another's in other letters replace those, or remove them", async () => {
    const { adapter, remote } = serve(mode, { adapter: { models: null } });
    const b = device(remote, mode);
    await b.notes.create({ uuid: "n1", title: "mine" });
    expect(await b.sync()).toBe("synced");
    const alike = [other(mode, "n1", { title: "theirs" }), { ...other(mode, "n1", {}), kind: "removed" as const, fieldVersions: undefined }];
    await adapter.handle({ method: "push", params: { changes: alike.map((change, i) => ({ ...change, model: i ? "note" : "NOTE" })) } }, ctx);
    expect(await b.sync()).toMatch(/^NOT_STORED: .*"NOTE" \(to SQLite, "Note" is the same table\) and 1 more\. /);
    expect(await b.rows()).toEqual({ n1: "mine" });
  });
});

/** A target's own methods, to put another beside. */
const bound = (target: SyncTarget): SyncTarget => ({ pull: target.pull.bind(target), push: target.push.bind(target) });
