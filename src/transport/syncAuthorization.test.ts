/**
 * `SyncTargetAdapter`'s options form: pulls are paged and scoped to what the caller may see, pushes are
 * validated and authorized against the record they replace, and store errors stay on the server.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { BackendSyncTarget, type SyncMerge } from "../sync/BackendSyncTarget.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { RemoteSyncTarget } from "../sync/RemoteSyncTarget.js";
import { SyncTargetAdapter } from "./SyncTargetAdapter.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import type { AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import { text, integer } from "../properties/factories.js";
import { all, eq } from "../expressions/index.js";
import type { Context, JsonObject } from "../core/types.js";
import type { QueryPlan } from "../core/QueryPlan.js";
import type { SyncChange, SyncPushResult, SyncTarget } from "../core/SyncTarget.js";
import type { WireResponse } from "../core/Transport.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const alice: Context = { identity: { id: "alice" } };
const bob: Context = { identity: { id: "bob" } };
const allNotes: QueryPlan = { model: "Note", where: all().serialize(), order: [], paging: { start: 0 } };

/** Each user syncs only their own notes, and nobody but the owner sees `secret`. */
const policy: AccessPolicy = {
  read: (_model, ctx) => eq("owner", String(ctx.identity?.id)),
  write: (_model, record, ctx) => record.owner === ctx.identity?.id,
  hide: (_model, ctx) => (ctx.identity?.id === "admin" ? null : ["secret"])
};

function models() {
  const orm = new RepositoryManager();
  orm.define({ name: "Note", properties: { owner: text({ required: true }), text: text(), n: integer(), secret: text() } });
  return orm;
}

function serve(target: SyncTarget = new InMemorySyncTarget(), extra: { maxChanges?: number; maxPush?: number } = {}) {
  const adapter = new SyncTargetAdapter({ target, models: models(), policy, ...extra });
  return { target, adapter, remote: new RemoteSyncTarget(new InProcessTransport(adapter)) };
}

/** A well-formed HLC timestamp ordered like `label` ("v1" < "v9" < "v10" by their digits). */
function hlc(label: string): string {
  const n = Number(label.replace(/\D/g, "") || 0);
  return `${String(1_700_000_000_000 + n).padStart(15, "0")}:000000:test`;
}

function change(uuid: string, record: JsonObject, version: string): SyncChange {
  return { model: "Note", uuid, kind: "saved", record: { uuid, ...record }, version: hlc(version) };
}

/** A push's refusals, by code (the rest of the push went through). */
function refusals(response: WireResponse): string[] {
  if (!response.ok) throw new Error(`push failed: ${response.error?.code}`);
  return ((response.result as { rejected?: { code: string }[] }).rejected ?? []).map((r) => r.code);
}

async function push(adapter: SyncTargetAdapter, changes: unknown[], ctx: Context): Promise<WireResponse> {
  return adapter.handle({ method: "push", params: { changes } as never }, ctx);
}

describe("SyncTargetAdapter options form: pulls", () => {
  it("pages a large pull, and a client keeps pulling until it has everything", async () => {
    const target = new BackendSyncTarget(new InMemoryBackend());
    const changes = Array.from({ length: 25 }, (_, i) => change(`n${i}`, { owner: "alice", text: `t${i}` }, `v${String(i).padStart(3, "0")}`));
    await target.push(changes, alice);
    const { adapter, remote } = serve(target, { maxChanges: 10 });
    const first = await adapter.handle({ method: "pull", params: { cursor: null } as never }, alice);
    expect(first.ok && (first.result as { changes: unknown[]; hasMore?: boolean })).toMatchObject({ hasMore: true });
    expect(first.ok && (first.result as { changes: unknown[] }).changes).toHaveLength(10);

    const device = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "A" });
    await device.reconcile(alice);
    expect(await device.query(allNotes, alice)).toHaveLength(25);
  });

  it("gives each caller only the changes it may see, without hidden fields", async () => {
    const target = new InMemorySyncTarget();
    await target.push(
      [change("a1", { owner: "alice", text: "mine", secret: "s" }, "v1"), change("b1", { owner: "bob", text: "his", secret: "t" }, "v2")],
      alice
    );
    const { remote } = serve(target);
    const pulled = await remote.pull(null, bob);
    expect(pulled.changes.map((c) => c.uuid)).toEqual(["b1"]);
    expect(pulled.changes[0]!.record).toEqual({ uuid: "b1", owner: "bob", text: "his" });
  });
});

