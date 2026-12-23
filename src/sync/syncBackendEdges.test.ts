/** SyncBackend edges: tombstones, identity minting, bookkeeping isolation, and the schema handshake. */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SyncBackend, SyncSchemaError } from "./SyncBackend.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { RemoteSyncTarget } from "./RemoteSyncTarget.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { all, eq } from "../expressions/index.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { MODES, NOTE, open, serve } from "./replicas.testutil.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { QueryPlan } from "../core/QueryPlan.js";
import type { SyncChange } from "../core/SyncTarget.js";
import type { Transport, WireRequest, WireResponse } from "../core/Transport.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const ctx = SYSTEM_CONTEXT;
const plan = (model = "Note"): QueryPlan => ({ model, where: all().serialize(), order: [], paging: { start: 0 } });
const make = (remote: InMemorySyncTarget, nodeId: string, fieldLevel = false) =>
  new SyncBackend({ local: new InMemoryBackend(), remote, nodeId, fieldLevel });

describe.each(MODES)("what a persist over a SyncBackend answers is what the application did [%s]", (mode) => {
  it("removals as removals, with no word of the outbox", async () => {
    const { remote } = serve(mode);
    const ran: string[] = [];
    const told = (what: string) => (model: string, record: { uuid?: unknown }) => void ran.push(`${what} ${model} ${String(record.uuid)}`);
    const sync = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId: "A", fieldLevel: mode === "field", based: mode === "based" });
    const backend = new HooksBackend(sync, { afterSave: told("saved"), afterRemove: told("removed") });
    const notes = new RepositoryManager({ backend }).define({ name: "Note", properties: NOTE });
    for (const uuid of ["n1", "n2", "n3"]) notes.save(notes.createInstance({ uuid, title: uuid === "n3" ? "y" : "x" }));
    await notes.persist();
    await sync.reconcile(ctx);
    expect(ran.splice(0)).toEqual(["saved Note n1", "saved Note n2", "saved Note n3"]);
    expect(await notes.removeWhere(eq("title", "x"))).toBe(2);
    expect(ran.splice(0)).toEqual(["removed Note n1", "removed Note n2"]);
    notes.remove((await notes.get("n3"))!);
    await notes.persist();
    expect(ran.splice(0)).toEqual(["removed Note n3"]);
    expect(await notes.removeWhere(eq("title", "x"))).toBe(0);
  });
});

