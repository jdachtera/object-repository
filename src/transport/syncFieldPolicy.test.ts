/**
 * An access policy over field-level sync. A field-level change carries the whole record as its device had it, so
 * the log's latest change may hold values others have since changed. What a rule judges (who sees a record, who
 * writes it, who hears of it) is the record all the log's changes come to.
 */
import { describe, expect, it } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import type { SyncChange, SyncPullResult, SyncPushResult, SyncTarget } from "../core/SyncTarget.js";
import type { Context, JsonObject } from "../core/types.js";
import { eq } from "../expressions/index.js";
import { text } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendSyncTarget } from "../sync/BackendSyncTarget.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { standingChange } from "../sync/merge.js";
import { RemoteSyncTarget } from "../sync/RemoteSyncTarget.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { SyncTargetAdapter, type SyncTargetAdapterOptions } from "./SyncTargetAdapter.js";

const as = (id: string): Context => ({ identity: { id } });
const [admin, alice, bob, carol] = ["admin", "alice", "bob", "carol"].map(as) as [Context, Context, Context, Context];
const all = { model: "Note", where: { type: "all" as const }, order: [], paging: { start: 0 } };
/** The admin sees and writes everything, carol writes everything she names, the others their own; `secret` is the admin's. */
const policy: AccessPolicy = {
  read: (_model, { identity }) => (identity?.id === "admin" ? null : eq("owner", String(identity?.id))),
  write: (_model, record, { identity }) => identity?.id === "admin" || record.owner === identity?.id,
  hide: (_model, { identity }) => (identity?.id === "admin" ? null : ["secret"])
};
/** Carol edits everyone's notes. */
const withEditor: AccessPolicy = {
  read: (model, ctx) => (ctx === carol ? null : policy.read!(model, ctx)),
  write: (model, record, ctx) => ctx === carol || policy.write!(model, record, ctx),
  hide: policy.hide
};

const targets: Array<[string, () => SyncTarget]> = [
  ["BackendSyncTarget", () => new BackendSyncTarget(new InMemoryBackend())],
  ["a compare-and-set BackendSyncTarget", () => new BackendSyncTarget(new InMemoryBackend(), { compareAndSet: true })],
  ["InMemorySyncTarget", () => new InMemorySyncTarget()]
];

const v = (at: number): string => `${String(1_700_000_000_000 + at).padStart(15, "0")}:000000:t`;
const stamps = (versions: Record<string, number>) => Object.fromEntries(Object.entries(versions).map(([field, at]) => [field, v(at)]));
/** A field-level change: the record as its device has it, and when each field was set. */
const put = (record: JsonObject, versions: Record<string, number>, at = Math.max(...Object.values(versions))): SyncChange => ({
  model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", ...record }, version: v(at), fieldVersions: stamps(versions)
});
const removal = (at: number): SyncChange => ({ model: "Note", uuid: "n1", kind: "removed", version: v(at) });