describe("SyncTargetAdapter options form: pushes", () => {
  it("refuses a change that would take over another user's record", async () => {
    const { target, adapter } = serve();
    expect((await push(adapter, [change("a1", { owner: "alice", text: "mine" }, "v1")], alice)).ok).toBe(true);
    const takeover = await push(adapter, [change("a1", { owner: "bob", text: "now mine" }, "v9")], bob);
    expect(refusals(takeover)).toEqual(["FORBIDDEN"]);
    const removal = await push(adapter, [{ model: "Note", uuid: "a1", kind: "removed", version: hlc("v9") }], bob);
    expect(refusals(removal)).toEqual(["FORBIDDEN"]);
    expect((await target.latest!("Note", "a1", alice))!.record).toMatchObject({ owner: "alice", text: "mine" });
  });

  it("refuses a record that fails the write rule or the model", async () => {
    const { adapter } = serve();
    expect(refusals(await push(adapter, [change("x", { owner: "alice" }, "v1")], bob))).toEqual(["FORBIDDEN"]);
    expect(refusals(await push(adapter, [change("x", { owner: "bob", n: "seven" }, "v1")], bob))).toEqual(["VALIDATION_FAILED"]);
    expect(refusals(await push(adapter, [change("x", { owner: "bob", _extra: "{}" }, "v1")], bob))).toEqual(["VALIDATION_FAILED"]);
    expect(refusals(await push(adapter, [{ ...change("x", { owner: "bob" }, "v1"), model: "Secret" }], bob))).toEqual(["FORBIDDEN"]);
    expect(refusals(await push(adapter, [{ ...change("x", { owner: "bob" }, "v1"), uuid: ["x"] }], bob))).toEqual(["VALIDATION_FAILED"]);
  });

  it("takes a change without the hidden fields it sets, names them, and keeps their stored values", async () => {
    const { target, adapter } = serve();
    const admin: Context = { identity: { id: "admin" } };
    // admin's policy: write requires owner === admin, so seed directly on the target
    await target.push([change("a1", { owner: "alice", text: "t", secret: "s" }, "v1")], admin);
    const stored = async () => (await target.latest!("Note", "a1", admin))!.record;
    const answer = await push(adapter, [change("a1", { owner: "alice", text: "one", secret: "mine" }, "v2")], alice);
    expect(answer).toEqual({ ok: true, result: { acknowledged: ["a1"], conflicts: [], ignored: [{ model: "Note", uuid: "a1", fields: ["secret"] }] } });
    expect(await stored()).toMatchObject({ text: "one", secret: "s" });
    expect(await push(adapter, [change("a1", { owner: "alice", text: "two" }, "v3")], alice)).toEqual({ ok: true, result: { acknowledged: ["a1"], conflicts: [] } });
    expect(await stored()).toMatchObject({ text: "two", secret: "s" });
  });

  it("answers the same whatever value a hidden field is sent with, also one its model refuses", async () => {
    const answers = new Set<string>();
    for (const secret of ["s", "guess", null, 7, { deep: "\u0000" }]) {
      const { target, adapter } = serve();
      await target.push([change("a1", { owner: "alice", text: "t", secret: "s" }, "v1")], alice);
      answers.add(JSON.stringify(await push(adapter, [change("a1", { owner: "alice", text: "u", secret } as JsonObject, "v2")], alice)));
      expect((await target.latest!("Note", "a1", alice))!.record).toMatchObject({ text: "u", secret: "s" });
    }
    expect(answers.size).toBe(1);
  });

  it("names no hidden field of a change that didn't go through", async () => {
    const { target, adapter } = serve();
    await target.push([change("a1", { owner: "alice", text: "new" }, "v5")], alice);
    const pushed = [
      change("a1", { owner: "alice", text: "older", secret: "x" }, "v2"),
      change("a2", { owner: "bob", secret: "x" }, "v2"),
      { model: "Note", uuid: "a3", kind: "removed", version: hlc("v2"), record: { uuid: "a3", secret: "x" } }
    ];
    const { result } = (await push(adapter, pushed, alice)) as { result: SyncPushResult };
    expect([result.conflicts.map(({ uuid }) => uuid), result.rejected!.map(({ uuid }) => uuid), result.acknowledged]).toEqual([["a1"], ["a2"], ["a3"]]);
    expect(result).not.toHaveProperty("ignored");
  });

  it("refuses a new record whose model requires the hidden field it was sent with, and that one alone", async () => {
    for (const table of [false, true]) {
      const orm = new RepositoryManager({ backend: new InMemoryBackend() });
      const notes = orm.define({ name: "Note", properties: { owner: text({ required: true }), text: text(), secret: text({ required: true }) } });
      await orm.ready();
      const beforeCommit = async (accepted: readonly SyncChange[]) => {
        for (const { kind, record } of accepted) if (kind === "saved") notes.save(notes.createInstance(record as never));
        await notes.persist();
      };
      const target = new BackendSyncTarget(new InMemoryBackend(), table ? { beforeCommit } : {});
      const adapter = new SyncTargetAdapter({ target, models: orm, policy });
      await target.push([change("a1", { owner: "alice", text: "t", secret: "s" }, "v1"), change("a3", { owner: "alice", secret: "s" }, "v1")], alice);
      await target.push([{ model: "Note", uuid: "a3", kind: "removed", version: hlc("v2") }], alice);
      const sent = [
        change("a1", { owner: "alice", text: "edited", secret: "mine" }, "v3"),
        change("a2", { owner: "alice", text: "new", secret: "mine" }, "v3"),
        change("a3", { owner: "alice", text: "made anew by an edit", secret: "mine" }, "v3")
      ];
      const { result } = (await push(adapter, sent, alice)) as { result: SyncPushResult };
      expect([result.acknowledged, result.rejected!.map(({ uuid, code }) => [uuid, code])]).toEqual([["a1"], [["a2", "FORBIDDEN"], ["a3", "FORBIDDEN"]]]);
      expect(result.ignored).toEqual([{ model: "Note", uuid: "a1", fields: ["secret"] }]);
      expect((await target.latest("Note", "a1", alice))!.record).toMatchObject({ text: "edited", secret: "s" });
      expect(await target.latest("Note", "a2", alice)).toBeNull();
    }
  });

  it("passes on what another server behind it left out, of what was sent", async () => {
    const { target, remote } = serve();
    const orm = new RepositoryManager();
    orm.define({ name: "Note", properties: { owner: text(), text: text(), secret: text({ default: "from the one in front" }) } });
    const front = new SyncTargetAdapter({ target: remote, models: orm });
    const answer = async (each: SyncChange) => ((await push(front, [each], alice)) as { result: SyncPushResult }).result;
    expect(await answer(change("a1", { owner: "alice", secret: "mine" }, "v1"))).toMatchObject({ acknowledged: ["a1"], ignored: [{ uuid: "a1", fields: ["secret"] }] });
    expect(await answer(change("a1", { owner: "alice", text: "t" }, "v2"))).toEqual({ acknowledged: ["a1"], conflicts: [] });
    expect((await target.latest!("Note", "a1", alice))!.record).toEqual({ uuid: "a1", owner: "alice", text: "t", _version: hlc("v2") });
  });

  it("judges a change without them: a rule that goes by a hidden field is asked about the stored value", async () => {
    const byRole: AccessPolicy = { write: (_model, record) => record.secret !== "locked", hide: () => ["secret"] };
    const target = new InMemorySyncTarget();
    const adapter = new SyncTargetAdapter({ target, models: models(), policy: byRole });
    await target.push([change("a1", { owner: "alice", text: "t", secret: "locked" }, "v1")], alice);
    expect(refusals(await push(adapter, [change("a1", { owner: "alice", text: "u", secret: "open" }, "v2")], alice))).toEqual(["FORBIDDEN"]);
    // A new record has no such field, whatever was sent.
    expect(refusals(await push(adapter, [change("a2", { owner: "alice", secret: "admin" }, "v2")], alice))).toEqual([]);
    expect((await target.latest!("Note", "a2", alice))!.record).toEqual({ uuid: "a2", owner: "alice", _version: hlc("v2") });
  });

  it("judges a change by what a push that comes at the same time leaves", async () => {
    const { target, adapter } = serve(new BackendSyncTarget(new InMemoryBackend()));
    const admin: Context = { identity: { id: "admin" } };
    const all: AccessPolicy = { hide: policy.hide! };
    const office = new SyncTargetAdapter({ target, models: models(), policy: { ...all, read: () => null } });
    await push(office, [change("n1", { owner: "alice", text: "a", secret: "old" }, "v1")], admin);
    // Two pushes for one record, and two for a uuid nobody has yet.
    const answers = await Promise.all([
      push(adapter, [change("n1", { owner: "alice", text: "a2" }, "v5"), change("n2", { owner: "alice", text: "a" }, "v5")], alice),
      push(adapter, [change("n1", { owner: "alice", text: "a3" }, "v6"), change("n2", { owner: "bob", text: "b" }, "v6")], bob)
    ]);
    expect(answers.map(refusals)).toEqual([[], ["FORBIDDEN", "FORBIDDEN"]]);
    expect((await target.latest!("Note", "n2", alice))!.record).toMatchObject({ owner: "alice", text: "a" });
    const [first] = await Promise.all([
      push(office, [change("n1", { owner: "alice", text: "a2", secret: "new" }, "v7")], admin),
      push(office, [change("n1", { owner: "alice", text: "a4" }, "v8")], alice)
    ]);
    expect(refusals(first!)).toEqual([]);
    expect((await target.latest!("Note", "n1", alice))!.record).toMatchObject({ text: "a4", secret: "new" });
  });

  describe("judges a change by what its record is when it is stored", () => {
    const admin: Context = { identity: { id: "admin" } };
    /** Alice's own, unless the office has closed them (`n` 1), which she can't undo; `secret` is the office's. */
    const own: AccessPolicy = {
      read: (_model, { identity }) => (identity?.id === "admin" ? null : eq("owner", String(identity?.id))),
      write: (_model, record, { identity }) => identity?.id === "admin" || (record.owner === identity?.id && record.n !== 1),
      hide: policy.hide!
    };
    const over = (target: SyncTarget): SyncTargetAdapter => new SyncTargetAdapter({ target, models: models(), policy: own });
    const byField = (each: SyncChange, ...fields: string[]): SyncChange => ({
      ...each, fieldVersions: Object.fromEntries(fields.map((field) => [field, each.version]))
    });
    const based = (each: SyncChange): SyncChange => ({ ...each, base: hlc("v1") });
    const [asIs, officeSets, aliceSets] = [
      (each: SyncChange) => each,
      (each: SyncChange) => byField(each, "n", "secret", "owner"),
      (each: SyncChange) => byField(each, "text", "n")
    ];
    /** The store as one process reaches it: before its `at`-th read or write from now, `work` of another goes in between. */
    const interrupted = (store: InMemoryBackend) => {
      const how = { at: 0, work: async (): Promise<void> => undefined };
      const seen = new Proxy(store, {
        get(backing, name) {
          const own = Reflect.get(backing, name) as unknown;
          if (typeof own !== "function") return own;
          const call = own.bind(backing) as (...args: unknown[]) => unknown;
          if (!["query", "queryUuids", "window", "persist", "patch", "patchMany", "removeMany"].includes(String(name))) return call;
          return async (...args: unknown[]) => {
            if (how.at > 0 && --how.at === 0) await how.work();
            return call(...args);
          };
        }
      });
      return { how, seen };
    };

    const targets: Array<[string, () => SyncTarget]> = [
      ["InMemorySyncTarget", () => new InMemorySyncTarget()],
      ["BackendSyncTarget", () => new BackendSyncTarget(new InMemoryBackend())],
      ["a compare-and-set BackendSyncTarget", () => new BackendSyncTarget(new InMemoryBackend(), { compareAndSet: true })]
    ];
    it.each(targets)("whichever way what it is came there, on %s", async (_name, make) => {
      const target = make();
      const [adapter, office] = [over(target), over(target)];
      const start = { owner: "alice", text: "a", n: 0, secret: "old" };
      await push(office, ["n1", "n2", "n3", "n4"].map((uuid) => change(uuid, start, "v1")), admin);
      const [, , answer] = await Promise.all([
        push(office, [change("n1", { ...start, secret: "new" }, "v5"), change("n2", { ...start, n: 1 }, "v5")], admin),
        target.push([change("n3", { ...start, owner: "bob" }, "v5"), change("n4", { ...start, n: 1 }, "v5")], admin),
        push(adapter, [
          ...["n1", "n2", "n3"].map((uuid) => change(uuid, { owner: "alice", text: "mine", n: 0 }, "v6")),
          byField(change("n4", { owner: "alice", text: "mine", n: 0 }, "v6"), "text", "n")
        ], alice)
      ]);
      expect(refusals(answer)).toEqual(["FORBIDDEN", "FORBIDDEN", "FORBIDDEN"]);
      expect((await target.latest!("Note", "n1", admin))!.record).toMatchObject({ text: "mine", secret: "new" });
    });

    it.each([
      ["whole records", asIs, asIs],
      ["changes field by field", officeSets, aliceSets],
      ["one of each", asIs, aliceSets],
      ["the other way round", officeSets, asIs],
      ["one that names its base", asIs, based],
      ["both", based, based],
      ["what the server's own code pushes", asIs, asIs, true]
    ])("between processes too: %s", async (_name, theirs, hers, ownCode = false) => {
      let met = 0;
      for (const often of [false, true]) for (let at = 1; ; at++) {
        const store = new InMemoryBackend();
        const { how, seen } = interrupted(store);
        const merge: SyncMerge = ({ theirs: stored, ours }) => ({ ...stored.record, ...ours.record });
        const options = { compareAndSet: true, merge };
        const other = new BackendSyncTarget(store, options);
        const [here, there] = [over(new BackendSyncTarget(seen, options)), over(other)];
        const start = { owner: "alice", text: "a", n: 0, secret: "old" };
        // (With one changed field by field that is older, and that the log has twice.)
        const older = byField(change("n1", { ...start, text: "older" }, "v0"), "text");
        await push(there, [change("n1", start, "v1"), change("n2", start, "v1"), ...(often ? [older, older] : [])], admin);
        await push(here, [change("warm", start, "v1")], admin);
        let answer: string[] | null = null;
        how.at = at;
        how.work = async () => {
          const changes = [
            theirs(change("n1", { ...start, n: 1 }, "v5")),
            theirs(change("n2", { ...start, secret: "new" }, "v5")),
            change("n3", { owner: "bob", n: 0 }, "v5")
          ];
          if (!ownCode) answer = refusals(await push(there, changes, admin));
          else answer = ((await other.push(changes, admin, { judge: (each) => each })).rejected ?? []).map(({ code }) => code);
        };
        const own = { owner: "alice", text: "mine", n: 0 };
        const pushed = [hers(change("n1", own, "v6")), hers(change("n2", own, "v6")), change("n3", { owner: "alice", n: 0 }, "v6")];
        const refused = refusals(await push(here, pushed, alice));
        if (!answer) break; // it was done by then
        // Judged by what the office made of the records, or stored before that: which then has the later word … or none.
        const { changes } = await new RemoteSyncTarget(new InProcessTransport(there)).pull(null, admin);
        const last = (uuid: string) => changes.filter((each) => each.uuid === uuid).at(-1)!.record;
        if (refused.length) {
          met++;
          expect([refused, answer], `${at}`).toEqual([["FORBIDDEN", "FORBIDDEN"], []]);
          expect([last("n1"), last("n2"), last("n3")]).toMatchObject([{ n: 1 }, { text: "mine", secret: "new" }, { owner: "bob" }]);
        } else expect(last("n3"), `${at}`).toMatchObject({ owner: "alice" });
      }
      expect(met).toBeGreaterThan(6);
    });

    it("also what the target's merge makes of it with what it missed", async () => {
      const rule: AccessPolicy = { write: (_model, { text, n }) => !(text === "published" && n === 0) };
      const target = new BackendSyncTarget(new InMemoryBackend(), {
        compareAndSet: true,
        merge: ({ base, ours, theirs }) => {
          const changed = Object.entries(ours.record!).filter(([name, value]) => value !== base![name]);
          return { ...theirs.record, ...Object.fromEntries(changed) };
        },
        stamp: ({ record }) => ({ ...record, secret: "stamped" })
      });
      const adapter = new SyncTargetAdapter({ target, models: models(), policy: rule });
      await push(adapter, [{ ...change("n1", { owner: "alice", text: "draft", n: 7 }, "v1"), base: null }], alice);
      await push(adapter, [{ ...change("n1", { owner: "alice", text: "published", n: 7 }, "v2"), base: hlc("v1") }], alice);
      const missed = await push(adapter, [{ ...change("n1", { owner: "alice", text: "draft", n: 0 }, "v3"), base: hlc("v1") }], bob);
      expect(refusals(missed)).toEqual(["FORBIDDEN"]);
      expect((await target.latest("Note", "n1", admin))!.record).toMatchObject({ text: "published", n: 7, secret: "stamped" });
      const fits = await push(adapter, [{ ...change("n1", { owner: "bob", text: "draft", n: 7 }, "v3"), base: hlc("v1") }], bob);
      expect(refusals(fits)).toEqual([]);
      expect((await target.latest("Note", "n1", admin))!.record).toMatchObject({ owner: "bob", text: "published", n: 7 });
    });

    it("and that starts from no version of it its user couldn't see", async () => {
      const bases: unknown[] = [];
      const merge: SyncMerge = ({ base, ours, theirs }) => {
        bases.push(base?.text);
        return ours.record!.text === base!.text ? { ...theirs.record } : null; // (so the answer says whether it is that)
      };
      const target = new BackendSyncTarget(new InMemoryBackend(), { compareAndSet: true, merge });
      const { adapter } = serve(target);
      const of = (owner: string, version: string, base: string | null, text: string) => ({ ...change("n1", { owner, text }, version), base: base && hlc(base) });
      await push(adapter, [of("alice", "v1", null, "pin 1234")], alice);
      await push(adapter, [{ ...of("alice", "v2", "v1", ""), kind: "removed" }], alice);
      await push(adapter, [of("bob", "v3", "v2", "bob's"), of("bob", "v4", "v3", "bob's own")], bob);
      const answers = [];
      for (const guess of ["pin 0000", "pin 1234"]) answers.push(await push(adapter, [of("bob", "v5", "v1", guess)], bob));
      expect(answers[1]).toEqual(answers[0]);
      expect(refusals(answers[0]!)).toEqual(["STALE_BASE"]);
      expect(bases).toEqual([]);
      expect(refusals(await push(adapter, [of("bob", "v6", "v3", "bob's")], bob))).toEqual([]); // his own he can
      expect(bases).toEqual(["bob's"]);
    });

    it("and stores nothing of a push while judging which a rule fails", async () => {
      const failing: AccessPolicy = {
        write: (_model, { text }) => {
          if (text === "fails") throw new Error("no connection");
          return true;
        }
      };
      for (const [, make] of targets) {
        const target = make();
        const adapter = new SyncTargetAdapter({ target, models: models(), policy: failing });
        await push(adapter, [change("n1", { owner: "alice", text: "a" }, "v1")], alice);
        const changes = [change("n1", { owner: "alice", text: "b" }, "v2"), change("n2", { owner: "alice", text: "fails" }, "v2")];
        expect(await push(adapter, changes, alice)).toMatchObject({ ok: false, error: { code: "SYNC_ERROR" } });
        expect([(await target.latest!("Note", "n1", alice))!.record!.text, await target.latest!("Note", "n2", alice)]).toEqual(["a", null]);
        await push(adapter, [change("n1", { owner: "alice", text: "c" }, "v3")], alice);
        expect((await target.pull(null, alice)).changes.map(({ record }) => record!.text)).toContain("c");
      }
    });

    it("by itself, where the target doesn't ask: one of the application's, or a built-in one with a push of its own", async () => {
      class Audited extends BackendSyncTarget {
        override push(changes: SyncChange[], ctx: Context) {
          return super.push(changes, ctx);
        }
      }
      const inner = new InMemorySyncTarget();
      const wrapped: SyncTarget = {
        pull: (c, x, o) => inner.pull(c, x, o),
        push: (c, x) => inner.push(c, x),
        latest: (m, u, x) => inner.latest(m, u, x)
      };
      for (const target of [new Audited(new InMemoryBackend()), wrapped]) {
        const adapter = over(target);
        const start = { owner: "alice", text: "a", n: 0, secret: "old" };
        await push(adapter, [change("n1", start, "v1"), change("n2", { owner: "bob" }, "v1")], admin);
        const [, answer] = await Promise.all([
          push(adapter, [change("n1", { ...start, secret: "new" }, "v5")], admin),
          push(adapter, [change("n1", { owner: "alice", text: "mine", n: 0 }, "v6"), change("n2", { owner: "alice", n: 0 }, "v6")], alice)
        ]);
        expect(refusals(answer)).toEqual(["FORBIDDEN"]);
        expect((await target.latest!("Note", "n1", admin))!.record).toMatchObject({ text: "mine", secret: "new" });
        expect((await target.latest!("Note", "n2", admin))!.record).toMatchObject({ owner: "bob" });
      }
    });
  });

  it("returns conflicts scoped like a pull", async () => {
    const { target, adapter } = serve();
    await target.push([change("a1", { owner: "alice", text: "new", secret: "s" }, "v5")], alice);
    const stale = await push(adapter, [change("a1", { owner: "alice", text: "old" }, "v1")], alice);
    expect(stale.ok && (stale.result as { conflicts: SyncChange[] }).conflicts[0]!.record).toEqual({ uuid: "a1", owner: "alice", text: "new" });
  });

  it("stores a removal's record as its tombstone only", async () => {
    const { target, adapter } = serve();
    await push(adapter, [change("a1", { owner: "alice", text: "t" }, "v1")], alice);
    await push(adapter, [{ model: "Note", uuid: "a1", kind: "removed", version: hlc("v2"), record: { owner: "alice", text: "smuggled" } }], alice);
    expect((await target.latest!("Note", "a1", alice))!.record).toEqual({ uuid: "a1", _version: hlc("v2"), _deleted: true });
  });

  it("answers a push of many changes of one record with that record once", async () => {
    const text = "x".repeat(50_000);
    const byField = (each: SyncChange): SyncChange => ({ ...each, fieldVersions: { text: each.version } });
    for (const make of [() => new InMemorySyncTarget(), () => new BackendSyncTarget(new InMemoryBackend())]) {
      const { adapter } = serve(make());
      await push(adapter, [change("a1", { owner: "alice", text }, "v500"), change("b1", { owner: "bob", text }, "v500")], alice);
      await push(adapter, [change("b1", { owner: "bob", text }, "v500")], bob);
      const many = (uuid: string, record: JsonObject, from = 0) =>
        Array.from({ length: 100 }, (_, i) => change(uuid, record, `v${from + i}`));
      for (const [changes, code] of [
        [many("a1", { owner: "alice", text: "older" }), undefined], // each beaten by what is there
        [many("a1", { owner: "bob", text: "no longer hers" }, 600), "FORBIDDEN"],
        [many("a1", { owner: "bob" }, 600).map(byField), "FORBIDDEN"],
        [many("a1", { owner: "alice", n: "seven" }, 600), "VALIDATION_FAILED"]
      ] as Array<[SyncChange[], string | undefined]>) {
        const answer = await push(adapter, changes, alice);
        expect(new Set(refusals(answer))).toEqual(new Set(code ? [code] : []));
        expect(refusals(answer)).toHaveLength(code ? 100 : 0);
        expect(JSON.stringify(answer).length).toBeLessThan(100_000);
        const { conflicts, rejected } = (answer as { result: SyncPushResult }).result;
        expect((rejected?.at(-1)?.current ?? conflicts.at(-1))!.record).toMatchObject({ owner: "alice", text });
      }
      const others = (await push(adapter, many("b1", { owner: "alice" }, 600), alice)) as { result: SyncPushResult };
      expect(others.result.rejected!.at(-1)).toMatchObject({ code: "FORBIDDEN", current: null });
      const without = (await push(adapter, many("a1", { owner: "alice", text, secret: "hers to set?" }, 600), alice)) as { result: SyncPushResult };
      expect(without.result.ignored).toEqual([{ model: "Note", uuid: "a1", fields: ["secret"] }]);
    }
  });

  it("caps a push", async () => {
    const { adapter } = serve(undefined, { maxPush: 2 });
    const changes = [1, 2, 3].map((i) => change(`n${i}`, { owner: "alice" }, `v${i}`));
    expect(await push(adapter, changes, alice)).toMatchObject({ ok: false, error: { code: "TOO_MANY_CHANGES" } });
  });
});

