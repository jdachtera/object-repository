/**
 * Mongo index changes that don't carry a constraint never stop writes (M3), and a unique index can't
 * meet an array on Mongo (M7).
 *
 * M3: every Mongo write waits for the model's index build, and a failed build failed the write. Mongo
 * refuses to build an index again under the same name with another definition (a new `ttlSeconds`, one
 * more key), so an ordinary edit to a plain or TTL index stopped every write to the model until someone
 * dropped the index by hand. Now only a unique index gates writes; another index's conflict is reported
 * (`ProvisionWarning`, with the `dropIndex` to run), and a changed `ttlSeconds` is applied in place.
 *
 * M7: Mongo indexes an array element by element, so a unique index over a field holding arrays refused
 * two records sharing any one element, where every other store compares the whole value. A declared
 * `array()` field was refused already; an `embedded()` or custom `scalar()` one holding an array now is
 * too, on every write path and at registration.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.ts";
import { array, date, embedded, integer, text } from "../properties/factories.ts";
import { push, set } from "../repository/patch.ts";
import { eq } from "../expressions/builders.ts";
import type { JsonValue } from "../core/types.ts";
import { isProvisionWarning, type Backend } from "../core/Backend.ts";
import { useEngines } from "../testing/engines.testutil.ts";

const engines = useEngines("zzmic_");
const mongo = async (): Promise<Backend | null> => (await engines.list.find((engine) => engine.name === "Mongo")?.open()) ?? null;

describe("an index changed under the same name (M3)", () => {
  async function redeploy(backend: Backend, first: object, second: object) {
    const properties = { name: text(), n: integer(), at: date() };
    const v1 = new RepositoryManager({ backend, onProvisionError: () => {} });
    const a = v1.define({ name: "zzmic_items", properties, indexes: [first as never] });
    await v1.ready();
    a.save(a.createInstance({ uuid: "1", name: "x", n: 1, at: new Date() }));
    await a.persist();
    const warnings: unknown[] = [];
    const v2 = new RepositoryManager({ backend, onProvisionError: (_model, error) => warnings.push(error) });
    const b = v2.define({ name: "zzmic_items", properties, indexes: [second as never] });
    await v2.ready();
    b.save(b.createInstance({ uuid: "2", name: "y", n: 2, at: new Date() }));
    await b.persist();
    await b.patch("1", { n: set(5) });
    return { warnings, rows: (await b.all().list()).length };
  }

  it("a new ttlSeconds is applied in place, and writes go on", async (context) => {
    const backend = await mongo();
    if (!backend) return context.skip();
    const { warnings, rows } = await redeploy(backend, { name: "ix", fields: ["at"], ttlSeconds: 3600 }, { name: "ix", fields: ["at"], ttlSeconds: 7200 });
    expect({ warnings, rows }).toEqual({ warnings: [], rows: 2 });
    const db = (backend as unknown as { db: { collection(name: string): { listIndexes(): { toArray(): Promise<Array<{ name: string; expireAfterSeconds?: number }>> } } } }).db;
    const index = (await db.collection("zzmic_items").listIndexes().toArray()).find((candidate) => candidate.name === "ix");
    expect(index?.expireAfterSeconds).toBe(7200);
  });

  it("a plain index with another key is reported, and writes go on", async (context) => {
    const backend = await mongo();
    if (!backend) return context.skip();
    const { warnings, rows } = await redeploy(backend, { name: "ix", fields: ["name"] }, { name: "ix", fields: ["name", "n"] });
    expect(rows).toBe(2);
    expect(warnings).toHaveLength(1);
    expect(isProvisionWarning(warnings[0])).toBe(true);
    expect(String((warnings[0] as Error).message)).toMatch(/db\.zzmic_items\.dropIndex\("ix"\)/);
  });

  it("a unique index that can't be built still stops writes", async (context) => {
    const backend = await mongo();
    if (!backend) return context.skip();
    const properties = { name: text(), n: integer() };
    const v1 = new RepositoryManager({ backend, onProvisionError: () => {} });
    const a = v1.define({ name: "zzmic_items", properties });
    await v1.ready();
    a.save(a.createInstance({ uuid: "1", name: "dup", n: 1 }));
    a.save(a.createInstance({ uuid: "2", name: "dup", n: 2 }));
    await a.persist();
    const v2 = new RepositoryManager({ backend, onProvisionError: () => {} });
    const b = v2.define({ name: "zzmic_items", properties, indexes: [{ name: "name_u", fields: ["name"], unique: true }] });
    await expect(v2.ready()).rejects.toThrow();
    b.save(b.createInstance({ uuid: "3", name: "other", n: 3 }));
    await expect(b.persist()).rejects.toThrow();
  });
});

describe("a unique index over a field holding an array (M7)", () => {
  const define = (orm: RepositoryManager) =>
    orm.define({ name: "zzmic_groups", properties: { name: text(), members: embedded<string[] | string>() }, indexes: [{ name: "members_u", fields: ["members"], unique: true }] });

  it("refuses every write that would put an array there", async (context) => {
    const backend = await mongo();
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const groups = define(orm);
    await orm.ready();
    groups.save(groups.createInstance({ uuid: "1", name: "a", members: ["a", "b"] }));
    await expect(groups.persist()).rejects.toThrow(/can't store an array in "members".*"members_u"/s);
    groups.save(groups.createInstance({ uuid: "2", name: "b", members: "solo" }));
    await groups.persist();
    await expect(groups.patch("2", { members: set(["x"]) })).rejects.toThrow(/can't store an array/);
    await expect(groups.patch("2", { members: push("y") })).rejects.toThrow(/can't store an array/);
    await expect(groups.upsert(eq("name", "c"), { set: { members: ["z"] } })).rejects.toThrow(/can't store an array/);
    expect((await groups.get("2"))?.members).toBe("solo");
  });

  it("refuses the index at registration when a stored document already holds an array there", async (context) => {
    const backend = await mongo();
    if (!backend) return context.skip();
    const plain = new RepositoryManager({ backend });
    const before = plain.define({ name: "zzmic_groups", properties: { name: text(), members: embedded<string[]>() } });
    await plain.ready();
    before.save(before.createInstance({ uuid: "1", name: "a", members: ["a"] }));
    await before.persist();
    const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
    define(orm);
    await expect(orm.ready()).rejects.toThrow(/unique index "members_u".*"members"/s);
  });
});

describe("review follow-ups", () => {
  const listIndex = async (backend: Backend, collection: string, name: string) => {
    const db = (backend as unknown as { db: { collection(name: string): { listIndexes(): { toArray(): Promise<Array<{ name: string; key: object; expireAfterSeconds?: number }>> } } } }).db;
    return (await db.collection(collection).listIndexes().toArray()).find((candidate) => candidate.name === name);
  };

  it("a migration's addIndex that conflicts with an index already there fails, and isn't journalled as applied", async (context) => {
    const backend = await mongo();
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
    orm.define({ name: "zzmic_items", properties: { name: text(), n: integer() }, indexes: [{ name: "ix", fields: ["name"] }] });
    await orm.ready();
    await expect(
      orm.migrate([{ name: "0001_ix", up: (m) => m.addIndex("zzmic_items", { name: "ix", fields: [{ path: "name" }, { path: "n" }] }) }])
    ).rejects.toThrow(/"ix".*dropIndex/s);
    expect((await listIndex(backend, "zzmic_items", "ix"))?.key).toEqual({ name: 1 });
  });

  it("a unique TTL index whose only change is ttlSeconds is updated in place too", async (context) => {
    const backend = await mongo();
    if (!backend) return context.skip();
    const properties = { name: text(), at: date() };
    const v1 = new RepositoryManager({ backend });
    v1.define({ name: "zzmic_items", properties, indexes: [{ name: "ix", fields: ["at"], ttlSeconds: 3600, unique: true }] });
    await v1.ready();
    const v2 = new RepositoryManager({ backend });
    const b = v2.define({ name: "zzmic_items", properties, indexes: [{ name: "ix", fields: ["at"], ttlSeconds: 7200, unique: true }] });
    await v2.ready();
    b.save(b.createInstance({ uuid: "1", name: "x", at: new Date() }));
    await b.persist();
    expect((await listIndex(backend, "zzmic_items", "ix"))?.expireAfterSeconds).toBe(7200);
  });

  it("a unique index over a dotted path refuses an array anywhere along it", async (context) => {
    const backend = await mongo();
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const rows = orm.define({ name: "zzmic_docs", properties: { doc: embedded<JsonValue>() }, indexes: [{ name: "k_u", fields: ["doc.k"], unique: true }] });
    await orm.ready();
    rows.save(rows.createInstance({ uuid: "1", doc: [{ k: 1 }, { k: 2 }] }));
    await expect(rows.persist()).rejects.toThrow(/can't store an array in "doc\.k"/);
    rows.save(rows.createInstance({ uuid: "2", doc: { k: 1 } }));
    await rows.persist();
    await expect(rows.patch("2", { doc: set([{ k: 7 }]) })).rejects.toThrow(/can't store an array/);
    await expect(rows.patch("2", { doc: set({ k: [7] }) })).rejects.toThrow(/can't store an array/);
    await rows.patch("2", { doc: set(null) }); // a null parent: nothing to refuse
    expect((await rows.get("2"))?.doc ?? null).toBeNull();
  });

  it("a unique index through a declared array() field, or at registration over stored arrays on the way, is refused", async (context) => {
    const backend = await mongo();
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
    orm.define({ name: "zzmic_lists", properties: { xs: array<number>() }, indexes: [{ name: "first_u", fields: ["xs.0"], unique: true }] });
    await expect(orm.ready()).rejects.toThrow(/"first_u".*"xs\.0"/s);
    const plain = new RepositoryManager({ backend });
    const before = plain.define({ name: "zzmic_docs", properties: { doc: embedded<JsonValue>() } });
    await plain.ready();
    before.save(before.createInstance({ uuid: "1", doc: [{ k: 1 }] }));
    await before.persist();
    const after = new RepositoryManager({ backend, onProvisionError: () => {} });
    after.define({ name: "zzmic_docs", properties: { doc: embedded<JsonValue>() }, indexes: [{ name: "k_u", fields: ["doc.k"], unique: true }] });
    await expect(after.ready()).rejects.toThrow(/"k_u".*"doc\.k"/s);
  });

  it("a partial unique index lets a record its where leaves out hold an array", async (context) => {
    const backend = await mongo();
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const groups = orm.define({
      name: "zzmic_groups",
      properties: { name: text(), members: embedded<JsonValue>() },
      indexes: [{ name: "members_u", fields: ["members"], unique: true, where: eq("name", "indexed") }]
    });
    await orm.ready();
    groups.save(groups.createInstance({ uuid: "1", name: "other", members: ["a"] }));
    await groups.persist();
    groups.save(groups.createInstance({ uuid: "2", name: "indexed", members: ["a"] }));
    await expect(groups.persist()).rejects.toThrow(/can't store an array/);
  });
});
