/**
 * A SyncBackend rolls back what a transaction queued through it.
 *
 * `orm.transaction` drops the writes its callback queued through the outer repositories with
 * `discardPending`. Without it they, and their outbox entries, would sit in the local store's queue
 * until the next `persist()`, which would store them and replicate them to every peer.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SyncBackend } from "./SyncBackend.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { eq, gte } from "../expressions/index.js";
import { inc } from "../repository/patch.js";
import { TransactionConflictError } from "../core/errors.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";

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

  for (const fieldLevel of [false, true]) {
    it(`a record saved and restored in one transaction keeps the edit (${fieldLevel ? "field by field" : "whole records"})`, async () => {
      for (const persists of [false, true]) {
        const server = new InMemorySyncTarget();
        const device = new SyncBackend({ local: new InMemoryBackend(), remote: server, nodeId: "A", fieldLevel });
        const orm = new RepositoryManager({ backend: device });
        const notes = orm.define({ name: "Note", properties: { text: text(), n: integer() }, softDelete: true, timestamps: true });
        const note = notes.createInstance({ uuid: "a", text: "first", n: 1 });
        await notes.save(note).persist();
        await orm.transaction(async () => {
          note.n = 100;
          notes.save(note);
          if (persists) await notes.persist();
          expect((await notes.restore("a"))?.n).toBe(100);
        });
        await device.reconcile(ctx);
        expect((await notes.get("a"))?.n).toBe(100);
        expect((await server.pull(null, ctx)).changes.at(-1)!.record).toMatchObject({ text: "first", n: 100 });
      }
    });
  }
});

describe("what a transaction's patches went by, over a replica", () => {
  for (const mode of ["whole records", "field by field", "based"] as const) {
    const options = { fieldLevel: mode === "field by field", based: mode === "based" };
    it(`is held to what a reconcile has brought by its commit (${mode})`, async () => {
      const server = new InMemorySyncTarget();
      const replica = (nodeId: string) => {
        const device = new SyncBackend({ local: new InMemoryBackend(), remote: server, nodeId, ...options });
        const orm = new RepositoryManager({ backend: device });
        return { device, orm, accounts: orm.define({ name: "Account", properties: { name: text(), credits: integer() } }) };
      };
      const [mine, other] = [replica("A"), replica("B")];
      await mine.accounts.create({ uuid: "a", name: "a", credits: 10 });
      const sync = async () => {
        for (const { device } of [mine, other, mine]) await device.reconcile(ctx);
      };
      await sync();
      const spend = (meanwhile: () => Promise<unknown>, retries = 0) =>
        mine.orm.transaction(async (tx) => {
          const spent = await tx.repository<typeof mine.accounts>("Account").patch("a", { credits: inc(-10) }, { where: gte("credits", 10) });
          await meanwhile();
          return spent;
        }, { retries });
      await expect(spend(async () => {
        await other.accounts.patch("a", { credits: 11 });
        await sync();
      })).rejects.toBeInstanceOf(TransactionConflictError);
      expect((await mine.accounts.get("a"))?.credits).toBe(11);
      await mine.device.reconcile(ctx);
      expect((await server.pull(null, ctx)).changes.at(-1)!.record).toMatchObject({ credits: 11 }); // nothing of it was pushed
      let runs = 0;
      expect((await spend(async () => {
        if (runs++) return;
        await other.accounts.patch("a", { credits: 12 });
        await sync();
      }, 1))?.credits).toBe(2);
      // Removed by the other device: it isn't brought back.
      await sync();
      const patching = mine.orm.transaction(async (tx) => {
        await tx.repository<typeof mine.accounts>("Account").patch("a", { name: "patched" });
        await other.accounts.removeWhere(eq("uuid", "a"));
        await sync();
      });
      await expect(patching).rejects.toBeInstanceOf(TransactionConflictError);
      await sync();
      expect([await mine.accounts.get("a"), await other.accounts.get("a")]).toEqual([null, null]);
    });
  }

  it("is looked at by the store itself too, which another tab may have written to since", async () => {
    const local = new InMemoryBackend();
    const device = new SyncBackend({ local, remote: new InMemorySyncTarget() });
    const orm = new RepositoryManager({ backend: device });
    const accounts = orm.define({ name: "Account", properties: { credits: integer() } });
    await accounts.create({ uuid: "a", credits: 1 });
    // The other tab writes once this one has read the record to stamp it.
    const persist = local.persist.bind(local);
    let isWritten = false;
    const query = local.query.bind(local);
    local.query = async (plan, of) => {
      const rows = await query(plan, of);
      if (plan.model === "Account" && committing && !isWritten) {
        isWritten = true;
        const others = local.takePending();
        local.save("Account", { ...(rows[0] as JsonObject), credits: 50 }, of);
        const writing = persist(of);
        local.restorePending(others);
        await writing;
      }
      return rows;
    };
    let committing = false;
    const running = orm.transaction(async (tx) => {
      await tx.repository<typeof accounts>("Account").patch("a", { credits: inc(1) });
      committing = true;
    });
    await expect(running).rejects.toBeInstanceOf(TransactionConflictError);
    expect(isWritten).toBe(true);
    expect((await query({ model: "Account", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx))[0]).toMatchObject({ credits: 50 });
    expect(await query({ model: "_outbox", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx)).toHaveLength(1);
  });
});