describe("SyncTargetAdapter options form: setup and errors", () => {
  it("asks for models, and for a target with latest() under a policy", () => {
    expect(() => new SyncTargetAdapter({ target: new InMemorySyncTarget() } as never)).toThrow(/models/);
    const bare: SyncTarget = { pull: async () => ({ changes: [], cursor: "0" }), push: async () => ({ acknowledged: [], conflicts: [] }) };
    expect(() => new SyncTargetAdapter({ target: bare, models: null, policy })).toThrow(/latest/);
    expect(() => new SyncTargetAdapter({ target: bare, models: null })).not.toThrow();
  });

  it("keeps a store error's detail on the server", async () => {
    const failing: SyncTarget = {
      pull: async () => {
        throw new Error('relation "secret_table" does not exist');
      },
      push: async () => ({ acknowledged: [], conflicts: [] })
    };
    const adapter = new SyncTargetAdapter({ target: failing, models: null });
    const response = await adapter.handle({ method: "pull", params: { cursor: null } as never }, alice);
    expect(response).toMatchObject({ ok: false, error: { code: "SYNC_ERROR", message: "An internal error occurred." } });
  });
});

describe("two users syncing through a scoped server", () => {
  it("each converges on their own records only", async () => {
    const { remote } = serve(new BackendSyncTarget(new InMemoryBackend()));
    const a = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "A" });
    const b = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "B" });
    a.save("Note", { uuid: "a1", owner: "alice", text: "hers" }, alice);
    await a.persist(alice);
    b.save("Note", { uuid: "b1", owner: "bob", text: "his" }, bob);
    await b.persist(bob);
    await a.reconcile(alice);
    await b.reconcile(bob);
    await a.reconcile(alice);
    expect((await a.query(allNotes, alice)).map((r) => r.uuid)).toEqual(["a1"]);
    expect((await b.query(allNotes, bob)).map((r) => r.uuid)).toEqual(["b1"]);
  });
});

