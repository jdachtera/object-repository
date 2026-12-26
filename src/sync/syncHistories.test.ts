/**
 * Histories that left replicas apart, or dropped an edit: an edit after a reload under another device's fast
 * clock, a field cleared for good, a removal in the same persist as an edit, an edit against a removal, a
 * record whose first push was stored and not answered, and edits refused by the server.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SYSTEM_CONTEXT as ctx, type Context, type JsonObject } from "../core/types.js";
import type { SyncChange, SyncPushResult, SyncTarget } from "../core/SyncTarget.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import type { SyncRejectedChange } from "./SyncBackend.js";
import { MODES, breaksOff, interrupted, open, serve, settle, withClock, type Mode, type Replica } from "./replicas.testutil.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 3));

/** Devices holding n1 = { title: "t0", body: "b0" }. */
async function sharing(mode: Mode, ids: readonly string[], options: Parameters<typeof serve>[1] = {}) {
  const server = serve(mode, options);
  const devices = ids.map((id) => open(server.remote, id, mode));
  await devices[0]!.notes.create({ uuid: "n1", title: "t0", body: "b0" });
  await settle(devices, 1);
  return { ...server, devices };
}
/** A record without the sync layer's own fields. */
const plainly = (record: JsonObject | null | undefined) => (record ? Object.fromEntries(Object.entries(record).filter(([name, value]) => !name.startsWith("_") && value !== null)) : null);
const all = (replicas: readonly Replica[]) => Promise.all(replicas.map((replica) => replica.rows()));

