/**
 * A write under an access policy is judged by the record it replaces, as that is when it is written, and by what it makes
 * of it: another client's write between the two is not undone, and no rule is passed with a record that isn't the one
 * stored. On every engine, whatever shape a caller gives its request.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { ObjectId } from "mongodb";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { MongoBackend, objectIdIdentity, type MongoDatabase } from "./mongo/MongoBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import { HooksBackend } from "./decorators/HooksBackend.js";
import { multiWriteBackend } from "./decorators/MultiWriteBackend.js";
import { observe } from "./decorators/ObservabilityBackend.js";
import { PolicyBackend, type AccessPolicy } from "./decorators/PolicyBackend.js";
import { eq, neq } from "../expressions/index.js";
import { array, bigint, boolean, date, decimal, embedded, float, integer, nullable, text, vector } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import type {
  Backend, ChangeEvent, FieldSpec, IndexSpec, InsertMode, MultiPatchingBackend, PatchOp, PersistedChange, SchemaAwareBackend
} from "../core/Backend.js";
import type { QueryPlan } from "../core/QueryPlan.js";
import { SYSTEM_CONTEXT as system, type Context, type JsonObject } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("prj_");
withD1(engines);
withReplicaSet(engines);

const model = "prj_user";
const FIELDS: FieldSpec[] = [
  { name: "tenant", type: "text" },
  { name: "name", type: "text" },
  { name: "email", type: "text" },
  { name: "locked", type: "boolean" },
  { name: "suspended", type: "boolean" },
  { name: "visibility", type: "text" },
  { name: "confidential", type: "boolean" }
];
const UNIQUE: IndexSpec[] = [{ name: "prj_email", fields: [{ path: "email" }], unique: true }];
const tenant = (name: string): Context => ({ identity: { id: `user of ${name}` }, scope: { tenant: name } });
const mallory = tenant("a");

/** Nothing confidential, and no draft, may be public or shared. */
const leaks = (record: JsonObject) =>
  (record.visibility === "public" || record.shared === true) && (record.confidential === true || record.draft === true);

/** The policy of docs/deployment.md, with a flag that ends all writing, and one the caller doesn't see. */
const policy: AccessPolicy = {
  read: (_model, ctx) => (ctx === system ? null : eq("tenant", String(ctx.scope?.tenant))),
  write: (_model, record, ctx) => ctx === system || (record.tenant === ctx.scope?.tenant && record.locked !== true && !leaks(record)),
  hide: (_model, ctx) => (ctx === system ? null : ["suspended"])
};

const flags = { locked: false, suspended: false, visibility: "private", confidential: false };
const mine = { uuid: "m", tenant: "a", name: "m", email: "m@x", ...flags };

const everything = (of: string): QueryPlan => ({ model: of, where: { type: "all" }, order: [], paging: { start: 0 } });

async function open(store: Backend, seed: JsonObject[] = [mine], wrap: (store: Backend) => Backend = (inner) => inner) {
  await (store as Backend & SchemaAwareBackend).registerModel(model, UNIQUE, FIELDS);
  const put = async (...records: JsonObject[]) => {
    for (const record of records) store.save(model, { ...record }, system);
    await store.persist(system);
  };
  await put(...seed);
  /** What another client writes once the policy has read what it judges by; at each of its reads in turn. */
  const between: Array<() => Promise<unknown>> = [];
  const query = store.query.bind(store);
  store.query = async (plan, ctx) => {
    const rows = await query(plan, ctx);
    if (ctx !== system) await between.shift()?.();
    return rows;
  };
  const secured = new PolicyBackend(wrap(store), policy);
  const rows = async () => Object.fromEntries((await query(everything(model), system)).map(({ uuid, ...row }) => [String(uuid), row]));
  const flush = (ctx = mallory) =>
    secured.persist(ctx).then(
      // (Several saves of one record are one on SQL.)
      ({ saved, removed }) => {
        const told = (how: string, changes: PersistedChange[]) => changes.map(({ record }) => `${how} ${String(record.uuid)}`);
        return [...new Set([...told("saved", saved), ...told("removed", removed)])].sort();
      },
      (error: { code?: string }) => String(error.code ?? error)
    );
  return { secured, put, between, rows, flush };
}