describe("SyncTargetAdapter options form: what a push can't smuggle in", () => {
  it("a fractional limit is still held to maxChanges", async () => {
    const target = new InMemorySyncTarget();
    await target.push(Array.from({ length: 30 }, (_, i) => change(`n${i}`, { owner: "alice" }, `v${String(i).padStart(3, "0")}`)), alice);
    const { adapter } = serve(target, { maxChanges: 10 });
    const pulled = await adapter.handle({ method: "pull", params: { cursor: null, limit: 0.5 } as never }, alice);
    expect(pulled.ok && (pulled.result as { changes: unknown[] }).changes).toHaveLength(1);
  });

  it("the stored record carries the change's uuid and version, whatever the record said", async () => {
    const { target, adapter } = serve();
    const pushed = { model: "Note", uuid: "a1", kind: "saved", version: hlc("0001"), record: { owner: "alice", _version: "￿", _fieldVersions: { secret: "￿" } } };
    expect((await push(adapter, [pushed], alice)).ok).toBe(true);
    expect((await target.latest!("Note", "a1", alice))!.record).toEqual({ uuid: "a1", owner: "alice", _version: hlc("0001") });
  });

  it("a hidden field with a default or required on the server doesn't block a push from a context it's hidden from", async () => {
    const orm = new RepositoryManager();
    orm.define({ name: "Note", properties: { owner: text({ required: true }), secret: text({ required: true, default: "x" }) } });
    const target = new InMemorySyncTarget();
    const adapter = new SyncTargetAdapter({ target, models: orm, policy });
    expect((await push(adapter, [change("a1", { owner: "alice" }, "v1")], alice)).ok).toBe(true);
  });

  it("pulls strip hidden fields' stamps from a field-level record", async () => {
    const target = new InMemorySyncTarget();
    await target.push([{ ...change("a1", { owner: "alice", text: "t", secret: "s", _fieldVersions: { text: "v1", secret: "v1" } }, "v1"), fieldVersions: { text: "v1", secret: "v1" } }], alice);
    const { remote } = serve(target);
    const [pulled] = (await remote.pull(null, alice)).changes;
    expect(pulled!.record).toEqual({ uuid: "a1", owner: "alice", text: "t", _fieldVersions: { text: "v1" } });
    expect(pulled!.fieldVersions).toEqual({ text: "v1" });
  });

  it.each<[string, () => SyncTarget]>([
    ["InMemorySyncTarget", () => new InMemorySyncTarget()],
    ["BackendSyncTarget with a stamp hook", () => new BackendSyncTarget(new InMemoryBackend(), { stamp: ({ record }) => ({ ...record, n: 7 }) })]
  ])("the values of hidden fields don't come back as the record a change was made from, on %s", async (_name, make) => {
    const { target, adapter } = serve(make());
    await target.push([change("a1", { owner: "alice", text: "t", secret: "s3cret" }, "v1")], alice);
    const based = { base: hlc("v1"), baseRecord: { uuid: "a1", owner: "alice", text: "t" }, seq: 1, note: "for all to read" };
    const pushed = await push(adapter, [{ ...change("a1", { owner: "alice", text: "new" }, "v2"), ...based }], alice);
    expect((await target.latest!("Note", "a1", alice))!.record).toMatchObject({ text: "new", secret: "s3cret" });
    const pulled = await adapter.handle({ method: "pull", params: { cursor: null } }, alice);
    expect(JSON.stringify(pulled)).toContain('"text":"new"');
    for (const word of ["s3cret", "baseRecord", "for all to read"]) expect(JSON.stringify([pushed, pulled])).not.toContain(word);
  });

  describe("a record others may write stays writable for them", () => {
    const shared: AccessPolicy = { read: () => null, write: (_model, record) => record.owner === "team" };
    const targets: Array<[string, () => SyncTarget]> = [
      ["BackendSyncTarget", () => new BackendSyncTarget(new InMemoryBackend())],
      [
        "a compare-and-set BackendSyncTarget over SQLite",
        () => new BackendSyncTarget(new SQLiteBackend(new DatabaseSync(":memory:")), { compareAndSet: true })
      ]
    ];

    it.each(targets)("after versions a database sorts otherwise than a client does, on %s", async (_name, make) => {
      const adapter = new SyncTargetAdapter({ target: make(), models: models(), policy: shared });
      const of = (version: string): SyncChange => ({ ...change("t1", { owner: "team" }, "v1"), version });
      const time = hlc("v5").slice(0, 23);
      const began = Date.now();
      // By UTF-16 the second is the higher, by code points the first: it was taken as new each time it came. So was the one
      // that SQLite cuts at its NUL.
      for (const node of ["\u{1F600}", "\uFF01", "\uFF01", "\uFF01", "\uD800", "n\0a", "n\0a", "n\0a"]) await push(adapter, [of(time + node)], bob);
      const next = await push(adapter, [change("t1", { owner: "team", text: "alice's" }, "v6"), change("a1", { owner: "team" }, "v6")], alice);
      expect(next).toMatchObject({ ok: true, result: { acknowledged: ["t1", "a1"] } });
      expect(Date.now() - began).toBeLessThan(5_000); // (it was tried for ten seconds, and everybody else's pushes waited)
    });

    it.each(targets)("after versions that aren't any clock's, where the server takes those, on %s", async (_name, make) => {
      const adapter = new SyncTargetAdapter({ target: make(), models: models(), policy: shared, maxClockSkewMs: null });
      const of = (version: string): SyncChange => ({ ...change("t1", { owner: "team" }, "v1"), version });
      const began = Date.now();
      for (const version of ["", "#1", "#2", "#3", "v4"]) {
        expect(await push(adapter, [of(version)], bob)).toMatchObject({ ok: true, result: { acknowledged: ["t1"] } });
      }
      expect(Date.now() - began).toBeLessThan(5_000);
    });

    // A device sends the versions of all fields of a record, not of those alone that it has set.
    it.each(targets)("field by field, though the version of a field is of a device whose versions aren't taken any more, on %s", async (_name, make) => {
      const target = make();
      const remote = new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models: models(), policy: shared })));
      const device = (nodeId: string, to: SyncTarget, local = new InMemoryBackend()) => {
        const rejected: string[] = [];
        const backend = new SyncBackend({ local, remote: to, nodeId, fieldLevel: true, onRejected: ({ code }) => void rejected.push(code) });
        const notes = new RepositoryManager({ backend }).define({ name: "Note", properties: { owner: text(), text: text(), n: integer() } });
        return { local, backend, notes, rejected };
      };
      const old = device("\uFF21nn", target); // (as a server of 3.0.0-rc.9 took it)
      await old.notes.create({ uuid: "t1", owner: "team", text: "ann's", n: 1 });
      await old.backend.reconcile(alice);
      const other = device("bob", remote);
      await other.backend.reconcile(bob);
      await other.notes.patch("t1", { text: "bob's" });
      await other.backend.reconcile(bob);
      expect(other.rejected).toEqual([]);
      // Nor has the device itself to do more than take another nodeId.
      const renamed = device("ann", remote, old.local);
      await renamed.notes.patch("t1", { n: 2 });
      await renamed.backend.reconcile(alice);
      expect(renamed.rejected).toEqual([]);
      const third = device("third", remote);
      await third.backend.reconcile(alice);
      expect(await third.backend.query(allNotes, alice)).toMatchObject([{ owner: "team", text: "bob's", n: 2 }]);
    });

    it("since names too long for a database's keys are refused", async () => {
      const { adapter } = serve();
      const long = { ...change("a1", { owner: "alice" }, "v1"), version: hlc("v1") + "x".repeat(600) };
      const longField = { ...long, version: hlc("v1"), fieldVersions: { owner: hlc("v1") + "\u00e9".repeat(300) } };
      expect(refusals(await push(adapter, [long, longField], alice))).toEqual(["VERSION_AHEAD", "VERSION_AHEAD"]);
      expect(refusals(await push(adapter, [change("\u20ac".repeat(601), { owner: "alice" }, "v1")], alice))).toEqual(["VALIDATION_FAILED"]);
      expect(refusals(await push(adapter, [change("https://example.com/" + "a".repeat(1_700), { owner: "alice" }, "v1")], alice))).toEqual([]);
      const open = new SyncTargetAdapter({ target: new InMemorySyncTarget(), models: null });
      expect(refusals(await push(open, [{ ...change("a1", {}, "v1"), model: "M".repeat(256) }], alice))).toEqual(["FORBIDDEN"]);
    });
  });

  it("a client with more queued changes than one push may carry still syncs them all", async () => {
    const { remote } = serve(new InMemorySyncTarget(), { maxPush: 1000 });
    const device = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "A" });
    for (let i = 0; i < 1200; i++) device.save("Note", { uuid: `n${i}`, owner: "alice" }, alice);
    await device.persist(alice);
    await device.reconcile(alice);
    const other = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "B" });
    await other.reconcile(alice);
    expect(await other.query(allNotes, alice)).toHaveLength(1200);
  });
});

