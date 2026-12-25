/**
 * `CheckingBackend`: a persist held to a record that was read before it. The store hands the record over as it writes,
 * and what the check throws takes the whole persist back; no other client's write gets in between the two.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { FakeD1 } from "../testing/fakeD1.testutil.js";
import { D1Backend } from "./sqlite/D1Backend.js";
import { MongoBackend } from "./mongo/MongoBackend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { isChecking, isSchemaAware, type Backend, type FieldSpec, type IndexSpec, type MultiPatchingBackend } from "../core/Backend.js";
import type { QueryPlan } from "../core/QueryPlan.js";
import { eq } from "../expressions/index.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("qc_");
withD1(engines);
withReplicaSet(engines);
const model = "qc_items";
const FIELDS: FieldSpec[] = [{ name: "n", type: "integer" }, { name: "name", type: "text" }, { name: "tags", type: "json" }];
const ALL: QueryPlan = { model, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } };
const UNIQUE: IndexSpec[] = [{ name: "qc_name", fields: [{ path: "name" }], unique: true }];

async function open(backend: Backend) {
  if (!isChecking(backend) || !isSchemaAware(backend)) throw new Error("not a checking backend");
  await backend.registerModel(model, UNIQUE, FIELDS);
  const put = (uuid: string, n: number, fields: JsonObject = {}, dirty?: string[]) =>
    backend.save(model, { uuid, n, name: `name of ${uuid}`, ...fields }, ctx, dirty);
  for (const [i, uuid] of ["a", "b", "c"].entries()) put(uuid, i);
  await backend.persist(ctx);
  const seen: unknown[] = [];
  const look = (uuid: string, check: (stored: JsonObject | undefined) => void = () => {}) =>
    backend.queueCheck(model, uuid, (stored) => {
      seen.push([uuid, stored?.n ?? null]);
      check(stored);
    }, ctx);
  const rows = async () => (await backend.query(ALL, ctx)).map(({ uuid, n, name }) => [uuid, n, name]);
  return { put, look, seen, rows };
}

onEveryEngine(engines, "a check sees the record as it was before the persist, and what it throws takes that back", async (backend) => {
  const { put, look, seen, rows } = await open(backend);
  const told: string[] = [];
  backend.changes(({ kind, uuid }) => told.push(`${kind} ${uuid}`), ctx);
  put("a", 10);
  look("a");
  put("a", 11);
  look("none");
  put("none", 9);
  look("b");
  backend.remove(model, { uuid: "b" }, ctx);
  const { saved, removed } = await backend.persist(ctx);
  expect(seen).toEqual([["a", 0], ["none", null], ["b", 1]]);
  const uuids = (changes: typeof saved) => changes.map(({ record }) => record.uuid);
  expect([new Set(uuids(saved)), uuids(removed)]).toEqual([new Set(["a", "none"]), ["b"]]);
  const stored = await rows();
  told.length = 0;
  for (const refused of ["c", "gone"]) {
    put("new", 1);
    put("c", 20);
    backend.remove(model, { uuid: "a" }, ctx);
    look("c", (record) => {
      if (refused === "c") throw new Error(`c is ${String(record?.n)}`);
    });
    look("gone", (record) => {
      if (!record) throw new Error("it is gone");
    });
    await expect(backend.persist(ctx)).rejects.toThrow(refused === "c" ? "c is 2" : "it is gone");
  }
  await backend.persist(ctx);
  expect([told, await rows()]).toEqual([[], stored]);
  return stored;
}, 120_000, { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" });

onEveryEngine(engines, "a check is dropped, taken and put back with the rest of the queue", async (backend) => {
  const { look, seen } = await open(backend);
  look("a");
  backend.discardPending!();
  await backend.persist(ctx);
  look("b");
  const taken = backend.takePending!()!;
  await backend.persist(ctx);
  expect(seen).toEqual([]);
  backend.restorePending!(taken);
  await backend.persist(ctx);
  return seen;
});

onEveryEngine(engines, "a new record takes the unique value that a checked one gives up in the same persist", async (backend) => {
  const { put, look, rows } = await open(backend);
  look("a");
  put("a", 1, { name: "another" });
  backend.save(model, { uuid: "new", n: 5, name: "name of a" }, ctx, undefined, "fail");
  await backend.persist(ctx);
  return rows();
}, 120_000, { "Postgres (pg-mem)": "pg-mem writes the rows of one statement in an order of its own" });

it("a replica shows a check the record as a reader sees it, and looks before it stamps what is written", async () => {
  for (const fieldLevel of [false, true]) {
    const local = new InMemoryBackend();
    const backend = new SyncBackend({ local, remote: new InMemorySyncTarget(), fieldLevel });
    const { put, look, seen, rows } = await open(backend);
    backend.remove(model, { uuid: "b" }, ctx);
    await backend.persist(ctx);
    const record = { uuid: "a", n: 1, name: "name of a", tags: ["old"] };
    look("b"); // a tombstone in the local store
    look("a", (stored) => {
      expect(stored).toMatchObject({ n: 0, name: "name of a" });
      record.tags = ["brought up to date"];
    });
    backend.save(model, record, ctx);
    await backend.persist(ctx);
    // (Once in the replica's own step, once by the store as it writes.)
    expect(seen).toEqual([["b", null], ["a", 0], ["b", null], ["a", 0]]);
    expect((await backend.query(ALL, ctx))[0]).toMatchObject({ n: 1, tags: ["brought up to date"] });
    const stored = await rows();
    put("c", 5);
    look("c", () => {
      throw new Error("no");
    });
    await expect(backend.persist(ctx)).rejects.toThrow("no");
    look("c", () => {
      throw new Error("dropped");
    });
    backend.discardPending();
    look("c");
    const taken = backend.takePending();
    await backend.persist(ctx);
    backend.restorePending(taken);
    await backend.persist(ctx);
    expect(await rows()).toEqual(stored);
  }
});

/** The stores that take no lock: a write lands between the check and the persist's own. */
describe("where another client writes just after the check", () => {
  type Collection = { bulkWrite(...args: unknown[]): Promise<unknown> };
  /** `others`: another client's backend, where those over one client take turns. */
  const stores: Record<string, () => Promise<{ backend: Backend; others?: Backend; before(action: () => Promise<unknown>): void } | null>> = {
    D1: async () => {
      const d1 = new FakeD1(new DatabaseSync(":memory:"));
      const batch = d1.batch.bind(d1);
      return {
        backend: new D1Backend(d1),
        before: (action) => {
          let run: (() => Promise<unknown>) | undefined = action;
          d1.batch = async (statements) => {
            const now = run;
            run = undefined;
            await now?.();
            return batch(statements);
          };
        }
      };
    }
  };
  for (const name of ["Mongo", "Mongo (replica set)"]) {
    stores[name] = async () => {
      const backend = await engines.list.find((engine) => engine.name === name)?.open();
      if (!backend) return null;
      type Database = { collection(name: string): Collection; command(command: object): unknown; client: { startSession(): unknown } };
      const internals = backend as unknown as { db: Database };
      const { db } = internals;
      const theirs: Database = {
        client: { startSession: () => db.client.startSession() },
        command: (command) => db.command(command),
        collection: (of) => db.collection(of)
      };
      return {
        backend,
        others: new MongoBackend(theirs as never),
        before: (action) => {
          let run: (() => Promise<unknown>) | undefined = action;
          const collection = (of: string) => {
            const own = db.collection(of);
            const bulkWrite = async (...args: unknown[]) => {
              const now = run;
              run = undefined;
              await now?.();
              return own.bulkWrite(...args);
            };
            return new Proxy(own, {
              get(target, key) {
                const value = key === "bulkWrite" ? bulkWrite : (Reflect.get(target, key, target) as unknown);
                return typeof value === "function" ? (value as () => unknown).bind(target) : value;
              }
            });
          };
          internals.db = new Proxy(db, { get: (target, key) => (key === "collection" ? collection : Reflect.get(target, key, target)) });
        }
      };
    };
  }
  for (const [name, store] of Object.entries(stores)) {
    it.each([
      "a save", "a save beside others", "a save of some fields", "two saves of it", "a removal",
      "a save of what doesn't read as it is stored", "a save of one that is gone"
    ])(
      `has the check made again: %s [${name}]`,
      async (shape) => {
        await engines.exclusive(name, async () => {
          const opened = await store();
          if (!opened) return;
          const { backend, before, others = backend } = opened;
          const { put, look, seen, rows } = await open(backend);
          if (others !== backend && isSchemaAware(others)) await others.registerModel(model, UNIQUE, FIELDS);
          // Its fields come back in another order than they are stored in, and the integer rounded: it isn't equal to itself.
          const isOdd = shape === "a save of what doesn't read as it is stored";
          const odd: JsonObject = isOdd ? { tags: { b: 1, 10: 2, 2: 3 }, big: 9007199254740993 } : {};
          put("a", 0, odd);
          await backend.persist(ctx);
          const mine = () => {
            look("a", (stored) => {
              if (stored?.n !== 0) throw new Error("it has moved");
            });
            if (shape === "a save beside others") put("new", 1);
            if (shape === "a save of some fields") put("a", 5, { name: "renamed" }, ["name"]);
            else if (shape === "a removal") backend.remove(model, { uuid: "a" }, ctx);
            else put("a", 5, odd);
            if (shape === "two saves of it") put("a", 6);
          };
          const other = shape === "a save of one that is gone" ? "gone" : "moved";
          before(() => (other === "gone" ? removeNow(others) : patchNow(others, 100)));
          mine();
          const outcome = await backend.persist(ctx).then(() => "stored", (error: Error) => error.message);
          const stored = await rows();
          if (other === "gone") {
            // Where nothing told of it, the record was saved, and then removed. It isn't there again.
            expect([outcome === "stored" ? "it has moved" : outcome, stored.map(([uuid]) => uuid)]).toEqual(["it has moved", ["b", "c"]]);
            return;
          }
          expect([outcome, stored]).toEqual(["it has moved", [["a", 100, "name of a"], ["b", 1, "name of b"], ["c", 2, "name of c"]]]);
          expect(seen).toEqual([["a", 0], ["a", 100]]);
          await patchNow(backend, 0);
          mine(); // with nobody in between
          await backend.persist(ctx);
          const left = shape === "a removal" ? undefined : shape === "a save of some fields" ? 0 : shape === "two saves of it" ? 6 : 5;
          expect((await rows()).find(([uuid]) => uuid === "a")?.[1]).toBe(left);
        });
      }
    );
  }
});

const patchNow = (backend: Backend, n: number) =>
  (backend as Backend & MultiPatchingBackend).patchMany(model, eq("uuid", "a").serialize(), { n: { kind: "set", value: n } }, ctx);

/** Remove the record "a" on its own, whatever this backend has queued. */
async function removeNow(backend: Backend): Promise<void> {
  const others = backend.takePending!()!;
  backend.remove(model, { uuid: "a" }, ctx);
  const removing = backend.persist(ctx);
  backend.restorePending!(others);
  await removing;
}