describe.each(targets)("an ownership policy over field-level sync, on %s", (_name, make) => {
  function serve(options: Partial<SyncTargetAdapterOptions> = {}) {
    const models = new RepositoryManager();
    models.define({ name: "Note", properties: { owner: text(), title: text(), body: text(), secret: text() } });
    const target = make();
    const adapter = new SyncTargetAdapter({ target, models, policy, ...options });
    const remote = new RemoteSyncTarget(new InProcessTransport(adapter));
    const push = async (change: SyncChange | SyncChange[], ctx: Context): Promise<string[]> => {
      const response = await adapter.handle({ method: "push", params: { changes: [change].flat() } as never }, ctx);
      if (!response.ok) throw new Error(response.error?.message);
      const { rejected, acknowledged } = response.result as SyncPushResult;
      return [...acknowledged.map(() => "taken"), ...(rejected ?? []).map(({ code }) => code)];
    };
    const pull = (ctx: Context, cursor: string | null = null): Promise<SyncPullResult> => remote.pull(cursor, ctx);
    return { target, adapter, remote, push, pull };
  }
  function device(remote: SyncTarget, ctx: Context, onRejected?: (code: string) => void) {
    const backend = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: String(ctx.identity!.id), fieldLevel: true, onRejected: ({ code }) => onRejected?.(code) });
    const notes = new RepositoryManager({ backend }).define({ name: "Note", properties: { owner: text(), title: text(), body: text(), secret: text() } });
    const rows = async () => (await backend.query(all, ctx)).map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !name.startsWith("_"))));
    return { sync: () => backend.reconcile(ctx), rows, notes };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 3));

  it("a record handed on is the new owner's, with the edit the old one made meanwhile", async () => {
    const { remote } = serve();
    const refused: string[] = [];
    const [a, b, boss] = [device(remote, alice, (code) => refused.push(code)), device(remote, bob), device(remote, admin)];
    await a.notes.create({ uuid: "n1", owner: "alice", title: "t0", body: "b0" });
    for (const each of [a, b, boss]) await each.sync();
    await boss.notes.patch("n1", { owner: "bob" });
    await tick();
    await a.notes.patch("n1", { title: "alice's last" }); // later, and offline still
    for (const each of [a, boss, b]) await each.sync();
    const handed = { uuid: "n1", owner: "bob", title: "alice's last", body: "b0" };
    expect(await b.rows()).toEqual([handed]);
    expect(await boss.rows()).toEqual([handed]);
    await a.notes.patch("n1", { title: "no longer hers" });
    await a.sync();
    expect(refused).toEqual(["FORBIDDEN"]);
    await b.notes.patch("n1", { body: "bob's" });
    for (const each of [b, boss]) await each.sync();
    expect(await boss.rows()).toEqual([{ ...handed, body: "bob's" }]);
  });

  it("values an editor's device had from before don't hand a record back", async () => {
    const { push, pull } = serve({ policy: withEditor });
    await push(put({ owner: "alice", title: "t0", body: "b0" }, { owner: 1, title: 1, body: 1 }), alice);
    await push(put({ owner: "bob", title: "t0", body: "b0" }, { owner: 5, title: 1, body: 1 }), admin);
    expect(await push(put({ owner: "alice", title: "carol's", body: "b0" }, { owner: 1, title: 6, body: 1 }), carol)).toEqual(["taken"]);
    expect(await push(put({ owner: "alice", title: "carol's", body: "alice's" }, { owner: 1, title: 6, body: 7 }), alice)).toEqual(["FORBIDDEN"]);
    expect(await push({ ...removal(8), record: { uuid: "n1", owner: "alice" } }, alice)).toEqual(["FORBIDDEN"]);
    expect((await pull(alice)).changes).toEqual([]);
    expect(await push(put({ owner: "bob", title: "t0", body: "bob's" }, { owner: 5, title: 1, body: 9 }), bob)).toEqual(["taken"]);
    const { changes } = await pull(bob);
    expect(changes).toEqual([
      { model: "Note", uuid: "n1", kind: "saved", version: v(9), fieldVersions: stamps({ owner: 5, title: 6, body: 9 }), record: { uuid: "n1", owner: "bob", title: "carol's", body: "bob's", _version: v(9), _fieldVersions: stamps({ owner: 5, title: 6, body: 9 }) } }
    ]);
  });

  it("the new owner gets what his pulls had passed over, and nothing it held before him", async () => {
    const { push, pull } = serve({ maxChanges: 1 });
    await push(put({ owner: "alice", title: "a word on bob" }, { owner: 1, title: 1 }), alice);
    await push(put({ owner: "alice", title: "nothing" }, { owner: 1, title: 6 }), alice);
    let cursor: string | null = null;
    const next = async (): Promise<SyncChange[]> => {
      const got: SyncChange[] = [];
      for (;;) {
        const page: SyncPullResult = await pull(bob, cursor);
        got.push(...page.changes);
        cursor = page.cursor;
        if (!page.hasMore) return got;
      }
    };
    expect(await next()).toEqual([]);
    await push(put({ owner: "bob", title: "a word on bob" }, { owner: 5, title: 1 }), admin); // made before, synced after
    const titles = (changes: SyncChange[]) => changes.map(({ record }) => record!.title);
    expect(titles(await next())).toEqual(["nothing"]);
    cursor = null;
    expect(titles(await next())).toEqual(["nothing"]);
    // A record that is removed by now is passed on as that, whichever of its changes the page has.
    await push(removal(9), bob);
    cursor = null;
    const removed = await next();
    expect(removed.map(({ kind }) => kind)).toEqual(removed.map(() => "removed"));
    expect(removed.map(({ record }) => Object.keys(record ?? {}).filter((name) => !name.startsWith("_") && name !== "uuid"))).toEqual(removed.map(() => []));
  });

  it("an edit that would bring back another's removed record is refused, one that makes it anew isn't", async () => {
    const { push, pull } = serve();
    await push(put({ owner: "bob", title: "bob's", body: "his" }, { owner: 1, title: 1, body: 1 }), bob);
    await push(removal(5), bob);
    // Its fields from before the removal come back with it: the owner too, whatever this says.
    expect(await push(put({ owner: "alice", title: "hers now" }, { title: 7 }), alice)).toEqual(["FORBIDDEN"]);
    expect(await push(put({ owner: "alice", title: "new" }, { owner: 8, title: 8, _deleted: 5 }), alice)).toEqual(["taken"]);
    const { changes } = await pull(alice);
    expect(changes.filter(({ kind }) => kind === "saved").map(({ record }) => [record!.title, record!.body])).toEqual([["new", undefined]]);
  });

  describe("of a removed record", () => {
    const secrets = { owner: "alice", title: "bank", body: "my PIN is 4711" };
    /** Alice's note, synced to both of her devices and removed on the first; on the second she edits it later, and is offline. */
    async function removed() {
      const served = serve();
      const [a1, a2] = [device(served.remote, alice), device(served.remote, alice)];
      await a1.notes.create({ uuid: "n1", ...secrets });
      for (const each of [a1, a2]) await each.sync();
      await tick();
      await a1.notes.remove({ uuid: "n1" } as never);
      await a1.notes.persist();
      await a1.sync();
      await tick();
      await a2.notes.patch("n1", { title: "bank, new" });
      const at = (offset: number): string => `${String(Date.now() + offset).padStart(15, "0")}:000000:bob`;
      const change = (record: JsonObject, version: string, fieldVersions?: Record<string, string>): SyncChange => ({
        model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", owner: "bob", ...record }, version,
        ...(fieldVersions ? { fieldVersions } : {})
      });
      const seen = async (ctx: Context) => JSON.stringify((await served.pull(ctx)).changes);
      const removal = async () => (await served.pull(bob)).changes.find(({ kind }) => kind === "removed")!.version;
      return { ...served, a1, a2, at, change, seen, removal };
    }
    const long = "001600000000000:000000:bob";
    type Attack = (note: Awaited<ReturnType<typeof removed>>, soon: string, later: string) => SyncChange[] | Promise<SyncChange[]>;

    const attacks: Array<[string, Attack]> = [
      ["brings it back as his", ({ change }, soon) => [change({}, soon, { owner: soon })]],
      ["brings it back as his, and says he knew of a removal", ({ change }, soon) => [change({}, soon, { owner: soon, _deleted: long })]],
      ["sets its owner first, and brings it back then", ({ change }, soon, later) => [
        change({}, long, { owner: soon }),
        change({}, later, { other: later })
      ]],
      ["writes into it what comes back with it", ({ change }, soon) => [change({ body: "EVIL" }, long, { body: soon })]],
      ["empties it for when it comes back", async ({ change, removal: gone }, soon) => [
        change({}, long, { body: soon, _deleted: await gone() })
      ]],
      ["empties it for good", ({ change }, soon) => [change({}, long, { _deleted: soon })]],
      ["removes it again, later", (_note, soon) => [{ model: "Note", uuid: "n1", kind: "removed", version: soon }]]
    ];
    it.each(attacks)("one who may not write it gets nothing of it and changes nothing where he %s", async (_what, attack) => {
      const note = await removed();
      for (const change of await attack(note, note.at(60_000), note.at(120_000))) {
        expect(await note.push(change, bob)).not.toContain("taken");
      }
      expect(await note.seen(bob)).not.toMatch(/bank|PIN/);
      for (const each of [note.a2, note.a1]) await each.sync();
      const back = [{ uuid: "n1", ...secrets, title: "bank, new" }];
      expect([await note.a1.rows(), await note.a2.rows()]).toEqual([back, back]);
      expect(await note.seen(bob)).not.toMatch(/bank|PIN/);
    });

    it("another's record under its uuid has nothing of it, whichever way it was made, and is that user's alone", async () => {
      const note = await removed();
      const { at, change, push, pull } = note;
      // Made as a whole, removed, and brought back field by field.
      const his: SyncChange[] = [
        change({ title: "his" }, at(1_000)),
        { model: "Note", uuid: "n1", kind: "removed", version: at(2_000) },
        change({}, at(3_000), { owner: at(3_000) })
      ];
      expect(await push(his, bob)).toEqual(["taken", "taken", "taken"]);
      expect(await note.seen(bob)).not.toMatch(/bank|PIN/);
      if (note.target instanceof BackendSyncTarget) await note.target.compact();
      expect(await note.seen(bob)).not.toMatch(/bank|PIN/);
      expect((await pull(bob)).changes.at(-1)!.record).toMatchObject({ owner: "bob" });
      expect(await note.seen(alice)).not.toContain('"owner"');
      const b = device(note.remote, bob);
      await b.sync();
      await b.notes.patch("n1", { body: "his" });
      await b.sync();
      expect((await b.rows()).map(({ body }) => body)).toEqual(["his"]);
    });

    it("a device that knows of the removal makes a record of its own under the uuid, and so does one that doesn't", async () => {
      for (const knows of [true, false]) {
        const { remote, seen } = await removed();
        const refused: string[] = [];
        const b = device(remote, bob, (code) => refused.push(code));
        if (knows) await b.sync();
        await b.notes.create({ uuid: "n1", owner: "bob", title: "his" });
        for (let i = 0; i < 3; i++) await b.sync();
        expect(refused).toEqual([]);
        expect(await b.rows()).toEqual([{ uuid: "n1", owner: "bob", title: "his" }]);
        const other = device(remote, bob);
        await other.sync();
        expect(await other.rows()).toEqual([{ uuid: "n1", owner: "bob", title: "his" }]);
        expect(await seen(bob)).not.toMatch(/bank|PIN/);
      }
    });

    it("the fields hidden from the one who brings it back are as they were", async () => {
      const { push, pull } = serve();
      await push(put({ owner: "alice", title: "t0", secret: "s0" }, { owner: 1, title: 1, secret: 1 }), admin);
      await push(removal(5), alice);
      expect(await push(put({ owner: "alice", title: "t7", secret: "none" }, { title: 7, secret: 7 }), alice)).toEqual(["taken"]);
      expect((await pull(admin)).changes.at(-1)!.record).toMatchObject({ owner: "alice", title: "t7", secret: "s0" });
      expect((await pull(alice)).changes.at(-1)!.record).not.toHaveProperty("secret");
    });
  });

  describe("of a record nobody can say whose it was", () => {
    it("a removal holds back its own user's record, and nobody else's made before it", async () => {
      for (const byField of [true, false]) {
        const { push, pull } = serve();
        const made = (owner: string, at: number): SyncChange => {
          const { fieldVersions, ...change } = put({ owner, title: `${owner}'s` }, { owner: at, title: at });
          return byField ? { ...change, fieldVersions } : change;
        };
        expect(await push(removal(9), bob)).toEqual(["taken"]); // a guess of his, or a record he made and removed offline
        const tombstone = { uuid: "n1", _version: v(9), _deleted: true };
        expect((await pull(alice)).changes.map(({ kind, record }) => [kind, record])).toEqual([["removed", tombstone]]);
        await push(made("bob", 2), bob);
        expect((await pull(bob)).changes.filter(({ kind }) => kind === "saved")).toEqual([]);
        expect(await push(made("alice", 3), alice)).toEqual(["taken"]);
        expect((await pull(alice)).changes.at(-1)!).toMatchObject({ kind: "saved", record: { owner: "alice", title: "alice's" } });
        expect(await push(removal(10), bob)).toEqual(["FORBIDDEN"]);
      }
    });

    it("its device is told under which version it is stored, and edits it from there", async () => {
      const { push, remote } = serve();
      const ahead = `${String(Date.now() + 60_000).padStart(15, "0")}:000000:bob`;
      await push({ ...removal(0), version: ahead }, bob);
      const [a, b] = [device(remote, alice), device(remote, alice)];
      a.notes.save(a.notes.createInstance({ uuid: "n1", owner: "alice", title: "t0" }));
      await a.notes.persist();
      await a.sync();
      expect(await a.rows()).toEqual([{ uuid: "n1", owner: "alice", title: "t0" }]);
      await a.notes.patch("n1", { title: "t1" });
      for (const each of [a, b]) await each.sync();
      expect(await b.rows()).toEqual([{ uuid: "n1", owner: "alice", title: "t1" }]);
    });
  });

  it("each change of one push is judged by what the ones before it left, those that were refused aside", async () => {
    const { push } = serve();
    await push(put({ owner: "bob", title: "bob's" }, { owner: 1, title: 1 }), bob);
    const taking = put({ owner: "alice", title: "bob's" }, { owner: 5, title: 1 });
    expect(await push([taking, put({ owner: "alice", title: "hers" }, { owner: 5, title: 6 })], alice)).toEqual(["FORBIDDEN", "FORBIDDEN"]);
    const rule: AccessPolicy = { write: (_model, { title, body }) => !(title === "published" && body === "draft") };
    const strict = serve({ policy: rule });
    await strict.push(put({ title: "t", body: "b" }, { title: 1, body: 1 }), alice);
    // Neither breaks the rule by itself, nor as it was sent.
    expect(await strict.push([put({ title: "published", body: "b" }, { title: 5, body: 1 }), put({ title: "t", body: "draft" }, { title: 1, body: 6 })], alice)).toEqual(["taken", "FORBIDDEN"]);
    // … nor with a base named, which a field-level change doesn't go by.
    const sly = { ...put({ title: "t", body: "b" }, { title: 7, body: 1 }), base: null };
    expect(await strict.push([sly, { ...put({ title: "published", body: "b" }, { title: 8, body: 1 }), base: null }, put({ title: "t", body: "draft" }, { title: 1, body: 9 })], alice)).toEqual(["taken", "taken", "FORBIDDEN"]);
    // What is sent has to pass as well, in fields that don't count too: a table the server keeps may be made from it.
    expect(await strict.push(put({ title: "published", body: "draft" }, { title: 1, body: 1 }, 10), alice)).toEqual(["FORBIDDEN"]);
  });

  it("a refusal and a hidden field go by the record as it stands", async () => {
    const { push, pull, adapter } = serve({ policy: { ...policy, write: (...args) => policy.write!(...args) && args[1].title !== "no" } });
    await push(put({ owner: "alice", title: "t0", secret: "s0" }, { owner: 1, title: 1, secret: 1 }), admin);
    await push(put({ owner: "alice", title: "t6" }, { owner: 1, title: 6 }), alice);
    await push(put({ owner: "alice", title: "t0", secret: "s5" }, { owner: 1, title: 1, secret: 5 }), admin);
    const [{ record }] = (await pull(admin)).changes.slice(-1) as [SyncChange];
    expect([record!.title, record!.secret]).toEqual([expect.any(String), "s5"]);
    const response = await adapter.handle({ method: "push", params: { changes: [put({ owner: "alice", title: "no", secret: "mine" }, { owner: 1, title: 7, secret: 7 })] } as never }, alice);
    const [refused] = (response as { result: SyncPushResult }).result.rejected!;
    const { code, current } = refused!;
    expect([code, current!.record!.title, "secret" in current!.record!]).toEqual(["FORBIDDEN", "t6", false]);
  });

  it("a change is taken without the hidden fields it sets, and without its stamps of them", async () => {
    const { push, pull, adapter } = serve();
    await push(put({ owner: "alice", title: "t0", secret: "s0" }, { owner: 1, title: 1, secret: 1 }), admin);
    const sent = [put({ owner: "alice", title: "t2", secret: "mine" }, { owner: 1, title: 2, secret: 3 }), put({ owner: "alice", title: "t2" }, { owner: 1, title: 2, secret: 4 })];
    const { result } = (await adapter.handle({ method: "push", params: { changes: sent } as never }, alice)) as { result: SyncPushResult };
    expect([result.acknowledged, result.ignored]).toEqual([["n1", "n1"], [{ model: "Note", uuid: "n1", fields: ["secret"] }]]);
    // An older value of the admin's still counts: nobody's stamp of the field is later.
    await push(put({ owner: "alice", title: "t0", secret: "s2" }, { owner: 1, title: 1, secret: 2 }), admin);
    const { changes } = await pull(admin);
    expect(changes.at(-1)!.record).toMatchObject({ title: "t2", secret: "s2" });
    expect(changes.map(({ fieldVersions }) => fieldVersions!.secret).filter((at) => at! > v(2))).toEqual([]);
  });

  it("nothing of a removed record gets into the one that is made anew in its place, by a version ahead of the change's", async () => {
    const { push, pull } = serve();
    const his = put({ owner: "bob", title: "his" }, { owner: 1, title: 20 }, 1);
    expect(await push(his, bob)).toEqual(["VALIDATION_FAILED"]);
    expect(await push({ ...his, version: v(20) }, bob)).toEqual(["taken"]);
    expect(await push([removal(5), removal(21)], bob)).toEqual(["taken"]); // the first is beaten
    expect(await push(put({ owner: "alice", body: "hers" }, { owner: 22, body: 22, _deleted: 21 }), alice)).toEqual(["taken"]);
    expect((await pull(alice)).changes.at(-1)!.record).toMatchObject({ owner: "alice", body: "hers" });
    expect((await pull(alice)).changes.at(-1)!.record).not.toHaveProperty("title");
  });

  it("refuses versions of names every object answers to, as in the record", async () => {
    const { push, pull } = serve();
    for (const name of ["toString", "constructor", "__proto__", "a\u0000b"]) {
      const change = put({ owner: "alice", title: "t" }, { owner: 1, title: 1 });
      const fieldVersions = Object.fromEntries([...Object.entries(change.fieldVersions!), [name, v(1)]]);
      expect(await push({ ...change, fieldVersions }, alice)).toEqual(["VALIDATION_FAILED"]);
    }
    // As a client up to 3.0.0-rc.9 sends them.
    const own = { uuid: 1, _version: 1, _fieldVersions: 1, "meta.size": 1 };
    const fine = put({ owner: "alice", title: "t" }, { owner: 1, title: 1, __words_title: 1, _deleted: 0, ...own });
    expect(await push(fine, alice)).toEqual(["taken"]);
    const { record, fieldVersions } = (await pull(alice)).changes[0]!;
    expect(fieldVersions).toMatchObject(stamps({ owner: 1, title: 1, _deleted: 0 }));
    expect(Object.keys(record!).sort()).toEqual(["_fieldVersions", "_version", "owner", "title", "uuid"]);
  });

  it("a push of many changes of one record holds up nobody longer than one of many records, however often it was edited", async () => {
    const took = async (one: boolean): Promise<number> => {
      const { push, pull } = serve();
      const from = performance.now();
      for (let round = 0; round < 3; round++) {
        const changes = Array.from({ length: 1_000 }, (_, i): SyncChange => {
          const change = put({ owner: "alice", title: `t${round}.${i}` }, { owner: 1, title: 1 + round * 1_000 + i });
          return one ? change : { ...change, uuid: `n${i}`, record: { ...change.record, uuid: `n${i}` } };
        });
        expect(await push(changes, alice)).toEqual(changes.map(() => "taken"));
      }
      let last: SyncChange | undefined;
      for (let cursor: string | null = null, more = true; more; ) {
        const page = await pull(alice, cursor);
        [cursor, more, last] = [page.cursor, page.hasMore ?? false, page.changes.at(-1) ?? last];
      }
      expect(last!.record).toMatchObject({ title: "t2.999" });
      return performance.now() - from;
    };
    await took(false); // warm
    const many = await took(false);
    expect(await took(true)).toBeLessThan(400 + 10 * many);
  });

  it("nor does what the record holds count for each of them", async () => {
    const { push, pull } = serve();
    const names = Array.from({ length: 5_000 }, (_, i) => `f${i}`);
    const filled = <T,>(value: T) => Object.fromEntries(names.map((name) => [name, value]));
    await push(put({ owner: "alice", ...filled("x") }, { owner: 1, ...filled(1) }), alice);
    const from = performance.now();
    const changes = Array.from({ length: 200 }, (_, i) => put({ owner: "alice", title: `t${i}` }, { owner: 1, title: 2 + i }));
    expect(await push(changes, alice)).toEqual(changes.map(() => "taken"));
    expect(performance.now() - from).toBeLessThan(1_500);
    const record = (await pull(alice)).changes.at(-1)!.record!;
    expect([Object.keys(record).length, record.title, record.f4999]).toEqual([5_005, "t199", "x"]);
  });

  it("those who may see the record as it stands are told of a change to it", async () => {
    const { push, adapter } = serve({ policy: withEditor });
    await push(put({ owner: "alice", title: "t0" }, { owner: 1, title: 1 }), alice);
    await push(put({ owner: "bob", title: "t0" }, { owner: 5, title: 1 }), admin);
    const told: string[] = [];
    const stops = [alice, bob].map((ctx) => adapter.subscribe(() => told.push(String(ctx.identity!.id)), ctx));
    await tick();
    told.length = 0; // each is told once as it subscribes
    await push(put({ owner: "alice", title: "carol's" }, { owner: 1, title: 6 }), carol);
    await tick();
    expect(told).toEqual(["bob"]);
    adapter.notify([{ ...put({ owner: "bob" }, { owner: 7 }), model: "Unknown" }]);
    await tick();
    expect(told).toEqual(["bob"]);
    stops.forEach((stop) => stop());
  });
});