/** What a caller sends of a record of its own: without what is hidden from it. */
const sent = { uuid: "m", tenant: "a", name: "mallory", email: "m@x", locked: false, visibility: "private", confidential: false };
type Send = (secured: Backend, record: JsonObject) => void;
const save = (dirty?: string[], insert?: InsertMode): Send => (secured, record) =>
  secured.save(model, { ...record }, mallory, dirty, insert);
const named = eq("name", "m").serialize();
const remove: Send = (secured, { uuid }) => secured.remove(model, { uuid: uuid! }, mallory);
const both = (...sends: Send[]): Send => (secured, record) => sends.forEach((send) => send(secured, record));
const other: Send = (secured) => secured.save(model, { ...sent, uuid: "n", email: "n@x" }, mallory);

const shapes: Record<string, Send> = {
  "a save": save(),
  "a save of some fields": save(["name", "locked", "tenant"]),
  "a save beside others": both(other, save()),
  "two saves of the record": both(save(), save(["name"])),
  "a save, and an insert that gives way": both(save(undefined, "ignore"), save()),
  "a removal": remove,
  "a removal beside others": both(other, remove),
  "a save and a removal": both(save(), remove),
  "a removal on a condition": (secured, { uuid }) => secured.remove(model, { uuid: uuid! }, mallory, named),
  "a removal that has to go through": (secured, { uuid }) => secured.remove(model, { uuid: uuid! }, mallory, named, "fail")
};
const changes: Record<string, JsonObject> = {
  locked: { locked: true },
  "handed to another tenant": { tenant: "b" },
  suspended: { suspended: true }
};

for (const [shape, send] of Object.entries(shapes)) {
  onEveryEngine(engines, `what comes between the judging and the write isn't undone: ${shape}`, async (store) => {
    const { secured, put, between, rows, flush } = await open(store);
    const out: unknown[] = [];
    for (const [change, fields] of Object.entries(changes)) {
      for (const at of [0, 1, 2]) { // after the first, the second, the third read of the policy's
        await put(mine);
        between.splice(0, between.length, ...Array.from({ length: at }, () => async () => {}), () => put({ ...mine, ...fields }));
        send(secured, sent);
        const outcome = await flush();
        const came = between.length === 0;
        between.length = 0;
        const stored = (await rows()).m;
        if (!came) break; // it reads no further
        const refused = change !== "suspended"; // (that one is hidden: the write goes through, and leaves it)
        if (refused || stored) {
          const wanted = [refused ? "FORBIDDEN" : expect.any(Array), expect.objectContaining(fields)];
          expect([change, at, outcome, stored]).toEqual([change, at, ...wanted]);
        }
        out.push([change, at, outcome, stored?.name ?? null]);
      }
    }
    expect(out.length).toBeGreaterThanOrEqual(3);
    return out;
  });
}

const fresh: Record<string, Send> = {
  "a save": save(),
  "a save of some fields": save(["name", "tenant"]),
  "two saves": both(save(), save(["name"])),
  "an insert that gives way, and a save": both(save(undefined, "ignore"), save()),
  "a removal": remove,
  "an insert that gives way, and a removal": both(save(undefined, "ignore"), remove),
  "a removal, and a save": both(remove, save())
};
for (const [shape, send] of Object.entries(fresh)) {
  onEveryEngine(engines, `a record someone else creates between the judging and the write is left alone: ${shape}`, async (store) => {
    const { secured, put, between, rows, flush } = await open(store, []);
    const theirs = { ...mine, tenant: "b", name: "theirs", email: "b@x" };
    const outcomes: unknown[] = [];
    for (const at of [0, 1, 2]) {
      between.splice(0, between.length, ...Array.from({ length: at }, () => async () => {}), () => put(theirs));
      send(secured, sent);
      outcomes.push(await flush());
      const came = between.length === 0;
      between.length = 0;
      if (came) expect((await rows()).m).toMatchObject({ tenant: "b", name: "theirs" });
      store.remove(model, { uuid: "m" }, system);
      await store.persist(system);
      if (!came) break;
    }
    return outcomes;
  });
}

