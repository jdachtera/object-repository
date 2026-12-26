/**
 * `create()` over a `SyncBackend`: it never overwrites a record, here or on another device, and what it
 * answers is what was stored.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import type { Backend } from "../core/Backend.js";
import type { SyncTarget } from "../core/SyncTarget.js";
import type { Context, JsonObject } from "../core/types.js";
import { eq } from "../expressions/index.js";
import { text } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { SyncBackend } from "./SyncBackend.js";
import { MODES, breaksOff, interrupted, open, serve, settle, withClock, type Replica } from "./replicas.testutil.js";

const DEFAULTS = { uuid: "settings", title: "default", body: "default" };
const seed = (replica: Replica) => replica.notes.create({ ...DEFAULTS }, { onConflict: "ignore" });

describe.each(MODES)("create() over a SyncBackend [%s]", (mode) => {
  for (const restarted of [false, true]) {
    it(`leaves a record that is there alone${restarted ? ", after a restart" : ""}`, async () => {
      const { remote } = serve(mode);
      let a = open(remote, "A", mode);
      const b = open(remote, "B", mode);
      expect((await seed(a)).inserted).toBe(true);
      await a.edit("settings", { title: "chosen" });
      await settle([a, b], 1);
      if (restarted) a = open(remote, "A", mode, { local: a.local });
      expect((await seed(a)).inserted).toBe(false);
      await expect(a.notes.create({ uuid: "settings", title: "x" })).rejects.toBeInstanceOf(UniqueConstraintError);
      expect(await a.outbox()).toEqual([]);
      await settle([a, b]);
      for (const replica of [a, b]) expect(await replica.rows()).toEqual([{ uuid: "settings", title: "chosen", body: "default" }]);
      expect([...a.heard, ...b.heard]).toEqual([]);
    });
  }

  it("fails with the rest of its batch, and leaves nothing to push", async () => {
    const { remote } = serve(mode);
    const a = open(remote, "A", mode);
    await a.notes.create({ uuid: "n1", title: "first" });
    await a.sync();
    a.notes.save(a.notes.createInstance({ uuid: "n2", title: "with it" }));
    a.notes.queueCreate({ uuid: "n1", title: "second" });
    await expect(a.notes.persist()).rejects.toBeInstanceOf(UniqueConstraintError);
    expect(await a.outbox()).toEqual([]);
    expect(await a.rows()).toEqual([{ uuid: "n1", title: "first" }]);
    await a.edit("n1", { title: "goes on" });
    expect(await a.rows()).toEqual([{ uuid: "n1", title: "goes on" }]);
  });

  it("takes a removed record's uuid, whether the removal was made here or pulled", async () => {
    const { remote } = serve(mode);
    const [a, b] = [open(remote, "A", mode), open(remote, "B", mode)];
    await a.notes.create({ uuid: "n1", title: "old", body: "old" });
    await settle([a, b], 1);
    await a.remove("n1");
    await settle([a, b], 1);
    expect((await b.notes.create({ uuid: "n1", title: "new" })).inserted).toBe(true);
    await settle([b, a]);
    for (const replica of [a, b]) expect(await replica.rows()).toEqual([{ uuid: "n1", title: "new" }]);
    await a.remove("n1");
    expect((await a.notes.create({ uuid: "n1", title: "newer" }, { onConflict: "ignore" })).inserted).toBe(true);
    await settle([a, b]);
    for (const replica of [a, b]) expect(await replica.rows()).toEqual([{ uuid: "n1", title: "newer" }]);
  });

  it("the defaults a new device seeds don't replace the record another device edited", async () => {
    for (const editedOffline of [false, true]) {
      const { remote, target } = serve(mode);
      const [a, b] = [open(remote, "A", mode), open(remote, "B", mode)];
      await seed(a);
      await a.edit("settings", { title: "chosen" });
      if (!editedOffline) await a.sync();
      await withClock(3_000, () => seed(b)); // later than the edit, and not knowing of it
      await settle([b, a, b]);
      const chosen = [{ uuid: "settings", title: "chosen", body: "default" }];
      // Without a merge on the server, based mode leaves the case both sides made an edit of to `onConflict`.
      if (mode === "based" && editedOffline) expect(a.heard).toEqual(["conflict settings"]);
      else {
        expect(await a.rows()).toEqual(chosen);
        expect(await b.rows()).toEqual(chosen);
        expect((await target.latest("Note", "settings", { identity: null }))!.record).toMatchObject({ title: "chosen" });
        expect([...a.heard, ...b.heard]).toEqual([]);
      }
    }
  });

  it("of two creates of one uuid the first stands, on every device", async () => {
    if (mode === "based") return; // the second hears of the conflict instead
    for (const order of [[0, 1], [1, 0]]) {
      const { remote } = serve(mode);
      const devices = [open(remote, "B", mode), open(remote, "A", mode)];
      await devices[0]!.notes.create({ uuid: "day", title: "first", body: "first" });
      await withClock(5_000, () => devices[1]!.notes.create({ uuid: "day", title: "second", body: "second" }));
      await settle(order.map((i) => devices[i]!));
      for (const replica of devices) expect(await replica.rows()).toEqual([{ uuid: "day", title: "first", body: "first" }]);
    }
  });

  it("a record created while another device's removal of that uuid was on its way stays", async () => {
    const { remote } = serve(mode);
    const [a, b, c] = [open(remote, "A", mode), open(remote, "B", mode), open(remote, "C", mode)];
    await a.notes.create({ uuid: "day", title: "old", body: "old" });
    await a.sync();
    await a.remove("day");
    await a.sync();
    await b.notes.create({ uuid: "day", title: "new" }); // B never had the old one, nor its removal
    await settle([b, a, c]);
    for (const replica of [a, b, c]) expect(await replica.rows()).toEqual([{ uuid: "day", title: "new" }]);
  });

  it("nor does it go where that removal reaches the server just before it", async () => {
    const { remote } = serve(mode);
    let between: (() => Promise<void>) | null = null;
    const slow: SyncTarget = {
      pull: (cursor, c, options) => remote.pull(cursor, c, options),
      push: async (changes, c, options) => {
        await between?.();
        between = null;
        return remote.push(changes, c, options);
      }
    };
    const [a, b, c] = [open(remote, "A", mode), open(slow, "B", mode), open(remote, "C", mode)];
    await a.notes.create({ uuid: "day", title: "old", body: "old" });
    await b.notes.create({ uuid: "day", title: "new" });
    await a.remove("day");
    between = () => a.sync(); // after B has pulled
    await settle([b, a, c, b]);
    for (const replica of [a, b, c]) expect([replica.nodeId, await replica.rows()]).toEqual([replica.nodeId, [{ uuid: "day", title: "new" }]]);
  });

  // Where the record is made in place of one whose removal its device knew of, or edited since, it is later than the other's removal.
  for (const { known, edited } of [{ known: true, edited: false }, { known: false, edited: true }, { known: true, edited: true }]) {
    const how = [known ? "in place of one removed before" : "", edited ? "edited since" : ""].filter(Boolean).join(" and ");
    /** B makes "day" and removes it by a clock that is behind; C makes one of its own and pushes it just after. */
    const racing = async (server: { remote: SyncTarget }, during: { between?: (d: Replica) => Promise<void>; lost?: boolean } = {}, as?: (id: string) => Context) => {
      const remoteOf = (id: string): SyncTarget => {
        if (!as) return server.remote;
        return { pull: (cursor, _c, options) => server.remote.pull(cursor, as(id), options), push: (changes, _c, options) => server.remote.push(changes, as(id), options) };
      };
      let before: (() => Promise<void>) | null = null;
      const slow: SyncTarget = {
        pull: (cursor, c, options) => remoteOf("carol").pull(cursor, c, options),
        push: async (changes, c, options) => {
          const isRaced = before !== null;
          await before?.();
          before = null;
          const answer = await remoteOf("carol").push(changes, c, options);
          if (isRaced) await during.between?.(d);
          if (isRaced && during.lost) throw new Error("answer lost");
          return answer;
        }
      };
      const [b, c, d] = [open(remoteOf("bob"), "B", mode), open(slow, "C", mode), open(remoteOf("bob"), "D", mode)];
      if (known) {
        await b.notes.create({ uuid: "day", title: "first", tag: "bob" });
        await b.sync();
        await b.remove("day");
        await settle([b, c, d], 1);
      }
      await b.notes.create({ uuid: "day", title: "old", body: "old", tag: "bob" });
      await b.sync();
      await withClock(1_000, async () => {
        await c.notes.create({ uuid: "day", title: "new", tag: "carol" });
        if (edited) await c.edit("day", { title: "newer" });
        before = async () => {
          await withClock(-1_000, () => b.remove("day"));
          await b.sync();
        };
        await c.sync().catch((error: Error) => expect(error.message).toBe("answer lost"));
      });
      return [b, c, d] as const;
    };
    const own = { uuid: "day", title: edited ? "newer" : "new", tag: "carol" };

    it(`nor does one come mixed with the one removed, ${how}`, async () => {
      if (mode === "based" && known) return; // made from the removal it knew: `onConflict` hears of the other
      const servers = [serve(mode), serve(mode, { adapter: { policy: { read: () => null } } }), { remote: new InMemorySyncTarget() as SyncTarget }];
      for (const [n, server] of servers.entries()) {
        if (mode === "based" && n === 2) continue; // it doesn't compare and set
        const [b, c, d] = await racing(server);
        await d.sync(); // the others have it as it is from the start
        expect([n, await d.rows()]).toEqual([n, [own]]);
        await settle([c, b, d]);
        for (const replica of [b, c, d]) expect([n, replica.nodeId, await replica.rows(), await replica.outbox()]).toEqual([n, replica.nodeId, [own], []]);
      }
    });

    it(`and what others do to it before its device has the answer counts, ${how}`, async () => {
      if (mode !== "field") return; // elsewhere it is stored as it is, and not made again
      for (const then of ["edit", "remove"] as const) {
        const between = async (d: Replica) => {
          await d.sync();
          await (then === "edit" ? d.edit("day", { title: "D's" }) : d.remove("day"));
          await d.sync();
        };
        const [b, c, d] = await racing(serve(mode), { between });
        await settle([c, b, d]);
        const expected = then === "edit" ? [{ ...own, title: "D's" }] : [];
        for (const replica of [b, c, d]) expect([then, replica.nodeId, await replica.rows()]).toEqual([then, replica.nodeId, expected]);
      }
    });

    it(`nor where the answer to its push is lost, ${how}`, async () => {
      if (mode === "based" && known) return;
      const [b, c, d] = await racing(serve(mode), { lost: true });
      await settle([c, b, d]);
      for (const replica of [b, c, d]) expect([replica.nodeId, await replica.rows()]).toEqual([replica.nodeId, [own]]);
    });

    it(`and it is its maker's, where the one removed was another user's, ${how}`, async () => {
      if (mode === "based" && known) return;
      const policy = {
        read: (_model: string, { identity }: Context) => eq("tag", identity!.id),
        write: (_model: string, record: JsonObject, { identity }: Context) => record.tag === identity!.id
      };
      const [b, c, d] = await racing(serve(mode, { adapter: { policy } }), {}, (id) => ({ identity: { id } }));
      await settle([c, b, d]);
      expect([await b.rows(), await c.rows(), await d.rows()]).toEqual([[], [own], []]);
      expect([...b.heard, ...c.heard, ...d.heard]).toEqual([]);
    });
  }

  it("nor does it matter how often one of its uuid was removed before", async () => {
    // Node ids as long as a uuid: a suffix for each removal would make a version no server takes.
    const id = (letter: string) => `${letter.repeat(8)}-${letter.repeat(4)}-4${letter.repeat(3)}-8${letter.repeat(3)}-${letter.repeat(12)}`;
    for (const maxChanges of [undefined, 1]) {
      const { remote, target } = serve(mode, { adapter: { maxChanges } });
      const [b, c] = [open(remote, id("b"), mode), open(remote, id("c"), mode)];
      for (let i = 0; i < 16; i++) {
        await b.notes.create({ uuid: "day", body: `b${i}` });
        await b.sync();
        await b.remove("day");
        await b.sync();
      }
      await c.notes.create({ uuid: "day", title: "new", tag: "c" });
      await withClock(1_000, () => c.edit("day", { title: "newer" })); // later than all of them
      await settle([c, b]);
      for (const replica of [c, b]) expect([maxChanges, await replica.rows()]).toEqual([maxChanges, [{ uuid: "day", title: "newer", tag: "c" }]]);
      expect([await c.outbox(), c.heard]).toEqual([[], []]);
      expect((await target.latest("Note", "day", { identity: null }))!.version.length).toBeLessThan(100);
    }
  });

  it("nor whether its device had pulled the other one, whose record goes with its removal", async () => {
    if (mode === "based") return; // it is a conflict once the other is pulled
    for (const { known, edited, restarted, late } of [
      { known: false, edited: true, restarted: false, late: false },
      { known: false, edited: true, restarted: true, late: true },
      { known: true, edited: false, restarted: true, late: false }, // the log's first removal comes by again
      { known: true, edited: true, restarted: true, late: true }
    ]) {
      const { remote } = serve(mode, { adapter: { maxChanges: 2 } });
      const { meanwhile, target } = interrupted(remote);
      const b = open(remote, "B", mode);
      let c = open(target, "C", mode);
      const own = edited && !known ? { tag: "C's" } : {}; // a field both have: the other's shows until that is removed
      /** C pulls so many pages, is cut off, and so pushes nothing. */
      const pulls = (pages: number): void => {
        meanwhile.pulled = pages ? () => pulls(pages - 1) : breaksOff;
      };
      if (known) {
        await b.notes.create({ uuid: "day", tag: "first" });
        await settle([b, c], 1);
        await b.remove("day");
        await settle([b, c], 1);
      }
      for (const uuid of ["day", "n1", "n2", "n3"]) await b.notes.create({ uuid, body: "B's", tag: "B's" });
      await b.sync();
      await withClock(1_000, () => c.notes.create({ uuid: "day", title: "C's", ...own }));
      pulls(1);
      await expect(c.sync()).rejects.toThrow("connection lost");
      if (restarted) {
        c = open(target, "C", mode, { local: c.local });
        pulls(known ? 2 : 1);
        await expect(c.sync()).rejects.toThrow("connection lost");
      }
      expect((await c.rows()).find(({ uuid }) => uuid === "day")).toMatchObject(mode === "field" ? { title: "C's", body: "B's", tag: "B's" } : {});
      if (edited) await withClock(2_000, () => c.edit("day", { title: "C's, edited" }));
      const removal = async () => {
        await withClock(3_000, () => b.remove("day"));
        await b.sync();
      };
      if (late) meanwhile.pulled = removal;
      else await removal();
      await settle([c, b]);
      // Whole records don't tell what of them is whose: one edited with the other's on the screen is that, edited.
      const mine = (await c.rows()).find(({ uuid }) => uuid === "day");
      if (mode === "field") expect([known, edited, mine]).toEqual([known, edited, { uuid: "day", title: edited ? "C's, edited" : "C's", ...own }]);
      expect(await b.rows()).toEqual(await c.rows());
      expect(await c.outbox()).toEqual([]);
    }
  });

  it("nor whether its stamp was refused first, by a clock that ran ahead", async () => {
    for (const { after, pulled } of [{ after: -1_000, pulled: false }, { after: 3_000, pulled: false }, { after: 3_000, pulled: true }]) {
      if (mode === "based" && pulled) continue; // it is a conflict then
      const { remote } = serve(mode);
      const [b, c] = [open(remote, "B", mode), open(remote, "C", mode)];
      await c.notes.create({ uuid: "day", title: "C's", tag: "c" });
      await withClock(3_600_000, () => c.edit("day", { title: "C's, edited" }));
      await b.notes.create({ uuid: "day", body: "B's" });
      if (pulled) await b.sync();
      await c.sync();
      expect(c.heard).toEqual(["rejected VERSION_AHEAD day"]);
      await b.sync();
      await withClock(after, () => b.remove("day"));
      await b.sync();
      await settle([open(remote, "C", mode, { local: c.local }), b]);
      const where = { after, pulled };
      for (const replica of [c, b]) expect([where, await replica.rows()]).toEqual([where, [{ uuid: "day", title: "C's, edited", tag: "c" }]]);
    }
  });

  it("what its user does to it while it is pushed counts, though that removal beats the push", async () => {
    for (const then of ["edit", "remove"] as const) {
      const { remote } = serve(mode);
      let between: (() => Promise<void>) | null = null;
      const slow: SyncTarget = {
        pull: (cursor, c, options) => remote.pull(cursor, c, options),
        push: async (changes, c, options) => {
          await between?.();
          between = null;
          return remote.push(changes, c, options);
        }
      };
      const [a, b] = [open(remote, "A", mode), open(slow, "B", mode)];
      await a.notes.create({ uuid: "day", title: "old", body: "old" });
      await b.notes.create({ uuid: "day", title: "new" });
      between = async () => {
        await (then === "edit" ? b.edit("day", { tag: "since" }) : b.remove("day"));
        await withClock(5_000, () => a.remove("day")); // later, of the one before
        await a.sync();
      };
      await settle([b, a]);
      const expected = then === "edit" ? [{ uuid: "day", title: "new", tag: "since" }] : [];
      for (const replica of [b, a]) expect([then, replica.nodeId, await replica.rows()]).toEqual([then, replica.nodeId, expected]);
      expect(await b.outbox()).toEqual([]);
    }
  });

  it("answers what it stored while a reconcile runs", async () => {
    const { remote } = serve(mode);
    const [a, b] = [open(remote, "A", mode), open(remote, "B", mode)];
    for (let i = 0; i < 20; i++) await b.notes.create({ uuid: `b${i}`, title: "b" });
    await b.sync();
    const syncing = a.sync();
    const made: boolean[] = [];
    for (let i = 0; i < 20; i++) made.push((await a.notes.create({ uuid: `a${i}`, title: "a" }, { onConflict: "ignore" })).inserted);
    await syncing;
    expect(made).toEqual(made.map(() => true));
    await settle([a, b]);
    expect((await b.rows()).length).toBe(40);
  });

  it("a uuid another connection took meanwhile is left to it, and nothing is pushed for it", async () => {
    const { remote, target } = serve(mode);
    const store = new InMemoryBackend();
    // Another tab stores the record between the read and the write.
    const racing = new Proxy(store as Backend, {
      get(inner, name) {
        const value = Reflect.get(inner, name) as unknown;
        if (typeof value !== "function") return value;
        if (name !== "query") return value.bind(inner);
        return async (plan: { model: string }, context: Context) => {
          const rows = await (value as Backend["query"]).call(inner, plan as never, context);
          if (armed && plan.model === "Note") {
            armed = false;
            store.save("Note", { uuid: "n1", title: "the other tab's", _version: "000000000000009:000000:A" }, context);
            await store.persist(context);
          }
          return rows;
        };
      }
    });
    let armed = false;
    const a = open(remote, "A", mode, { local: racing });
    armed = true;
    expect((await a.notes.create({ uuid: "n1", title: "mine" }, { onConflict: "ignore" })).inserted).toBe(false);
    expect(await a.rows()).toEqual([{ uuid: "n1", title: "the other tab's" }]);
    expect(await a.outbox()).toEqual([]);
    await a.sync();
    expect(await target.latest("Note", "n1", { identity: null })).toBeNull();
  });

  it("behind a policy (an edge server), a client can't take over a record by creating its uuid", async () => {
    const local = new InMemoryBackend();
    const store = new SyncBackend({ local, remote: new InMemorySyncTarget(), nodeId: "edge", fieldLevel: mode === "field", based: mode === "based" });
    const secured = new PolicyBackend(store, {
      read: (_model, c) => eq("owner", c.identity?.id ?? ""),
      write: (_model, record, c) => record.owner === c.identity?.id
    });
    const properties = { owner: text(), title: text() };
    const models = new RepositoryManager({ backend: secured });
    models.define({ name: "docs", properties });
    const as = (id: string) =>
      new RepositoryManager({
        backend: new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend: secured, models })), store.capabilities),
        context: { identity: { id } }
      }).define({ name: "docs", properties });
    await as("bob").create({ uuid: "d", owner: "bob", title: "Bob's" });
    await expect(as("eve").create({ uuid: "d", owner: "eve", title: "taken" })).rejects.toBeInstanceOf(UniqueConstraintError);
    expect((await as("eve").create({ uuid: "d", owner: "eve", title: "taken" }, { onConflict: "ignore" })).inserted).toBe(false);
    const [row] = await local.query({ model: "docs", where: { type: "all" }, order: [], paging: { start: 0 } }, { identity: null });
    expect(row).toMatchObject({ owner: "bob", title: "Bob's" });
  });
});