it("a push of many small changes of one record doesn't store as many copies of what is hidden from its user", async () => {
  const models = new RepositoryManager();
  models.define({ name: "Note", properties: { owner: text(), title: text(), secret: text() } });
  const target = new BackendSyncTarget(new InMemoryBackend());
  const adapter = new SyncTargetAdapter({ target, models, policy });
  const push = async (changes: SyncChange[], ctx: Context) => {
    const { result } = (await adapter.handle({ method: "push", params: { changes } }, ctx)) as unknown as { result: SyncPushResult };
    return [result.acknowledged.length, new Set(result.rejected?.map(({ code }) => code))];
  };
  await push([put({ owner: "alice", secret: "x".repeat(8 * 1024 * 1024) }, { owner: 1, secret: 1 })], admin);
  const small = Array.from({ length: 40 }, (_, i) => put({ owner: "alice", title: `t${i}` }, { title: 2 + i }));
  const [taken, codes] = await push(small, alice); // 6 kB: they came to 320 MB, in one commit
  expect(taken).toBeLessThan(10);
  expect(codes).toEqual(new Set(["TOO_MANY_CHANGES"]));
  expect(await target.history("Note", "n1")).toHaveLength(1 + Number(taken));
  expect(await push([small[39]!], alice)).toEqual([1, new Set()]);
});

