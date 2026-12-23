/**
 * Field-level read authorization: `AccessPolicy.hide` keeps fields out of what a context reads, out of
 * what it can find records by, and out of what it can write — and a save of a record read without them
 * keeps their stored values.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import { PolicyBackend, PolicyError, type AccessPolicy } from "./decorators/PolicyBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { embedded, text, relationToOne } from "../properties/factories.js";
import { inc, set } from "../repository/patch.js";
import { all, eq, startsWith } from "../expressions/index.js";
import { field, concat } from "../expressions/values.js";
import type { Backend, ChangeEvent } from "../core/Backend.js";
import type { Context, JsonObject, SortKey } from "../core/types.js";
import type { QueryPlan, ExpressionNode } from "../core/QueryPlan.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const admin: Context = { identity: { id: "admin", roles: ["admin"] } };
const guest: Context = { identity: { id: "guest" } };

/** Everyone but an admin is kept from a user's email and password hash. */
const policy: AccessPolicy = {
  hide: (model, ctx) => (model === "User" && !(ctx.identity?.roles as string[] | undefined)?.includes("admin") ? ["email", "passwordHash"] : null)
};

function plan(where: ExpressionNode = all().serialize(), order: SortKey[] = []): QueryPlan {
  return { model: "User", where, order, paging: { start: 0 } };
}

const STORES: Array<[string, () => Backend]> = [
  ["InMemory", () => new InMemoryBackend()],
  ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))]
];

describe.each(STORES)("AccessPolicy.hide on %s", (_name, makeStore) => {
  async function seeded() {
    const inner = makeStore();
    const backend = new PolicyBackend(inner, policy);
    backend.save("User", { uuid: "u1", name: "Ada", email: "ada@x", passwordHash: "h1" }, admin);
    backend.save("User", { uuid: "u2", name: "Bob", email: "bob@x", passwordHash: "h2" }, admin);
    await backend.persist(admin);
    return { inner, backend };
  }

  it("removes hidden fields from what the context reads", async () => {
    const { backend } = await seeded();
    expect(await backend.query(plan(), guest)).toEqual([
      { uuid: "u1", name: "Ada" },
      { uuid: "u2", name: "Bob" }
    ]);
    expect((await backend.query(plan(), admin))[0]).toMatchObject({ email: "ada@x", passwordHash: "h1" });
  });

  it.each([
    ["an equality", eq("email", "ada@x").serialize(), []],
    ["a text match", startsWith("passwordHash", "h").serialize(), []],
    ["a value expression", eq(concat(field("name"), field("email")), "Adaada@x").serialize(), []],
    ["a nested path", eq("email.domain", "x").serialize(), []],
    ["a sort", all().serialize(), [{ property: "email", descending: false }]]
  ] as [string, ExpressionNode, SortKey[]][])("refuses finding records by a hidden field through %s", async (_label, where, order) => {
    const { backend } = await seeded();
    await expect(backend.query(plan(where, order), guest)).rejects.toThrow(PolicyError);
    await expect(backend.queryUuids(plan(where, order), guest)).rejects.toThrow(PolicyError);
    await expect(backend.count(plan(where, order), guest)).rejects.toThrow(PolicyError);
    expect(await backend.query(plan(where, order), admin)).not.toEqual(undefined);
  });

  it("refuses a write that sets a hidden field", async () => {
    const { backend } = await seeded();
    expect(() => backend.save("User", { uuid: "u1", name: "Ada", passwordHash: "mine" }, guest)).toThrow(PolicyError);
    expect(() => backend.save("User", { uuid: "u3", name: "New", email: null }, guest)).toThrow(PolicyError);
  });

  it("keeps the stored hidden values when a record read without them is written back", async () => {
    const { inner, backend } = await seeded();
    const [ada] = await backend.query(plan(eq("uuid", "u1").serialize()), guest);
    backend.save("User", { ...ada!, name: "Ada L." }, guest);
    await backend.persist(guest);
    const [stored] = await inner.query(plan(eq("uuid", "u1").serialize()), admin);
    expect(stored).toEqual({ uuid: "u1", name: "Ada L.", email: "ada@x", passwordHash: "h1" });
  });

  it("removes hidden fields from the change feed", async () => {
    const { backend } = await seeded();
    const seen: ChangeEvent[] = [];
    const stop = backend.changes((event) => seen.push(event), guest);
    backend.save("User", { uuid: "u2", name: "Bob", email: "bob@y", passwordHash: "h9" }, admin);
    await backend.persist(admin);
    stop();
    const saved = seen.filter((event) => event.kind === "saved" && event.model === "User");
    expect(saved.length).toBeGreaterThan(0);
    for (const event of saved) expect(Object.keys(event.record as JsonObject).sort()).toEqual(["name", "uuid"]);
  });

  it("copies a changed record once for all from whom the same fields are hidden, however many listen", async () => {
    const hide = (_model: string, { identity }: Context) =>
      identity === null ? ["email", "passwordHash"] : identity.id === "root" ? null : ["passwordHash"];
    const backend = new PolicyBackend(new InMemoryBackend(), { hide });
    const seen: ChangeEvent[][] = [];
    const listen = (ctx: Context) => {
      const events: ChangeEvent[] = [];
      seen.push(events);
      backend.changes((event) => events.push(event), ctx);
    };
    for (const id of [null, null, "ann", "bob", "root"]) listen({ identity: id === null ? null : { id } });
    const record = { uuid: "u2", name: "Bob", email: "bob@y", passwordHash: "h9" };
    backend.save("User", record, { identity: { id: "root" } });
    await backend.persist({ identity: { id: "root" } });
    const [visitor, another, ann, bob, root] = seen.map(([event]) => event!);
    expect(visitor!.record).toEqual({ uuid: "u2", name: "Bob" });
    expect(ann!.record).toEqual({ uuid: "u2", name: "Bob", email: "bob@y" });
    expect(root!.record).toEqual(record);
    // 500 listeners and a record of 50,000 fields took a minute with a copy for each.
    expect(another).toBe(visitor);
    expect(bob).toBe(ann);
  });
});