describe.each(MODES)("sync histories [%s]", (mode) => {
  it("an edit after a reload wins over the version it was made from, whatever clock wrote that", async () => {
    for (const how of ["save", "patch", "remove"] as const) {
      const { remote, devices } = await sharing(mode, ["A", "B"]);
      const b = devices[1]!;
      await withClock(60_000, () => b.edit("n1", { title: "from B" })); // a minute fast: servers take five
      await settle([b, devices[0]!], 1);
      const a = open(remote, "A", mode, { local: devices[0]!.local });
      expect((await a.rows())[0]!.title).toBe("from B");
      if (how === "save") await a.edit("n1", { title: "A, later" });
      else if (how === "patch") await a.notes.patch("n1", { title: "A, later" });
      else await a.remove("n1");
      await settle([a, b]);
      for (const rows of await all([a, b])) expect(rows).toEqual(how === "remove" ? [] : [{ uuid: "n1", title: "A, later", body: "b0" }]);
      expect([...a.heard, ...b.heard]).toEqual([]);
    }
  });

  it("a record stored by a fast clock doesn't put other records' stamps ahead", async () => {
    const { devices, target, remote } = await sharing(mode, ["A"]);
    await devices[0]!.notes.create({ uuid: "n2", title: "other" });
    await withClock(3_600_000, () => devices[0]!.edit("n1", { title: "fast" }));
    const a = open(remote, "A", mode, { local: devices[0]!.local });
    await a.edit("n1", { title: "after the clock was set right" });
    await a.edit("n2", { title: "edited" });
    await settle([a]);
    expect(a.heard).toEqual(["rejected VERSION_AHEAD n1"]);
    expect((await target.latest("Note", "n1", ctx))!.record!.title).toBe("after the clock was set right");
    expect((await target.latest("Note", "n2", ctx))!.record!.title).toBe("edited");
  });

  it("an edit whose stamp is refused is the latest all the same, with those made while it was pushed", async () => {
    if (mode === "based") return; // one change per record
    const { remote, target, devices } = await sharing(mode, ["A", "B"]);
    const { meanwhile, target: slow } = interrupted(remote);
    const [a, b] = [open(slow, "A", mode, { local: devices[0]!.local }), devices[1]!];
    await a.sync();
    await withClock(360_000, () => a.edit("n1", { title: "fast" }));
    meanwhile.push = () => a.edit("n1", { title: "fast, too" }); // past the one before
    await a.sync();
    expect(a.heard).toEqual(["rejected VERSION_AHEAD n1"]);
    await withClock(5_000, () => a.edit("n1", { title: "last", body: "last" }));
    await withClock(10_000, () => b.edit("n1", { tag: "B's" }));
    await b.sync();
    // By now the stamps refused then would be taken.
    await withClock(180_000, () => settle([a, b]));
    const last = { uuid: "n1", ...(mode === "field" ? { title: "last", body: "last" } : { title: "t0", body: "b0" }), tag: "B's" };
    for (const rows of await all([a, b])) expect(rows).toEqual([last]);
    expect((await target.latest("Note", "n1", ctx))!.version < `${String(Date.now() + 60_000).padStart(15, "0")}`).toBe(true);
  });

  it("an edit refused for what it says leaves those before it, also where all of them were refused for their stamps first", async () => {
    if (mode === "based") return; // one change per record
    const adapter = { policy: { write: (_model: string, record: JsonObject) => record.body !== "bad" } };
    for (const [isMade, isUnder] of [[true, false], [false, false], [true, true]]) {
      const heard: string[][] = [];
      for (const offset of [0, 3_600_000]) {
        const { devices, remote } = await sharing(mode, ["B"], { adapter });
        const b = devices[0]!;
        const a = open(remote, "A", mode);
        if (isMade) await b.remove("n1"); // A makes one of its own, not knowing, or once it has heard
        if (isUnder) await b.sync();
        if (!isMade || isUnder) await a.sync();
        await withClock(offset, async () => {
          if (isMade) await a.notes.create({ uuid: "n1", title: "t0", body: "b0" });
          await a.edit("n1", { title: "A's" });
          await a.edit("n1", { body: "bad" });
        });
        await b.sync();
        await settle([a, b]);
        const where = { isMade, isUnder, offset };
        for (const replica of [a, b]) expect([where, await replica.rows()]).toEqual([where, [{ uuid: "n1", title: "A's", body: "b0" }]]);
        expect(await a.outbox()).toEqual([]);
        heard.push(a.heard);
      }
      expect(heard[1]).toEqual(["rejected VERSION_AHEAD n1", ...heard[0]!]);
    }
  });

  it("edits made one after the other stay in that order under new stamps", async () => {
    const { devices, remote } = await sharing(mode, ["A", "B"]);
    const b = devices[1]!;
    await withClock(200_000, () => b.edit("n1", { tag: "B's" }));
    await settle([b, devices[0]!], 1);
    const a = open(remote, "A", mode, { local: devices[0]!.local });
    await a.edit("n1", { title: "first" }); // just past B's, …
    await a.edit("n1", { title: "last" });
    await withClock(-200_000, () => a.sync()); // … which the server's clock, set back since, finds ahead
    expect(a.heard).toEqual(["rejected VERSION_AHEAD n1"]);
    await settle([a, b]);
    for (const rows of await all([a, b])) expect(rows).toEqual([{ uuid: "n1", title: "last", body: "b0", tag: "B's" }]);
    expect(await a.outbox()).toEqual([]);
  });

  it("nor does one made before the clock went wrong count as made after what others have done since", async () => {
    if (mode === "based") return;
    const { devices } = await sharing(mode, ["A", "B"], { adapter: { policy: { write: (_model, record) => record.body !== "bad" } } });
    const [a, b] = [devices[0]!, devices[1]!];
    await a.edit("n1", { title: "A's" });
    await withClock(60_000, () => b.edit("n1", { title: "B's, later" }));
    await b.sync();
    await withClock(3_600_000, () => a.edit("n1", { body: "bad" }));
    await settle([a, b]);
    for (const rows of await all([a, b])) expect(rows).toEqual([{ uuid: "n1", title: "B's, later", body: "b0" }]);
  });

  it("an edit refused for its device's nodeId goes once that has another", async () => {
    for (const nodeId of ["x".repeat(600), "a\u0000b"]) {
      const { remote, devices } = await sharing(mode, ["B"]);
      const b = devices[0]!;
      const a = open(remote, nodeId, mode);
      await a.sync();
      await a.edit("n1", { title: "A's" });
      await a.sync();
      expect(a.heard).toEqual(["rejected VERSION_AHEAD n1"]);
      const again = open(remote, "A", mode, { local: a.local });
      await settle([again, b]);
      for (const replica of [again, b]) expect([nodeId.length, await replica.rows(), await replica.outbox()]).toEqual([nodeId.length, [{ uuid: "n1", title: "A's", body: "b0" }], []]);
    }
  });

  it("a default made here has what the server set on it, also where the answer to its push was lost", async () => {
    for (const isRestarted of [false, true]) {
      const { remote } = serve(mode, { target: { stamp: ({ record }) => ({ ...record, tag: "the server's" }) } });
      const { meanwhile, target } = interrupted(remote);
      let a = open(target, "A", mode);
      await a.notes.create({ uuid: "n1", title: "t0" }, { onConflict: "ignore" });
      meanwhile.pushed = breaksOff;
      await expect(a.sync()).rejects.toThrow("connection lost");
      if (isRestarted) a = open(target, "A", mode, { local: a.local });
      await settle([a]);
      expect([await a.rows(), await a.outbox(), a.heard]).toEqual([[{ uuid: "n1", title: "t0", tag: "the server's" }], [], []]);
    }
  });

  it("nor does its new stamp put it past what others have done to the record after it", async () => {
    if (mode === "based") return; // it hears of the conflict
    for (const what of ["edit", "remove"] as const) {
      const { remote, devices } = await sharing(mode, ["B"]);
      const b = devices[0]!;
      const a = open(remote, "a\u0000b", mode); // (no server takes that)
      await a.sync();
      await a.edit("n1", { title: "A's", tag: "A's" });
      await tick();
      if (what === "edit") await b.edit("n1", { title: "B's, later" });
      else await b.remove("n1");
      await b.sync();
      await a.sync();
      expect(a.heard).toEqual(["rejected VERSION_AHEAD n1"]);
      const again = open(remote, "A", mode, { local: a.local });
      await settle([again, b]);
      const edited = { uuid: "n1", title: "B's, later", body: "b0", ...(mode === "field" ? { tag: "A's" } : {}) };
      for (const replica of [again, b]) expect([what, await replica.rows()]).toEqual([what, what === "edit" ? [edited] : []]);
      expect(await again.outbox()).toEqual([]);
    }
  });

  it("a cleared field stays cleared when another device pushes an older copy of the record", async () => {
    const { devices } = await sharing(mode, ["A", "B", "C"]);
    const [a, b, c] = devices as [Replica, Replica, Replica];
    await a.edit("n1", { body: undefined });
    await settle([a, b], 1);
    await a.edit("n1", { title: "t1" });
    await settle([a, b], 1);
    await tick();
    await c.edit("n1", { tag: "y" }); // offline all along
    if (mode === "based") return; // refused, and `onConflict` hears of it: nothing comes back
    await settle([c, b, a]);
    const rows = await all([a, b, c]);
    expect(rows).toEqual([rows[0], rows[0], rows[0]]);
    // Field by field C's edit only adds its tag; in plain mode its copy is the later record, whole.
    expect(rows[0]).toEqual([mode === "field" ? { uuid: "n1", title: "t1", tag: "y" } : { uuid: "n1", title: "t0", body: "b0", tag: "y" }]);
  });

  it("a removal in the same persist as an edit or a create holds", async () => {
    for (const restarted of [false, true]) {
      const { remote, devices } = await sharing(mode, ["A", "B"]);
      const b = devices[1]!;
      const a = restarted ? open(remote, "A", mode, { local: devices[0]!.local }) : devices[0]!;
      const note = (await a.notes.get("n1"))!;
      note.title = "edited";
      a.notes.save(note);
      a.notes.remove(note);
      const draft = a.notes.createInstance({ uuid: "draft", title: "draft" });
      a.notes.save(draft);
      a.notes.remove(draft);
      await a.notes.persist();
      expect(await a.rows()).toEqual([]);
      await settle([a, b]);
      expect(await all([a, b])).toEqual([[], []]);
    }
  });

  it("in a transaction too", async () => {
    const { remote, devices } = await sharing(mode, ["A", "B"]);
    const a = open(remote, "A", mode, { local: devices[0]!.local });
    await a.orm.transaction(async (tx) => {
      const notes = tx.repository<typeof a.notes>("Note");
      const note = (await notes.get("n1"))!;
      note.title = "x";
      notes.save(note);
      notes.remove(note);
    });
    await settle([a, devices[1]!]);
    expect(await all([a, devices[1]!])).toEqual([[], []]);
  });

  it("an edit that beats a concurrent removal brings back the same record on every device", async () => {
    if (mode === "based") return; // one of the two is refused, and `onConflict` hears of it
    for (const [synced, compacted] of [[false, false], [true, false], [true, true]]) {
      const { remote, target, devices } = await sharing(mode, ["A", "B", "D"]);
      const [a, b, d] = devices as [Replica, Replica, Replica];
      await b.edit("n1", { body: "B's body" });
      if (synced) await settle([b, d], 1); // D has B's body before the removal
      await b.remove("n1");
      await tick();
      await a.edit("n1", { title: "A's title" });
      if (synced) await settle([b, a], 1);
      if (compacted) await target.compact();
      await settle([b, a, d], 4);
      const fresh = open(remote, "C", mode);
      await fresh.sync();
      const rows = await all([a, b, d, fresh]);
      expect(rows).toEqual(rows.map(() => rows[0]));
      expect(rows[0]![0]).toMatchObject({ uuid: "n1", title: "A's title", body: mode === "field" && synced ? "B's body" : "b0" });
    }
  });

  it("an edit that beats a removal it didn't know of loses nothing it knew", async () => {
    const { remote, devices } = await sharing(mode, ["A", "B"]);
    const [a, b] = devices as [Replica, Replica];
    await b.remove("n1");
    await b.sync();
    await tick();
    await a.edit("n1", { title: "A's title" });
    if (mode === "based") return;
    await settle([a, b]);
    const fresh = open(remote, "C", mode);
    await fresh.sync();
    for (const rows of await all([a, b, fresh])) expect(rows).toEqual([{ uuid: "n1", title: "A's title", body: "b0" }]);
  });

  it("an edit that beats a removal brings back what others wrote before it, though the server has forgotten that", async () => {
    if (mode === "based") return;
    const { remote, target, devices } = await sharing(mode, ["A", "B", "D"]);
    const [, b, d] = devices as [Replica, Replica, Replica];
    let isOnline = false;
    const push: SyncTarget["push"] = async (changes, c) => {
      if (!isOnline) throw new Error("offline");
      return remote.push(changes, c);
    };
    const breaking: SyncTarget = { handshake: (client, c) => remote.handshake!(client, c), pull: (cursor, c, how) => remote.pull(cursor, c, how), push };
    const a = open(breaking, "A", mode, { local: devices[0]!.local });
    await b.edit("n1", { body: "B's body" });
    await b.sync();
    await b.remove("n1");
    await tick();
    await a.edit("n1", { title: "A's title" });
    await a.edit("n1", { tag: "A's tag" });
    await b.sync();
    await expect(a.sync()).rejects.toThrow("offline"); // after the pull, which brings B's body and the removal
    await target.compact();
    isOnline = true;
    await settle([open(breaking, "A", mode, { local: a.local }), b, d]);
    const fresh = open(remote, "C", mode);
    await fresh.sync();
    const rows = await all([a, b, d, fresh]);
    expect(rows).toEqual(rows.map(() => rows[0]));
    expect(rows[0]).toEqual([{ uuid: "n1", title: "A's title", tag: "A's tag", body: mode === "field" ? "B's body" : "b0" }]);
  });

  it("nor where the removal reaches the server, and it forgets that, just before the edit", async () => {
    if (mode === "based") return;
    for (const { lost, restarted } of [{ lost: false, restarted: false }, { lost: true, restarted: false }, { lost: true, restarted: true }]) {
      const { remote, target, devices } = await sharing(mode, ["A", "B", "D"]);
      const [, b, d] = devices as [Replica, Replica, Replica];
      let between: (() => Promise<void>) | null = null;
      const slow: SyncTarget = {
        pull: (cursor, c, options) => remote.pull(cursor, c, options),
        push: async (changes, c, options) => {
          const isRaced = between !== null;
          await between?.();
          between = null;
          const answer = await remote.push(changes, c, options);
          if (isRaced && lost) throw new Error("answer lost");
          return answer;
        }
      };
      let a = open(slow, "A", mode, { local: devices[0]!.local });
      await b.edit("n1", { body: "B's body" });
      await b.sync();
      await withClock(5_000, () => a.edit("n1", { tag: "A's tag" }));
      between = async () => {
        await b.remove("n1");
        await b.sync();
        await target.compact();
      };
      await a.sync().catch((error: Error) => expect(error.message).toBe("answer lost")); // its pull brings B's body
      if (restarted) a = open(slow, "A", mode, { local: a.local });
      if (lost) await a.sync();
      const fresh = open(remote, "C", mode);
      await fresh.sync();
      const expected = { uuid: "n1", title: "t0", tag: "A's tag", body: mode === "field" ? "B's body" : "b0" };
      expect([lost, restarted, await fresh.rows()]).toEqual([lost, restarted, [expected]]);
      await settle([a, b, d, fresh]);
      for (const rows of await all([a, b, d, fresh])) expect([lost, restarted, rows]).toEqual([lost, restarted, [expected]]);
      expect(await a.outbox()).toEqual([]);
    }
  });

  it("but nothing of a record that was made again since, of what its maker had removed", async () => {
    if (mode !== "field") return;
    const { remote, devices } = await sharing(mode, ["A", "B", "C"]);
    const [a, b, c] = devices as [Replica, Replica, Replica];
    await c.remove("n1");
    c.notes.save(c.notes.createInstance({ uuid: "n1", tag: "C's" }));
    await c.notes.persist();
    await withClock(1_000, () => a.remove("n1"));
    await a.sync();
    await withClock(2_000, () => b.edit("n1", { body: "B's body" })); // not knowing of either
    await settle([b, c, a, b], 2);
    const fresh = open(remote, "D", mode);
    await fresh.sync();
    for (const rows of await all([a, b, c, fresh])) expect(rows).toEqual([{ uuid: "n1", tag: "C's", body: "B's body" }]);
  });

  it("nor of what had gone by then with an earlier removal, where the server has forgotten the record made since", async () => {
    if (mode !== "field") return;
    const { remote, target, devices } = await sharing(mode, ["A", "B", "C"]);
    const { meanwhile, target: slow } = interrupted(remote);
    const [, b, c] = devices as [Replica, Replica, Replica];
    const a = open(slow, "A", mode, { local: devices[0]!.local });
    await b.remove("n1");
    await b.sync();
    await c.sync();
    await c.notes.create({ uuid: "n1", tag: "C's" });
    await c.sync();
    await withClock(5_000, () => a.edit("n1", { title: "A's" })); // not knowing of any of that
    meanwhile.push = breaksOff;
    await expect(a.sync()).rejects.toThrow("connection lost"); // it does now
    await withClock(1_000, () => c.remove("n1"));
    await c.sync();
    await target.compact();
    await settle([a, b, c]);
    const fresh = open(remote, "D", mode);
    await fresh.sync();
    for (const rows of await all([a, b, c, fresh])) expect(rows).toEqual([{ uuid: "n1", title: "A's", tag: "C's" }]);
  });

  it("queued edits of one record go as one, the latest", async () => {
    const { devices, target } = await sharing(mode, ["A", "B"]);
    const [a, b] = devices as [Replica, Replica];
    const before = (await target.history("Note", "n1")).length;
    for (let i = 1; i <= 20; i++) await a.edit("n1", { title: `t${i}` });
    await a.edit("n1", { body: "b1" });
    await a.sync();
    expect(await a.outbox()).toEqual([]);
    expect((await target.history("Note", "n1")).length).toBe(before + 1);
    await b.sync();
    expect(await b.rows()).toEqual([{ uuid: "n1", title: "t20", body: "b1" }]);
  });

  it("an edit the server refuses doesn't take the ones before it along", async () => {
    if (mode === "based") return; // it pushes one change per record, and the refused one is it
    const { devices } = await sharing(mode, ["A", "B"], { adapter: { policy: { write: (_model, record) => record.tag !== "bad" } } });
    const [a, b] = devices as [Replica, Replica];
    await a.edit("n1", { title: "fine" });
    await a.edit("n1", { tag: "bad" });
    await settle([a, b]);
    expect(await all([a, b])).toEqual([[{ uuid: "n1", title: "fine", body: "b0" }], [{ uuid: "n1", title: "fine", body: "b0" }]]);
    expect(a.heard).toEqual(["rejected FORBIDDEN n1"]);
    expect(await a.outbox()).toEqual([]);
  });

  it("nor do several, though the record's uuid was somebody else's before: what is left goes with the same sync", async () => {
    if (mode === "based") return;
    for (const edits of [1, 2, 7]) {
      const { remote } = serve(mode, { adapter: { policy: { read: () => null, write: (_model, record) => record.tag !== "bad" } } });
      const [a, b] = [open(remote, "A", mode), open(remote, "B", mode)];
      await b.notes.create({ uuid: "day", body: "B's" });
      await b.sync();
      await b.remove("day");
      await b.sync();
      await withClock(1_000, async () => {
        await a.notes.create({ uuid: "day", title: "made here" });
        for (let i = 1; i <= edits; i++) await a.edit("day", { title: `${i}`, tag: "bad" });
        await a.sync();
      });
      expect([edits, await a.outbox()]).toEqual([edits, []]);
      await b.sync();
      for (const replica of [a, b]) expect([edits, await replica.rows()]).toEqual([edits, [{ uuid: "day", title: "made here" }]]);
    }
  });

  it("nor does it where their push doesn't get through: the record is here as they left it", async () => {
    if (mode === "based") return;
    for (const arrives of [true, false]) {
      const { remote } = serve(mode, { adapter: { policy: { write: (_model, record) => record.tag !== "bad" } } });
      let pushes = 0;
      const breaking: SyncTarget = {
        pull: (cursor, c, options) => remote.pull(cursor, c, options),
        push: async (changes, c, options) => {
          if (++pushes !== 2) return remote.push(changes, c, options);
          if (arrives) await remote.push(changes, c, options);
          throw new Error("broken off");
        }
      };
      const [a, b] = [open(breaking, "A", mode), open(remote, "B", mode)];
      await a.notes.create({ uuid: "n1", title: "made here" });
      await a.edit("n1", { tag: "bad" });
      await expect(a.sync()).rejects.toThrow("broken off");
      expect([arrives, await a.rows()]).toEqual([arrives, [{ uuid: "n1", title: "made here" }]]);
      // Were it gone, this would make another one, of which the server never hears.
      expect((await a.notes.create({ uuid: "n1", body: "made again" }, { onConflict: "ignore" })).inserted).toBe(false);
      await settle([a, b]);
      for (const replica of [a, b]) expect([arrives, await replica.rows(), await replica.outbox()]).toEqual([arrives, [{ uuid: "n1", title: "made here" }], []]);
    }
  });

  it("a removal that isn't its user's to make hides nothing its owner makes since", async () => {
    for (const { own, restarted, edited } of [
      { own: false, restarted: false, edited: false },
      { own: true, restarted: true, edited: false },
      { own: true, restarted: false, edited: true } // and that edit is refused, before the removal goes by itself
    ]) {
      const policy = { read: () => null, write: (_model: string, record: JsonObject, { identity }: Context) => record.tag == null || record.tag === identity!.id };
      const { remote } = serve(mode, { adapter: { policy } });
      const as = (id: string): SyncTarget => ({
        pull: (cursor, _c, options) => remote.pull(cursor, { identity: { id } }, options),
        push: (changes, _c, options) => remote.push(changes, { identity: { id } }, options)
      });
      const a = open(as("alice"), "A", mode);
      let b = open(as("bob"), "B", mode);
      await a.notes.create({ uuid: "n1", title: "A's", tag: "alice" });
      if (own) await b.notes.create({ uuid: "n1", title: "B's", tag: "bob" });
      await a.sync();
      if (!own) await b.sync();
      await a.remove("n1");
      await a.sync();
      await a.notes.create({ uuid: "n1", title: "A's again", tag: "alice" });
      await withClock(1_000, () => b.remove("n1")); // later than that, by the clock
      if (edited) await withClock(2_000, () => b.notes.create({ uuid: "n1", title: "bad", tag: "alice" }));
      if (mode === "based" && !own) expect(b.heard).toEqual([]);
      await b.sync();
      if (restarted) b = open(as("bob"), "B", mode, { local: b.local });
      await settle([a, b]);
      const where = { own, restarted, edited };
      for (const rows of await all([a, b])) expect([where, rows]).toEqual([where, [{ uuid: "n1", title: "A's again", tag: "alice" }]]);
      expect(await b.outbox()).toEqual([]);
    }
  });

  it("one the server's own code pushes without a tombstone counts for what was before it", async () => {
    for (const inMemory of [false, true]) {
      if (inMemory && mode === "based") continue; // it doesn't compare and set
      const { remote, target } = inMemory ? ((target) => ({ remote: target as SyncTarget, target }))(new InMemorySyncTarget()) : serve(mode);
      const [a, b] = [open(remote, "A", mode), open(remote, "B", mode)];
      await a.notes.create({ uuid: "n1", title: "old", body: "old" });
      await settle([a, b], 1);
      await tick();
      const version = `${String(Date.now()).padStart(15, "0")}:000000:server`;
      await target.push([{ model: "Note", uuid: "n1", kind: "removed", version }], ctx);
      await a.sync();
      expect(await a.rows()).toEqual([]);
      await tick();
      await a.notes.create({ uuid: "n1", title: "new" });
      await a.edit("n1", { tag: "x" });
      await a.sync();
      expect(await a.rows()).toEqual([{ uuid: "n1", title: "new", tag: "x" }]);
      const fresh = open(remote, "C", mode);
      await settle([b, fresh, a], 2); // both the removal and what is made since in one page
      for (const rows of await all([a, b, fresh])) expect([inMemory, rows]).toEqual([inMemory, [{ uuid: "n1", title: "new", tag: "x" }]]);
    }
  });

  it("a removal older than the edit that was taken isn't one to choose between, whatever the application prefers", async () => {
    if (mode === "based") return; // there is no choosing
    const { remote, devices } = await sharing(mode, ["A", "B"]);
    const { meanwhile, target } = interrupted(remote);
    const b = devices[1]!;
    const a = open(target, "A", mode, { local: devices[0]!.local, sync: { conflict: (_local, theirs) => theirs } });
    await a.sync();
    await b.remove("n1");
    await withClock(1_000, () => a.edit("n1", { title: "A's" }));
    meanwhile.push = () => b.sync();
    await a.sync();
    expect(await a.rows()).toEqual([{ uuid: "n1", title: "A's", body: "b0" }]);
    await settle([b, a]);
    for (const rows of await all([a, b])) expect(rows).toEqual([{ uuid: "n1", title: "A's", body: "b0" }]);
  });

  it("nor where another record of its uuid was removed before: the one made here stays as it was before that edit", async () => {
    if (mode === "based") return;
    for (const removed of [-60_000, 60_000]) {
      const { remote } = serve(mode, { adapter: { policy: { write: (_model, record) => record.tag !== "bad" } } });
      const [a, b] = [open(remote, "A", mode), open(remote, "B", mode)];
      await b.notes.create({ uuid: "n1", title: "old", body: "old" });
      await b.sync();
      await a.notes.create({ uuid: "n1", title: "new" });
      await a.edit("n1", { tag: "bad" });
      await withClock(removed, () => b.remove("n1"));
      await b.sync();
      await settle([a, b]);
      for (const replica of [a, b]) expect([removed, await replica.rows(), await replica.outbox()]).toEqual([removed, [{ uuid: "n1", title: "new" }], []]);
    }
  });

  it("the application is handed what was refused, as it was here", async () => {
    const refused: unknown[] = [];
    const { remote } = serve(mode, { adapter: { policy: { write: (_model, record) => record.tag !== "bad" } } });
    const onRejected = ({ code, uuid, local, current }: SyncRejectedChange) => void refused.push([code, uuid, plainly(local), plainly(current?.record)]);
    const a = open(remote, "A", mode, { sync: { onRejected } });
    await a.notes.create({ uuid: "n1", title: "t0", body: "b0" });
    await a.sync();
    if (mode === "based") await a.edit("n1", { title: "t1" }); // goes with the refused one: one change per record
    await a.edit("n1", { title: "t2", tag: "bad" });
    await a.notes.create({ uuid: "n2", title: "new", tag: "bad" });
    await a.sync();
    expect(refused.sort()).toEqual([
      ["FORBIDDEN", "n1", { uuid: "n1", title: "t2", body: "b0", tag: "bad" }, { uuid: "n1", title: "t0", body: "b0" }],
      ["FORBIDDEN", "n2", { uuid: "n2", title: "new", tag: "bad" }, null]
    ]);
    expect(await a.rows()).toEqual([{ uuid: "n1", title: "t0", body: "b0" }]);
  });

  it("a change the server fails on doesn't hold up the edit that sets it right", async () => {
    for (const made of [true, false]) {
      const beforeCommit = (changes: readonly SyncChange[]) => {
        if (changes.some((change) => change.record?.title === "too much")) throw new Error("the table doesn't take it");
      };
      const { remote } = serve(mode, { target: { beforeCommit } });
      const a = open(remote, "A", mode);
      const b = open(remote, "B", mode);
      await a.notes.create({ uuid: "n1", title: made ? "too much" : "fine" });
      if (!made) {
        await a.sync();
        await a.edit("n1", { title: "too much" });
      }
      await expect(a.sync()).rejects.toMatchObject({ code: "SYNC_ERROR" });
      await a.edit("n1", { title: "less" });
      await settle([a, b], 1);
      expect([await b.rows(), await a.outbox()]).toEqual([[{ uuid: "n1", title: "less" }], []]);
    }
  });

  it("a refused edit leaves a newer one of the same record alone", async () => {
    const server = serve(mode, { adapter: { policy: { write: (_model, record) => record.tag !== "bad" } } });
    let during: (() => Promise<void>) | null = null;
    const slow: SyncTarget = {
      pull: (cursor, c, options) => server.remote.pull(cursor, c, options),
      push: async (changes, c): Promise<SyncPushResult> => {
        const answer = await server.remote.push(changes, c);
        await during?.();
        during = null;
        return answer;
      }
    };
    const a = open(slow, "A", mode);
    const b = open(server.remote, "B", mode);
    await a.notes.create({ uuid: "n1", title: "t0", body: "b0" });
    await settle([a, b], 1);
    await a.edit("n1", { tag: "bad" });
    during = () => a.edit("n1", { tag: "good" });
    await a.sync();
    expect((await a.rows())[0]!.tag).toBe("good");
    await settle([a, b]);
    for (const rows of await all([a, b])) expect(rows).toEqual([{ uuid: "n1", title: "t0", body: "b0", tag: "good" }]);
  });

  it("a persist that fails doesn't take pulled changes along", async () => {
    const { remote, devices } = await sharing(mode, ["B"]);
    for (let i = 0; i < 30; i++) await devices[0]!.notes.create({ uuid: `b${i}`, title: "b" });
    await devices[0]!.sync();
    const local = new InMemoryBackend();
    const a = open(remote, "A", mode, { local });
    local.registerModel("Slug", [{ name: "slug", fields: [{ path: "slug" }], unique: true }]);
    a.backend.save("Slug", { uuid: "s1", slug: "a" }, ctx);
    await a.backend.persist(ctx);
    const syncing = a.sync();
    for (let i = 0; i < 40; i++) {
      a.backend.save("Slug", { uuid: `x${i}`, slug: "a" }, ctx); // taken
      await a.backend.persist(ctx).then(() => expect.unreachable("the slug is taken"), () => undefined);
    }
    await syncing.catch(() => undefined); // Slug isn't served
    expect((await a.rows()).length).toBe(31);
  });
});

