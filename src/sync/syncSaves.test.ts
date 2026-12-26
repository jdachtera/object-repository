/**
 * What a save over a replica writes: the fields it says it changed, laid over the record as it is stored by then, in every mode. The
 * other fields are as its caller knew them, and a pull, another tab or another part of the application may have changed them since.
 */
import "fake-indexeddb/auto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import { integer, text } from "../properties/factories.js";
import { inc } from "../repository/patch.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import type { SyncMerge } from "./BackendSyncTarget.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { SyncBackend, type SyncBackendOptions } from "./SyncBackend.js";
import { MODES, NOTE, open, serve, settle, withClock } from "./replicas.testutil.js";

let databases = 0;
const STORES: Record<string, () => Backend> = {
  "in memory": () => new InMemoryBackend(),
  SQLite: () => new SQLiteBackend(new DatabaseSync(":memory:")),
  IndexedDB: () => new IndexedDBBackend({ name: `saves ${databases++}` })
};

/** By field, the pushed change's where that changed it. */
const merge: SyncMerge = ({ base, ours, theirs }) => {
  const changed = Object.entries(ours.record!).filter(([name, value]) => !name.startsWith("_") && value !== (base?.[name] ?? null));
  return { ...theirs.record!, ...Object.fromEntries(changed) };
};

/** How to have something happen `during` the next flush of `local` that has a record of the model, before that is stored. */
function meanwhile(local: Backend, model: string) {
  const during: { flush?: () => unknown } = {};
  const persist = local.persist.bind(local);
  const save = local.save.bind(local);
  let isIt = false;
  local.save = (name, ...rest) => {
    isIt ||= name === model;
    save(name, ...rest);
  };
  local.persist = async (c) => {
    const happens = isIt ? during.flush : undefined;
    isIt = false;
    if (!happens) return persist(c);
    delete during.flush;
    const taken = local.takePending!()!;
    happens();
    await new Promise((resolve) => setTimeout(resolve, 1));
    local.restorePending!(taken!);
    return persist(c);
  };
  return during;
}

describe.each(MODES)("a save that says which fields it changed [%s]", (mode) => {
  it.each(Object.keys(STORES))("leaves the others as they are stored (%s)", async (store) => {
    const { remote } = serve(mode);
    const a = open(remote, "A", mode, { local: STORES[store]!() });
    await a.notes.create({ uuid: "n1", title: "0", body: "0" });
    // By callers who don't know of each other's, in one flush and one after the other.
    a.backend.save("Note", { uuid: "n1", title: "1", body: "0", tag: null }, ctx, ["title"]);
    a.backend.save("Note", { uuid: "n1", title: "0", body: "1", tag: null }, ctx, ["body"]);
    await a.backend.persist(ctx);
    a.backend.save("Note", { uuid: "n1", title: "0", body: "0", tag: "1" }, ctx, ["tag"]);
    await a.backend.persist(ctx);
    const last = [{ uuid: "n1", title: "1", body: "1", tag: "1" }];
    expect(await a.rows()).toEqual(last);
    a.backend.save("Note", { uuid: "n1", title: "0", body: "0", tag: null }, ctx, ["tag"]); // cleared
    await a.backend.persist(ctx);
    const b = open(remote, "B", mode);
    await settle([a, b]);
    const cleared = [{ uuid: "n1", title: "1", body: "1" }];
    expect([await a.rows(), await b.rows()]).toEqual([cleared, cleared]);
  });

  it("leaves what another tab has stored, of a record from before the sync as well", async () => {
    for (const isSynced of [true, false]) {
      const name = `saves ${databases++}`;
      const { remote } = serve(mode);
      const old = new IndexedDBBackend({ name });
      const before = new RepositoryManager({ backend: isSynced ? new SyncBackend({ local: old, remote, nodeId: "A" }) : old });
      await before.define({ name: "Note", properties: NOTE }).create({ uuid: "n1", title: "0", body: "0" });
      const tab = () => open(remote, "A", mode, { local: new IndexedDBBackend({ name }) });
      const [one, other] = [tab(), tab()];
      const held = (await other.notes.get("n1"))!;
      await one.edit("n1", { title: "one" });
      held.body = "two"; // it still shows the title from before
      other.notes.save(held);
      await other.notes.persist();
      const b = open(remote, "B", mode);
      await settle([one, other, b]);
      const last = [{ uuid: "n1", title: "one", body: "two" }];
      expect([await one.rows(), await other.rows(), await b.rows()]).toEqual([last, last, last]);
      expect([...one.heard, ...other.heard]).toEqual([]);
    }
  });

  it("and one that changes nothing writes nothing back to a record the server hasn't got yet", async () => {
    const local = new InMemoryBackend();
    local.save("Note", { uuid: "n1", title: "0", body: "0" }, ctx); // from before the sync
    await local.persist(ctx);
    const { remote } = serve(mode);
    const a = open(remote, "A", mode, { local });
    local.save("Note", { uuid: "n1", title: "1", body: "0" }, ctx);
    await local.persist(ctx);
    a.backend.resave("Note", { uuid: "n1", title: "0", body: "0" }, ctx);
    await a.backend.persist(ctx);
    const b = open(remote, "B", mode);
    await settle([a, b], 1);
    expect(await b.rows()).toEqual([{ uuid: "n1", title: "1", body: "0" }]);
  });
});

