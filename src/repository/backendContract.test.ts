/**
 * The parts of the `Backend` contract the Repository depends on, held at runtime where they can be.
 *
 * `discardPending` is optional in the type, but a backend without an interactive `transaction()` needs
 * it: it is how a transaction rolls back the writes its callback queued, and how a migration drops a
 * page that failed half-queued. Without it the next `persist()` commits them, silently. So
 * `transaction()`, `migrate()` and `rollback()` refuse such a backend up front.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { text } from "../properties/factories.js";
import type { Backend } from "../core/Backend.js";

/** A batching backend that can't drop its queue: every method but `discardPending`. */
function withoutDiscard(inner: InMemoryBackend): Backend {
  return {
    capabilities: inner.capabilities,
    query: (plan, ctx) => inner.query(plan, ctx),
    queryUuids: (plan, ctx) => inner.queryUuids(plan, ctx),
    save: (model, record, ctx, dirty, insert) => inner.save(model, record, ctx, dirty, insert),
    remove: (model, record, ctx) => inner.remove(model, record, ctx),
    persist: (ctx) => inner.persist(ctx),
    changes: (listener, ctx) => inner.changes(listener, ctx)
  };
}

describe("a batching backend without discardPending", () => {
  it("is refused by transaction(), before the callback runs", async () => {
    const orm = new RepositoryManager({ backend: withoutDiscard(new InMemoryBackend()) });
    const users = orm.define({ name: "User", properties: { name: text() } });
    let ran = false;
    await expect(
      orm.transaction(async () => {
        ran = true;
        users.save(users.createInstance({ name: "ghost" }));
      })
    ).rejects.toThrow(/discardPending/);
    expect(ran).toBe(false);
    // still usable outside transactions
    users.save(users.createInstance({ name: "real" }));
    await users.persist();
    expect((await users.all().list()).map((u) => u.name)).toEqual(["real"]);
  });

  it("is refused by migrate() and rollback()", async () => {
    const orm = new RepositoryManager({ backend: withoutDiscard(new InMemoryBackend()) });
    orm.define({ name: "User", properties: { name: text() } });
    const migrations = [{ name: "0001_status", up: (m: import("../migrations/types.js").MigrationBuilder) => m.addField("User", "status", "text", { fill: "active" }) }];
    await expect(orm.migrate(migrations)).rejects.toThrow(/discardPending/);
    await expect(orm.rollback(migrations)).rejects.toThrow(/discardPending/);
  });
});