/** A server that keeps the next push while its answer is lost, once `lose` is set. */
function lossy(remote: SyncTarget) {
  const how = { lose: false };
  const target: SyncTarget = {
    pull: (cursor, c, options) => remote.pull(cursor, c, options),
    push: async (changes, c, options) => {
      const answer = await remote.push(changes, c, options);
      if (!how.lose) return answer;
      how.lose = false;
      throw new Error("answer lost");
    }
  };
  return { how, target };
}

describe.each(MODES)("a record removed elsewhere before its device heard that it had been stored [%s]", (mode) => {
  const cases = (["create", "save"] as const).flatMap((made) => [false, true].flatMap((restarted) => [false, true].map((edited) => ({ made, restarted, edited }))));
  /** Where a server's log no longer shows the create itself: compacted, or (field by field) answered as it stands. */
  const logs = mode === "based" ? ["whole"] : ["whole", "compacted", "under a read rule"];

  for (const { made, restarted, edited } of cases) {
    it(`stays removed: ${made === "create" ? "create()" : "a save"}${edited ? ", and an edit since" : ""}${restarted ? ", after a restart" : ""}`, async () => {
      for (const log of logs) for (const slow of [0, -60_000]) {
        const where = { log, slow };
        const server = serve(mode, log === "under a read rule" ? { adapter: { policy: { read: () => null } } } : {});
        const { how, target } = lossy(server.remote);
        let a = open(target, "A", mode);
        const b = open(server.remote, "B", mode);
        if (made === "create") await a.notes.create({ uuid: "n1", title: "from A" });
        else {
          a.notes.save(a.notes.createInstance({ uuid: "n1", title: "from A" }));
          await a.notes.persist();
        }
        how.lose = true;
        await expect(a.sync()).rejects.toThrow("answer lost");
        if (edited) await a.edit("n1", { title: "A's edit" });
        await b.sync();
        await tick();
        // Also by a device whose clock is behind: by its time, before the record was made.
        await withClock(slow, () => b.remove("n1"));
        if (slow && edited) continue; // the edit is the later one, by the clocks
        await b.sync();
        if (log === "compacted") await server.target.compact();
        if (restarted) a = open(server.remote, "A", mode, { local: a.local });
        await settle([a, b]);
        // Based, an edit the removal didn't know of is A's to settle.
        if (mode === "based" && edited) {
          expect([where, a.heard]).toEqual([where, ["conflict n1"]]);
          expect([where, await b.rows()]).toEqual([where, []]);
        } else {
          expect([where, await all([a, b])]).toEqual([where, [[], []]]);
          expect([where, a.heard, b.heard]).toEqual([where, [], []]);
        }
        expect(await a.outbox()).toEqual([]);
      }
    });
  }

  it("stays removed: one made anew, of a uuid whose last record was removed", async () => {
    for (const restarted of [false, true]) {
      const { remote } = serve(mode);
      const { how, target } = lossy(remote);
      const b = open(remote, "B", mode);
      await b.notes.create({ uuid: "n1", title: "old" });
      await b.edit("n1", { body: "old" });
      await b.sync();
      await b.remove("n1");
      await b.sync();
      let a = open(target, "A", mode);
      await a.notes.create({ uuid: "n1", title: "new" }); // not knowing of the old one
      how.lose = true;
      await expect(a.sync()).rejects.toThrow("answer lost");
      await b.sync();
      expect(await b.rows()).toEqual([{ uuid: "n1", title: "new" }]);
      await tick();
      await b.remove("n1");
      await b.sync();
      if (restarted) a = open(remote, "A", mode, { local: a.local });
      await settle([a, b]);
      // Also based, where the server had to give A's change another stamp.
      expect([restarted, a.heard, await a.rows(), await b.rows()]).toEqual([restarted, [], [], []]);
    }
  });

  it("one made here that the server never had stays, whenever an earlier one of its uuid was removed", async () => {
    for (const restarted of [false, true]) for (const removed of [-60_000, 60_000]) {
      const { remote } = serve(mode);
      const b = open(remote, "B", mode);
      await b.notes.create({ uuid: "day", title: "old", body: "old" });
      await b.sync();
      let a = open(remote, "A", mode);
      await a.notes.create({ uuid: "day", title: "new" }); // offline: A has never seen the old one
      await a.edit("day", { tag: "x" });
      await withClock(removed, () => b.remove("day"));
      await b.sync();
      if (restarted) a = open(remote, "A", mode, { local: a.local });
      await settle([a, b]);
      for (const replica of [a, b]) expect([restarted, removed, await replica.rows()]).toEqual([restarted, removed, [{ uuid: "day", title: "new", tag: "x" }]]);
    }
  });
});