onEveryEngine(engines, "a record created meanwhile that the caller may write is saved over, as ever", async (store) => {
  const { secured, put, between, rows, flush } = await open(store, []);
  between.push(() => put({ ...mine, suspended: true }));
  save()(secured, sent);
  const outcome = await flush();
  expect(await rows()).toMatchObject({ m: { name: "mallory", suspended: true } });
  return [outcome, await rows()];
});

onEveryEngine(engines, "a record removed meanwhile comes back as the caller's own, without what was hidden from it", async (store) => {
  const { secured, put, between, rows, flush } = await open(store, []);
  for (const at of [0, 1]) {
    await put({ ...mine, suspended: true });
    between.push(...Array.from({ length: at }, () => async () => {}), async () => {
      store.remove(model, { uuid: "m" }, system);
      await store.persist(system);
    });
    save()(secured, sent);
    const outcome = await flush();
    const { m } = await rows();
    expect([at, outcome, m!.name, m!.suspended ?? null]).toEqual([at, ["saved m"], "mallory", null]);
  }
});

it("a caller that may add records and read none adds one", async () => {
  const secured = new PolicyBackend(new InMemoryBackend(), { read: () => { throw new Error("not for you"); }, write: () => true });
  secured.save(model, { ...sent }, mallory);
  expect((await secured.persist(mallory)).saved).toHaveLength(1);
  secured.save(model, { ...sent }, mallory);
  await expect(secured.persist(mallory)).rejects.toThrow("not for you");
});

onEveryEngine(engines, "the caller's own create() of a record that is there is refused as ever, whatever goes with it", async (store) => {
  const { secured, flush, rows } = await open(store);
  save(undefined, "fail")(secured, sent);
  other(secured, sent);
  const refused = [await flush()];
  save()(secured, { ...sent, uuid: "k", email: "m@x" }); // a unique value that is taken
  refused.push(await flush());
  expect(refused).toEqual(["UNIQUE_CONSTRAINT", "UNIQUE_CONSTRAINT"]);
  save(undefined, "ignore")(secured, sent);
  other(secured, sent);
  return [refused, await flush(), await rows()];
});

onEveryEngine(engines, "values a batch hands on, and what it tells of, are as without a policy", async (store) => {
  const told: string[] = [];
  const { secured, flush, rows } = await open(store, [mine, { ...mine, uuid: "n", email: "n@x" }, { ...mine, uuid: "o", email: "o@x" }]);
  store.changes(({ kind, uuid, record }: ChangeEvent) => told.push(`${kind} ${uuid} ${String(record?.email ?? "")}`), system);
  const put = (uuid: string, email: string, dirty?: string[]) => secured.save(model, { ...sent, uuid, email }, mallory, dirty);
  const out: unknown[] = [];
  // Each takes what one before it gives up: a stored record's value for a new one, too, whether or not its fields are named.
  put("m", "m2@x");
  put("new", "m@x");
  out.push(await flush());
  put("n", "n2@x", ["email"]);
  put("newer", "n@x");
  put("newer", "n3@x");
  put("newest", "n@x");
  put("o", "n2@x", ["email"]);
  out.push(await flush()); // one that is held still
  put("o", "o2@x", ["email"]);
  put("n", "o@x", ["email"]);
  put("fresh", "n@x");
  secured.remove(model, { uuid: "m" }, mallory);
  out.push(await flush());
  expect(out[1]).toBe("UNIQUE_CONSTRAINT");
  return [out, told, Object.entries(await rows()).map(([uuid, { email }]) => [uuid, email]).sort()];
}, 120_000, { "Postgres (pg-mem)": "pg-mem writes the rows of one statement in an order of its own" });