describe("AccessPolicy.hide through a repository and over the wire", () => {
  function stack() {
    const store = new InMemoryBackend();
    const secured = new PolicyBackend(store, policy);
    const define = (orm: RepositoryManager) => {
      const users = orm.define({ name: "User", properties: { name: text(), email: text(), passwordHash: text() } });
      const posts = orm.define({ name: "Post", properties: { title: text(), author: relationToOne({ model: "User" }) } });
      return { users, posts };
    };
    const serverOrm = new RepositoryManager({ backend: secured, context: admin });
    const server = define(serverOrm);
    const adapter = new BackendAdapter({ backend: secured, models: serverOrm });
    const remote = new RemoteBackend(new InProcessTransport(adapter), store.capabilities);
    const client = define(new RepositoryManager({ backend: remote, context: guest }));
    return { store, server, client };
  }

  it("a client reads without the hidden fields, saves without erasing them, and can't filter a relation by one", async () => {
    const { store, server, client } = stack();
    const ada = server.users.createInstance({ name: "Ada", email: "ada@x", passwordHash: "h1" });
    server.users.save(ada);
    const post = server.posts.createInstance({ title: "Hi", author: ada });
    server.posts.save(post);
    await server.users.persist();

    const [read] = await client.users.all().list();
    expect(read!.name).toBe("Ada");
    expect(read!.email).toBeUndefined();
    expect(read!.passwordHash).toBeUndefined();

    read!.name = "Ada L.";
    client.users.save(read!);
    await client.users.persist();
    const [stored] = await store.query(plan(eq("uuid", ada.uuid).serialize()), admin);
    expect(stored).toMatchObject({ name: "Ada L.", email: "ada@x", passwordHash: "h1" });

    await expect(client.posts.all().filter(eq("author.email", "ada@x")).list()).rejects.toThrow();
  });
});

