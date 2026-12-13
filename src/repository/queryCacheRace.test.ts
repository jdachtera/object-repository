import { it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { QueryPlan } from "../core/QueryPlan.js";
import type { Context, JsonObject } from "../core/types.js";

/** A store whose next read answers only when released, so a write can land while it's in flight. */
class GatedReads extends InMemoryBackend {
  gate: Promise<void> | null = null;
  override async query(plan: QueryPlan, ctx: Context): Promise<JsonObject[]> {
    const rows = await super.query(plan, ctx);
    if (this.gate) await this.gate;
    return rows;
  }
}

// A read that went to the store before a write landed must not be cached after the write's
// invalidation, or every later read of that query is served the old result.
it("doesn't cache a result read before a write that landed while it was in flight", async () => {
  const backend = new GatedReads();
  const notes = new RepositoryManager({ backend }).define({ name: "Note", properties: { body: text() } });
  let release!: () => void;
  backend.gate = new Promise<void>((resolve) => (release = resolve));
  const inFlight = notes.all().filter(eq("uuid", "n1")).list();
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Another writer (sync, a second manager) puts the record in the store; its change event invalidates.
  backend.save("Note", { uuid: "n1", body: "x" }, SYSTEM_CONTEXT);
  await backend.persist(SYSTEM_CONTEXT);
  backend.gate = null;
  release();

  expect(await inFlight).toEqual([]); // that read did start before the write
  expect((await notes.all().filter(eq("uuid", "n1")).list()).map((n) => n.body)).toEqual(["x"]);
});