it("what a push asks of the store grows with the changes its records have, not with that times the records", async () => {
  const store = new InMemoryBackend();
  const target = new BackendSyncTarget(store);
  const uuids = Array.from({ length: 100 }, (_, i) => `n${i}`);
  const each = (at: number) => uuids.map((uuid) => ({ ...put({ owner: "alice", title: `t${at}` }, { owner: 1, title: at }), uuid }));
  for (let at = 1; at <= 100; at++) await target.push(each(at), alice);
  const query = store.query.bind(store);
  let named = 0; // the records each read looks through the changes of
  store.query = (plan, ctx) => {
    named += JSON.stringify(plan.where).match(/"n\d+"/g)?.length ?? 0;
    return query(plan, ctx);
  };
  await target.standing(uuids.map((uuid) => ({ model: "Note", uuid })), alice);
  expect(named).toBeLessThan(1_000); // (2,000: all of them for each of the twenty pages their changes take)
});

it("what is pushed of a removed record the log has compacted doesn't lie in wait for whoever brings it back", async () => {
  const later = `${String(Date.now() + 60_000).padStart(15, "0")}:000000:bob`;
  const his = put({ owner: "bob", title: "EVIL" }, { title: 3 });
  const pushes: SyncChange[] = [
    { ...his, fieldVersions: { title: later } },
    { ...his, fieldVersions: { title: v(3), _deleted: later } },
    { ...removal(0), version: later },
    { ...removal(6), base: v(5) }
  ];
  for (const compareAndSet of [false, true]) for (const pushed of pushes) {
    const target = new BackendSyncTarget(new InMemoryBackend(), { compareAndSet });
    const remote = new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models: null, policy })));
    await remote.push([put({ owner: "alice", title: "t0", body: "b0" }, { owner: 1, title: 1, body: 1 })], alice);
    await remote.push([removal(5)], alice);
    expect(await target.compact()).toBe(1);
    await remote.push([pushed], bob);
    // Her other device's edit, later than her removal.
    const hers = await remote.push([put({ owner: "alice", title: "t7", body: "b0" }, { owner: 1, title: 7, body: 1 })], alice);
    expect(hers.rejected).toBeUndefined();
    const pulled = (await remote.pull(null, alice)).changes.filter(({ kind }) => kind === "saved").map(({ record }) => record);
    expect(pulled).toEqual([expect.objectContaining({ owner: "alice", title: "t7", body: "b0" })]);
  }
});

