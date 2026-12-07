/**
 * A SyncBackend rolls back what a transaction queued through it.
 *
 * It had no `discardPending`, so `orm.transaction` had no way to drop the writes its callback queued
 * through the outer repositories: they — and their outbox entries — sat in the local store's queue
 * until the next `persist()`, which stored them and replicated them to every peer.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SyncBackend } from "./SyncBackend.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const ctx = SYSTEM_CONTEXT;

describe("SyncBackend under orm.transaction", () => {
  it("a rolled-back transaction neither lands locally nor replicates", async () => {
    const server = new InMemorySyncTarget();
    const device = new SyncBackend({ local: new InMemoryBackend(), remote: server, nodeId: "A" });
    const orm = new RepositoryManager({ backend: device });
    const notes = orm.define({ name: "Note", properties: { text: text() } });

    await expect(
      orm.transaction(async () => {
        notes.save(notes.createInstance({ uuid: "ghost", text: "rolled back" }));
        throw new Error("rollback");
      })
    ).rejects.toThrow("rollback");

    notes.save(notes.createInstance({ uuid: "real", text: "kept" }));
    await notes.persist();
    await device.reconcile(ctx);

    expect((await notes.all().list()).map((n) => n.uuid)).toEqual(["real"]);
    expect((await server.pull(null, ctx)).changes.map((c) => c.uuid)).toEqual(["real"]);
  });

  it("field-level: a discarded or failed write leaves no field versions behind", async () => {
    const server = new InMemorySyncTarget();
    const device = new SyncBackend({ local: new InMemoryBackend(), remote: server, nodeId: "A", fieldLevel: true });
    device.save("Note", { uuid: "n1", title: "t0", body: "b0" }, ctx);
    await device.persist(ctx);
    await device.reconcile(ctx);
    const seeded = (await server.pull(null, ctx)).changes[0]!.fieldVersions!;

    device.save("Note", { uuid: "n1", title: "t0", body: "discarded" }, ctx, ["body"]);
    device.discardPending();
    device.save("Note", { uuid: "n1", title: "t1", body: "b0" }, ctx, ["title"]);
    await device.persist(ctx);
    await device.reconcile(ctx);

    const pushed = (await server.pull(null, ctx)).changes.at(-1)!;
    expect(pushed.record?.body).toBe("b0");
    expect(pushed.fieldVersions!.body).toBe(seeded.body); // not the discarded edit's version
    expect(pushed.fieldVersions!.title! > seeded.title!).toBe(true);
  });

  it("field-level: a flush the local store refuses restores the field versions too", async () => {
    const server = new InMemorySyncTarget();
    const local = new InMemoryBackend();
    local.registerModel("Note", [{ name: "slug", fields: [{ path: "slug" }], unique: true }]);
    const device = new SyncBackend({ local, remote: server, nodeId: "A", fieldLevel: true });
    device.save("Note", { uuid: "n1", slug: "a", body: "b0" }, ctx);
    device.save("Note", { uuid: "n2", slug: "b", body: "b0" }, ctx);
    await device.persist(ctx);
    await device.reconcile(ctx);
    const seeded = (await server.pull(null, ctx)).changes.find((c) => c.uuid === "n1")!.fieldVersions!;

    device.save("Note", { uuid: "n1", slug: "b", body: "b0" }, ctx, ["slug"]); // collides with n2
    await expect(device.persist(ctx)).rejects.toThrow();
    device.save("Note", { uuid: "n1", slug: "a", body: "b1" }, ctx, ["body"]);
    await device.persist(ctx);
    await device.reconcile(ctx);

    const pushed = (await server.pull(null, ctx)).changes.at(-1)!;
    expect(pushed.fieldVersions!.slug).toBe(seeded.slug);
  });
});
