/**
 * What a client has stored in a field before the model declared it: a server keeps a field it doesn't know as it is sent
 * (two builds can share a store), so by the time a release declares it, one record may hold anything there. That record
 * fails nobody's query, patch or save.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { array, bigint, boolean, date, decimal, float, integer, json, nullable, text, vector } from "../properties/factories.js";
import { relationToOne } from "../properties/factories.js";
import { all, eq } from "../expressions/builders.js";
import { inc, set, unset } from "./patch.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { D1Backend } from "../backends/sqlite/D1Backend.js";
import { FakeD1 } from "../testing/fakeD1.testutil.js";
import { onEveryEngine, useEngines, withD1 } from "../testing/engines.testutil.js";
import { SYSTEM_CONTEXT, type JsonObject, type JsonValue } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";

const engines = useEngines("dlt_");
withD1(engines);

/** Each kind of field, a value of it, and values that are none. */
const LATER = {
  decimal: { make: () => decimal({ scale: 2 }), good: "5.00", bad: ["abc", "", 1e300, true, { a: 1 }, [1, "x"]] },
  bigint: { make: () => bigint(), good: 5n, bad: ["abc", 1.5, 1e300, { a: 1 }, [1]] },
  json: { make: () => json(), good: { a: 1 }, bad: ["abc", "", "{"] },
  vector: { make: () => vector({ dimensions: 2 }), good: [1, 2], bad: ["abc", 5, true, { a: 1 }, [1, "x"], "[1,2,3]"] },
  integer: { make: () => integer(), good: 5, bad: ["abc", 1.5, 1e300, true, { a: 1 }, [1]] },
  float: { make: () => float(), good: 0.5, bad: ["abc", "", true, { a: 1 }, [1]] },
  date: { make: () => date(), good: new Date(5), bad: ["abc", 1.5, false, { a: 1 }, [1]] },
  boolean: { make: () => boolean(), good: true, bad: [{ a: 1 }, [1]] },
  text: { make: () => text(), good: "five", bad: [{ a: 1 }, [1, "x"], []] }
} as const;

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

const send = async (adapter: BackendAdapter, records: JsonObject[]) => {
  const saves = records.map((record) => ({ model: "dlt_doc", record }));
  const answer = await adapter.handle({ method: "persist", params: { saves, removes: [] } } as never, SYSTEM_CONTEXT);
  expect(answer).toMatchObject({ ok: true });
};

/** A store that clients of a build without the field have written to, and what the next build defines over it. */
async function open(backend: Backend, make: () => unknown, bad: readonly unknown[]) {
  const before = new RepositoryManager({ backend });
  before.define({ name: "dlt_doc", properties: { owner: text(), n: integer() } });
  await before.ready();
  const planted = bad.map((later, i) => ({ uuid: `bad${i}`, owner: "mallory", later: later as JsonValue }));
  await send(new BackendAdapter({ backend, models: before }), [{ uuid: "mine", owner: "ann" }, ...planted]);
  const define = (over: Backend) => {
    const orm = new RepositoryManager({ backend: over });
    const docs = orm.define({ name: "dlt_doc", properties: { owner: text(), n: integer(), later: make() as ReturnType<typeof text> } });
    return { orm, docs };
  };
  const { orm, docs } = define(backend);
  await orm.ready();
  const remote = new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend, models: orm })), backend.capabilities);
  await remote.handshake(orm.fingerprint(), SYSTEM_CONTEXT);
  return { docs, client: define(remote).docs, fresh: () => define(backend).docs };
}