describe("SyncTargetAdapter options form: refusals are per change", () => {
  it("a refused change doesn't hold up the rest of the push", async () => {
    const { target, adapter } = serve();
    const response = await push(adapter, [change("a1", { owner: "alice", text: "ok" }, "v1"), change("b1", { owner: "bob" }, "v1")], alice);
    expect(refusals(response)).toEqual(["FORBIDDEN"]);
    expect((await target.latest!("Note", "a1", alice))!.record).toMatchObject({ text: "ok" });
    expect(await target.latest!("Note", "b1", alice)).toBeNull();
  });

  it("refuses a version the server can't place in time, or one far ahead of its clock", async () => {
    const { adapter } = serve();
    const ahead = `${String(Date.now() + 3_600_000).padStart(15, "0")}:000000:x`;
    const bogus = { ...change("a1", { owner: "alice" }, "v1"), version: "\uffff" };
    const response = await push(adapter, [{ ...change("a2", { owner: "alice" }, "v1"), version: ahead }, bogus], alice);
    expect(refusals(response)).toEqual(["VERSION_AHEAD", "VERSION_AHEAD"]);
    const fieldStamp = { ...change("a3", { owner: "alice" }, "v1"), fieldVersions: { owner: ahead } };
    expect(refusals(await push(adapter, [fieldStamp], alice))).toEqual(["VERSION_AHEAD"]);
  });

  it("a client drops a refused change, takes the server's version, and hears of it", async () => {
    const target = new InMemorySyncTarget();
    const { remote } = serve(target);
    await target.push([change("a1", { owner: "alice", text: "server", secret: "s" }, "v1")], alice);
    const heard: string[] = [];
    const device = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "A", onRejected: (r) => heard.push(`${r.uuid}:${r.code}`) });
    await device.reconcile(alice);
    // edits that the server will refuse: a value its model doesn't take, and a record handed to someone else
    device.save("Note", { uuid: "a1", owner: "alice", text: "mine", n: "seven" }, alice);
    device.save("Note", { uuid: "n9", owner: "bob", text: "for bob" }, alice);
    device.save("Note", { uuid: "n1", owner: "alice", text: "fine" }, alice);
    await device.persist(alice);
    await device.reconcile(alice);
    expect(heard.sort()).toEqual(["a1:VALIDATION_FAILED", "n9:FORBIDDEN"]);
    const rows = (await device.query(allNotes, alice)).map((r) => [r.uuid, r.text]).sort();
    expect(rows).toEqual([["a1", "server"], ["n1", "fine"]]);
    await device.reconcile(alice); // nothing left in the outbox to refuse again
    expect(heard).toHaveLength(2);
  });

  it("goes on where the application fails to take the news of it, at once or later", async () => {
    const { remote } = serve();
    const unhandled: unknown[] = [];
    const note = (error: unknown) => void unhandled.push(error);
    process.on("unhandledRejection", note);
    try {
      let heard = 0;
      const onRejected = (() => {
        if (++heard === 1) throw new Error("the log is down");
        return Promise.reject(new Error("the log is down"));
      }) as () => void;
      const device = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "A", onRejected });
      for (const uuid of ["n1", "n2"]) device.save("Note", { uuid, owner: "bob", text: "for bob" }, alice);
      await device.persist(alice);
      await device.reconcile(alice);
      await new Promise((resolve) => setTimeout(resolve));
      expect([heard, unhandled]).toEqual([2, []]);
    } finally {
      process.off("unhandledRejection", note);
    }
  });
});

