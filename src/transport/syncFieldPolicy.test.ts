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
    const { push, pull, adapter } = serve();
    await push(put({ owner: "alice", title: "t0", secret: "s0" }, { owner: 1, title: 1, secret: 1 }), admin);
    await push(put({ owner: "alice", title: "t6" }, { owner: 1, title: 6 }), alice);
    await push(put({ owner: "alice", title: "t0", secret: "s5" }, { owner: 1, title: 1, secret: 5 }), admin);
    const [{ record }] = (await pull(admin)).changes.slice(-1) as [SyncChange];
    expect([record!.title, record!.secret]).toEqual([expect.any(String), "s5"]);
    const response = await adapter.handle({ method: "push", params: { changes: [put({ owner: "alice", title: "t7", secret: "mine" }, { owner: 1, title: 7, secret: 7 })] } as never }, alice);
    const [refused] = (response as { result: SyncPushResult }).result.rejected!;
    const { code, current } = refused!;
    expect([code, current!.record!.title, "secret" in current!.record!]).toEqual(["FORBIDDEN", "t6", false]);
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
