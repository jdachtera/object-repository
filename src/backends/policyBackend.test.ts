import { describe, it, expect, vi } from "vitest";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import { PolicyBackend, PolicyError, type AccessPolicy } from "./decorators/PolicyBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { all, any, compare, eq, field, inList, lit, lt, neq, not, or } from "../expressions/index.js";
import type { Expression } from "../expressions/Expression.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import type { Context, JsonObject } from "../core/types.js";
import type { QueryPlan, ExpressionNode } from "../core/QueryPlan.js";
import type { PatchOp } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

function ctxFor(id: string): Context {
  return { identity: { id } };
}

// Row-level security: a context may only read and write rows it owns.
const ownerPolicy: AccessPolicy = {
  read: (_model, ctx) => eq("owner", ctx.identity ? ctx.identity.id : "__anonymous__"),
  write: (_model, record, ctx) => !!ctx.identity && record.owner === ctx.identity.id
};

function plan(model: string, where: ExpressionNode = all().serialize()): QueryPlan {
  return { model, where, order: [], paging: { start: 0 } };
}

describe("PolicyBackend (backend level)", () => {
  function seeded() {
    const inner = new InMemoryBackend();
    const backend = new PolicyBackend(inner, ownerPolicy);
    backend.save("Note", { uuid: "n1", owner: "alice", text: "a1" }, ctxFor("alice"));
    backend.save("Note", { uuid: "n2", owner: "alice", text: "a2" }, ctxFor("alice"));
    backend.save("Note", { uuid: "n3", owner: "bob", text: "b1" }, ctxFor("bob"));
    return { backend, inner };
  }

  it("rewrites reads to enforce row-level security", async () => {
    const { backend } = seeded();
    await backend.persist(ctxFor("alice"));

    const aliceNotes = await backend.query(plan("Note"), ctxFor("alice"));
    expect(aliceNotes.map((n) => n.uuid).sort()).toEqual(["n1", "n2"]);

    const bobNotes = await backend.query(plan("Note"), ctxFor("bob"));
    expect(bobNotes.map((n) => n.uuid)).toEqual(["n3"]);
  });

  it("AND-s the policy with the caller's own filter", async () => {
    const { backend } = seeded();
    await backend.persist(ctxFor("alice"));
    const filtered = await backend.query(plan("Note", eq("text", "a1").serialize()), ctxFor("alice"));
    expect(filtered.map((n) => n.uuid)).toEqual(["n1"]);
    // bob can't reach alice's row even by filtering for it
    const denied = await backend.query(plan("Note", eq("text", "a1").serialize()), ctxFor("bob"));
    expect(denied).toEqual([]);
  });

  it("denies writes to records the context does not own", async () => {
    const { backend, inner } = seeded();
    await backend.persist(ctxFor("alice"));
    expect(() => backend.save("Note", { uuid: "x", owner: "alice" }, ctxFor("bob"))).toThrow(PolicyError);
    // A removal is judged by the stored record, whatever the caller says of it, so when it is persisted; an
    // owned one is allowed and reaches the inner store.
    backend.remove("Note", { uuid: "n1", owner: "bob" }, ctxFor("bob"));
    await expect(backend.persist(ctxFor("bob"))).rejects.toThrow(PolicyError);
    backend.remove("Note", { uuid: "n1" }, ctxFor("alice"));
    await backend.persist(ctxFor("alice"));
    expect(await inner.queryUuids(plan("Note"), ctxFor("alice"))).toEqual(["n2", "n3"]);
  });

  it("queryUuids and count are policy-scoped (native count on a counting store, fallback otherwise)", async () => {
    const { backend } = seeded();
    await backend.persist(ctxFor("alice"));
    // queryUuids goes through the same rewrite
    expect((await backend.queryUuids(plan("Note"), ctxFor("alice"))).sort()).toEqual(["n1", "n2"]);
    // in-memory inner isn't a CountingBackend → count falls back to query().length, still scoped
    expect(await backend.count(plan("Note"), ctxFor("alice"))).toBe(2);
    expect(await backend.count(plan("Note"), ctxFor("bob"))).toBe(1);

    // a counting inner (SQLite) → count pushes down through the rewritten plan
    const sql = new PolicyBackend(new SQLiteBackend(new DatabaseSync(":memory:")), ownerPolicy);
    sql.save("Note", { uuid: "s1", owner: "alice" }, ctxFor("alice"));
    sql.save("Note", { uuid: "s2", owner: "bob" }, ctxFor("bob"));
    await sql.persist(ctxFor("alice"));
    expect(await sql.count(plan("Note"), ctxFor("alice"))).toBe(1);
  });

  it("does not leak another context's saved events on the change feed", async () => {
    const inner = new InMemoryBackend();
    const backend = new PolicyBackend(inner, ownerPolicy);
    const aliceListener = vi.fn();
    backend.changes(aliceListener, ctxFor("alice"));

    backend.save("Note", { uuid: "n1", owner: "alice" }, ctxFor("alice"));
    backend.save("Note", { uuid: "n2", owner: "bob" }, ctxFor("bob"));
    await backend.persist(ctxFor("alice"));

    const seen = aliceListener.mock.calls.map((call) => (call[0] as JsonObject).uuid);
    expect(seen).toContain("n1");
    expect(seen).not.toContain("n2");
  });

  it("a rule that throws for one listener keeps the event from it, and fails nobody's write", async () => {
    const backend = new PolicyBackend(new InMemoryBackend(), { ...ownerPolicy, read: (_model, ctx) => eq("owner", ctx.identity!.id) });
    // As a server's own repositories do, defined under the system context to say what the models are.
    const anonymous = vi.fn();
    backend.changes(anonymous, { identity: null });
    const alice = vi.fn();
    backend.changes(alice, ctxFor("alice"));
    backend.save("Note", { uuid: "n1", owner: "alice" }, ctxFor("alice"));
    await backend.persist(ctxFor("alice"));
    expect(anonymous).not.toHaveBeenCalled();
    expect(alice).toHaveBeenCalledTimes(1);
  });

  it("drops removed events under a read policy (can't prove the deleted record was visible)", async () => {
    const inner = new InMemoryBackend();
    const backend = new PolicyBackend(inner, ownerPolicy);
    backend.save("Note", { uuid: "n1", owner: "alice" }, ctxFor("alice"));
    backend.save("Note", { uuid: "n2", owner: "bob" }, ctxFor("bob"));
    await backend.persist(ctxFor("alice"));

    const aliceListener = vi.fn();
    backend.changes(aliceListener, ctxFor("alice"));
    // remove bob's note — a `removed` event carries only model+uuid, so with a read policy in force it
    // must NOT reach alice (leaking that n2 existed and was deleted).
    backend.remove("Note", { uuid: "n2", owner: "bob" }, ctxFor("bob"));
    await backend.persist(ctxFor("bob"));

    const removed = aliceListener.mock.calls.map((c) => c[0] as { kind: string; uuid: string }).filter((e) => e.kind === "removed");
    expect(removed).toEqual([]);
  });
});