for (const [kind, { make, good, bad }] of Object.entries(LATER)) {
  const isRead = ["integer", "float", "date", "boolean", "text"].includes(kind); // …as the stored value it is
  onEveryEngine(engines, `a field that is now a ${kind}() holds what isn't one`, async (backend) => {
    const { docs, client, fresh } = await open(backend, make, bad);
    await docs.create({ uuid: "mine1", owner: "ann", later: good as never });
    const uuids = async (repository: typeof docs) => (await repository.all().list()).map((doc) => doc.uuid).sort();
    const all = ["mine", "mine1", ...bad.map((_, i) => `bad${i}`)].sort();
    expect([await uuids(docs), await uuids(client)]).toEqual([all, all]);
    expect((await docs.all().select({ uuid: true, later: true })).length).toBe(all.length);
    const groups = await docs.all().groupBy("later", (a) => ({ n: a.count() }));
    expect(groups.reduce((sum, group) => sum + group.n, 0)).toBe(all.length);
    const doc = (await docs.get("bad0"))!;
    if (!isRead) expect(doc.later).toBeUndefined();

    // In order, and page by page: each of the others once, whatever is planted between them.
    for (const descending of [false, true]) {
      const [listed, paged] = [(await docs.all().sort("later", descending).list()).map((one) => one.uuid), [] as string[]];
      expect([...listed].sort()).toEqual([...all].sort());
      for (let after: string | null = null; ; ) {
        const page = await docs.all().sort("later", descending).page({ limit: 1, after });
        paged.push(...page.items.map((one) => one.uuid));
        if (!page.nextCursor || paged.length > 2 * all.length) break;
        after = page.nextCursor;
      }
      expect(paged.length).toBeLessThan(2 * all.length);
      expect(paged.filter((uuid) => !uuid.startsWith("bad")).sort()).toEqual(["mine", "mine1"]);
    }

    // Everybody's records, the planted ones among them: from the server's code and from a client.
    expect(await docs.patchWhere(eq("owner", "mallory"), { n: 1 })).toBe(bad.length);
    expect(await client.patchWhere(eq("owner", "mallory"), { n: 2 })).toBe(bad.length);
    doc.owner = "moderated";
    await docs.save(doc).persist();
    const row = async () => (await backend.query({ model: "dlt_doc", where: eq("uuid", "bad0").serialize(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT))[0];
    expect(await row()).toEqual({ uuid: "bad0", owner: "moderated", n: 2, later: bad[0] });

    // And it can be put right.
    doc.later = good as never;
    await docs.save(doc).persist();
    await client.patch("bad1", { later: set(good as never) });
    const now = await fresh().getMany(["bad0", "bad1"]);
    expect(now.map((one) => [one.later, one.n])).toEqual([[good, 2], [good, 2]]);
    return null;
  });
}

onEveryEngine(engines, "a field that is cleared stays so, whatever was stored under its name before it was declared", async (backend) => {
  const { docs, client, fresh } = await open(backend, () => nullable(text()), ["admin", "admin", "admin", "admin", "admin"]);
  const [first, second] = (await docs.getMany(["bad0", "bad1"])) as Array<{ later: unknown }>;
  expect([first!.later, second!.later]).toEqual(["admin", "admin"]);
  first!.later = null;
  await docs.save(first as never).persist();
  second!.later = "user";
  await docs.save(second as never).persist();
  second!.later = null;
  await docs.save(second as never).persist();
  await docs.patch("bad2", { later: unset() });
  await client.patch("bad3", { later: set(null as never) });
  const held = (await client.get("bad4"))! as unknown as { later: unknown };
  held.later = null;
  await client.save(held as never).persist();
  const now = (await fresh().getMany(["bad0", "bad1", "bad2", "bad3", "bad4"])) as Array<{ later?: unknown; owner: string }>;
  expect(now.map((doc) => [doc.later ?? null, doc.owner])).toEqual(now.map(() => [null, "mallory"]));
  expect(now).toHaveLength(5);
  return null;
});

onEveryEngine(engines, "what was stored before its field was declared stays, whichever other field is written", async (backend) => {
  const manager = (...names: string[]) => {
    const orm = new RepositoryManager({ backend });
    orm.define({ name: "dlt_user", properties: { name: text() } });
    const own = { role: nullable(text()), code: text(), tags: array<string>(), at: date(), size: bigint(), far: float() };
    const later = { ...own, label: text(), list: json() };
    const now = Object.fromEntries(Object.entries(later).filter(([name]) => names.includes(name)));
    const properties = { n: integer(), owner: relationToOne({ model: "dlt_user" }), ...now };
    return { orm, tasks: orm.define({ name: "dlt_task", properties: properties as unknown as { n: ReturnType<typeof integer> } & typeof later }) };
  };
  await manager().orm.ready();
  const writes: Record<string, (tasks: ReturnType<typeof manager>["tasks"], uuid: string) => Promise<unknown>> = {
    "a field cleared": async (tasks, uuid) => {
      const task = (await tasks.get(uuid))!;
      task.role = null;
      return tasks.save(task).persist();
    },
    "one unset": (tasks, uuid) => tasks.patch(uuid, { role: unset() }),
    "a relation set": (tasks, uuid) => tasks.patch(uuid, { owner: "u2" } as never),
    "a relation saved": async (tasks, uuid) => {
      const task = (await tasks.get(uuid))! as unknown as { owner: unknown };
      task.owner = { uuid: "u2", name: "Bob" };
      return tasks.save(task as never).persist();
    },
    "a field nobody declared": (tasks, uuid) => tasks.patch(uuid, { free: 2 } as never),
    "of several records": (tasks, uuid) => tasks.patchWhere(eq("uuid", uuid), { owner: "u2", n: inc(1) } as never)
  };
  for (const uuid of ["u1", "u2"]) backend.save("dlt_user", { uuid, name: uuid === "u1" ? "Ann" : "Bob" }, SYSTEM_CONTEXT);
  // (`label` and `list` are none of their field's, and stay what they are.)
  const stored = { n: 1, owner: "u1", role: "admin", code: "x", tags: ["t"], at: 5, size: "12", far: 1e300, label: 7, list: [1, 2], free: 1 };
  for (const uuid of Object.keys(writes)) backend.save("dlt_task", { uuid, ...stored }, SYSTEM_CONTEXT);
  await backend.persist(SYSTEM_CONTEXT);

  const declared = ["role", "code", "tags", "at", "size", "far", "label", "list"];
  for (const [uuid, write] of Object.entries(writes)) {
    const { orm, tasks } = manager(...declared);
    await orm.ready();
    await write(tasks, uuid);
  }
  const { orm, tasks } = manager(...declared);
  await orm.ready();
  const now = await tasks.all().sort("uuid").list();
  const shown = now.map((task) => {
    const { uuid, role, code, tags, at, size, far, label, list } = task;
    return [uuid, role ?? null, code, tags, at, size, far, label, list];
  });
  const roleOf = (uuid: string) => (["a field cleared", "one unset"].includes(uuid) ? null : "admin");
  const others = ["x", ["t"], new Date(5), 12n, 1e300, 7, undefined];
  expect(shown).toEqual(Object.keys(writes).sort().map((uuid) => [uuid, roleOf(uuid), ...others]));
  expect(await tasks.all().filter(all()).count()).toBe(Object.keys(writes).length);

  // One that another process has cleared since doesn't come back with a write of somebody who still shows it.
  const [stale, other] = [manager(...declared), manager(...declared)];
  await Promise.all([stale.orm.ready(), other.orm.ready()]);
  const seen = (await stale.tasks.get("a relation set"))!;
  const cleared = (await other.tasks.get("a relation set"))!;
  cleared.code = undefined as never;
  await other.tasks.save(cleared).persist();
  backend.save("dlt_task", { uuid: "a relation set", ...stored, owner: "u1", code: seen.code }, SYSTEM_CONTEXT, ["owner"]);
  await backend.persist(SYSTEM_CONTEXT);
  expect((await manager(...declared).tasks.get("a relation set"))!.code).toBeUndefined();
  return now.map((task) => [task.uuid, task.n]);
});

describe("a value that is none of its field's", () => {
  it("is shown once the store holds one that is, also in the instance at hand", async () => {
    const backend = new InMemoryBackend();
    const { docs, client } = await open(backend, () => decimal({ scale: 2 }), ["abc"]);
    const doc = (await docs.get("bad0"))!;
    await client.patch("bad0", { later: set("7.00") });
    expect(doc.later).toBe("7.00");
  });

  it("isn't the failure of a codec of the application's own", async () => {
    const backend = new InMemoryBackend();
    const { docs } = await open(backend, () => text(), [{ a: 1 }]);
    const codec = { encode: (value: string) => value, decode: () => { throw new Error("mine"); } };
    (docs.properties.later as unknown as { codec: unknown }).codec = codec;
    await expect(docs.all().list()).rejects.toThrow("mine");
  });
});

onEveryEngine(engines, "a field whose value was stored in another form is no edit: it goes with what is written since", async (backend) => {
  await new RepositoryManager({ backend }).define({ name: "dlt_form", properties: { n: integer() } }).all().count();
  const stored = { price: 1, count: "12", at: "2024-01-01T00:00:00.000Z" };
  for (const uuid of ["cleared", "patched"]) backend.save("dlt_form", { uuid, n: 1, ...stored }, SYSTEM_CONTEXT);
  await backend.persist(SYSTEM_CONTEXT);
  const manager = async () => {
    const orm = new RepositoryManager({ backend });
    const forms = orm.define({ name: "dlt_form", properties: { n: integer(), price: decimal({ scale: 2 }), count: bigint(), at: date() } });
    await orm.ready();
    return forms;
  };
  const forms = await manager();
  const held = await forms.all().sort("uuid").list();
  const shown = () => held.map(({ price, count, at }) => [price ?? null, count === undefined ? null : Number(count), at?.getTime() ?? null]);
  const seen: unknown[] = [shown()];
  await forms.patch("cleared", { price: unset(), count: unset(), at: unset() });
  await forms.patch("patched", { price: "5.00", count: 7n, at: new Date(5) });
  seen.push(shown());
  for (const form of held) forms.save(Object.assign(form, { n: 2 }));
  await forms.persist();
  seen.push((await (await manager()).all().sort("uuid").list()).map(({ n, price }) => [n, price ?? null]));
  const was = ["1.00", 12, Date.parse(stored.at)];
  expect(seen).toEqual([[was, was], [[null, null, null], ["5.00", 7, 5]], [[2, null], [2, "5.00"]]]);
  return seen;
});

describe("a value of a field that is unique by now", () => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const stores = { SQLite: () => new SQLiteBackend(new DatabaseSync(":memory:")), D1: () => new D1Backend(new FakeD1(new DatabaseSync(":memory:"))) };
  it.each(Object.entries(stores))("refuses no write of something else, though another record has it too [%s]", async (_name, open) => {
    const backend = open();
    const manager = async (...unique: true[]) => {
      const orm = new RepositoryManager({ backend });
      orm.define({ name: "User", properties: { name: text() } });
      const properties = { owner: relationToOne({ model: "User" }), ...(unique.length ? { login: text({ unique: true }) } : {}) };
      const accounts = orm.define({ name: "Account", properties: properties as { owner: typeof properties.owner; login: ReturnType<typeof text> } });
      await orm.ready();
      return accounts;
    };
    await manager();
    backend.save("Account", { uuid: "a", login: "admin" }, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    const accounts = await manager(true);
    await accounts.create({ uuid: "b", login: "admin" });
    expect(await accounts.patchWhere(all(), { owner: "u1" } as never)).toBe(2);
    expect(await accounts.patchWhere(all(), { owner: "u2" } as never)).toBe(2);
    const now = await (await manager(true)).all().sort("uuid").select({ uuid: true, login: true });
    expect(now.map(({ login }) => login)).toEqual(["admin", "admin"]);
    expect(await accounts.all().filter(eq("login", "admin")).listUuids()).toEqual(["b"]); // whose it is
  });
});

describe("a client's patch", () => {
  it("is judged by what it writes, not by what else the record holds", async () => {
    const backend = new InMemoryBackend();
    const strict = { "~standard": { version: 1 as const, vendor: "test", validate: (v: unknown) => (String(v).length > 3 ? { value: String(v) } : { issues: [{ message: "too short" }] }) } };
    const orm = new RepositoryManager({ backend });
    orm.define({ name: "Doc", properties: { title: text({ schema: strict, required: true }), n: integer() } });
    backend.save("Doc", { uuid: "old", title: "ab" }, SYSTEM_CONTEXT); // from before the rule
    backend.save("Doc", { uuid: "older" }, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    const adapter = new BackendAdapter({ backend, models: orm });
    const patch = async (ops: object) => {
      const answer = await adapter.handle({ method: "patchMany", params: { model: "Doc", where: { type: "all" }, ops } } as never, SYSTEM_CONTEXT);
      return answer.ok ? (answer.result as { count: number }).count : answer.error!.message;
    };
    expect(await patch({ n: { kind: "set", value: 1 } })).toBe(2);
    expect(await patch({ title: { kind: "set", value: "cd" } })).toContain("too short");
    expect(await patch({ title: { kind: "unset" } })).toContain("required");
    expect(await patch({ n: { kind: "set", value: "x" } })).toContain("integer");
  });
});