describe("sync review regressions", () => {
  it("a node id with colons syncs", async () => {
    const { remote, target } = serve();
    const device = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "user:42" });
    device.save("Note", { uuid: "n1", owner: "alice", text: "t" }, alice);
    await device.persist(alice);
    await device.reconcile(alice);
    expect((await target.latest!("Note", "n1", alice))!.record).toMatchObject({ text: "t" });
    expect(await device.query(allNotes, alice)).toHaveLength(1);
  });

  it("an edit stamped by a clock that ran ahead is stamped again, not dropped", async () => {
    const { remote, target } = serve();
    const device = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "A" });
    const realNow = Date.now;
    Date.now = () => realNow() + 3_600_000; // an hour fast
    try {
      device.save("Note", { uuid: "n1", owner: "alice", text: "written fast" }, alice);
      await device.persist(alice);
    } finally {
      Date.now = realNow; // corrected (NTP)
    }
    await device.reconcile(alice); // refused, re-stamped from real time
    await device.reconcile(alice); // goes through
    expect((await target.latest!("Note", "n1", alice))!.record).toMatchObject({ text: "written fast" });
    expect((await device.query(allNotes, alice)).map((r) => r.text)).toEqual(["written fast"]);
  });

  it("a refused edit against a target that can't look keeps the client's copy", async () => {
    const inner = new InMemorySyncTarget();
    const blind: SyncTarget = { pull: (c, x, o) => inner.pull(c, x, o), push: (c, x) => inner.push(c, x) };
    const adapter = new SyncTargetAdapter({ target: blind, models: models() });
    const remote = new RemoteSyncTarget(new InProcessTransport(adapter));
    const device = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "A" });
    device.save("Note", { uuid: "n1", owner: "alice", text: "ok" }, alice);
    await device.persist(alice);
    await device.reconcile(alice);
    device.save("Note", { uuid: "n1", owner: "alice", n: "not a number" } as never, alice);
    await device.persist(alice);
    await device.reconcile(alice);
    expect(await device.query(allNotes, alice)).toHaveLength(1);
  });
});