describe("a save is judged by what it makes of the record", () => {
  onEveryEngine(engines, "one of some fields, by the stored values of the others", async (store) => {
    const kept = { ...mine, confidential: true, draft: true, meta: { level: 5, notes: "x" } }; // (the last two no column of their own)
    const { secured, rows, flush, put } = await open(store, [kept]);
    const heard: unknown[] = [];
    secured.changes(({ record }) => heard.push([record?.visibility, record?.confidential]), mallory);
    const out: unknown[] = [];
    // Nothing confidential may be public: each says that the record isn't, and publishes it.
    const sly: Record<string, Send> = {
      "by naming the one field": (s) => s.save(model, { ...sent, visibility: "public" }, mallory, ["visibility"]),
      "by a second save that carries it": both(
        (s) => s.save(model, { ...sent }, mallory, ["visibility"]),
        (s) => s.save(model, { ...sent, visibility: "public" }, mallory, ["name"])
      ),
      "in two saves": both(
        (s) => s.save(model, { ...sent, visibility: "public" }, mallory, ["name"]),
        (s) => s.save(model, { ...sent, visibility: "public" }, mallory, ["visibility"])
      ),
      "by an insert that gives way": both(
        save(undefined, "ignore"),
        (s) => s.save(model, { ...sent, visibility: "public" }, mallory, ["visibility"])
      ),
      "by a field that is stored along with another": (s) => s.save(model, { ...sent, shared: true, draft: false }, mallory, ["meta"])
    };
    for (const [how, send] of Object.entries(sly)) {
      send(secured, sent);
      out.push([how, await flush()]);
      const { m } = await rows();
      expect([how, leaks(m!)]).toEqual([how, false]);
      await put(kept);
    }
    // A path into a field is that field: no part of it goes by unseen.
    secured.save(model, { ...sent, meta: { level: 1 } }, mallory, ["meta.level"]);
    out.push(await flush(), (await rows()).m!.meta);
    expect(out.at(-1)).toEqual({ level: 1 });
    await put(kept);
    // What it is told, and others hear, is what is stored.
    heard.length = 0;
    secured.save(model, { ...sent, name: "new", email: "stale@x" }, mallory, ["name"]);
    const { saved } = await secured.persist(mallory);
    const { suspended: _hidden, ...seen } = kept;
    expect([saved.map(({ record }) => record), heard]).toEqual([[{ ...seen, name: "new" }], [["private", true]]]);
    expect((await rows()).m).toMatchObject({ name: "new", email: "m@x", suspended: false });
    return out;
  });

  it("with the values hidden from the caller", async () => {
    const store = new InMemoryBackend();
    const write: AccessPolicy["write"] = (_model, record) => !(record.flagged === true && record.visibility === "public");
    const secured = new PolicyBackend(store, { hide: () => ["flagged"], write });
    store.save(model, { uuid: "m", visibility: "private", flagged: true }, system);
    await store.persist(system);
    secured.save(model, { uuid: "m", visibility: "public" }, mallory);
    await expect(secured.persist(mallory)).rejects.toMatchObject({ code: "FORBIDDEN" });
    secured.save(model, { uuid: "m", visibility: "shared" }, mallory);
    await secured.persist(mallory);
  });
});

describe("through the layers a store may be wrapped in", () => {
  const wraps: Record<string, (store: Backend) => Backend> = {
    "observe()": (store) => observe(store),
    HooksBackend: (store) => new HooksBackend(store, { beforeSave: (_model, record) => void (record.name = `${String(record.name)}!`) }),
    multiWriteBackend: (store) => multiWriteBackend({ primary: store, secondaries: [new InMemoryBackend()] }),
    "another policy": (store) =>
      new PolicyBackend(store, { read: () => neq("name", "hidden"), hide: () => ["internal"], write: () => true }),
    "all of them": (store) => observe(new HooksBackend(multiWriteBackend({ primary: observe(store), secondaries: [] }), {}))
  };
  for (const [name, wrap] of Object.entries(wraps)) {
    it(`is held to the record as it was judged: ${name}`, async () => {
      const store = new SQLiteBackend(new DatabaseSync(":memory:"));
      const { secured, put, between, rows, flush } = await open(store, [{ ...mine, internal: 1 }], wrap);
      save()(secured, sent);
      expect(await flush()).toEqual(["saved m"]);
      between.push(async () => {}, () => put({ ...mine, internal: 1, locked: true })); // after the second read, the last
      save()(secured, sent);
      expect(await flush()).toBe("FORBIDDEN");
      await put({ ...mine, internal: 1 });
      between.push(async () => {}, () => put({ ...mine, internal: 1, suspended: true }));
      save()(secured, sent);
      expect(await flush()).toEqual(["saved m"]);
      // (A hook runs on the record as it was sent, though the save had to be made again.)
      expect((await rows()).m).toMatchObject({ suspended: true, name: name === "HooksBackend" ? "mallory!" : "mallory" });
      between.push(() => put({ ...mine, uuid: "x", tenant: "b", email: "x@x" }));
      save()(secured, { ...sent, uuid: "x", email: "y@x" });
      expect(await flush()).toBe("FORBIDDEN");
      expect((await rows()).x).toMatchObject({ tenant: "b" });
    });
  }
});

