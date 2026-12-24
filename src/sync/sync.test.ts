import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SyncBackend } from "./SyncBackend.js";
import { BackendSyncTarget } from "./BackendSyncTarget.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { all } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { QueryPlan } from "../core/QueryPlan.js";

const ctx = SYSTEM_CONTEXT;
const allNotes: QueryPlan = { model: "Note", where: all().serialize(), order: [], paging: { start: 0 } };

function device(server: InMemorySyncTarget, nodeId: string): SyncBackend {
  return new SyncBackend({ local: new InMemoryBackend(), remote: server, nodeId });
}

describe("SyncBackend (backend level)", () => {
  it("reads offline-first and propagates a write to another device through the server", async () => {
    const server = new InMemorySyncTarget();
    const a = device(server, "A");
    const b = device(server, "B");

    a.save("Note", { uuid: "n1", text: "hello" }, ctx);
    await a.persist(ctx);

    // Local immediately; not yet visible elsewhere.
    expect(await a.query(allNotes, ctx)).toHaveLength(1);
    expect(await b.query(allNotes, ctx)).toHaveLength(0);

    await a.reconcile(ctx); // push
    await b.reconcile(ctx); // pull

    const onB = await b.query(allNotes, ctx);
    expect(onB.map((n) => n.uuid)).toEqual(["n1"]);
    expect(onB[0]!.text).toBe("hello");
  });

  it("resolves concurrent edits last-write-wins by HLC version", async () => {
    const server = new InMemorySyncTarget();
    const a = device(server, "A");
    const b = device(server, "B");

    // Seed n1 and sync both devices.
    a.save("Note", { uuid: "n1", text: "v0" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    await b.reconcile(ctx);

    // Both edit offline; B writes after A, so B's HLC version is greater.
    a.save("Note", { uuid: "n1", text: "from-A" }, ctx);
    await a.persist(ctx);
    b.save("Note", { uuid: "n1", text: "from-B" }, ctx);
    await b.persist(ctx);

    await a.reconcile(ctx); // A pushes from-A
    await b.reconcile(ctx); // B pulls from-A (older, ignored), pushes from-B (wins)
    await a.reconcile(ctx); // A pulls from-B (newer, applied)

    expect((await a.query(allNotes, ctx))[0]!.text).toBe("from-B");
    expect((await b.query(allNotes, ctx))[0]!.text).toBe("from-B");
  });

  it("propagates removals", async () => {
    const server = new InMemorySyncTarget();
    const a = device(server, "A");
    const b = device(server, "B");

    a.save("Note", { uuid: "n1", text: "hello" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    expect(await b.query(allNotes, ctx)).toHaveLength(1);

    a.remove("Note", { uuid: "n1" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    await b.reconcile(ctx);

    expect(await b.query(allNotes, ctx)).toHaveLength(0);
  });

  it("arbitrates remove-vs-edit by version via tombstones (edit after remove resurrects)", async () => {
    const server = new InMemorySyncTarget();
    const a = device(server, "A");
    const b = device(server, "B");

    a.save("Note", { uuid: "n1", text: "v0" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    await b.reconcile(ctx);

    // A removes (tombstone) and syncs it out.
    a.remove("Note", { uuid: "n1" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);

    // B pulls the tombstone (advancing its clock past it), then edits — so the edit's version wins.
    await b.reconcile(ctx);
    expect(await b.query(allNotes, ctx)).toHaveLength(0); // tombstone applied on B
    b.save("Note", { uuid: "n1", text: "revived" }, ctx);
    await b.persist(ctx);
    await b.reconcile(ctx); // push edit (newer than tombstone)
    await a.reconcile(ctx); // pull edit -> resurrect

    expect((await a.query(allNotes, ctx)).map((n) => n.text)).toEqual(["revived"]);
    expect((await b.query(allNotes, ctx)).map((n) => n.text)).toEqual(["revived"]);
  });
});

describe("InMemorySyncTarget", () => {
  it("takes a push without going through its log for each change", async () => {
    const server = new InMemorySyncTarget();
    let read = 0;
    const change = (n: number, version: string) => {
      const uuid = `n${n}`;
      return { model: "Note", uuid, kind: "saved" as const, version, record: { uuid, version } };
    };
    await server.push([Object.defineProperty(change(0, "1"), "uuid", { get: () => (read++, "n0"), enumerable: true })], ctx);
    read = 0;
    await server.push(Array.from({ length: 50 }, (_, i) => change(i + 1, "1")), ctx);
    expect(read).toBeLessThan(5);
    // By the highest version it has of the record, whichever came last.
    const field = (version: string) => ({ ...change(1, version), fieldVersions: { version } });
    expect((await server.push([field("3"), field("2"), change(1, "3")], ctx)).conflicts.map((each) => each.version)).toEqual(["3"]);
    expect((await server.latest("Note", "n1", ctx))?.version).toBe("3");
  });
});

describe("a sync target", () => {
  it("answers a field-level change with the removal it was made without knowing of, also where that is older", async () => {
    for (const target of [new InMemorySyncTarget(), new BackendSyncTarget(new InMemoryBackend())]) {
      const saved = (uuid: string, version: string, fieldVersions?: Record<string, string>) => ({
        model: "Note", uuid, kind: "saved" as const, version, record: { uuid, text: version }, ...(fieldVersions ? { fieldVersions } : {})
      });
      const uuids = ["whole", "before", "after", "aware"];
      await target.push(uuids.map((uuid) => ({ model: "Note", uuid, kind: "removed" as const, version: "5", record: { uuid, _version: "5", _deleted: true } })), ctx);
      const answer = await target.push([
        saved("whole", "7"), // takes the place of all there was
        saved("before", "3", { text: "3" }),
        saved("after", "7", { text: "7", _deleted: "2" }),
        saved("aware", "7", { text: "7", _deleted: "5" })
      ], ctx);
      expect(answer.acknowledged).toEqual(uuids);
      expect(answer.conflicts.map(({ uuid, kind, version }) => [uuid, kind, version])).toEqual([["before", "removed", "5"], ["after", "removed", "5"]]);
    }
  });
});

describe("SyncBackend (durable outbox)", () => {
  it("recovers and pushes pending changes from the local store after a restart", async () => {
    const server = new InMemorySyncTarget();
    const local = new InMemoryBackend(); // stands in for a durable store across "restarts"

    // First instance writes offline but never reconciles (simulating a crash before sync).
    const before = new SyncBackend({ local, remote: server, nodeId: "A" });
    before.save("Note", { uuid: "n1", text: "unsynced" }, ctx);
    await before.persist(ctx);

    // A fresh SyncBackend over the same local store reconciles — the outbox survived.
    const after = new SyncBackend({ local, remote: server, nodeId: "A" });
    await after.reconcile(ctx);

    const b = device(server, "B");
    await b.reconcile(ctx);
    expect((await b.query(allNotes, ctx)).map((n) => n.uuid)).toEqual(["n1"]);
  });
});

describe("SyncBackend (through the Repository stack)", () => {
  it("runs an offline-first repository that syncs to another replica", async () => {
    const server = new InMemorySyncTarget();
    const backendA = device(server, "A");
    const backendB = device(server, "B");

    const ormA = new RepositoryManager({ backend: backendA });
    const notesA = ormA.define({ name: "Note", properties: { text: text() } });

    const note = notesA.createInstance({ text: "offline note" });
    notesA.save(note);
    await notesA.persist();
    await backendA.reconcile(SYSTEM_CONTEXT);

    const ormB = new RepositoryManager({ backend: backendB });
    const notesB = ormB.define({ name: "Note", properties: { text: text() } });
    await backendB.reconcile(SYSTEM_CONTEXT);

    const loaded = await notesB.all().list();
    expect(loaded.map((n) => n.text)).toEqual(["offline note"]);
    expect(loaded[0]!.uuid).toBe(note.uuid); // client-minted uuid survived the round trip
  });
});
