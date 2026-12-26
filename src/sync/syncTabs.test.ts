/**
 * Two tabs of an application over one IndexedDB, each with a `SyncBackend` of its own. Neither hears of the other's
 * edits: what is stored tells it of them.
 */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import type { SyncTarget } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import type { SyncTargetAdapterOptions } from "../transport/SyncTargetAdapter.js";
import type { SyncMerge } from "./BackendSyncTarget.js";
import { MODES, breaksOff, interrupted, open, serve, settle, withClock, type Mode } from "./replicas.testutil.js";

let databases = 0;

/** By field, the pushed change's where both changed one. */
const merge: SyncMerge = ({ uuid, base, ours, theirs }) => ({
  uuid,
  ...Object.fromEntries(["title", "body", "tag"].flatMap((field) => {
    const value = ours.record?.[field] === base?.[field] ? theirs.record?.[field] : ours.record?.[field];
    return value == null ? [] : [[field, value]];
  }))
});

/** A device with two tabs and another device, which all have a note. `during`: what happens while a request of the first tab is answered. */
async function devices(mode: Mode, merging = false, adapter: Partial<SyncTargetAdapterOptions> = {}) {
  const { remote } = serve(mode, { adapter, ...(merging ? { target: { merge } } : {}) });
  const during: { pull?: () => Promise<unknown>; push?: () => Promise<unknown> } = {};
  const meanwhile = async (kind: "pull" | "push") => {
    const happens = during[kind];
    delete during[kind];
    await happens?.();
  };
  const slow: SyncTarget = {
    pull: async (cursor, c, options) => {
      const answer = await remote.pull(cursor, c, options);
      await meanwhile("pull");
      return answer;
    },
    push: async (changes, c, options) => {
      const answer = await remote.push(changes, c, options);
      await meanwhile("push");
      return answer;
    }
  };
  const name = `tabs ${databases++}`;
  const tab = open(slow, "A", mode, { local: new IndexedDBBackend({ name }) });
  await tab.notes.create({ uuid: "n1", title: "0", body: "0" });
  await tab.sync();
  const other = open(remote, "A", mode, { local: new IndexedDBBackend({ name }) });
  const b = open(remote, "B", mode);
  await settle([other, b, tab], 1);
  return { tab, other, b, during, remote };
}