onEveryEngine(engines, "a record is as it was judged whatever kinds of values it holds, and is judged once", async (store) => {
  const orm = new RepositoryManager({ backend: store });
  const things = orm.define({
    name: "prj_thing",
    properties: {
      tenant: text(), name: text(), at: date(), big: bigint(), price: decimal({ precision: 20, scale: 4 }), n: integer(), f: float(),
      ok: boolean(),
      tags: array<string>(), meta: embedded<Record<string, unknown>>(), at2: vector({ dimensions: 3 }), none: nullable(text())
    }
  });
  await orm.ready();
  const values = {
    tenant: "a", name: "n\u00e9 \ud83d\ude00 ' $x", at: new Date("1969-12-31T23:59:59.999Z"), big: 9007199254740993n,
    price: "12345678901234.5000", n: -7, f: 0.1 + 0.2, ok: false,
    tags: ["b", "a"], meta: { b: { 10: null, 2: [1, { z: 1, a: [] }] }, a: 1e21, "": "" }, at2: [0.1, -2, 3e-7], none: null
  };
  const record = things.createInstance({ uuid: "t", ...values } as never);
  things.save(record);
  await things.persist();
  const [stored] = await store.query(everything("prj_thing"), system);
  store.save("prj_thing", { ...stored!, extra: { 7: 1, x: null }, spare: 1.5 }, system);
  await store.persist(system);
  let reads = 0;
  const query = store.query.bind(store);
  store.query = (plan, ctx) => (reads++, query(plan, ctx));
  const secured = new PolicyBackend(store, policy);
  const read = async () => (await query(everything("prj_thing"), system))[0]!;
  const before = await read();
  const { name: _name, ...rest } = before;
  secured.save("prj_thing", { ...rest, name: "whole" }, mallory);
  await secured.persist(mallory);
  secured.save("prj_thing", { uuid: "t", tenant: "a", name: "named" }, mallory, ["name"]);
  const { saved } = await secured.persist(mallory);
  expect([reads, saved[0]!.record, await read()]).toEqual([4, { ...before, name: "named" }, { ...before, name: "named" }]);
  secured.remove("prj_thing", { uuid: "t" }, mallory);
  await secured.persist(mallory);
  expect([reads, await read()]).toEqual([6, undefined]);
  return null;
}, 120_000, {
  D1: "node:sqlite, which stands in for D1, refuses to read the integer past 2^53 that D1 rounds",
  "Postgres (pg-mem)": "pg-mem rounds an integer past 2^53"
});

/**
 * A store may take two spellings of a uuid for one: an ObjectId in capitals, a key of Postgres's `uuid`, or one an adopted
 * table compares without case. Each names the record that is there, whatever the caller calls it.
 */
