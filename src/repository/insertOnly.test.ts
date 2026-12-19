/**
 * `create(data, { onConflict })` — insert-only writes — on every engine: "fail" refuses a taken uuid with
 * `UniqueConstraintError` and writes nothing of that persist, "ignore" leaves the stored record alone, and
 * two inserts of one uuid in a batch are decided in order.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { inList } from "../expressions/builders.js";
import { set } from "./patch.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("ins_");

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const tags = orm.define({ name: "ins_tags", properties: { label: text(), n: integer() } });
  await orm.ready();
  // What the store holds, through a fresh manager (no identity map of this one's instances).
  const read = async () => {
    const fresh = new RepositoryManager({ backend }).define({ name: "ins_tags", properties: { label: text(), n: integer() } });
    return (await fresh.all().sort("uuid").list()).map((t) => [t.uuid, t.label, t.n]);
  };

  const first = (await tags.create({ uuid: "t1", label: "first", n: 1 })).inserted;
  const ignored = (await tags.create({ uuid: "t1", label: "second", n: 2 }, { onConflict: "ignore" })).inserted;
  const failed = await tags.create({ uuid: "t1", label: "third", n: 3 }).then(
    () => "inserted",
    (error) => (error instanceof UniqueConstraintError ? "unique" : String(error))
  );
  // A refused insert takes its persist with it: the save queued beside it isn't written either.
  tags.save(tags.createInstance({ uuid: "t2", label: "beside", n: 0 }));
  tags.queueCreate({ uuid: "t1", label: "again", n: 4 });
  const batch = await tags.persist().then(
    () => "persisted",
    (error) => (error instanceof UniqueConstraintError ? "unique" : String(error))
  );
  // Two inserts of one new uuid in one batch: the first wins, the second is ignored.
  tags.queueCreate({ uuid: "t3", label: "one", n: 1 }, { onConflict: "ignore" });
  tags.queueCreate({ uuid: "t3", label: "two", n: 2 }, { onConflict: "ignore" });
  await tags.persist();
  // This manager reads the stored record too, not the instance whose insert was ignored.
  const cached = (await tags.get("t3"))?.label;
  return { first, ignored, failed, batch, cached, stored: await read() };
}

/** A unique index's violation, through save/persist and through patchWhere, as each engine reports it. */
async function violations(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const users = orm.define({ name: "ins_users", properties: { email: text() }, indexes: [{ name: "email", fields: ["email"], unique: true }] });
  await orm.ready();
  users.save(users.createInstance({ uuid: "u1", email: "ann@example.com" }));
  users.save(users.createInstance({ uuid: "u2", email: "bob@example.com" }));
  await users.persist();
  const shape = (error: unknown) =>
    error instanceof UniqueConstraintError ? { model: error.model, fields: error.fields, code: error.code } : String(error);
  const saved = await (async () => {
    users.save(users.createInstance({ uuid: "u3", email: "ann@example.com" }));
    await users.persist();
  })().then(() => "persisted", shape);
  const patched = await users.patchWhere(inList("uuid", ["u2"]), { email: set("ann@example.com") }).then(() => "patched", shape);
  const stored = (await new RepositoryManager({ backend }).define({ name: "ins_users", properties: { email: text() } }).all().sort("uuid").list()).map((u) => u.email);
  return { saved, patched, stored };
}

describe("insert-only writes", () => {
  onEveryEngine(engines, "a unique violation is UniqueConstraintError on every engine", violations, undefined, {
    "Postgres (pg-mem)": "pg-mem names the primary key for a violation an UPDATE raises on another unique index (real Postgres names the index)"
  });
  onEveryEngine(engines, "create({ onConflict }) never overwrites", scenario);

  it("the reference's unique violations", async () => {
    const violation = { model: "ins_users", fields: ["email"], code: "UNIQUE_CONSTRAINT" };
    expect(await violations(engines.reference())).toEqual({ saved: violation, patched: violation, stored: ["ann@example.com", "bob@example.com"] });
  });

  it("the reference's answers", async () => {
    expect(await scenario(engines.reference())).toEqual({
      first: true,
      ignored: false,
      failed: "unique",
      batch: "unique",
      cached: "one",
      stored: [
        ["t1", "first", 1],
        ["t3", "one", 1]
      ]
    });
  });
});