it("the changes of a record that is edited without end are put together, and everybody still has all of them", async () => {
  const partition = { of: ({ record }: SyncChange) => String(record?.owner), scope: () => "alice" };
  const target = new BackendSyncTarget(new InMemoryBackend(), { partition });
  const remote = new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models: null, policy })));
  const heard: number[] = [];
  target.subscribe((changes) => heard.push(changes.length), alice);
  const { cursor } = await remote.pull(null, alice);
  const fields = ["title", "body", "tag"];
  const values: Record<string, string> = {};
  let removals = 0;
  for (let i = 0; i < 1_500; i += 10) {
    const changes = Array.from({ length: 10 }, (_, n) => {
      const field = fields[(i + n) % 3]!;
      values[field] = `${field}${i + n}`;
      return put({ owner: "alice", [field]: values[field]! }, { ...(i + n ? {} : { owner: 1 }), [field]: 10 + i + n });
    });
    // Removed on another device, and brought back by the next edit.
    if (i % 300 === 0 && i) await remote.push([{ ...removal(9 + i), version: `${v(9 + i)}~` }], alice).then(() => removals++);
    expect((await remote.push(changes, alice)).acknowledged).toHaveLength(10);
  }
  const all = { owner: "alice", ...values };
  expect((await target.history("Note", "n1")).length).toBeLessThan(300);
  expect(heard.reduce((a, b) => a + b, 0)).toBe(1_500 + removals); // what was pushed, and nothing else
  for (const from of [null, cursor]) {
    expect((await remote.pull(from, alice)).changes.at(-1)!.record).toMatchObject(all);
    const raw = (await target.pull(from, alice)).changes; // as without a read rule: the device merges them
    expect(standingChange(raw)!.record).toMatchObject(all);
  }
});