// As over a PolicyBackend: until the window closes, the old field holds the value, and an older build writes that alone.
describe.each([
  ["InMemorySyncTarget", () => new InMemorySyncTarget()],
  ["BackendSyncTarget", () => new BackendSyncTarget(new InMemoryBackend())]
])("a policy while the fields it names are being renamed, on %s", (_name, make) => {
  const renamed = () => {
    const orm = new RepositoryManager();
    const [old, former] = [text({ deprecatedSince: 2, mirrors: "owner" }), text({ deprecatedSince: 2, mirrors: "secret" })];
    return orm.define({ name: "Note", properties: { owner: text(), user: old, text: text(), secret: text(), hash: former } });
  };
  const written = { owner: "alice", user: "alice", text: "t", secret: "hush", hash: "hush" };
  const setup = async (mirrors?: ReadonlyMap<string, string>) => {
    const target = make();
    const { properties, mirrors: open } = renamed();
    const adapter = new SyncTargetAdapter({ target, models: { repository: (model) => (model === "Note" ? { properties, mirrors: mirrors ?? open } : undefined) }, policy });
    await target.push([change("n1", written, "v1")], alice);
    const pulled = async (ctx: Context) => ((await adapter.handle({ method: "pull", params: {} }, ctx)) as unknown as { result: { changes: SyncChange[] } }).result.changes.map((c) => c.record);
    return { target, adapter, pulled };
  };

  it("hides both halves of a hidden field, and takes neither from a client", async () => {
    const { target, adapter, pulled } = await setup();
    expect((await pulled(alice)).map((record) => Object.keys(record!).sort())).toEqual([["owner", "text", "user", "uuid"]]);
    const answer = await push(adapter, [change("n1", { owner: "alice", user: "alice", text: "new", hash: "mine", secret: "mine" }, "v2")], alice);
    expect(answer).toEqual({ ok: true, result: { acknowledged: ["n1"], conflicts: [], ignored: [{ model: "Note", uuid: "n1", fields: ["hash", "secret"] }] } });
    expect((await target.latest!("Note", "n1", alice))!.record).toMatchObject({ text: "new", secret: "hush", hash: "hush" });
    expect(refusals(await push(adapter, [change("n1", { owner: "alice", user: "alice", text: "newer" }, "v3")], alice))).toEqual([]);
    expect((await target.latest!("Note", "n1", alice))!.record).toMatchObject({ text: "newer", secret: "hush", hash: "hush" });
  });

  it("goes by the half that holds the value, and once the window has closed by the new one", async () => {
    const { target, adapter, pulled } = await setup();
    await target.push([change("n1", { ...written, user: "bob" }, "v2")], alice); // an older build hands it on
    expect((await pulled(alice)).map((record) => record!.user)).not.toContain("bob");
    expect((await pulled(bob)).map((record) => record!.user)).toEqual(["bob"]);
    expect(refusals(await push(adapter, [change("n1", { owner: "alice", user: "alice" }, "v3")], alice))).toEqual(["FORBIDDEN"]);
    expect(refusals(await push(adapter, [change("n1", { owner: "bob", user: "bob", text: "mine" }, "v4")], bob))).toEqual([]);

    const closed = await setup(new Map());
    await closed.target.push([change("n1", { ...written, user: "bob" }, "v2")], alice);
    expect(await closed.pulled(bob)).toEqual([]);
    expect((await closed.pulled(alice)).at(-1)).not.toHaveProperty("hash");
  });

  it("asks who may write a large record without a copy of it for each small change, and leaves it as it is", async () => {
    const { target, adapter } = await setup();
    const names = Array.from({ length: 20_000 }, (_, i) => `f${i}`);
    const by = (version: string, record: JsonObject): SyncChange => {
      const change_ = change("n2", record, version);
      return { ...change_, fieldVersions: Object.fromEntries(Object.keys(record).map((name) => [name, change_.version])) };
    };
    // (The new name has what a build that doesn't write the old one put there.)
    const large = { owner: "stale", user: "alice", ...Object.fromEntries(names.map((name) => [name, 1])) };
    expect(refusals(await push(adapter, [by("v1", large)], alice))).toEqual([]);
    const from = performance.now();
    const small = Array.from({ length: 300 }, (_, i) => ({ ...by(`v${i + 2}`, { text: `t${i}` }), record: { uuid: "n2", user: "alice", text: `t${i}` } }));
    expect(refusals(await push(adapter, small, alice))).toEqual([]);
    expect(performance.now() - from).toBeLessThan(1_500); // (five seconds)
    const logged = await target.standing!([{ model: "Note", uuid: "n2" }], alice);
    expect(logged[0]!.record).toMatchObject({ owner: "stale", user: "alice", text: "t299", f19999: 1 });
  });
});