describe("field-level sync: a save and a pull of the same record", () => {
  it("a save made before a pulled change is stored and persisted after it keeps the other fields the pull brought", async () => {
    for (const says of [true, false]) {
      const server = new InMemorySyncTarget();
      let during: (() => void) | null = null;
      const slow: SyncTarget = {
        push: (changes, c) => server.push(changes, c),
        pull: async (cursor, c, options) => {
          const answer = await server.pull(cursor, c, options);
          during?.();
          during = null;
          return answer;
        }
      };
      const [a, b] = [open(slow, "A", "field"), open(server, "B", "field")];
      await a.notes.create({ uuid: "n1", title: "t0", body: "b0" });
      await settle([a, b], 1);
      await b.edit("n1", { body: "from B" });
      await b.sync();
      during = () => a.backend.save("Note", { uuid: "n1", title: "from A", body: "b0" }, ctx, says ? ["title"] : undefined);
      await a.sync();
      expect((await a.rows())[0]).toEqual({ uuid: "n1", title: "t0", body: "from B" }); // not persisted: not stored
      await a.backend.persist(ctx);
      await settle([a, b]);
      for (const rows of await all([a, b])) expect(rows).toEqual([{ uuid: "n1", title: "from A", body: "from B" }]);
    }
  });

  it("a refused edit doesn't cost what other devices changed", async () => {
    const { devices } = await sharing("field", ["A", "B", "C"], { adapter: { policy: { write: (_model, record) => record.tag !== "bad" } } });
    const [a, b, c] = devices as [Replica, Replica, Replica];
    await b.edit("n1", { title: "from B" });
    await tick();
    await c.edit("n1", { body: "from C" });
    await settle([b, c, a], 1); // the server's latest change is C's, made without B's
    await a.edit("n1", { tag: "bad" });
    await settle([a]);
    for (const rows of await all([a])) expect(rows).toEqual([{ uuid: "n1", title: "from B", body: "from C" }]);
  });
});