describe.each(MODES)("a transaction beside a pull [%s]", (mode) => {
  const PROPERTIES = { title: text(), body: text(), visits: integer(), credits: integer() };

  /** A and B with a record. `heard`: what they had of it where they were asked about a conflict. */
  async function devices(merges: boolean, local: Backend = new InMemoryBackend()) {
    const { remote } = serve(mode, { target: merges ? { merge } : {}, adapter: { models: null } });
    const during = meanwhile(local, "Doc");
    const heard: unknown[] = [];
    const device = (nodeId: string, store: Backend) => {
      const onConflict: SyncBackendOptions["onConflict"] = ({ local: mine }) => void heard.push(mine);
      const backend = new SyncBackend({ local: store, remote, nodeId, fieldLevel: mode === "field", based: mode === "based", onConflict });
      const orm = new RepositoryManager({ backend });
      const docs = orm.define({ name: "Doc", properties: PROPERTIES });
      const row = async () => {
        const [found] = await backend.query({ model: "Doc", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx);
        return found && Object.fromEntries(Object.keys(PROPERTIES).map((name) => [name, found[name]]));
      };
      return { orm, docs, row, sync: () => backend.reconcile(ctx) };
    };
    const [a, b] = [device("A", local), device("B", new InMemoryBackend())];
    await b.docs.create({ uuid: "d1", title: "0", body: "0", visits: 0, credits: 0 });
    for (const { sync } of [b, a]) await sync();
    return { a, b, during, heard };
  }

  it.each([
    ["a patch", true], ["a patch", false], ["a save", true], ["a save", false]
  ] as const)("%s that is committed as the pull is stored undoes nothing of that (merged there: %s)", async (what, merges) => {
    const { a, b, during, heard } = await devices(merges);
    await a.docs.get("d1");
    await b.docs.patch("d1", { body: "B's" });
    await b.sync();
    let committed: Promise<unknown> = Promise.resolve();
    during.flush = () => {
      committed = a.orm.transaction(async (tx) => {
        const docs = tx.repository<typeof a.docs>("Doc");
        if (what === "a patch") return void (await docs.patch("d1", { visits: inc(1) }));
        const doc = (await docs.get("d1"))!;
        doc.visits = 1;
        docs.save(doc);
      });
    };
    await a.sync();
    await committed;
    for (const { sync } of [a, b, a]) await sync();
    const last = { title: "0", body: "B's", visits: 1, credits: 0 };
    if (mode === "based" && !merges) {
      // The edit had not seen B's: the application is asked, with both in what it is given.
      expect(heard).toEqual([expect.objectContaining(last)]);
      a.docs.save((await a.docs.get("d1"))!);
      await a.docs.persist();
      for (const { sync } of [a, b]) await sync();
    } else expect(heard).toEqual([]);
    expect([await a.row(), await b.row()]).toEqual([last, last]);
  });

  it.each(Object.keys(STORES))("of two counters of a record no increment is lost, with a pull beside them (%s)", async (store) => {
    const { a, b } = await devices(true, STORES[store]!());
    const counting = async (field: "visits" | "credits") => {
      for (let i = 0; i < 15; i++) {
        await a.orm.transaction((tx) => tx.repository<typeof a.docs>("Doc").patch("d1", { [field]: inc(1) }), { retries: 50 });
      }
    };
    const editing = async () => {
      for (let i = 1; i <= 5; i++) {
        if (mode === "plain") await a.docs.patch("d1", { title: `${i}` }); // (synced as a whole, one of two devices' edits counts)
        else await b.docs.patch("d1", { title: `${i}` });
        await b.sync();
        await a.sync();
      }
    };
    await Promise.all([counting("visits"), counting("credits"), editing()]);
    for (const { sync } of [a, b, a]) await sync();
    const last = { title: "5", body: "0", visits: 15, credits: 15 };
    expect([await a.row(), await b.row()]).toEqual([last, last]);
  });
});

describe("two tabs in one of which a transaction is committed", () => {
  it("lose nothing the other has stored before it, in the whole-record modes too", async () => {
    for (const based of [false, true]) {
      const name = `saves ${databases++}`;
      const remote = new InMemorySyncTarget();
      const tab = () => {
        const local = new IndexedDBBackend({ name });
        const orm = new RepositoryManager({ backend: new SyncBackend({ local, remote, nodeId: "A", based }) });
        return { local, orm, docs: orm.define({ name: "Doc", properties: { title: text(), visits: integer() } }) };
      };
      const [one, other] = [tab(), tab()];
      await one.docs.create({ uuid: "d1", title: "0", visits: 0 });
      await one.orm.transaction(async (tx) => {
        await tx.repository<typeof one.docs>("Doc").patch("d1", { visits: inc(1) });
        await other.docs.patch("d1", { title: "the other's" });
      });
      const [row] = await one.local.query({ model: "Doc", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx);
      expect(row).toMatchObject({ title: "the other's", visits: 1 });
    }
  });
});

describe.each(MODES)("an edit of two fields, one of which the server refuses [%s]", (mode) => {
  const policy = { write: (_model: string, record: Record<string, unknown>) => record.body !== "bad" };
  type Notes = ReturnType<typeof open>["notes"];
  type Local = Record<string, unknown>;
  /** What `onRejected` does with it at once: put all that the user had back, or only the refused field right. */
  const corrections: Record<string, (notes: Notes, local: Local) => Promise<unknown>> = {
    "a save of what the user had": async (notes, local) => {
      const note = (await notes.get("n1"))!;
      notes.save(Object.assign(note, { title: local.title, body: "good" }));
      await notes.persist();
    },
    "a save of the refused field alone": async (notes) => {
      const note = (await notes.get("n1"))!;
      note.body = "good";
      notes.save(note);
      await notes.persist();
    },
    "a patch": (notes, local) => notes.patch("n1", { title: local.title as string, body: "good" })
  };
  const cases = Object.keys(STORES).flatMap((store) => Object.keys(corrections).map((how) => [how, store] as const));

  it.each(cases)("is corrected by onRejected at once with %s (%s)", async (how, store) => {
    const { remote } = serve(mode, { adapter: { policy } });
    const corrected: Array<Promise<unknown>> = [];
    const onRejected: SyncBackendOptions["onRejected"] = ({ local }) => void corrected.push(corrections[how]!(a.notes, local!));
    const a = open(remote, "A", mode, { local: STORES[store]!(), sync: { onRejected } });
    const b = open(remote, "B", mode);
    await a.notes.create({ uuid: "n1", title: "0", body: "0", tag: "0" });
    await settle([a, b], 1);
    await a.edit("n1", { title: "mine", body: "bad" });
    await a.sync();
    await Promise.all(corrected);
    await settle([a, b]);
    expect(corrected).toHaveLength(1);
    expect(await a.rows()).toEqual(await b.rows());
    const [note] = await a.rows();
    expect(note).toMatchObject({ body: "good", tag: "0" });
    // Until what the server has is stored, the instance shows the refused edit: assigning the title again changes nothing there, and only
    // the whole-record modes count it as changed. After that (in memory `get()` answers so late) it shows the server's.
    const isLate = store === "in memory";
    const isWhole = how === "a patch" || (how === "a save of what the user had" ? mode !== "field" || isLate : mode !== "field" && !isLate);
    expect(note!.title).toBe(isWhole ? "mine" : "0");
  });
});

describe.each(["plain", "based"] as const)("a device in %s mode beside one that syncs field by field", (mode) => {
  it("keeps none of the versions its fields had, and goes by its own edit once it does so too", async () => {
    const { remote } = serve(mode);
    const old = open(remote, "A", mode);
    const updated = open(remote, "B", "field");
    await updated.notes.create({ uuid: "n1", title: "0", body: "0" });
    await settle([updated, old]);
    await updated.edit("n1", { body: "1" });
    await settle([updated, old]);
    // Both edit the title, this one last.
    await updated.edit("n1", { title: "earlier" });
    await withClock(1_000, () => old.edit("n1", { title: "later" }));
    await settle([updated, old]);
    const after = open(remote, "A", "field", { local: old.local });
    const fresh = open(remote, "C", "field");
    await settle([after, updated, fresh]);
    await withClock(2_000, () => after.edit("n1", { body: "2" }));
    await settle([after, updated, fresh]);
    const expected = [{ uuid: "n1", title: "later", body: "2" }];
    expect([await after.rows(), await updated.rows(), await fresh.rows()]).toEqual([expected, expected, expected]);
  });
});