describe("AccessPolicy.hide: what reaches the caller after a write", () => {
  async function seeded() {
    const inner = new InMemoryBackend();
    const backend = new PolicyBackend(inner, policy);
    backend.save("User", { uuid: "u1", name: "Ada", email: "ada@x", passwordHash: "h1" }, admin);
    await backend.persist(admin);
    return { inner, backend };
  }

  it("strips hidden fields from the persist result", async () => {
    const { backend } = await seeded();
    backend.save("User", { uuid: "u1", name: "x" }, guest);
    const result = await backend.persist(guest);
    expect(result.saved[0]!.record).toEqual({ uuid: "u1", name: "x" });
  });

  it("a later save of the same record in one persist keeps what an earlier one wrote", async () => {
    const { inner, backend } = await seeded();
    backend.save("User", { uuid: "u1", name: "Ada", email: "ada@x", passwordHash: "NEW" }, admin);
    backend.save("User", { uuid: "u1", name: "Ada L." }, guest);
    await backend.persist(admin);
    expect((await inner.query(plan(eq("uuid", "u1").serialize()), admin))[0]).toMatchObject({ name: "Ada L.", passwordHash: "NEW" });
  });

  it("a save beside a removal that isn't made keeps the hidden values", async () => {
    const { inner, backend } = await seeded();
    backend.remove("User", { uuid: "u1" }, guest, eq("name", "Bob").serialize());
    backend.save("User", { uuid: "u1", name: "Ada L." }, guest);
    await backend.persist(guest);
    expect((await inner.query(plan(), admin)).find((row) => row.uuid === "u1")).toEqual({ uuid: "u1", name: "Ada L.", email: "ada@x", passwordHash: "h1" });
  });

  it("over the wire: a required hidden field the client never saw doesn't block its update, and a refusal is FORBIDDEN", async () => {
    const store = new InMemoryBackend();
    const secured = new PolicyBackend(store, policy);
    const serverOrm = new RepositoryManager({ backend: secured, context: admin });
    serverOrm.define({ name: "User", properties: { name: text(), email: text(), passwordHash: text({ required: true }) } });
    const adapter = new BackendAdapter({ backend: secured, models: serverOrm });
    secured.save("User", { uuid: "u1", name: "Ada", passwordHash: "h1" }, admin);
    await secured.persist(admin);
    const update = await adapter.handle({ method: "persist", params: { saves: [{ model: "User", record: { uuid: "u1", name: "Ada L." } }], removes: [] } as never }, guest);
    expect(update).toEqual({ ok: true, result: { saved: [{ model: "User", record: { uuid: "u1", name: "Ada L." } }], removed: [] } });
    expect((await store.query(plan(), admin))[0]).toMatchObject({ name: "Ada L.", passwordHash: "h1" });
    const refused = await adapter.handle(
      { method: "persist", params: { saves: [{ model: "User", record: { uuid: "u1", name: "x", passwordHash: "mine" } }], removes: [] } as never },
      guest
    );
    expect(refused).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
  });
});

describe("AccessPolicy.hide behind other decorators and a refused batch", () => {
  it("a refused save leaves nothing queued for the next caller's persist", async () => {
    const store = new InMemoryBackend();
    const secured = new PolicyBackend(store, policy);
    const orm = new RepositoryManager({ backend: secured, context: admin });
    orm.define({ name: "User", properties: { name: text(), email: text(), passwordHash: text() } });
    const adapter = new BackendAdapter({ backend: secured, models: orm });
    const refused = await adapter.handle(
      { method: "persist", params: { saves: [{ model: "User", record: { uuid: "g1", name: "sneaky" } }, { model: "User", record: { uuid: "u1", passwordHash: "x" } }], removes: [] } as never },
      guest
    );
    expect(refused).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    await secured.persist(admin);
    expect(await store.query(plan(), admin)).toEqual([]);
  });

  it("a HooksBackend or observe() above the policy passes its hidden fields on to the adapter", async () => {
    const { HooksBackend } = await import("./decorators/HooksBackend.js");
    const { observe } = await import("./decorators/ObservabilityBackend.js");
    for (const wrap of [(b: Backend) => new HooksBackend(b, {}), (b: Backend) => observe(b, {})]) {
      const store = new InMemoryBackend();
      const secured = new PolicyBackend(store, policy);
      const orm = new RepositoryManager({ backend: secured, context: admin });
      orm.define({ name: "User", properties: { name: text(), passwordHash: text({ required: true }) } });
      secured.save("User", { uuid: "u1", name: "Ada", passwordHash: "h1" }, admin);
      await secured.persist(admin);
      const adapter = new BackendAdapter({ backend: wrap(secured), models: orm });
      const update = await adapter.handle({ method: "persist", params: { saves: [{ model: "User", record: { uuid: "u1", name: "Ada L." } }], removes: [] } as never }, guest);
      expect(update.ok).toBe(true);
    }
  });
});

