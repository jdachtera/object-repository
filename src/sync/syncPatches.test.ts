/**
 * Patches over a replica, outside of a transaction: of many at about the same moment all count, and each goes by the record as it is
 * stored when it is written, whatever a pull has brought meanwhile. In every mode, through hooks and rules too, on stores that answer
 * later. What is queued for the server is what a save of the fields patched queues.
 */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { HooksBackend, type Hooks } from "../backends/decorators/HooksBackend.js";
import { multiWriteBackend } from "../backends/decorators/MultiWriteBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { PolicyBackend, PolicyError } from "../backends/decorators/PolicyBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { all, eq, gte, lt } from "../expressions/index.js";
import {
  array, bigint, boolean, date, decimal, embedded, float, integer, json, nullable, relationToMany, relationToOne, text, vector
} from "../properties/factories.js";
import { ValidationError } from "../properties/schema.js";
import { inc } from "../repository/patch.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { SyncBackend } from "./SyncBackend.js";
import { MODES, type Mode } from "./replicas.testutil.js";

const engines = useEngines("sp_");
withD1(engines);
withReplicaSet(engines);
const model = "sp_counter";
const AUDIT = "sp_audit";
const times = (count: number) => Array.from({ length: count }, (_, i) => i);
let databases = 0;

/** A store in memory that takes a while to answer a read, and to begin a flush. */
function slow(): Backend {
  const store = new InMemoryBackend();
  const later = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
  const query = store.query.bind(store);
  store.query = async (plan, c) => {
    await later();
    const rows = await query(plan, c);
    await later();
    return rows;
  };
  return store;
}
const STORES: Record<string, () => Backend> = {
  IndexedDB: () => new IndexedDBBackend({ name: `patches ${databases++}` }),
  "a slow store": slow
};

/** The layers an application may have over a `SyncBackend`. */
const LAYERS: Record<string, (backend: Backend) => Backend> = {
  "by itself": (backend) => backend,
  "under hooks": (backend) => new HooksBackend(backend, { beforeSave: (_, record) => void (record.twice = Number(record.n) * 2) }),
  "under a policy": (backend) => new PolicyBackend(backend, { read: () => lt("n", 1_000_000), write: () => true, hide: () => ["secret"] }),
  "under a policy over hooks": (backend) => LAYERS["under a policy"]!(LAYERS["under hooks"]!(backend)),
  "under hooks over a policy": (backend) => LAYERS["under hooks"]!(LAYERS["under a policy"]!(backend)),
  observed: (backend) => observe(backend),
  "with a copy": (backend) => multiWriteBackend({ primary: backend, secondaries: [new InMemoryBackend()] })
};