describe("a record named by another spelling of its uuid", () => {
  const id = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
  const [short, upper] = ["507f1f77bcf86cd799439abc", (uuid: string) => uuid.toUpperCase()];
  const columns = (key: string, flag: string) => {
    const fields = FIELDS.map(({ name, type }) => `${name} ${type === "boolean" ? flag : "TEXT"}`);
    return `CREATE TABLE prj_kept (${[key, ...fields, "_extra TEXT"].join(", ")})`;
  };
  const adopted: Record<string, { uuids: string[]; create?: string }> = {
    SQLite: { uuids: [id, upper(id)], create: columns("uuid TEXT COLLATE NOCASE PRIMARY KEY", "INTEGER") },
    Postgres: { uuids: [id, upper(id), `{${id}}`], create: columns("uuid uuid PRIMARY KEY", "BOOLEAN") },
    MySQL: { uuids: [id, upper(id)], create: columns("uuid VARCHAR(64) COLLATE utf8mb4_general_ci PRIMARY KEY", "BOOLEAN") },
    Mongo: { uuids: [short, upper(short)] },
    "Mongo (replica set)": { uuids: [short, upper(short)] }
  };
  for (const engine of ["SQLite", "Postgres", "MySQL", "Mongo", "Mongo (replica set)"]) {
    it(`keeps what is hidden from the caller, and is held to the same rules [${engine}]`, async (context) => {
      await engines.exclusive(engine, async () => {
        const opened = await engines.list.find(({ name }) => name === engine)?.open();
        if (!opened) return context.skip();
        const { uuids, create } = adopted[engine]!;
        const kept = "prj_kept";
        const { raw, db } = opened as unknown as { raw(query: object, ctx: Context): Promise<unknown>; db: MongoDatabase };
        if (create) await raw.call(opened, { sql: create }, system);
        const store = create ? opened : new MongoBackend(db, objectIdIdentity(ObjectId as never));
        await (store as Backend & SchemaAwareBackend).registerModel(kept, [], FIELDS);
        const secured = new PolicyBackend(store, policy);
        const reset = async (fields: JsonObject = {}) => {
          store.save(kept, { ...mine, uuid: uuids[0]!, suspended: true, confidential: true, ...fields }, system);
          await store.persist(system);
        };
        const rows = () => store.query(everything(kept), system);
        const persisted = () =>
          secured.persist(mallory).then(
            ({ saved, removed }) => [...saved, ...removed].map(({ record }) => record.uuid),
            (error: { code?: string }) => String(error.code ?? error)
          );
        for (const uuid of uuids) {
          for (const dirty of [undefined, ["name"], ["name", "suspended"]]) {
            await reset();
            secured.save(kept, { ...sent, uuid, confidential: true }, mallory, dirty);
            const stored = expect.objectContaining({ uuid: uuids[0], name: "mallory", suspended: true });
            expect([uuid, dirty, await persisted(), await rows()]).toEqual([uuid, dirty, [uuid], [stored]]);
          }
          // Two saves of it, each under a spelling of its own, are two saves of one record.
          await reset();
          if (engine !== "Postgres") { // (where one statement can't write a row twice)
            secured.save(kept, { ...sent, uuid: uuids[0]!, visibility: "shared" }, mallory, ["visibility"]);
            secured.save(kept, { ...sent, uuid, confidential: false }, mallory, ["confidential"]);
            expect(await persisted()).toBeInstanceOf(Array);
            expect(await rows()).toMatchObject([{ visibility: "shared", confidential: false, suspended: true }]);
            await reset();
          }
          secured.save(kept, { ...sent, uuid: uuids[0]! }, mallory, ["name"]);
          secured.save(kept, { ...sent, uuid, visibility: "public" }, mallory, ["visibility"]);
          expect([uuid, await persisted()]).toEqual([uuid, "FORBIDDEN"]);
          await reset({ tenant: "b" });
          secured.save(kept, { ...sent, uuid }, mallory);
          const refused = [await persisted()];
          secured.remove(kept, { uuid }, mallory);
          refused.push(await persisted());
          expect([uuid, refused, (await rows())[0]!.tenant]).toEqual([uuid, ["FORBIDDEN", "FORBIDDEN"], "b"]);
          await reset();
          secured.remove(kept, { uuid }, mallory);
          expect([uuid, await persisted(), await rows()]).toEqual([uuid, [uuid], []]);
        }
        (opened as Partial<{ close(): void }>).close?.();
      });
    }, 120_000);
  }
});