it("a change the target refuses is answered with the record as it stands without it", async () => {
  const store = new InMemoryBackend();
  store.registerModel("Head", [{ name: "title", fields: [{ path: "title" }], unique: true }]);
  const target = new BackendSyncTarget(store, { beforeCommit: (accepted) => accepted.forEach(({ uuid, record }) => store.save("Head", { uuid, title: record!.title! }, alice)) });
  const remote = new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models: null, policy })));
  await remote.push([put({ owner: "alice", title: "t0", body: "b0" }, { owner: 1, title: 1, body: 1 })], alice);
  await remote.push([put({ owner: "alice", title: "t0", body: "b2" }, { owner: 1, title: 1, body: 2 }), { ...put({ owner: "alice", title: "taken" }, { owner: 1, title: 1 }), uuid: "n2", record: { uuid: "n2", owner: "alice", title: "taken" } }], alice);
  const { rejected } = await remote.push([put({ owner: "alice", title: "taken", body: "b0" }, { owner: 1, title: 5, body: 1 })], alice);
  expect(rejected!.map(({ code, current }) => [code, current!.version, current!.record!.title, current!.record!.body])).toEqual([["UNIQUE_CONSTRAINT", v(2), "t0", "b2"]]);
});

it("a target of one's own that has only latest() works as before", async () => {
  const inner = new InMemorySyncTarget();
  const target: SyncTarget = { pull: (c, x, o) => inner.pull(c, x, { limit: o?.limit }), push: (c, x) => inner.push(c, x), latest: (m, u, x) => inner.latest(m, u, x) };
  const remote = new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models: null, policy })));
  await remote.push([put({ owner: "alice", title: "t0" }, { owner: 1, title: 1 })], alice);
  expect((await remote.push([put({ owner: "bob", title: "t1" }, { owner: 2, title: 2 })], bob)).rejected?.map(({ code }) => code)).toEqual(["FORBIDDEN"]);
  expect((await remote.pull(null, alice)).changes).toHaveLength(1);
  expect((await remote.pull(null, bob)).changes).toEqual([]);
});
