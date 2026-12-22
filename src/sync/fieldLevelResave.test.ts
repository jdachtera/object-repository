/**
 * Field-level sync of saves that don't say what they changed (`dirty` undefined): a record written over
 * unread, one recreated after its removal, and one queued again after the server refused its stamp.
 */
import { afterEach, describe, it, expect, vi } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { SyncBackend } from "./SyncBackend.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { SyncTarget } from "../core/SyncTarget.js";
import type { JsonObject } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const ctx = SYSTEM_CONTEXT;

/** A replica; `open` again over the same `local` is a restart. */
function open(remote: SyncTarget, nodeId: string, local: Backend = new InMemoryBackend()) {
  const backend = new SyncBackend({ local, remote, nodeId, fieldLevel: true });
  const notes = new RepositoryManager({ backend }).define({ name: "Note", properties: { title: text(), body: text() } });
  const row = async (): Promise<JsonObject | undefined> =>
    (await backend.query({ model: "Note", where: eq("uuid", "n1").serialize(), order: [], paging: { start: 0 } }, ctx))[0];
  const write = async (data: { title?: string; body?: string }) => {
    notes.save(notes.createInstance({ uuid: "n1", ...data }));
    await notes.persist();
  };
  return { local, backend, notes, row, write };
}
type Replica = ReturnType<typeof open>;

const sync = async (...replicas: Replica[]) => {
  for (let i = 0; i < 2; i++) for (const { backend } of replicas) await backend.reconcile(ctx);
};
const data = async (replica: Replica) => {
  const row = await replica.row();
  return row && { title: row.title ?? null, body: row.body ?? null };
};

/** Two replicas with the same record. */
async function pair(local?: Backend) {
  const server = new InMemorySyncTarget();
  const a = open(server, "A", local);
  const b = open(server, "B");
  await a.write({ title: "t0", body: "b0" });
  await sync(a, b);
  return { server, a, b };
}

describe("field-level sync: a save over a record that wasn't read", () => {
  for (const restarted of [false, true]) {
    it(`replicates what it changed, and only that${restarted ? ", after a restart" : ""}`, async () => {
      const { server, a, b } = await pair();
      const versions = (await a.row())!._fieldVersions as Record<string, string>;
      // Another repository over the same backend, which never loaded n1.
      const blind = restarted
        ? open(server, "A", a.local)
        : { ...a, notes: new RepositoryManager({ backend: a.backend }).define({ name: "Note", properties: { title: text(), body: text() } }) };
      blind.notes.save(blind.notes.createInstance({ uuid: "n1", title: "new", body: "b0" }));
      await blind.notes.persist();
      const after = (await blind.row())!._fieldVersions as Record<string, string>;
      expect(after.title! > versions.title!).toBe(true);
      expect(after.body).toBe(versions.body);
      await b.notes.patch("n1", { body: "from B" });
      await sync(blind, b);
      for (const replica of [blind, b]) expect(await data(replica)).toEqual({ title: "new", body: "from B" });
    });
  }

  it("replicates a field it leaves out as removed", async () => {
    const { a, b } = await pair();
    a.backend.save("Note", { uuid: "n1", title: "t0" }, ctx);
    await a.backend.persist(ctx);
    await sync(a, b);
    for (const replica of [a, b]) expect(await data(replica)).toEqual({ title: "t0", body: null });
  });

  it("back to the stored value, after another save in the same batch, is a change of its own", async () => {
    const { a, b } = await pair();
    a.backend.save("Note", { uuid: "n1", title: "x", body: "b0" }, ctx, ["title"]);
    a.backend.save("Note", { uuid: "n1", title: "t0", body: "b0" }, ctx);
    await a.backend.persist(ctx);
    await sync(a, b);
    for (const replica of [a, b]) expect(await data(replica)).toEqual({ title: "t0", body: "b0" });
  });

  it("queued before a pull doesn't undo what the pull brought", async () => {
    const { a, b } = await pair();
    await b.notes.patch("n1", { body: "from B" });
    await b.backend.reconcile(ctx);
    a.backend.save("Note", { uuid: "n1", title: "t0", body: "b0" }, ctx); // changes nothing
    await a.backend.reconcile(ctx);
    await a.backend.persist(ctx);
    await sync(a, b);
    for (const replica of [a, b]) expect(await data(replica)).toEqual({ title: "t0", body: "from B" });
  });
});

describe("field-level sync: a record removed and created again under its uuid", () => {
  const stores: Array<[string, () => Backend]> = [
    ["InMemory", () => new InMemoryBackend()],
    ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))]
  ];
  for (const [name, store] of stores) {
    it(`replicates as the new record, whole [${name}]`, async () => {
      const { a, b } = await pair(store());
      a.notes.remove((await a.notes.get("n1"))!);
      await a.notes.persist();
      await a.write({ title: "t0" });
      expect(await data(a)).toEqual({ title: "t0", body: null });
      await sync(a, b);
      for (const replica of [a, b]) expect(await data(replica)).toEqual({ title: "t0", body: null });
    });
  }

  it("in one batch with the removal, with the same values or a dirty list", async () => {
    for (const dirty of [undefined, ["title"]]) {
      const { a, b } = await pair(new SQLiteBackend(new DatabaseSync(":memory:")));
      a.backend.remove("Note", { uuid: "n1" }, ctx);
      a.backend.save("Note", { uuid: "n1", title: "t0", body: "b0" }, ctx, dirty);
      await a.backend.persist(ctx);
      await sync(a, b);
      for (const replica of [a, b]) expect(await data(replica)).toEqual({ title: "t0", body: "b0" });
    }
  });

  it("on a replica that received the removal, or restarted since", async () => {
    for (const restarted of [false, true]) {
      const { server, a, b } = await pair();
      a.notes.remove((await a.notes.get("n1"))!);
      await a.notes.persist();
      await sync(a, b);
      expect(await b.row()).toBeUndefined();
      const again = restarted ? open(server, "B", b.local) : b;
      await again.write({ title: "again" });
      await sync(again, a);
      for (const replica of [again, a]) expect(await data(replica)).toEqual({ title: "again", body: null });
    }
  });

  it("a removal that was discarded leaves the record's versions as they were", async () => {
    const { a, b } = await pair();
    const before = (await a.row())!._fieldVersions as Record<string, string>;
    a.backend.remove("Note", { uuid: "n1" }, ctx);
    a.backend.discardPending();
    await a.notes.patch("n1", { title: "x" });
    expect(((await a.row())!._fieldVersions as Record<string, string>).body).toBe(before.body);
    await b.notes.patch("n1", { body: "y" });
    await sync(a, b);
    for (const replica of [a, b]) expect(await data(replica)).toEqual({ title: "x", body: "y" });
  });
});