/** Writers that send and send: no change of an administrator's is lost to one of theirs. */
onEveryEngine(engines, "nothing an administrator sets is undone by saves in flight", async (store) => {
  const { put, rows } = await open(store);
  const undone: string[] = [];
  for (const [change, fields] of Object.entries(changes)) {
    for (let round = 0; round < 8; round++) {
      await put(mine);
      let going = true;
      const flood = [0, 1, 2].map(async (writer) => {
        for (let n = 0; going; n++) {
          const by = new PolicyBackend(store, policy); // (each request's queue its own)
          if (writer === 0) by.save(model, { ...sent, name: `${n}` }, mallory);
          else {
            by.save(model, { ...sent, name: `${n}` }, mallory);
            by.save(model, { ...sent, uuid: `x${writer}`, email: `x${writer}@x` }, mallory);
          }
          await by.persist(mallory).catch((error: { code?: string }) => {
            if (error.code !== "FORBIDDEN") throw error;
          });
          await new Promise((resolve) => setImmediate(resolve));
        }
      });
      await new Promise((resolve) => setTimeout(resolve, 3 + round));
      if (round % 2) {
        const ops = Object.fromEntries(Object.entries(fields).map(([name, value]): [string, PatchOp] => [name, { kind: "set", value }]));
        await (store as Backend & MultiPatchingBackend).patchMany(model, eq("uuid", "m").serialize(), ops, system);
      } else {
        const by = new PolicyBackend(store, policy);
        by.save(model, { ...mine, ...fields }, system, Object.keys(fields));
        await by.persist(system); // which finds the record changed each time it looks
      }
      await new Promise((resolve) => setTimeout(resolve, 8));
      going = false;
      await Promise.all(flood);
      const { m } = await rows();
      if (Object.entries(fields).some(([name, value]) => m![name] !== value)) undone.push(change);
    }
  }
  expect(undone).toEqual([]);
}, 120_000, { "Postgres (pg-mem)": "pg-mem locks no rows: its transactions see and undo each other's writes" });

for (const [through, wrap] of Object.entries({
  "the store": (store: Backend) => store,
  hooks: (store: Backend) => new HooksBackend(store, { beforeSave: (_model, record) => void (record.visibility = "shared") }),
  "two stores": (store: Backend) => multiWriteBackend({ primary: store, secondaries: [new InMemoryBackend()] })
})) {
  onEveryEngine(engines, `a save of one field goes through though the others change under it: over ${through}`, async (store) => {
    const { secured, put, between, rows, flush } = await open(store, [mine], wrap);
    let reads = 0;
    for (let i = 0; i < 200; i++) {
      between.push(() => put({ ...mine, name: `${++reads}`, suspended: reads % 2 === 1, ...(reads % 3 ? { note: "x" } : {}) }));
    }
    const heard: unknown[] = [];
    secured.changes(({ record }) => record?.email === "new@x" && heard.push(record), mallory);
    secured.save(model, { ...sent, email: "new@x" }, mallory, ["email"]);
    secured.save(model, { ...sent, email: "new@x", confidential: true, spare: 1 }, mallory, ["confidential", "spare"]);
    expect([await flush(), reads]).toEqual([["saved m"], 2]); // judged by what the first two reads found, and written over a third
    const { m } = await rows();
    const theirs = { name: "2", suspended: false, note: "x", ...(through === "hooks" ? { visibility: "shared" } : {}) };
    expect(m).toEqual({ ...mine, uuid: undefined, ...theirs, spare: 1, email: "new@x", confidential: true });
    const { suspended: _hidden, ...seen }: JsonObject = { ...m, uuid: "m" };
    expect(heard.at(-1)).toEqual(seen); // what is told of it is what is stored
    // A whole record is all the caller's but for what is hidden from it, and that has moved: it is made again.
    between.splice(2);
    secured.save(model, { ...sent, name: "whole" }, mallory);
    expect(await flush()).toEqual(["saved m"]);
    expect((await rows()).m).toMatchObject({ name: "whole", suspended: false });
    return reads;
  });
}

onEveryEngine(engines, "saves of one record all at once all go through", async (store) => {
  const { rows } = await open(store);
  const writers = Array.from({ length: 40 }, async (_, i) => {
    const by = new PolicyBackend(store, policy);
    by.save(model, { ...sent, name: `${i}` }, mallory, i % 2 ? ["name"] : undefined);
    return (await by.persist(mallory)).saved.length;
  });
  expect((await Promise.all(writers)).every((saved) => saved === 1)).toBe(true);
  return Object.keys(await rows());
});