describe("the fields a store keeps for itself (`__…`)", () => {
  const stored = { owner: "alice", text: "t", secret: "hush", __words_secret: ["", "hush"], __words_text: ["", "t"] };
  const words = (record: unknown) => Object.keys((record ?? {}) as JsonObject).filter((name) => name.startsWith("__"));

  it("don't reach a client, whatever the log holds", async () => {
    const target = new InMemorySyncTarget();
    // Server code that pushes a stored row into the log as it is.
    const stamps = { text: hlc("v1"), secret: hlc("v1"), __words_secret: hlc("v1") };
    await target.push([{ ...change("a1", { ...stored, _fieldVersions: stamps }, "v1"), fieldVersions: stamps }, change("a2", stored, "v5")], alice);
    for (const policed of [policy, undefined]) {
      const adapter = new SyncTargetAdapter({ target, models: null, policy: policed });
      const remote = new RemoteSyncTarget(new InProcessTransport(adapter));
      const { changes } = await remote.pull(null, alice);
      const answer = await remote.push([change("a2", { owner: "alice" }, "v1")], alice); // beaten: answered with the stored one
      expect([...changes, ...answer.conflicts].map((c) => c.uuid)).toEqual(["a1", "a2", "a2"]);
      for (const c of [...changes, ...answer.conflicts]) {
        expect([words(c.record), words(c.fieldVersions), words(c.record?._fieldVersions)]).toEqual([[], [], []]);
        expect(c.record?.text).toBe("t");
      }
    }
  });

  it("don't reach the log, whatever a client sends", async () => {
    for (const defined of [null, models()]) {
      const target = new BackendSyncTarget(new InMemoryBackend(), { compareAndSet: true, merge: ({ base, ours }) => ({ ...base, ...ours.record }) });
      const adapter = new SyncTargetAdapter({ target, models: defined });
      const sent = { owner: "alice", text: "t", __words_text: ["wrong"] };
      const stamps = { text: hlc("v1"), __words_text: hlc("v1") };
      expect(refusals(await push(adapter, [{ ...change("a1", sent, "v1"), fieldVersions: stamps }], alice))).toEqual([]);
      const logged = (await target.latest("Note", "a1", alice))!;
      expect([words(logged.record), words(logged.fieldVersions), words(logged.record?._fieldVersions)]).toEqual([[], [], []]);
      await push(adapter, [{ ...change("a2", sent, "v1"), base: null }], alice);
      await push(adapter, [{ ...change("a2", { owner: "alice", text: "other" }, "v3"), base: hlc("v2"), baseRecord: sent }], alice); // merged from the record it sends
      expect((await target.latest("Note", "a2", alice))!.record).toMatchObject({ text: "other" });
      expect(words((await target.latest("Note", "a2", alice))!.record)).toEqual([]);
    }
  });

  it("are a replica's own: those of another store are left out", async () => {
    const target = new InMemorySyncTarget();
    await target.push([change("a1", { ...stored, __vec_gone: "x" }, "v1")], alice);
    for (const fieldLevel of [false, true]) {
      const local = new InMemoryBackend();
      const device = new SyncBackend({ local, remote: target, nodeId: "A", fieldLevel });
      const notes = new RepositoryManager({ backend: device }).define({ name: "Note", properties: { owner: text(), text: text() }, indexes: [{ name: "words", fields: ["text"], text: true, portable: true }] });
      await device.reconcile(alice);
      expect(words((await local.query(allNotes, alice))[0])).toEqual(["__words_text"]);
      expect((await notes.all().search("t", { fields: ["text"], index: "words" })).map((hit) => hit.record.uuid)).toEqual(["a1"]);
    }
  });
});