describe("SyncBackend edges", () => {
  it("mints a uuid for a record saved without one", async () => {
    const a = make(new InMemorySyncTarget(), "A");
    const record = { title: "x" } as Record<string, unknown>;
    a.save("Note", record as never, ctx);
    await a.persist(ctx);
    expect(typeof record.uuid).toBe("string");
    expect((await a.query(plan(), ctx)).map((r) => r.title)).toEqual(["x"]);
  });

  it("replicates a removal as a tombstone that hides the row on the peer and reports a removal event", async () => {
    const server = new InMemorySyncTarget();
    const a = make(server, "A");
    const b = make(server, "B");
    a.save("Note", { uuid: "n1", title: "t" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    expect(await b.query(plan(), ctx)).toHaveLength(1);

    const events: Array<{ kind: string; uuid: string }> = [];
    b.changes((e) => events.push({ kind: e.kind, uuid: e.uuid }), ctx);

    a.remove("Note", { uuid: "n1" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    await b.reconcile(ctx);

    expect(await b.query(plan(), ctx)).toEqual([]);
    expect(await b.count(plan(), ctx)).toBe(0);
    expect(await b.queryUuids(plan(), ctx)).toEqual([]);
    expect(events).toContainEqual({ kind: "removed", uuid: "n1" });
  });

  it("keeps a newer local edit over an older incoming change (local wins)", async () => {
    const server = new InMemorySyncTarget();
    const a = make(server, "A");
    const b = make(server, "B");
    a.save("Note", { uuid: "n1", title: "old" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    // B writes later than A's change, then pulls A's older change: B's value must survive.
    b.save("Note", { uuid: "n1", title: "newer" }, ctx);
    await b.persist(ctx);
    await b.reconcile(ctx);
    expect((await b.query(plan(), ctx))[0]).toMatchObject({ title: "newer" });
    await a.reconcile(ctx);
    expect((await a.query(plan(), ctx))[0]).toMatchObject({ title: "newer" });
  });

  it("does not replicate bookkeeping models", async () => {
    const server = new InMemorySyncTarget();
    const a = make(server, "A");
    const b = make(server, "B");
    a.save("_object_repository_schema_state", { uuid: "s", schemaVersion: 4 } as never, ctx);
    a.save("Note", { uuid: "n1", title: "t" }, ctx);
    await a.persist(ctx);
    await a.reconcile(ctx);
    await b.reconcile(ctx);
    expect(await b.query(plan(), ctx)).toHaveLength(1);
    expect(await b.query(plan("_object_repository_schema_state"), ctx)).toEqual([]);
  });

  it("refuses to sync when the server's handshake says the client is incompatible, every time", async () => {
    const server = new InMemorySyncTarget();
    (server as unknown as { handshake: unknown }).handshake = async () => ({ compatible: false, code: "SCHEMA_TOO_OLD", message: "upgrade" });
    const a = make(server, "A");
    await expect(a.reconcile(ctx)).rejects.toBeInstanceOf(SyncSchemaError);
    await expect(a.reconcile(ctx)).rejects.toBeInstanceOf(SyncSchemaError); // the refusal isn't cached away
  });

  it("remembers a passing handshake and only asks once", async () => {
    const server = new InMemorySyncTarget();
    let asked = 0;
    (server as unknown as { handshake: unknown }).handshake = async () => {
      asked++;
      return { compatible: true };
    };
    const a = make(server, "A");
    await a.reconcile(ctx);
    await a.reconcile(ctx);
    expect(asked).toBe(1);
  });
});

describe.each(MODES)("a server that answers what it likes [%s]", (mode) => {
  const LATER = "001700000000009:000000:srv";
  /** The server's change of a record, as JSON has it. */
  const change = (model: string, record: JsonObject, version = LATER) => {
    const fieldVersions = Object.fromEntries(Object.keys(record).filter((name) => name !== "uuid").map((name) => [name, version]));
    const whole = { model, uuid: record.uuid, kind: "saved", version, record: { ...record, _version: version } };
    return mode === "field" ? { ...whole, fieldVersions } : whole;
  };
  /** A device whose server answers each pull with the next of `pulls` (then nothing), and a push with `push`. */
  const device = (local: InMemoryBackend | SQLiteBackend, pulls: unknown[][], push?: (pushed: SyncChange[]) => object) => {
    const answer = (op: WireRequest) => {
      if (op.method === "handshake") return { basis: "unchecked" };
      if (op.method === "pull") return { changes: pulls.shift() ?? [], cursor: String(9 - pulls.length) };
      const { changes } = op.params as { changes: SyncChange[] };
      return push?.(changes) ?? { acknowledged: changes.map(({ uuid }) => uuid), conflicts: [] };
    };
    const transport: Transport = { request: async (op) => JSON.parse(JSON.stringify({ ok: true, result: answer(op) })) as WireResponse };
    return open(new RemoteSyncTarget(transport), "me", mode, { local });
  };
  const OWN = ["_outbox", "_sync_base", "_sync_state", "_object_repository_migration_log"];

  it.each(OWN.flatMap((own) => [own, own.toUpperCase()]))("writes nothing into %s", async (named) => {
    // SQLite tells no upper case from lower in a table's name.
    const local = new SQLiteBackend(new DatabaseSync(":memory:") as never);
    for (const own of OWN) await local.registerModel(own, []);
    const { sync, notes } = device(local, [[change(named, { uuid: "theirs", title: "x" }), change("Note", { uuid: "n", title: "x" })]]);
    await sync();
    await sync();
    expect((await notes.all().list()).map((note) => note.uuid)).toEqual(["n"]);
    const rows = await Promise.all(OWN.map((own) => local.query(plan(own), ctx)));
    expect(rows.flat().filter(({ uuid }) => String(uuid).includes("theirs"))).toEqual([]);
  });

  it.each(["STALE_BASE", "FORBIDDEN"])("nor from the answer to a push it refuses (%s)", async (code) => {
    const local = new InMemoryBackend();
    const theirs = OWN.map((own) => change(own, { uuid: "theirs" }));
    const { sync, notes } = device(local, [], (pushed) => {
      const rejected = pushed.map(({ model, uuid }, index) => ({ model, uuid, code, message: "", current: theirs[index] }));
      return { acknowledged: [], conflicts: theirs, merged: theirs, rejected };
    });
    for (const own of OWN) await notes.create({ uuid: own, title: "mine" }, { onConflict: "ignore" });
    await sync();
    for (const own of OWN) expect((await local.query(plan(own), ctx)).filter(({ uuid }) => uuid === "theirs")).toEqual([]);
  });

  it.each(["valueOf", "constructor", "toString", "__proto__"])("a field named %s stops no sync, and merges as others do", async (field) => {
    const local = new InMemoryBackend();
    const record = (n: number) => JSON.parse(`{ "uuid": "n", "title": "t${n}", "${field}": "v${n}" }`) as JsonObject;
    const { sync, notes, edit, backend } = device(local, [
      [change("Note", { uuid: "n", title: "t0" }, "001700000000000:000000:srv")],
      [change("Note", record(1), "001700000000001:000000:srv")],
      [change("Note", record(2)), change("Note", { uuid: "o" })]
    ]);
    for (let i = 0; i < 3; i++) await sync();
    const [stored] = await local.query({ ...plan(), where: eq("uuid", "n").serialize() }, ctx);
    expect(Object.entries(stored!)).toContainEqual([field, "v2"]);
    expect(await notes.all().count()).toBe(2);
    // Kept by a build that doesn't declare it, and cleared by one that does.
    await edit("n", { body: "mine" });
    await sync();
    const now = () => local.query({ ...plan(), where: eq("uuid", "n").serialize() }, ctx).then(([row]) => row!);
    if (field !== "__proto__") {
      expect(Object.entries(await now())).toContainEqual([field, "v2"]);
      const { [field]: _gone, ...rest } = await now();
      for (const dirty of [[field], undefined]) backend.save("Note", rest, ctx, dirty);
      await backend.persist(ctx);
      await sync();
      expect(Object.keys(await now())).not.toContain(field);
    }
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it("a version past all time doesn't put the edits made here behind everybody else's", async () => {
    const pushed: string[] = [];
    const versions = ["1e300:0:x", "999999999999999:999999:x", "001700000000000:99999999999999999999999:x", "x:1:x"];
    const pull = versions.map((version, index) => change("Note", { uuid: `n${index}` }, version));
    const { sync, notes, edit } = device(new InMemoryBackend(), [pull], (changes) => {
      pushed.push(...changes.map(({ version }) => version));
      return { acknowledged: changes.map(({ uuid }) => uuid), conflicts: [] };
    });
    await sync();
    const before = Date.now();
    await notes.create({ uuid: "own", title: "a" });
    await sync();
    await edit("own", { title: "b" });
    await sync();
    expect(pushed).toHaveLength(2);
    for (const version of pushed) expect(version).toMatch(/^\d{15}:\d{6}:me$/);
    expect(Math.abs(Number(pushed[1]!.slice(0, 15)) - before)).toBeLessThan(60_000);
  });
});