describe("field-level sync: an edit refused as VERSION_AHEAD", () => {
  afterEach(() => void vi.useRealTimers());

  /** `server`, refusing stamps more than a minute ahead of real time, as `SyncTargetAdapter` does. */
  function strict(server: InMemorySyncTarget, now: () => number, onRefuse: () => void = () => {}): SyncTarget {
    return {
      pull: (cursor, c) => server.pull(cursor, c),
      push: async (changes, c) => {
        const ahead = (version: string) => Number(version.split(":")[0]) > now() + 60_000;
        const refused = changes.filter((change) => [change.version, ...Object.values(change.fieldVersions ?? {})].some(ahead));
        if (refused.length) onRefuse();
        const answer = await server.push(changes.filter((change) => !refused.includes(change)), c);
        return { ...answer, rejected: refused.map(({ model, uuid }) => ({ model, uuid, code: "VERSION_AHEAD", message: "ahead" })) };
      }
    };
  }

  const start = Date.UTC(2030, 0, 1);
  async function refusedOnce(onRefuse?: (a: () => Replica) => void) {
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    const server = new InMemorySyncTarget();
    let a!: Replica;
    const remote = strict(server, () => start, () => onRefuse?.(() => a));
    a = open(remote, "A");
    const b = open(remote, "B");
    await a.write({ title: "t0", body: "b0" });
    await sync(a, b);
    const body = ((await a.row())!._fieldVersions as Record<string, string>).body;
    vi.setSystemTime(start + 3_600_000); // A's clock runs an hour ahead for one edit
    await a.notes.patch("n1", { title: "x" });
    vi.setSystemTime(start + 1000);
    await a.backend.reconcile(ctx);
    return { remote, a, b, body };
  }

  it("goes out with the next reconcile, restamped alone, also after a restart", async () => {
    for (const restarted of [false, true]) {
      const { remote, a, b, body } = await refusedOnce();
      const again = restarted ? open(remote, "A", a.local) : a;
      const versions = (await again.row())!._fieldVersions as Record<string, string>;
      expect(versions.body).toBe(body);
      expect(Number(versions.title!.split(":")[0])).toBeLessThan(start + 60_000);
      await b.notes.patch("n1", { body: "y" });
      await sync(again, b);
      for (const replica of [again, b]) expect(await data(replica)).toEqual({ title: "x", body: "y" });
    }
  });

  it("keeps an edit saved while the push was under way", async () => {
    const { a, b } = await refusedOnce((get) => get().backend.save("Note", { uuid: "n1", title: "x", body: "later" }, ctx, ["body"]));
    await a.backend.persist(ctx);
    await sync(a, b);
    for (const replica of [a, b]) expect(await data(replica)).toEqual({ title: "x", body: "later" });
  });
});

describe("field-level sync: replicas converge", () => {
  afterEach(() => void vi.useRealTimers());

  it("after any order of patches, unread overwrites, syncs and restarts", async () => {
    const start = Date.UTC(2030, 0, 1);
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    for (let seed = 1; seed <= 200; seed++) {
      let state = seed * 7919;
      const pick = (n: number) => (state = (state * 48271) % 2147483647) % n;
      const server = new InMemorySyncTarget();
      const replicas = ["A", "B", "C"].map((id) => open(server, id));
      const trace: string[] = [];
      for (let step = 0; step < 14; step++) {
        vi.setSystemTime(start + seed * 1000 + step * 5);
        const i = pick(3);
        const op = pick(5);
        const { backend, notes, local } = replicas[i]!;
        const value = pick(2) ? `v${step}` : "same";
        const fields = ([{ title: value }, { body: value }, { title: value, body: "same" }, {}] as Array<Record<string, string>>)[pick(4)]!;
        trace.push(`${i} ${["patch", "overwrite", "sync", "sync", "restart"][op]} ${op < 2 ? JSON.stringify(fields) : ""}`);
        if (op === 0) await notes.patch("n1", fields);
        else if (op === 1) {
          backend.save("Note", { uuid: "n1", ...fields }, ctx);
          await backend.persist(ctx);
        } else if (op < 4) await backend.reconcile(ctx);
        else replicas[i] = open(server, "ABC"[i]!, local);
      }
      await sync(...replicas);
      const [a, b, c] = await Promise.all(replicas.map(data));
      expect([b, c], `seed ${seed}: ${trace.join("; ")}`).toEqual([a, a]);
    }
  });
});