const COUNTER = { name: text(), n: integer(), twice: integer(), secret: text() };
function replica(remote: InMemorySyncTarget, nodeId: string, mode: Mode, { local = new InMemoryBackend() as Backend, wrap = LAYERS["by itself"]! } = {}) {
  const heard: string[] = [];
  const device = new SyncBackend({
    local, remote, nodeId, fieldLevel: mode === "field", based: mode === "based",
    onConflict: ({ uuid }) => void heard.push(`conflict ${uuid}`),
    onRejected: ({ uuid }) => void heard.push(`rejected ${uuid}`)
  });
  const orm = new RepositoryManager({ backend: wrap(device) });
  const counters = orm.define({ name: model, properties: COUNTER });
  const outbox = async () =>
    (await local.query({ model: "_outbox", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx)) as unknown as Array<{ change: { record: JsonObject; version: string; fieldVersions?: Record<string, string> } }>;
  /** The records as they are on the device, and one of them. */
  const rows = () => device.query({ model, where: { type: "all" }, order: [], paging: { start: 0 } }, ctx);
  const stored = async (uuid = "c") => (await rows()).find((row) => row.uuid === uuid) ?? null;
  return { device, local, orm, counters, outbox, rows, stored, heard, sync: () => device.reconcile(ctx) };
}

/** Have `happens` come between the next read of the counters in `local` and its answer. */
function betweenReadAndSave(local: Backend, happens: () => Promise<unknown>): { isOver: boolean } {
  const query = local.query.bind(local);
  const state = { isOver: false };
  local.query = async (plan, c) => {
    const rows = await query(plan, c);
    if (plan.model !== model || state.isOver) return rows;
    state.isOver = true;
    await happens();
    return rows;
  };
  return state;
}

for (const mode of MODES) {
  onEveryEngine(engines, `of patches made at once over a replica all count [${mode}]`, async (local) => {
    const server = new InMemorySyncTarget();
    const [a, b] = [replica(server, "A", mode, { local }), replica(server, "B", mode)];
    await a.orm.ready();
    for (const uuid of ["c", "guarded", "w1", "w2"]) await a.counters.create({ uuid, name: uuid, n: 0, twice: 0 });
    await a.sync();
    await Promise.all(times(40).map(() => a.counters.patch("c", { n: inc(1) })));
    const guarded = await Promise.all(times(12).map(() => a.counters.patch("guarded", { n: inc(1) }, { where: lt("n", 5) })));
    const some = await Promise.all(times(6).map((i) => a.counters.patchWhere(gte("name", i % 2 ? "w1" : "w"), { n: inc(1) })));
    const numbers = (rows: ReadonlyArray<{ uuid?: unknown; n?: unknown }>) => rows.map(({ uuid, n }) => [uuid, n]).sort();
    expect(numbers(await a.rows())).toEqual([["c", 40], ["guarded", 5], ["w1", 6], ["w2", 6]]);
    const returned = await Promise.all(times(6).map(() => a.counters.patch("c", { n: inc(1) }, { returning: true })));
    await a.sync();
    await b.sync();
    const expected = [["c", 46], ["guarded", 5], ["w1", 6], ["w2", 6]];
    for (const { rows, counters } of [a, b]) {
      expect(numbers(await rows())).toEqual(expected);
      expect(numbers(await counters.all().list())).toEqual(expected);
    }
    expect(await a.outbox()).toEqual([]);
    return [guarded.filter(Boolean).length, some, returned.map((one) => [one!.before.n, one!.after.n]).sort(), a.heard, b.heard];
  });
}

for (const mode of MODES) {
  // A store may hand back a value in another form when it looks at the record as it writes: that isn't a record somebody has changed.
  onEveryEngine(engines, `a record of any kind of values is patched over a replica [${mode}]`, async (local) => {
    const device = new SyncBackend({ local, remote: new InMemorySyncTarget(), nodeId: "A", fieldLevel: mode === "field", based: mode === "based" });
    const orm = new RepositoryManager({ backend: new PolicyBackend(device, { write: () => true, hide: () => ["secret"] }) });
    const wide = orm.define({
      name: "sp_wide",
      properties: {
        name: text(), n: integer(), rate: float(), total: decimal({ scale: 2 }), big: bigint(), at: date(), open: boolean(), none: nullable(text()),
        meta: json<Record<string, unknown>>(), info: embedded<Record<string, unknown>>(), tags: array<string>(), at3: vector({ dimensions: 3 }),
        owner: relationToOne({ model: "sp_wide" }), friends: relationToMany({ model: "sp_wide" })
      },
      indexes: [
        { name: "name", fields: [{ path: "name", caseInsensitive: true }], unique: true },
        { name: "words", fields: [{ path: "name" }], text: true, portable: true } as never
      ]
    });
    await orm.ready();
    const made = wide.createInstance({
      uuid: "a", name: "Ünïcode Name", n: 0, rate: 0.1, total: "10.00", big: 12345678901n, at: new Date("2024-02-29T12:00:00.123Z"), open: false,
      none: null, meta: { b: [1, { z: 1, a: null }], a: "x" }, info: { b: 1, 10: 2, 2: { y: 1, x: [1.5, 2] } }, tags: ["b", "a"], at3: [0.1, 0.2, 1e-7]
    } as never);
    made.owner = made as never;
    made.friends = [made] as never;
    await wide.save(made).persist();
    // Fields that the model doesn't declare, too.
    device.save("sp_wide", { uuid: "a", odd: { 2: "x", 1: [0.1, null, { k: "v" }] }, late: 1709208000123, amount: "007", secret: "s" }, ctx, ["odd", "late", "amount", "secret"]);
    await device.persist(ctx);
    await Promise.all(times(5).map(() => wide.patch("a", { n: inc(1), total: inc("0.10"), "info.b": inc(1) } as never)));
    expect(await wide.patchWhere(all(), { n: inc(1), odd: 1 } as never)).toBe(1);
    const [{ _version, _fieldVersions, ...row }] = (await device.query({ model: "sp_wide", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx)) as [JsonObject];
    expect([_version, _fieldVersions !== undefined]).toEqual([expect.any(String), mode === "field"]);
    expect(row).toMatchObject({ n: 6, info: { b: 6 }, late: 1709208000123, amount: "007", secret: "s", odd: 1 });
    return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
  });
}

describe.each(MODES)("patches over a replica [%s]", (mode) => {
  describe.each(Object.keys(STORES))("in %s", (store) => {
    it.each(Object.keys(LAYERS))("all count, also after the sync, and more than one at a time %s", async (layer) => {
      const server = new InMemorySyncTarget();
      const [a, b] = [replica(server, "A", mode, { local: STORES[store]!(), wrap: LAYERS[layer] }), replica(server, "B", mode)];
      await b.counters.create({ uuid: "c", name: "c", n: 0, twice: 0, secret: "s" });
      await b.sync();
      await a.sync();
      const second = new RepositoryManager({ backend: LAYERS[layer]!(a.device) }).define({ name: model, properties: COUNTER });
      const patched = await Promise.all(times(40).map((i) => (i % 4 ? a.counters : second).patch("c", { n: inc(1) }, i % 3 ? {} : { where: lt("n", 1000) })));
      expect(patched.every(Boolean)).toBe(true);
      await a.sync();
      await b.sync();
      const twice = layer.includes("hooks") ? 80 : 0;
      expect(await b.stored()).toMatchObject({ n: 40, name: "c", secret: "s", twice });
      expect(await a.stored()).toMatchObject({ n: 40, name: "c", twice });
      expect([(await a.counters.get("c"))!.n, (await second.get("c"))!.n]).toEqual([40, 40]);
      expect((await server.pull(null, ctx)).changes.at(-1)!.record).toMatchObject({ n: 40, name: "c", secret: "s", twice });
      expect([a.heard, b.heard]).toEqual([[], []]);
    });

    it.each(Object.keys(LAYERS))("go by what a pull brings in between %s", async (layer) => {
      const server = new InMemorySyncTarget();
      const [a, b] = [replica(server, "A", mode, { local: STORES[store]!(), wrap: LAYERS[layer] }), replica(server, "B", mode)];
      await b.counters.create({ uuid: "c", name: "c", n: 1, twice: 2 });
      await b.sync();
      await a.sync();
      const theirs = async (n: number, name: string) => {
        await b.counters.patch("c", { n, name });
        await b.sync();
      };
      const pull = () => betweenReadAndSave(a.local, a.sync);
      await theirs(100, "theirs");
      let pulled = pull();
      expect(await a.counters.patch("c", { n: inc(1) })).toMatchObject({ n: 101, name: "theirs" });
      expect(pulled.isOver).toBe(true);
      const [entry, ...more] = await a.outbox();
      expect(more).toEqual([]);
      expect(entry!.change.record).toMatchObject({ n: 101, name: "theirs", ...(layer.includes("hooks") ? { twice: 202 } : {}) });
      await a.sync();
      await b.sync();
      expect([await a.stored(), await b.stored()]).toMatchObject([{ n: 101, name: "theirs" }, { n: 101, name: "theirs" }]);

      // A guard is held to what is stored by then, and so is a filter.
      for (const patch of [() => a.counters.patch("c", { n: inc(1) }, { where: gte("n", 100) }), () => a.counters.patchWhere(gte("n", 100), { n: inc(1) })]) {
        await theirs(100, "enough");
        await a.sync();
        await theirs(50, "too few");
        pulled = pull();
        expect(Number(await patch())).toBe(0);
        expect(pulled.isOver).toBe(true);
        expect(await a.outbox()).toEqual([]);
        expect(await a.stored()).toMatchObject({ n: 50, name: "too few" });
      }

      // One that is removed isn't brought back.
      await b.counters.removeWhere(eq("uuid", "c"));
      await b.sync();
      pulled = pull();
      expect(await a.counters.patch("c", { n: inc(1) })).toBeNull();
      expect(pulled.isOver).toBe(true);
      expect(await a.outbox()).toEqual([]);
      await a.sync();
      await b.sync();
      expect([await a.stored(), await b.stored(), a.heard, b.heard]).toEqual([null, null, [], []]);
    });
  });

  it("queue what a save of the fields patched queues, and nothing where nothing changes", async () => {
    const server = new InMemorySyncTarget();
    const a = replica(server, "A", mode, { local: STORES.IndexedDB!() });
    await a.counters.create({ uuid: "c", name: "c", n: 1, twice: 2 });
    await a.sync();
    const versions = (await server.pull(null, ctx)).changes[0]!.fieldVersions;
    expect(await a.counters.patch("c", { n: 1 })).toMatchObject({ n: 1 });
    expect(await a.outbox()).toEqual([]);
    expect(await a.counters.patch("c", { n: inc(0), name: "c" }, { returning: true })).toMatchObject({ before: { n: 1 }, after: { n: 1 } });
    expect(await a.counters.patchWhere(eq("name", "c"), { name: "c" })).toBe(1);
    expect(await a.counters.patch("c", { n: inc(1) }, { where: gte("n", 2) })).toBeNull();
    expect(await a.counters.patch("none", { n: inc(1) })).toBeNull();
    await expect(a.counters.patch("c", { n: inc(0.5) })).rejects.toBeInstanceOf(ValidationError);
    expect(await a.outbox()).toEqual([]);

    await a.counters.patch("c", { n: inc(1) });
    const [{ change }, ...more] = (await a.outbox()) as [Awaited<ReturnType<typeof a.outbox>>[number]];
    expect(more).toEqual([]);
    expect(change.record).toMatchObject({ uuid: "c", name: "c", n: 2, twice: 2 });
    if (mode === "field") expect(change.fieldVersions).toEqual({ ...versions, n: change.version });
    // An upsert goes on inserting as a save does, not as `create()`, which gives way.
    await a.counters.upsert(eq("uuid", "new"), { set: { name: "new", n: 1 } });
    await a.counters.create({ uuid: "made", name: "made", n: 1 });
    const inserts = (await a.outbox()).map((row) => [String(row.change.record.uuid), (row as { insert?: string }).insert]);
    expect(new Map(inserts as Array<[string, string]>)).toEqual(new Map([["c", undefined], ["new", undefined], ["made", "fail"]]));
  });

  it("run a hook that writes as a save does: what it writes goes with the patch, once for each", async () => {
    const server = new InMemorySyncTarget();
    const orms: RepositoryManager[] = [];
    const hooks: Hooks = {
      beforeSave: (name, record) => {
        if (name !== model) return;
        const audit = orms[0]!.repository(AUDIT)!;
        audit.save(audit.createInstance({ line: `n is ${record.n as number}` }));
      }
    };
    const a = replica(server, "A", mode, { local: STORES.IndexedDB!(), wrap: (backend) => new HooksBackend(backend, hooks) });
    orms.push(a.orm);
    const audit = a.orm.define({ name: AUDIT, properties: { line: text() } });
    const b = replica(server, "B", mode);
    await b.counters.create({ uuid: "c", name: "c", n: 0, twice: 0 });
    await b.sync();
    await a.sync();
    await b.counters.patch("c", { n: 10 });
    await b.sync();
    const pulled = betweenReadAndSave(a.local, a.sync);
    await Promise.all(times(10).map(() => a.counters.patch("c", { n: inc(1) })));
    expect(pulled.isOver).toBe(true);
    expect((await audit.all().list()).map(({ line }) => line).sort()).toEqual(times(10).map((i) => `n is ${i + 11}`));
  });

  it("are judged by the policy above as saves are", async () => {
    const server = new InMemorySyncTarget();
    const policy = { read: () => lt("n", 100), write: (_: string, record: JsonObject) => Number(record.n) <= 5, hide: () => ["secret"] };
    const a = replica(server, "A", mode, { local: STORES.IndexedDB!(), wrap: (backend) => new PolicyBackend(backend, policy) });
    const b = replica(server, "B", mode);
    for (const [uuid, n] of [["c", 0], ["other", 100]] as const) await b.counters.create({ uuid, name: uuid, n, twice: 0, secret: "s" });
    await b.sync();
    await a.sync();
    const all = await Promise.allSettled(times(8).map(() => a.counters.patch("c", { n: inc(1) })));
    expect(all.map(({ status }) => status)).toEqual(times(8).map((i) => (i < 5 ? "fulfilled" : "rejected")));
    expect((all.at(-1) as PromiseRejectedResult).reason).toBeInstanceOf(PolicyError);
    expect(await a.counters.patch("other", { n: 1 })).toBeNull();
    await expect(a.counters.patch("c", { n: 1 }, { where: eq("secret", "s") })).rejects.toBeInstanceOf(PolicyError);
    await expect(a.counters.patch("c", { secret: "mine" })).rejects.toBeInstanceOf(PolicyError);
    // Handed to somebody else while it is patched.
    await a.sync();
    await b.sync();
    await b.counters.patch("c", { n: 200 });
    await b.sync();
    const pulled = betweenReadAndSave(a.local, a.sync);
    await expect(a.counters.patch("c", { n: 1 })).rejects.toBeInstanceOf(PolicyError);
    expect(pulled.isOver).toBe(true);
    expect(await a.outbox()).toEqual([]);
    await a.sync();
    await b.sync();
    expect(await b.stored()).toMatchObject({ n: 200, secret: "s" });
  });

  it("count beside transactions that patch the same record", async () => {
    const server = new InMemorySyncTarget();
    const [a, b] = [replica(server, "A", mode, { local: STORES.IndexedDB!() }), replica(server, "B", mode)];
    await a.counters.create({ uuid: "c", name: "c", n: 0, twice: 0 });
    const spend = () => a.orm.transaction((tx) => tx.repository<typeof a.counters>(model).patch("c", { n: inc(1), twice: inc(1) }), { retries: 50 });
    await Promise.all(times(20).map((i) => (i % 4 ? a.counters.patch("c", { n: inc(1) }) : spend())));
    await a.sync();
    await b.sync();
    expect([await a.stored(), await b.stored()]).toMatchObject([{ n: 20, twice: 5 }, { n: 20, twice: 5 }]);
  });

  it("count from two tabs over one store, too", async () => {
    const server = new InMemorySyncTarget();
    const name = `patches ${databases++}`;
    const tabs = ["A1", "A2"].map((id) => replica(server, id, mode, { local: new IndexedDBBackend({ name }) }));
    await tabs[0]!.counters.create({ uuid: "c", name: "c", n: 0, twice: 0 });
    await Promise.all(times(30).map((i) => tabs[i % 2]!.counters.patch("c", { n: inc(1) })));
    const b = replica(server, "B", mode);
    for (const { sync } of [...tabs, b]) await sync();
    expect([await tabs[0]!.stored(), await tabs[1]!.stored(), await b.stored()]).toMatchObject([{ n: 30 }, { n: 30 }, { n: 30 }]);
  });

  it("go on after one that fails, and beside saves of the same record", async () => {
    const a = replica(new InMemorySyncTarget(), "A", mode, { local: STORES.IndexedDB!() });
    const counter = (await a.counters.create({ uuid: "c", name: "c", n: 0, twice: 0 })).instance;
    const calls = times(30).map((i) => {
      if (i % 10 === 5) return expect(a.counters.patch("c", { n: inc(0.5) })).rejects.toBeInstanceOf(ValidationError);
      if (i % 10 !== 7) return a.counters.patch("c", { n: inc(1) });
      counter.name = `saved ${i}`;
      return a.counters.save(counter).persist();
    });
    // Saved and not persisted: it goes first, as before any write that is made at once.
    counter.twice = 7;
    a.counters.save(counter);
    await Promise.all(calls);
    await a.counters.persist();
    expect(await a.stored()).toMatchObject({ n: 24, name: "saved 27", twice: 7 });
  });
});
