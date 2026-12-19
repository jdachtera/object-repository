/**
 * `patch` and `patchWhere` over a transport. A server whose store patches in place lists `patchMany`
 * in its handshake, and a client then sends a patch as one request, which the server runs as a
 * compare-and-set and checks against its own model and policy. Before, the client read the record and
 * wrote it back in a second request, so two clients at once lost an `inc`, and a guard (a spend cap, a
 * version claim) could let both through.
 */
import { describe, it, expect } from "vitest";
import type { StandardSchemaV1 } from "../core/standardSchema.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { PolicyBackend, PolicyError } from "../backends/decorators/PolicyBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { eq, lte } from "../expressions/builders.js";
import { field, add } from "../expressions/values.js";
import { inc, push, set } from "../repository/patch.js";
import { ValidationError } from "../properties/schema.js";
import { SYSTEM_CONTEXT, type Context } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import { array } from "../properties/factories.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const atMost = (max: number): StandardSchemaV1<unknown, number> => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (v) => (typeof v === "number" && Number.isInteger(v) && v <= max ? { value: v } : { issues: [{ message: `at most ${max}` }] })
  }
});

const properties = { owner: text(), n: integer({ default: 0 }), used: integer({ default: 0 }), ver: integer({ default: 0 }), tags: array<string>(), stock: integer({ schema: atMost(5), default: 0 }) };

/** A server over `store`, and a factory of clients — each its own manager, as separate processes are. */
async function setup(store: Backend, options: { wrap?: (backend: Backend) => Backend; handshake?: boolean } = {}) {
  const server = new RepositoryManager({ backend: store });
  const accounts = server.define({ name: "acct", properties });
  await server.ready();
  await accounts.create({ uuid: "a", owner: "ann" });
  await accounts.create({ uuid: "b", owner: "bob" });
  const adapter = new BackendAdapter({ backend: options.wrap ? options.wrap(store) : store, models: server });
  const client = async (ctx: Context = SYSTEM_CONTEXT) => {
    const remote = new RemoteBackend(new InProcessTransport(adapter), store.capabilities);
    const orm = new RepositoryManager({ backend: remote, context: ctx });
    const repo = orm.define({ name: "acct", properties });
    if (options.handshake !== false) await remote.handshake(orm.fingerprint(), ctx);
    return { repo, remote };
  };
  return { accounts, client };
}

async function race(store: Backend, handshake = true) {
  const { accounts, client } = await setup(store, { handshake });
  const clients = await Promise.all(Array.from({ length: 20 }, () => client()));
  await Promise.all(clients.map(({ repo }) => repo.patch("a", { n: inc(1) })));
  // A spend cap: 20 clients each try to spend 10 of 60.
  const spent = await Promise.all(clients.map(({ repo }) => repo.patch("a", { used: inc(10) }, { where: lte("used", 50) })));
  // A version claim: only one of 20 moves ver 0 → 1.
  const claimed = await Promise.all(clients.map(({ repo }) => repo.patch("b", { ver: set(1) }, { where: eq("ver", 0) })));
  // A field with a schema of its own is checked in JS on the client; its write is a compare-and-set.
  const stocked = await Promise.allSettled(clients.map(({ repo }) => repo.patch("b", { stock: inc(1) })));
  await Promise.all(clients.slice(0, 5).map(({ repo }, i) => repo.patch("b", { tags: push(`t${i}`) })));
  const [a, b] = await Promise.all([accounts.get("a"), accounts.get("b")]).then((rows) => rows.map((row) => structuredClone(row)));
  return {
    n: a!.n,
    used: a!.used,
    spent: spent.filter(Boolean).length,
    claimed: claimed.filter(Boolean).length,
    ver: b!.ver,
    stock: b!.stock,
    stockRefused: stocked.filter((outcome) => outcome.status === "rejected" && outcome.reason instanceof ValidationError).length,
    tags: [...b!.tags!].sort()
  };
}