describe("PolicyBackend (through the Repository stack)", () => {
  it("scopes a repository's reads/writes to the manager's context", async () => {
    const backend = new PolicyBackend(new InMemoryBackend(), ownerPolicy);

    const aliceOrm = new RepositoryManager({ backend, context: ctxFor("alice") });
    const bobOrm = new RepositoryManager({ backend, context: ctxFor("bob") });

    const aliceNotes = aliceOrm.define({ name: "Note", properties: { owner: text(), text: text() } });
    const bobNotes = bobOrm.define({ name: "Note", properties: { owner: text(), text: text() } });

    aliceNotes.save(aliceNotes.createInstance({ owner: "alice", text: "secret" }));
    await aliceNotes.persist();

    expect(await aliceNotes.all().list()).toHaveLength(1);
    expect(await bobNotes.all().list()).toHaveLength(0); // bob can't see alice's note

    // bob can't forge a note owned by alice
    expect(() => bobNotes.save(bobNotes.createInstance({ owner: "alice", text: "forged" }))).toThrow(
      PolicyError
    );
  });
});

describe("PolicyBackend authorizes the stored row, not just the record a client sends", () => {
  async function seededStore() {
    const inner = new InMemoryBackend();
    inner.save("Note", { uuid: "n1", owner: "alice", text: "a1" }, ctxFor("alice"));
    inner.save("Note", { uuid: "n3", owner: "bob", text: "b1" }, ctxFor("bob"));
    await inner.persist(ctxFor("alice"));
    return { inner, backend: new PolicyBackend(inner, ownerPolicy) };
  }
  const stored = async (inner: InMemoryBackend, uuid: string) =>
    (await inner.query(plan("Note", eq("uuid", uuid).serialize()), ctxFor("alice")))[0];

  it("refuses to take over another tenant's row by writing a record that claims to be your own", async () => {
    const { inner, backend } = await seededStore();
    backend.save("Note", { uuid: "n1", owner: "bob", text: "mine now" }, ctxFor("bob"));
    await expect(backend.persist(ctxFor("bob"))).rejects.toThrow(PolicyError);
    expect(await stored(inner, "n1")).toMatchObject({ owner: "alice", text: "a1" });
  });

  it("refuses a patch of the uuid, which would write one's own row over another tenant's", async () => {
    const { inner, backend } = await seededStore();
    const move: Record<string, PatchOp> = { uuid: { kind: "set", value: "n1" } };
    for (const secured of [backend, new PolicyBackend(inner, { read: ownerPolicy.read })]) {
      await expect(secured.patchMany!("Note", eq("uuid", "n3").serialize(), move, ctxFor("bob"))).rejects.toThrow(PolicyError);
      await expect(secured.patch!("Note", "n3", move, ctxFor("bob"))).rejects.toThrow(PolicyError);
    }
    expect(await stored(inner, "n1")).toMatchObject({ owner: "alice", text: "a1" });
  });

  it("refuses to delete another tenant's row", async () => {
    const { inner, backend } = await seededStore();
    backend.remove("Note", { uuid: "n1", owner: "bob" }, ctxFor("bob"));
    await expect(backend.persist(ctxFor("bob"))).rejects.toThrow(PolicyError);
    expect(await stored(inner, "n1")).toBeDefined();
  });

  it("refuses a uuid that isn't a string, which every store would stringify to a real row", async () => {
    const { inner, backend } = await seededStore();
    // `String(["n1"])` is "n1": a delete by it would reach alice's row without its stored-row check.
    expect(() => backend.remove("Note", { uuid: ["n1"], owner: "bob" } as never, ctxFor("bob"))).toThrow(PolicyError);
    expect(() => backend.save("Note", { uuid: ["n1"], owner: "bob" } as never, ctxFor("bob"))).toThrow(PolicyError);
    expect(() => backend.remove("Note", { owner: "bob" } as never, ctxFor("bob"))).toThrow(PolicyError);
    await backend.persist(ctxFor("bob"));
    expect(await stored(inner, "n1")).toMatchObject({ owner: "alice" });
  });

  it("refuses the whole batch, so a legitimate write queued with it doesn't slip through", async () => {
    const { inner, backend } = await seededStore();
    backend.save("Note", { uuid: "n3", owner: "bob", text: "b1 edited" }, ctxFor("bob"));
    backend.save("Note", { uuid: "n1", owner: "bob", text: "mine now" }, ctxFor("bob"));
    await expect(backend.persist(ctxFor("bob"))).rejects.toThrow(PolicyError);
    expect(await stored(inner, "n3")).toMatchObject({ text: "b1" });
  });

  it("still lets a tenant update its own rows and insert new ones", async () => {
    const { inner, backend } = await seededStore();
    backend.save("Note", { uuid: "n3", owner: "bob", text: "b1 edited" }, ctxFor("bob"));
    backend.save("Note", { uuid: "n9", owner: "bob", text: "new" }, ctxFor("bob"));
    await backend.persist(ctxFor("bob"));
    expect(await stored(inner, "n3")).toMatchObject({ text: "b1 edited" });
    expect(await stored(inner, "n9")).toMatchObject({ owner: "bob" });
  });

  it("refuses a non-string uuid at the transport, before it reaches any store", async () => {
    const { BackendAdapter } = await import("../transport/BackendAdapter.js");
    const { inner, backend } = await seededStore();
    const adapter = new BackendAdapter({ backend, models: null });
    const response = await adapter.handle(
      { method: "persist", params: { saves: [], removes: [{ model: "Note", record: { uuid: ["n1"], owner: "bob" } }] } } as never,
      ctxFor("bob")
    );
    expect(response).toMatchObject({ ok: false, error: { code: "INVALID_RECORD" } });
    expect(await stored(inner, "n1")).toMatchObject({ owner: "alice" });
  });

  it("closes the takeover over the transport, where the client chooses the uuid", async () => {
    const { BackendAdapter } = await import("../transport/BackendAdapter.js");
    const { InProcessTransport } = await import("../transport/InProcessTransport.js");
    const { RemoteBackend } = await import("../transport/RemoteBackend.js");
    const { inner, backend } = await seededStore();
    const asBob = new InProcessTransport(new BackendAdapter({ backend, models: null })); // the caller's context reaches the adapter
    const remote = new RemoteBackend(asBob, inner.capabilities);
    remote.save("Note", { uuid: "n1", owner: "bob", text: "mine now" }, ctxFor("bob"));
    await expect(remote.persist(ctxFor("bob"))).rejects.toThrow();
    expect(await stored(inner, "n1")).toMatchObject({ owner: "alice" });
  });
});

