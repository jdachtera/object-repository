/**
 * `nullable(…)` fields: `null` is a value, stored and read back as `null` on every engine (the SQL
 * stores keep null and absent both as NULL, so an absent value reads back as `null` too), patched,
 * filtered with `isNull`, and typed `T | null`.
 */
import { describe, it, expect, expectTypeOf } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, float, boolean, date, json, nullable } from "./factories.js";
import { isNull, isNotNull, eq, inList, notInList } from "../expressions/builders.js";
import type { Expression } from "../expressions/Expression.js";
import { set } from "../repository/patch.js";
import { ValidationError } from "./schema.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { schemaFingerprint } from "./fingerprint.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("nul_");

function define(orm: RepositoryManager) {
  return orm.define({
    name: "nul_task",
    properties: {
      title: text(),
      dueAt: nullable(date()),
      assignee: nullable(text({ index: true })),
      points: nullable(integer()),
      ratio: nullable(float()),
      done: nullable(boolean()),
      meta: nullable(json<{ a: number }>()),
      priority: nullable(integer({ default: 3 }))
    }
  });
}

describe("nullable() fields", () => {
  it("types the field T | null and accepts null where the plain field refuses it", () => {
    const orm = new RepositoryManager();
    const tasks = define(orm);
    const task = tasks.createInstance({ title: "x" });
    expectTypeOf(task.dueAt).toEqualTypeOf<Date | null>();
    expect(task.dueAt).toBeNull();
    expect(task.priority).toBe(3); // a default still wins over null
    expect(() => date().validate(null)).toThrow(ValidationError);
    expect(nullable(date()).validate(null)).toBeNull();
    expect(() => nullable(date()).validate("not a date")).toThrow(ValidationError);
  });

  it("can't be required", () => {
    expect(() => nullable(text({ required: true }))).toThrow(/nullable and required/);
  });

  it("changes the schema fingerprint only for the field made nullable", () => {
    const plain = schemaFingerprint({ m: { a: text(), b: text() } });
    expect(schemaFingerprint({ m: { a: text(), b: text() } })).toBe(plain);
    expect(schemaFingerprint({ m: { a: text(), b: nullable(text()) } })).not.toBe(plain);
  });

  it("on the reference: what every engine is held to", async () => {
    const orm = new RepositoryManager();
    const tasks = define(orm);
    tasks.save(tasks.createInstance({ uuid: "a", title: "a", assignee: "ada", points: 2 })).save(tasks.createInstance({ uuid: "b", title: "b" }));
    await tasks.persist();
    expect((await tasks.all().filter(isNull("assignee")).list()).map((t) => t.uuid)).toEqual(["b"]);
    const b = (await tasks.get("b"))!;
    expect([b.dueAt, b.assignee, b.points, b.done, b.meta, b.priority]).toEqual([null, null, null, null, null, 3]);
    await tasks.patch("a", { points: set(null) });
    expect((await tasks.get("a"))!.points).toBeNull();
  });

  onEveryEngine(engines, "null round-trips, is found by isNull, and can be patched in and out", async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const tasks = define(orm);
    await orm.ready();
    const a = tasks.createInstance({ uuid: "a", title: "a", dueAt: new Date(1_000), assignee: "ada", points: 2, ratio: 0.5, done: true, meta: { a: 1 } });
    const b = tasks.createInstance({ uuid: "b", title: "b" });
    tasks.save(a).save(b);
    await tasks.persist();

    const fresh = define(new RepositoryManager({ backend }));
    const read = (await fresh.all().sort("title").list()).map((t) => ({
      uuid: t.uuid,
      dueAt: t.dueAt === null ? null : t.dueAt.getTime(),
      assignee: t.assignee,
      points: t.points,
      ratio: t.ratio,
      done: t.done,
      meta: t.meta,
      priority: t.priority
    }));
    const noAssignee = (await fresh.all().filter(isNull("assignee")).list()).map((t) => t.uuid);
    const withAssignee = (await fresh.all().filter(isNotNull("assignee")).list()).map((t) => t.uuid);

    await fresh.patch("a", { assignee: set(null), points: set(null) });
    await fresh.patch("b", { assignee: set("bob") });
    const afterPatch = (await define(new RepositoryManager({ backend })).all().sort("title").list()).map((t) => [t.uuid, t.assignee, t.points]);
    const byAssignee = (await fresh.all().filter(eq("assignee", "bob")).list()).map((t) => t.uuid);
    return { read, noAssignee, withAssignee, afterPatch, byAssignee };
  });
});

describe("nullable() fields: review regressions", () => {
  onEveryEngine(engines, "eq/neq/inList with null on a nullable field agree on every engine", async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const tasks = define(orm);
    await orm.ready();
    tasks.save(tasks.createInstance({ uuid: "a", title: "a", assignee: "ada" })).save(tasks.createInstance({ uuid: "b", title: "b" }));
    await tasks.persist();
    const ids = async (where: Expression) =>
      (await tasks.all().filter(where).sort("title").list()).map((t) => t.uuid);
    return {
      eqNull: await ids(eq("assignee", null)),
      inWithNull: await ids(inList("assignee", ["ada", null])),
      ninWithNull: await ids(notInList("assignee", [null]))
    };
  });

  it("a nullable field loaded as absent (a NULL column) isn't dirty: a save of another field doesn't write it back", async () => {
    // Two managers over one store; the store reads a null back as absent, as the SQL stores do.
    const { InMemoryBackend } = await import("../backends/memory/InMemoryBackend.js");
    const store = new InMemoryBackend();
    const a = define(new RepositoryManager({ backend: store }));
    const b = define(new RepositoryManager({ backend: store }));
    store.save("nul_task", { uuid: "r", title: "t0" }, { identity: undefined } as never); // no assignee key at all
    await store.persist({} as never);
    const mine = (await a.get("r"))!;
    expect(mine.assignee).toBeNull();
    const theirs = (await b.get("r"))!;
    theirs.assignee = "bob";
    b.save(theirs);
    await b.persist();
    mine.title = "t1";
    const saves: (readonly string[] | undefined)[] = [];
    const save = store.save.bind(store);
    store.save = (model, record, c, dirty, insert) => (saves.push(dirty), save(model, record, c, dirty, insert));
    a.save(mine);
    await a.persist();
    expect(saves[0]).toEqual(["title"]);
  });
});