const wanted = { n: 20, used: 60, spent: 6, claimed: 1, ver: 1, stock: 5, stockRefused: 15, tags: ["t0", "t1", "t2", "t3", "t4"] };

describe("patch over a transport", () => {
  it("is one request the server runs atomically (in-memory store)", async () => {
    expect(await race(new InMemoryBackend())).toEqual(wanted);
  });

  it("is one request the server runs atomically (SQLite store)", async () => {
    expect(await race(new SQLiteBackend(new DatabaseSync(":memory:")))).toEqual(wanted);
  });

  it("is listed in the handshake only where the store patches in place", async () => {
    const { client } = await setup(new InMemoryBackend());
    expect(typeof (await client()).remote.patchMany).toBe("function");
    const bare = await setup(new InMemoryBackend(), { handshake: false });
    expect((await bare.client()).remote.patchMany).toBeUndefined(); // no handshake: read-then-write, as before
  });

  it("holds a computed value to the server's model, whatever the client declares", async () => {
    const { accounts, client } = await setup(new InMemoryBackend());
    const { remote } = await client();
    // A client whose model has no limit on `stock` sends the inc as it is; the server refuses it.
    await remote.patch!("acct", "b", { stock: { kind: "inc", by: 9 } }, SYSTEM_CONTEXT).then(
      () => expect.fail("refused"),
      (error) => expect(error).toBeInstanceOf(ValidationError)
    );
    expect((await accounts.get("b"))!.stock).toBe(0);
  });

  it("refuses ops the server's model can't take", async () => {
    const { client } = await setup(new InMemoryBackend());
    const { remote } = await client();
    const patch = (ops: Record<string, unknown>) => remote.patchMany!("acct", { type: "all" }, ops as never, SYSTEM_CONTEXT).then(() => "ok", (error: Error) => error.message);
    expect(await patch({ nope: { kind: "set", value: 1 } })).toMatch(/isn't a stored field/);
    expect(await patch({ uuid: { kind: "set", value: "x" } })).toMatch(/can't be patched/);
    expect(await patch(JSON.parse('{"__proto__":{"kind":"set","value":{"polluted":true}}}'))).toMatch(/can't be patched/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(await patch({ n: { kind: "inc", by: "abc" } })).not.toBe("ok");
    expect(await patch({ n: { kind: "frobnicate" } })).toMatch(/isn't a patch op/);
    expect(await patch({})).toMatch(/ops by field/);
  });

  it("under a policy: only readable rows, no hidden fields, and the write rule judges before and after", async () => {
    const policy = new (class {
      read = (_model: string, ctx: Context) => eq("owner", ctx.identity?.id ?? "-");
      write = (_model: string, record: Record<string, unknown>, ctx: Context) => record.owner === ctx.identity?.id && (record.used as number) <= 30;
      hide = () => ["ver"];
    })();
    const { accounts, client } = await setup(new InMemoryBackend(), { wrap: (store) => new PolicyBackend(store, policy) });
    const ann = (await client({ identity: { id: "ann" } })).repo;
    expect(await ann.patchWhere(eq("owner", "bob"), { n: inc(1) })).toBe(0); // bob's row: not visible
    expect((await accounts.get("b"))!.n).toBe(0);
    await ann.patch("a", { used: inc(20) });
    await expect(ann.patch("a", { used: inc(20) })).rejects.toBeInstanceOf(PolicyError); // 40 > 30 after
    await expect(ann.patch("a", { ver: set(5) })).rejects.toThrow(/denied|ver/);
    await expect(ann.patch("a", { owner: set("bob") })).rejects.toBeInstanceOf(PolicyError); // after: not ann's
    expect(structuredClone(await accounts.get("a"))).toMatchObject({ owner: "ann", used: 20, ver: 0 });
    // A computed value reading another field.
    await ann.patch("a", { n: add(field("n"), field("used")) });
    expect((await accounts.get("a"))!.n).toBe(20);
  });

  it("the client's identity map takes the patched values", async () => {
    const { client } = await setup(new InMemoryBackend());
    const { repo } = await client();
    const held = (await repo.get("a"))!;
    await repo.patch("a", { n: inc(3) });
    expect(held.n).toBe(3);
    expect((await repo.all().list()).find((row) => row.uuid === "a")!.n).toBe(3);
  });
});

describe("upsert over a transport", () => {
  const people = { email: text({ unique: true }), name: text(), visits: integer({ default: 0 }), owner: text() };

  async function upsertSetup(store: Backend, options: { handshake?: boolean; wrap?: (backend: Backend) => Backend } = {}) {
    const server = new RepositoryManager({ backend: store });
    const stored = server.define({ name: "person", properties: people });
    await server.ready();
    const adapter = new BackendAdapter({ backend: options.wrap ? options.wrap(store) : store, models: server });
    const client = async (ctx: Context = SYSTEM_CONTEXT) => {
      const remote = new RemoteBackend(new InProcessTransport(adapter), store.capabilities);
      const orm = new RepositoryManager({ backend: remote, context: ctx });
      const repo = orm.define({ name: "person", properties: people });
      if (options.handshake !== false) await remote.handshake(orm.fingerprint(), ctx);
      return { repo, remote };
    };
    return { stored, client };
  }

  async function racingUpserts(store: Backend, handshake = true) {
    const { stored, client } = await upsertSetup(store, { handshake });
    const clients = await Promise.all(Array.from({ length: 20 }, () => client()));
    const outcomes = await Promise.allSettled(clients.map(({ repo }, i) => repo.upsert(eq("email", "x@y"), { set: { name: `n${i}` }, setOnInsert: { owner: "ann" } })));
    const rows = await stored.all().list();
    return { failed: outcomes.filter((outcome) => outcome.status === "rejected").length, records: rows.length, owner: rows[0]?.owner };
  }

  it("racing clients on a unique key end with one record, none of them refused", async () => {
    expect(await racingUpserts(new InMemoryBackend())).toEqual({ failed: 0, records: 1, owner: "ann" });
    expect(await racingUpserts(new SQLiteBackend(new DatabaseSync(":memory:")))).toEqual({ failed: 0, records: 1, owner: "ann" });
  });

  it("is listed in the handshake, and checked against the server's model", async () => {
    const { client } = await upsertSetup(new InMemoryBackend());
    const { remote } = await client();
    expect(typeof remote.upsert).toBe("function");
    await expect(remote.upsert!("person", { type: "all" }, { visits: "many" }, { uuid: "p1", email: "a@b" }, SYSTEM_CONTEXT)).rejects.toBeInstanceOf(ValidationError);
  });

  it("under a policy: a key held by a record the caller can't see is a conflict, not an overwrite", async () => {
    const policy = { read: (_model: string, ctx: Context) => eq("owner", ctx.identity?.id ?? "-"), write: (_model: string, record: Record<string, unknown>, ctx: Context) => record.owner === ctx.identity?.id };
    const { stored, client } = await upsertSetup(new InMemoryBackend(), { wrap: (store) => new PolicyBackend(store, policy) });
    await stored.create({ uuid: "bobs", email: "bob@x", name: "Bob", owner: "bob" });
    const ann = (await client({ identity: { id: "ann" } })).repo;
    await expect(ann.upsert(eq("email", "bob@x"), { set: { name: "mine" }, setOnInsert: { owner: "ann" } })).rejects.toThrow(/unique|Unique/);
    expect((await stored.get("bobs"))!.name).toBe("Bob");
    const mine = await ann.upsert(eq("email", "ann@x"), { set: { name: "Ann" }, setOnInsert: { owner: "ann" } });
    expect(mine).toMatchObject({ email: "ann@x", name: "Ann", owner: "ann" });
  });
});
