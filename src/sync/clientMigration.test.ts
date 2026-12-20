/**
 * A client migrates its own local store on open (`orm.migrate` over a `SyncBackend`), and the changes
 * still queued in its outbox — made offline, in the old shape — are brought to the new one, so they
 * don't push a field the server has renamed or dropped.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SyncBackend } from "./SyncBackend.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import type { Migration } from "../migrations/types.js";

describe("client-side migration of a SyncBackend's local store", () => {
  it("renames and drops fields in the queued outbox changes, then pushes the new shape", async () => {
    const server = new InMemorySyncTarget();
    const local = new InMemoryBackend();

    // Build 1: offline, two edits queued.
    const before = new RepositoryManager({ backend: new SyncBackend({ local, remote: server, nodeId: "A" }) });
    const users = before.define({ name: "User", properties: { name: text(), legacy: text() } });
    await before.ready();
    await users.create({ uuid: "u1", name: "Ada", legacy: "x" });
    await users.create({ uuid: "u2", name: "Bob" });

    // Build 2 opens the same local store and migrates it before syncing.
    const sync = new SyncBackend({ local, remote: server, nodeId: "A" });
    const after = new RepositoryManager({ backend: sync });
    after.define({ name: "User", properties: { fullName: text() } });
    const migrations: Migration[] = [
      { name: "0001_fullname", up: (m) => m.renameField("User", "name", "fullName", "text") },
      { name: "0002_drop_legacy", up: (m) => m.dropField("User", "legacy") }
    ];
    await after.migrate(migrations);
    await sync.reconcile(ctx);

    const pushed = (await server.pull(null, ctx)).changes.map((change) => change.record);
    expect(pushed).toEqual([
      expect.objectContaining({ uuid: "u1", fullName: "Ada" }),
      expect.objectContaining({ uuid: "u2", fullName: "Bob" })
    ]);
    for (const record of pushed) {
      expect(record).not.toHaveProperty("name");
      expect(record).not.toHaveProperty("legacy");
    }
    // The local records were migrated by the runner itself.
    expect(structuredClone(await after.repository("User")!.get("u1"))).toMatchObject({ fullName: "Ada" });
  });

  it("drops the queued changes of a dropped model", async () => {
    const server = new InMemorySyncTarget();
    const local = new InMemoryBackend();
    const before = new RepositoryManager({ backend: new SyncBackend({ local, remote: server, nodeId: "A" }) });
    const drafts = before.define({ name: "Draft", properties: { body: text() } });
    await before.ready();
    await drafts.create({ uuid: "d1", body: "x" });
    const sync = new SyncBackend({ local, remote: server, nodeId: "A" });
    const after = new RepositoryManager({ backend: sync });
    await after.migrate([{ name: "0001_drop_drafts", up: (m) => m.dropModel("Draft") }]);
    await sync.reconcile(ctx);
    expect((await server.pull(null, ctx)).changes).toEqual([]);
  });
});