describe("a stored value whose keys are called like a filter's", () => {
  it("is data: a guest patches, sets and compares it, though it names a hidden field", async () => {
    const store = new InMemoryBackend();
    const define = (ctx: Context) =>
      new RepositoryManager({ backend: new PolicyBackend(store, policy), context: ctx }).define({ name: "User", properties: { name: text(), rule: embedded<{ path: string; hits: number }>() } });
    const mine = define(guest);
    await define(admin).create({ uuid: "u1", name: "Ada", rule: { path: "email", hits: 1 } });
    expect((await mine.patch("u1", { "rule.hits": inc(1) } as never))!.rule).toEqual({ path: "email", hits: 2 });
    expect((await mine.patch("u1", { rule: { path: "email", hits: 5 } }))!.rule.hits).toBe(5);
    expect(await mine.all().filter(eq("rule", { path: "email", hits: 5 } as never)).count()).toBe(1);
    await expect(mine.patch("u1", { name: set(field("email")) as never })).rejects.toBeInstanceOf(PolicyError);
  });
});

// A store may take two spellings for one uuid: Mongo's ObjectIds are the same in capitals.
describe("a record saved under another spelling of its uuid", () => {
  class Store extends InMemoryBackend {
    private readonly spelled = (where: ExpressionNode): ExpressionNode => JSON.parse(JSON.stringify(where).replace(/"[0-9A-F]{24}"/g, (id) => id.toLowerCase())) as ExpressionNode;
    override query(asked: QueryPlan, ctx: Context) {
      return super.query({ ...asked, where: this.spelled(asked.where) }, ctx);
    }
    override save(model: string, record: JsonObject, ctx: Context, dirty?: readonly string[]) {
      super.save(model, { ...record, uuid: String(record.uuid).toLowerCase() }, ctx, dirty);
    }
    override remove(model: string, record: JsonObject, ctx: Context) {
      super.remove(model, { uuid: String(record.uuid).toLowerCase() }, ctx);
    }
  }
  const [id, capitals] = ["507f1f77bcf86cd799439011", "507F1F77BCF86CD799439011"];

  it("keeps the hidden values, among others that are saved with it", async () => {
    const inner = new Store();
    const backend = new PolicyBackend(inner, policy);
    backend.save("User", { uuid: id, name: "Ada", email: "ada@x", passwordHash: "h1" }, admin);
    await backend.persist(admin);
    let reads = 0;
    const query = inner.query.bind(inner);
    inner.query = (asked, ctx) => (reads++, query(asked, ctx));
    for (let i = 0; i < 100; i++) backend.save("User", { uuid: `new ${i}`, name: "New" }, guest);
    backend.save("User", { uuid: capitals, name: "Ada L." }, guest);
    await backend.persist(guest);
    expect(reads).toBeLessThan(20); // of which record it names, not one for each uuid
    const stored = await query(plan(eq("name", "Ada L.").serialize()), admin);
    expect(stored).toEqual([{ uuid: id, name: "Ada L.", email: "ada@x", passwordHash: "h1" }]);

    for (let i = 0; i < 100; i++) backend.remove("User", { uuid: `new ${i}` }, guest);
    backend.remove("User", { uuid: capitals }, guest);
    await backend.persist(guest);
    expect(await inner.query(plan(), admin)).toEqual([]);
  });
});
