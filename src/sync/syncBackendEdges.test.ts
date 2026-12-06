/** SyncBackend edges: tombstones, identity minting, bookkeeping isolation, and the schema handshake. */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SyncBackend, SyncSchemaError } from "./SyncBackend.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { all } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { QueryPlan } from "../core/QueryPlan.js";

const ctx = SYSTEM_CONTEXT;
const plan = (model = "Note"): QueryPlan => ({ model, where: all().serialize(), order: [], paging: { start: 0 } });
const make = (remote: InMemorySyncTarget, nodeId: string, fieldLevel = false) =>
  new SyncBackend({ local: new InMemoryBackend(), remote, nodeId, fieldLevel });

describe("SyncBackend edges", () => {
  it("mints a uuid for a record saved without one", async () => {
    const a = make(new InMemorySyncTarget(), "A");
    const record = { title: "x" } as Record<string, unknown>;
    a.save("Note", record as never, ctx);
    await a.persist(ctx);
    expect(typeof record.uuid).toBe("string");
    expect((await a.query(plan(), ctx)).map((r) => r.title)).toEqual(["x"]);
  });

  it("replicates a removal as a tombstone that hides the row on the peer and reports a removal event", async () => {
    const server = new InMemorySyncTarget();
    const a = make(server, "A");
    const b = make(server, "B");
    a.save("Note", { uuid: "n1", title: "t" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    expect(await b.query(plan(), ctx)).toHaveLength(1);

    const events: Array<{ kind: string; uuid: string }> = [];
    b.changes((e) => events.push({ kind: e.kind, uuid: e.uuid }), ctx);

    a.remove("Note", { uuid: "n1" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    await b.reconcile(ctx);

    expect(await b.query(plan(), ctx)).toEqual([]);
    expect(await b.count(plan(), ctx)).toBe(0);
    expect(await b.queryUuids(plan(), ctx)).toEqual([]);
    expect(events).toContainEqual({ kind: "removed", uuid: "n1" });
  });

  it("keeps a newer local edit over an older incoming change (local wins)", async () => {
    const server = new InMemorySyncTarget();
    const a = make(server, "A");
    const b = make(server, "B");
    a.save("Note", { uuid: "n1", title: "old" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    // B writes later than A's change, then pulls A's older change: B's value must survive.
    b.save("Note", { uuid: "n1", title: "newer" }, ctx);
    await b.persist(ctx);
    await b.reconcile(ctx);
    expect((await b.query(plan(), ctx))[0]).toMatchObject({ title: "newer" });
    await a.reconcile(ctx);
    expect((await a.query(plan(), ctx))[0]).toMatchObject({ title: "newer" });
  });

  it("does not replicate bookkeeping models", async () => {
    const server = new InMemorySyncTarget();
    const a = make(server, "A");
    const b = make(server, "B");
    a.save("_object_repository_schema_state", { uuid: "s", schemaVersion: 4 } as never, ctx);
    a.save("Note", { uuid: "n1", title: "t" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    expect(await b.query(plan(), ctx)).toHaveLength(1);
    expect(await b.query(plan("_object_repository_schema_state"), ctx)).toEqual([]);
  });

  it("refuses to sync when the server's handshake says the client is incompatible, every time", async () => {
    const server = new InMemorySyncTarget();
    (server as unknown as { handshake: unknown }).handshake = async () => ({ compatible: false, code: "SCHEMA_TOO_OLD", message: "upgrade" });
    const a = make(server, "A");
    await expect(a.reconcile(ctx)).rejects.toBeInstanceOf(SyncSchemaError);
    await expect(a.reconcile(ctx)).rejects.toBeInstanceOf(SyncSchemaError); // the refusal isn't cached away
  });

  it("remembers a passing handshake and only asks once", async () => {
    const server = new InMemorySyncTarget();
    let asked = 0;
    (server as unknown as { handshake: unknown }).handshake = async () => {
      asked++;
      return { compatible: true };
    };
    const a = make(server, "A");
    await a.reconcile(ctx);
    await a.reconcile(ctx);
    expect(asked).toBe(1);
  });
});