describe.each(MODES)("two tabs over one local store [%s]", (mode) => {
  it("an edit made in one while the other pulls isn't taken for one made from what that brings", async () => {
    const { tab, other, b, during } = await devices(mode);
    await b.edit("n1", { title: "B's" });
    await b.sync();
    during.pull = () => other.edit("n1", { body: "A's" });
    await settle([tab, other, b]);
    const heard = [...tab.heard, ...other.heard];
    if (mode === "based") {
      // Neither edit knew of the other: the server has B's, and this device its own and the question.
      expect(heard[0]).toBe("conflict n1");
      expect(await tab.rows()).toEqual([{ uuid: "n1", title: "0", body: "A's" }]);
      expect(await b.rows()).toEqual([{ uuid: "n1", title: "B's", body: "0" }]);
      await other.edit("n1", { title: "B's" });
      await settle([other, tab, b]);
    }
    const last = [{ uuid: "n1", title: mode === "plain" ? "0" : "B's", body: "A's" }]; // plain: the later record as a whole
    expect([await tab.rows(), await other.rows(), await b.rows()]).toEqual([last, last, last]);
    expect(await tab.outbox()).toEqual([]);
  });

  it("nor is one made while the other's push is merged replaced by the merge", async () => {
    const { tab, other, b, during } = await devices(mode, true);
    await b.edit("n1", { title: "B's" });
    await tab.edit("n1", { body: "A's" });
    during.pull = () => b.sync(); // after this tab's pull, before its push
    during.push = () => other.edit("n1", { tag: "A's, later" });
    await settle([tab, other, b]);
    const last = [{ uuid: "n1", title: mode === "plain" ? "0" : "B's", body: "A's", tag: "A's, later" }];
    expect([await tab.rows(), await other.rows(), await b.rows()]).toEqual([last, last, last]);
    expect([...tab.heard, ...other.heard]).toEqual([]);
    expect(await tab.outbox()).toEqual([]);
  });

  it("a record on the screen of one follows what the other pulled, and a save of it undoes nothing of that", async () => {
    const { tab, other, b } = await devices(mode);
    await b.notes.create({ uuid: "n2", title: "0" });
    await b.sync();
    await settle([tab, other], 1);
    const [shown, gone] = [(await other.notes.get("n1"))!, (await other.notes.get("n2"))!];
    const events: string[] = [];
    other.backend.changes(({ model, uuid, kind }) => void (model === "Note" && events.push(`${kind} ${uuid}`)), ctx);
    await b.edit("n1", { body: "B's" });
    await b.remove("n2");
    await b.sync();
    await settle([tab, other], 1); // the other finds them in the store
    expect([shown.body, events.sort(), await other.notes.get(gone.uuid)]).toEqual(["B's", ["removed n2", "saved n1"], null]);
    shown.title = "A's";
    other.notes.save(shown);
    await other.notes.persist();
    await settle([other, tab, b]);
    expect(await b.rows()).toEqual([{ uuid: "n1", title: "A's", body: "B's" }]);
    expect(events).toHaveLength(3); // its own edit told once, not again when the server names it
  });

  it("a record whose push one of them got no answer to is gone once another device has removed it", async () => {
    const { tab, other, b, during } = await devices(mode);
    await tab.notes.create({ uuid: "n2", title: "new" });
    during.push = () => Promise.reject(new Error("answer lost"));
    await expect(tab.sync()).rejects.toThrow("answer lost");
    await b.sync();
    await b.remove("n2");
    await b.sync();
    await settle([other, tab, b]); // the other tab knows of the push from the store alone
    for (const device of [other, tab, b]) expect((await device.rows()).map(({ uuid }) => uuid)).toEqual(["n1"]);
  });

  it("edits refused in both leave nothing behind, whichever of the two hears of it first", async () => {
    if (mode === "based") return; // one change per record, and `onConflict` or the server's version
    for (const since of [false, true]) {
      const { tab, other, b, during } = await devices(mode, false, { policy: { write: (_model, record) => !String(record.title).startsWith("bad") } });
      await tab.edit("n1", { title: "bad 1" });
      await tab.edit("n1", { title: "bad 2" });
      during.push = async () => {
        await other.sync(); // has both refused
        if (since) await other.edit("n1", { title: "good" });
        during.push = () => Promise.reject(new Error("connection lost"));
      };
      await tab.sync().catch((error: Error) => expect(error.message).toBe("connection lost"));
      expect((await tab.rows())[0]!.title).toBe(since ? "good" : "0");
      delete during.push;
      await settle([tab, other, b]);
      for (const device of [tab, other, b]) expect(await device.rows()).toEqual([{ uuid: "n1", title: since ? "good" : "0", body: "0" }]);
      expect(await tab.outbox()).toEqual([]);
    }
  });

  it("nor does one made in the first, which the other has had refused by the time that has its answer", async () => {
    if (mode === "based") return;
    const { tab, other: opened, b, during, remote } = await devices(mode, false, { policy: { write: (_model, record) => !String(record.title).startsWith("bad") } });
    const { meanwhile, target } = interrupted(remote);
    const other = open(target, "A", mode, { local: opened.local });
    await other.sync();
    await tab.edit("n1", { title: "bad 1" });
    await tab.edit("n1", { body: "bad with it" });
    during.push = async () => {
      await tab.edit("n1", { title: "bad 2" });
      meanwhile.pushed = () => void (meanwhile.push = breaksOff); // the ones before are still to go
      await expect(other.sync()).rejects.toThrow("connection lost");
    };
    await settle([tab, other, b]);
    for (const device of [tab, other, b]) expect(await device.rows()).toEqual([{ uuid: "n1", title: "0", body: "0" }]);
    expect(await tab.outbox()).toEqual([]);
  });

  it("edits of two fields in both at the same moment, neither of which has read the other, both reach the server", async () => {
    if (mode !== "field") return; // one of two whole records counts
    // (`later`: how many milliseconds after the first edit the second is made, and a third of the first tab's. `refused`: which is.)
    const adapter = { policy: { write: (_model: string, record: JsonObject) => record.tag !== "bad" && record.title !== "bad" } };
    for (const [later, refused] of [[1, "none"], [0, "none"], [1, "third"], [0, "third"], [1, "second"]] as const) {
      const { tab, other, b } = await devices(mode, false, adapter);
      const real = Date.now;
      let now = real() + 1_000;
      Date.now = () => now;
      try {
        const persist = other.local.persist.bind(other.local);
        other.local.persist = async (c) => {
          other.local.persist = persist;
          now += later;
          // Stored once that tab has read the record, and before it stores it.
          await tab.notes.patch("n1", { title: refused === "second" ? "bad" : "one" });
          return persist(c);
        };
        await other.edit("n1", { body: "two" }); // (a patch would be made again, on the record as the first tab has left it)
        if (refused === "third") await other.edit("n1", { tag: "bad" });
      } finally {
        Date.now = real;
      }
      await settle([tab, other, b]);
      const last = [{ uuid: "n1", title: refused === "second" ? "0" : "one", body: "two" }]; // the others go without it
      const where = { later, refused };
      for (const device of [tab, other, b]) expect([where, await device.rows()]).toEqual([where, last]);
      expect(await tab.outbox()).toEqual([]);
    }
  });

  it("nor is one with a lower stamp taken for pushed with those of the other, where that push got no answer", async () => {
    if (mode !== "field") return; // one of two whole records counts
    const { tab, other, b, during } = await devices(mode);
    await withClock(60_000, () => b.edit("n1", { tag: "B's" })); // so the edits here are stamped just past that
    await settle([b, tab, other], 1);
    const persist = other.local.persist.bind(other.local);
    other.local.persist = async (c) => {
      other.local.persist = persist;
      let stored = persist;
      await tab.edit("n1", { tag: "one" });
      await tab.edit("n1", { title: "one" });
      during.push = async () => {
        const result = await persist(c); // the push has read what there was
        stored = async () => result;
        throw new Error("answer lost");
      };
      await expect(tab.sync()).rejects.toThrow("answer lost");
      return stored(c);
    };
    await other.edit("n1", { body: "two" });
    await settle([tab, other, b]);
    const last = [{ uuid: "n1", title: "one", body: "two", tag: "one" }];
    expect([await tab.rows(), await other.rows(), await b.rows()]).toEqual([last, last, last]);
    expect(await tab.outbox()).toEqual([]);
  });

  it("nor is one dropped that is made as the other hears that its stamps are ahead of the server's clock", async () => {
    const { tab, other, b, during } = await devices(mode);
    await withClock(3_600_000, () => tab.edit("n1", { title: "one" }));
    during.push = async () => {
      const query = tab.local.query.bind(tab.local);
      tab.local.query = async (plan, c) => {
        const rows = await query(plan, c);
        if (plan.model !== "Note") return rows;
        tab.local.query = query;
        await other.edit("n1", { body: "two" }); // once the record was read, and before the outbox is
        return rows;
      };
    };
    await settle([tab, other, b]);
    const last = [{ uuid: "n1", title: "one", body: "two" }];
    expect([await tab.rows(), await other.rows(), await b.rows()]).toEqual([last, last, last]);
    expect(await tab.outbox()).toEqual([]);
  });

  it("one stored over by what the other tab has just pulled is back once it was pushed", async () => {
    if (mode === "based") return; // it counts as made from that (docs/OPEN_BUGS.md)
    const { tab, other, b } = await devices(mode);
    await b.edit("n1", { body: "B's" });
    await b.sync();
    const persist = tab.local.persist.bind(tab.local);
    tab.local.persist = async (c) => {
      tab.local.persist = persist;
      await other.edit("n1", { title: "A's" });
      return persist(c);
    };
    await settle([tab, other, b]);
    const last = [{ uuid: "n1", title: "A's", body: mode === "plain" ? "0" : "B's" }];
    for (const device of [tab, other, b]) expect(await device.rows()).toEqual(last);
    expect(await tab.outbox()).toEqual([]);
  });

  it("an answer that comes after the other tab has synced on undoes nothing of that", async () => {
    const { tab, other, b, during } = await devices(mode, true);
    await tab.edit("n1", { title: "A's" });
    during.push = async () => {
      await other.sync(); // pushes the same edit, and is answered first
      await b.sync();
      await b.edit("n1", { title: "B's" });
      await b.sync();
      await other.sync();
      await other.edit("n1", { title: "A's" }); // knowing B's
    };
    await settle([tab, other, b]);
    const last = [{ uuid: "n1", title: "A's", body: "0" }];
    expect([await tab.rows(), await other.rows(), await b.rows()]).toEqual([last, last, last]);
    expect([...tab.heard, ...other.heard]).toEqual([]);
  });
});