const engines = useEngines("plb_");
onEveryEngine(engines, "a rule that compares with what the context doesn't hold gives nobody the records without a value", async (backend) => {
  const nobody: Context = { identity: null };
  const own = (ctx: Context) => ctx.identity?.id as never;
  const rules: Record<string, (ctx: Context) => Expression> = {
    eq: (ctx) => eq("owner", own(ctx)),
    in: (ctx) => inList("owner", [own(ctx)]),
    "beside another": (ctx) => or(eq("n", 1), eq("owner", own(ctx))),
    "a value": (ctx) => compare(field("owner"), "=", lit(own(ctx))),
    "no number": (ctx) => lt("n", Number(own(ctx))),
    "neq, no number": (ctx) => neq("n", Number(own(ctx))),
    "not": (ctx) => not(eq("owner", own(ctx))),
    "an element": (ctx) => any("tags", eq("of", own(ctx)))
  };
  const answers: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(rules)) {
    const policy: AccessPolicy = { read: (_model, ctx) => rule(ctx), write: () => true };
    const orm = new RepositoryManager({ backend: new PolicyBackend(backend, policy), context: nobody });
    const notes = orm.define({ name: "plb_note", properties: { owner: text(), n: integer() } });
    await orm.ready();
    if (name === "eq") {
      const records: JsonObject[] = [{ uuid: "a", owner: "ann", n: 1 }, { uuid: "b", n: 2 }, { uuid: "c" }];
      for (const record of records) backend.save("plb_note", { ...record, tags: [{ is: "x" }] }, nobody);
      await backend.persist(nobody);
    }
    answers[name] = [(await notes.all().sort("uuid").list()).map((note) => note.uuid).join(), await notes.all().count()];
  }
  expect(answers).toEqual({
    eq: ["", 0],
    in: ["", 0],
    "beside another": ["a", 1],
    "a value": ["", 0],
    "no number": ["", 0],
    "neq, no number": ["a,b,c", 3],
    not: ["a,b,c", 3],
    "an element": ["", 0]
  });
  return answers;
});
