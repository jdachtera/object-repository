/**
 * Several flushes at once on one manager, some of them refused: each tells its caller what became of the caller's
 * own writes. A `create()` (or any other write that is stored at once) carries nobody else's, and a `persist()` what
 * was queued when it was called: so none of them is lost to another's conflict, and none is said to be stored that isn't.
 */
import { describe, it, expect } from "vitest";
import { useEngines, onEveryEngine, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { bigint, integer, relationToMany, relationToOne, text } from "../properties/factories.js";
import { all, eq } from "../expressions/builders.js";
import { inc } from "./patch.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("fot_");
withD1(engines);
withReplicaSet(engines);

type Ref = { uuid: string };

/** A manager over `backend`, with one record that holds the key "taken" and one to change. */
async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "fot_item", properties: { key: text({ unique: true }), n: integer() } });
  const logs = orm.define({ name: "fot_log", properties: { line: text() } });
  const parts = orm.define({ name: "fot_part", properties: { item: relationToOne<Ref>({ model: "fot_item", onDelete: "restrict" }) } });
  await orm.ready();
  items.save(items.createInstance({ uuid: "0", key: "taken", n: 0 })).save(items.createInstance({ uuid: "1", key: "one", n: 0 }));
  await items.persist();
  /** Queue a record with `key` (the "taken" one is refused). */
  const save = (uuid: string, key = uuid) => void items.save(items.createInstance({ uuid, key, n: 0 }));
  const stored = async () =>
    (await backend.query({ model: "fot_item", where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx)).map((row) => String(row.uuid));
  return { orm, items, logs, parts, save, stored };
}

/** What each of `calls` came to. */
const told = async (...calls: Promise<unknown>[]) =>
  (await Promise.allSettled(calls)).map((call) => (call.status === "fulfilled" ? "ok" : call.reason instanceof UniqueConstraintError ? "refused" : String(call.reason)));

/** Scenarios for a store that can set a caller's writes apart (`Backend.takePending`), as all of the library's can. */
const scenarios: Record<string, (backend: Backend) => Promise<unknown>> = {
  "a persist() keeps its writes when a create() at the same time is refused": async (backend) => {
    const { items, save, stored } = await open(backend);
    save("a");
    const first = await told(items.persist(), items.create({ uuid: "x", key: "taken" }));
    const creating = items.create({ uuid: "y", key: "taken" });
    save("b");
    const second = await told(creating, items.persist());
    const inMap = [(await items.get("a"))?.key, (await items.get("b"))?.key, await items.get("x"), await items.get("y")];
    return { first, second, inMap, stored: await stored() };
  },

  "what is queued while a create() waits for its turn is for its own persist() to store, and to tell of": async (backend) => {
    const { items, save, stored } = await open(backend);
    save("a");
    const calls = [items.persist(), items.create({ uuid: "b", key: "b" }), items.persist()];
    save("x", "taken");
    const first = await told(...calls);
    save("c");
    return { first, second: await told(items.persist()), third: await told(items.persist()), stored: await stored() };
  },

  "of two persist() at once, only the one with the refused record fails": async (backend) => {
    const { items, save, stored } = await open(backend);
    save("a");
    const a = items.persist();
    save("b", "taken");
    const b = items.persist();
    save("c");
    const c = items.persist();
    const inOrder = await told(a, b, c);
    save("d", "taken");
    const d = items.persist();
    save("e");
    const refusedFirst = await told(d, items.persist());
    return { inOrder, refusedFirst, stored: await stored() };
  },

  "what was queued and not yet persisted survives a refused create()": async (backend) => {
    const { items, save, stored } = await open(backend);
    save("a");
    const create = await told(items.create({ uuid: "x", key: "taken" }));
    const persist = await told(items.persist());
    return { create, persist, stored: await stored() };
  },

  "a create() isn't refused for what another caller had queued, and that caller is told": async (backend) => {
    const { items, logs, save, stored } = await open(backend);
    save("a", "taken");
    const create = await told(logs.create({ uuid: "l", line: "" }), items.create({ uuid: "c", key: "c" }));
    save("b"); // queued with it, so it goes the same way
    const persist = await told(items.persist());
    const after = await told(items.persist());
    return { create, persist, after, stored: await stored(), log: (await logs.get("l"))?.uuid };
  },

  "nor is any other write that is stored at once": async (backend) => {
    const { items, save, stored } = await open(backend);
    save("a", "taken");
    const removed = await items.removeWhere(eq("key", "one"));
    const upserted = (await items.upsert(eq("key", "up"), { set: { n: 1 } })).n;
    const patched = await items.patchWhere(eq("key", "up"), { n: inc(1) });
    const persist = await told(items.persist());
    return { removed, upserted, patched, persist, stored: await stored().then((uuids) => uuids.length) };
  },

  "an upsert() that is refused takes nothing else down": async (backend) => {
    const { items, save, stored } = await open(backend);
    save("a");
    const upserting = items.upsert(eq("uuid", "u"), { set: { key: "taken" } });
    const persisting = items.persist();
    save("b");
    const outcome = await told(upserting, persisting, items.persist());
    return { outcome, stored: await stored() };
  },

  "a transaction's commit and what is persisted beside it": async (backend) => {
    const { orm, items, save, stored } = await open(backend);
    const insert = (uuid: string, key: string) =>
      orm.transaction(async (tx) => {
        const mine = tx.repository<typeof items>("fot_item");
        mine.save(mine.createInstance({ uuid, key, n: 0 }));
      });
    save("a");
    const refusedCommit = await told(items.persist(), insert("x", "taken"));
    save("b", "taken");
    const refusedPersist = await told(items.persist(), insert("t", "t"));
    save("c");
    const queued = await told(insert("y", "taken"));
    const after = await told(items.persist());
    return { refusedCommit, refusedPersist, queued, after, stored: await stored() };
  },

  "a removal refused by a relation leaves the others' writes": async (backend) => {
    const { items, parts, save, stored } = await open(backend);
    const item = (await items.get("1"))!;
    await parts.save(parts.createInstance({ uuid: "p", item })).persist();
    save("a");
    const a = items.persist();
    items.remove(item);
    const removal = items.persist();
    save("b");
    const b = items.persist();
    const outcome = (await Promise.allSettled([a, removal, b])).map((call) => (call.status === "fulfilled" ? "ok" : (call.reason as Error).name));
    return { outcome, stored: await stored() };
  }
};

describe("several flushes at once on one manager", () => {
  const expected: Record<string, unknown> = {
    "a persist() keeps its writes when a create() at the same time is refused": {
      first: ["ok", "refused"],
      second: ["refused", "ok"],
      inMap: ["a", "b", null, null],
      stored: ["0", "1", "a", "b"]
    },
    "what is queued while a create() waits for its turn is for its own persist() to store, and to tell of": {
      first: ["ok", "ok", "ok"],
      second: ["refused"],
      third: ["ok"],
      stored: ["0", "1", "a", "b"]
    },
    "of two persist() at once, only the one with the refused record fails": {
      inOrder: ["ok", "refused", "ok"],
      refusedFirst: ["refused", "ok"],
      stored: ["0", "1", "a", "c", "e"]
    },
    "what was queued and not yet persisted survives a refused create()": { create: ["refused"], persist: ["ok"], stored: ["0", "1", "a"] },
    "a create() isn't refused for what another caller had queued, and that caller is told": {
      create: ["ok", "ok"],
      persist: ["refused"],
      after: ["ok"],
      stored: ["0", "1", "c"],
      log: "l"
    },
    "nor is any other write that is stored at once": { removed: 1, upserted: 1, patched: 1, persist: ["refused"], stored: 2 },
    "an upsert() that is refused takes nothing else down": { outcome: ["refused", "ok", "ok"], stored: ["0", "1", "a", "b"] },
    "a transaction's commit and what is persisted beside it": {
      refusedCommit: ["ok", "refused"],
      refusedPersist: ["refused", "ok"],
      queued: ["refused"],
      after: ["ok"],
      stored: ["0", "1", "a", "c", "t"]
    },
    "a removal refused by a relation leaves the others' writes": { outcome: ["ok", "ReferenceRestrictError", "ok"], stored: ["0", "1", "a", "b"] }
  };
  for (const [title, scenario] of Object.entries(scenarios)) {
    it(`${title} (reference)`, async () => {
      expect(await scenario(new InMemoryBackend())).toEqual(expected[title]);
    });
    onEveryEngine(engines, title, scenario);
  }
});

/** A store from before `Backend.takePending`: nothing can be set apart on its queue. */
class Old extends InMemoryBackend {
  override takePending = undefined as never;
  override restorePending = undefined as never;
}

describe("where the backend can't set a caller's writes apart", () => {
  for (const [name, backend] of [["a store", () => new Old()], ["a layer over one", () => new HooksBackend(new Old(), {})]] as const) {
    it(`each is told what became of the writes it was asked for, though they may share a flush: ${name}`, async () => {
      const { orm, items, save, stored } = await open(backend());
      save("a");
      expect(await told(items.persist(), items.create({ uuid: "x", key: "taken" }))).toEqual(["ok", "refused"]);
      const creating = items.create({ uuid: "y", key: "taken" });
      save("b");
      save("c", "taken");
      const [first, create, second] = [items.persist(), creating, items.persist()];
      expect(await told(first, create, second)).toEqual(["refused", "refused", "refused"]);
      save("d");
      const committing = orm.transaction(async (tx) => {
        const mine = tx.repository<typeof items>("fot_item");
        mine.save(mine.createInstance({ uuid: "t", key: "taken", n: 0 }));
      });
      const [commit, persist] = await told(committing, items.persist());
      expect(commit).toBe("refused");
      expect((await stored()).includes("d")).toBe(persist === "ok");
      expect(await stored()).toEqual(expect.arrayContaining(["0", "1", "a"]));
      expect((await stored()).filter((uuid) => ["x", "y", "b", "c", "t"].includes(uuid))).toEqual([]);
    });
  }
});

describe("inside a transaction", () => {
  onEveryEngine(engines, "a persist() that isn't waited for is part of it, and its refusal rolls it back", async (backend) => {
    const { orm, items, stored } = await open(backend);
    const run = (last: string) =>
      orm.transaction(async (tx) => {
        const mine = tx.repository<typeof items>("fot_item");
        for (const [uuid, key] of [[`${last}1`, `${last}1`], [`${last}2`, last]] as const) {
          mine.save(mine.createInstance({ uuid, key, n: 0 }));
          mine.persist().catch(() => {});
        }
      });
    const outcome = [...(await told(run("a"))), ...(await told(run("taken")))];
    return { outcome, stored: await stored() };
  }, 120_000, { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" });

  // Whether it goes on is the engine's: the reference, which writes at the end, fails then; Postgres has given it up.
  onEveryEngine(engines, "a refused write that is caught is not said to be stored, nor what was, that isn't", async (backend) => {
    const { orm, items, logs, stored } = await open(backend);
    const lines = async () => (await backend.query({ model: "fot_log", where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx)).map((row) => row.uuid);
    const out: Record<string, unknown> = {};
    const refusals: Record<string, (mine: typeof items) => Promise<unknown>> = {
      "persist()": (mine) => mine.save(mine.createInstance({ uuid: "x", key: "taken", n: 0 })).persist(),
      "create()": (mine) => mine.create({ uuid: "x", key: "taken" }),
      "patch()": (mine) => mine.patch("1", { key: "taken" }),
      "patchWhere()": (mine) => mine.patchWhere(eq("n", 0), { n: inc(1), key: "same" })
    };
    for (const [how, write] of Object.entries(refusals)) {
      await logs.removeWhere(all());
      const outcome = await orm
        .transaction(async (tx) => {
          const [mine, log] = [tx.repository<typeof items>("fot_item"), tx.repository<typeof logs>("fot_log")];
          await log.save(log.createInstance({ uuid: "before", line: "" })).persist();
          log.save(log.createInstance({ uuid: "with", line: "" })); // goes down with a refused persist()
          await write(mine).catch((error: Error) => expect(error).toBeInstanceOf(UniqueConstraintError));
          log.save(log.createInstance({ uuid: "after", line: "" }));
          await log.persist().catch(() => {});
        })
        .then(() => "committed", (error: Error) => error.name);
      const found = await lines();
      const items_ = (await backend.query({ model: "fot_item", where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx)).map((row) => [row.uuid, row.key, row.n]);
      expect(items_).toEqual([["0", "taken", 0], ["1", "one", 0]]);
      if (outcome === "committed") expect(found).toEqual(how === "persist()" ? ["after", "before"] : expect.arrayContaining(["after", "before"]));
      else expect([outcome, found]).toEqual(["UniqueConstraintError", []]);
      out[how] = true;
    }
    // One that is refused before it reaches the database ends nothing.
    await orm.transaction(async (tx) => {
      const mine = tx.repository<typeof items>("fot_item");
      await expect(mine.create({ uuid: "0", key: "new" })).rejects.toBeInstanceOf(UniqueConstraintError);
      await mine.create({ uuid: "2", key: "two" });
    });
    return { out, stored: await stored() };
  }, 120_000, { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" });

  onEveryEngine(engines, "a removal refused by a relation takes nothing with it that was persisted before", async (backend) => {
    const { orm, items, parts, save, stored } = await open(backend);
    const item = (await items.get("1"))!;
    await parts.save(parts.createInstance({ uuid: "p", item })).persist();
    const outcome: string[] = [];
    await orm.transaction(async () => {
      save("a");
      await items.persist();
      items.remove(item);
      await items.persist().catch((error: Error) => outcome.push(error.name));
      save("b");
      await items.persist();
    });
    return { outcome, stored: await stored(), read: [(await items.get("a"))?.key, (await items.get("1"))?.key] };
  });
});

describe("a store under several callers", () => {
  /** A caller's writes, each with its own keys: some free, some taken; it returns what the store must hold for what it was told. */
  onEveryEngine(engines, "holds what each of them was told is stored, and nothing they were told was refused", async (backend) => {
    const { orm, items, save, stored } = await open(backend);
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const kept: string[] = [];
    const lost: string[] = [];
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 60; i++) {
      const uuid = `r${String(i).padStart(2, "0")}`;
      const key = random(3) === 0 ? "taken" : uuid;
      const call = [
        () => (save(uuid, key), items.persist()),
        () => items.create({ uuid, key }),
        () => items.upsert(eq("uuid", uuid), { set: { key } }),
        () =>
          orm.transaction(async (tx) => {
            const mine = tx.repository<typeof items>("fot_item");
            mine.save(mine.createInstance({ uuid, key, n: 0 }));
          })
      ][random(4)]!();
      calls.push(call.then(() => kept.push(uuid), () => lost.push(uuid)));
      if (random(3) === 0) await new Promise((resolve) => setTimeout(resolve, random(3)));
    }
    await Promise.all(calls);
    expect(await stored()).toEqual(["0", "1", ...kept.sort()]);
    for (const uuid of lost) expect(await items.get(uuid)).toBeNull();
    return lost.sort();
  });
});

describe("a flush that failed", () => {
  it("is forgotten once the store has answered again, by a process that only ever creates too", async () => {
    let down = false;
    const store = new InMemoryBackend();
    const persist = store.persist.bind(store);
    store.persist = async (context) => {
      if (!down) return persist(context);
      store.discardPending();
      throw new Error("down");
    };
    const { items, save, stored } = await open(store);
    const left = () => (items as unknown as { pending: { failed: unknown[] } }).pending.failed.length;
    for (let i = 0; i < 3; i++) await told(items.create({ uuid: `x${i}`, key: "taken" }));
    expect(left()).toBe(0); // refused, and so not stored: nothing to remember
    down = true;
    expect(await told(items.create({ uuid: "a", key: "a" }))).toEqual(["Error: down"]);
    save("b");
    expect(await told(items.create({ uuid: "c", key: "c" }))).toEqual(["Error: down"]);
    expect(left()).toBe(3);
    down = false;
    expect(await told(items.persist())).toEqual(["Error: down"]); // of "b", which nobody has been told of yet
    expect(await told(items.create({ uuid: "d", key: "d" }), items.create({ uuid: "e", key: "e" }))).toEqual(["ok", "ok"]);
    expect([left(), await stored()]).toEqual([0, ["0", "1", "d", "e"]]);
  });
});

describe("a write that a layer refuses as it is queued", () => {
  onEveryEngine(engines, "leaves nothing of it for the next persist()", async (backend) => {
    const { items: seeded, save: seed, stored } = await open(backend);
    for (const uuid of ["a", "b", "c"]) seed(uuid);
    await seeded.persist();
    let refusing = true;
    const { items, save } = await openOver(
      new HooksBackend(backend, {
        beforeRemove: (_model, record) => {
          if (refusing && record.uuid === "b") throw new Error("b stays");
        },
        beforeSave: (_model, record) => {
          if (refusing && record.key === "no") throw new Error("no");
        }
      })
    );
    save("before");
    const outcome = (await Promise.allSettled([items.removeWhere(eq("n", 0)), items.create({ uuid: "x", key: "no" }), items.patchWhere(eq("n", 0), { key: "no" })])).map((call) =>
      call.status === "fulfilled" ? call.value : (call.reason as Error).message
    );
    refusing = false;
    await items.persist();
    await seeded.persist();
    const out = { outcome, stored: await stored() };
    expect(out).toEqual({ outcome: ["b stays", "no", "no"], stored: ["0", "1", "a", "b", "before", "c"] });
    return out;
  });

  it("in a transaction neither, which goes on without it", async () => {
    const store = new InMemoryBackend();
    const { orm, items, save, stored } = await openOver(new HooksBackend(store, { beforeRemove: () => { throw new Error("stays"); } }), store);
    save("a");
    await items.persist();
    const outcome = orm.transaction(async () => {
      save("b");
      await items.removeWhere(eq("uuid", "a"));
    });
    await expect(outcome).rejects.toThrow("stays"); // the hook runs at the commit, which fails whole
    expect(await stored()).toEqual(["a"]);
  });
});

describe("a save() that throws", () => {
  type Row = { uuid: string };
  onEveryEngine(engines, "queues none of the records it cascades to, whichever of them it was for", async (backend) => {
    let refusing = false;
    const hooked = new HooksBackend(backend, {
      beforeSave: (model) => {
        if (refusing && model === "fot_order") throw new Error("no orders today");
      }
    });
    const orm = new RepositoryManager({ backend: hooked });
    const orders = orm.define({
      name: "fot_order",
      properties: { total: bigint(), n: integer(), lines: relationToMany<Row & { sku?: string }>({ model: "fot_line", remoteProperty: "order" }) }
    });
    const lines = orm.define({ name: "fot_line", properties: { sku: text({ required: true }), n: integer(), order: relationToOne<Row>({ model: "fot_order", remoteProperty: "lines" }) } });
    await orm.ready();
    const rows = async () =>
      (await Promise.all(["fot_order", "fot_line"].map((model) => backend.query({ model, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx))))
        .flat()
        .map((row) => [row.uuid, row.n]);
    const order = (uuid: string) =>
      orders.createInstance({ uuid, total: 5n, n: 1, lines: [1, 2].map((n) => lines.createInstance({ uuid: `${uuid}${n}`, sku: "ink", n: 1 })) });
    const known = order("a");
    orders.save(known);
    await orders.persist();

    lines.save(lines.createInstance({ uuid: "before", sku: "cap", n: 1 }));
    const thrown: string[] = [];
    const attempt = (save: () => unknown) => {
      try {
        save();
      } catch (error) {
        thrown.push((error as Error).name);
      }
    };
    const incomplete = order("b");
    delete (incomplete.lines as Array<{ sku?: string }>)[1]!.sku;
    attempt(() => orders.save(incomplete)); // the first line is fine
    const unencodable = order("c");
    unencodable.total = "many" as never;
    attempt(() => orders.save(unencodable)); // the order can't be stored, once its lines are queued
    refusing = true;
    attempt(() => orders.save(order("d")));
    (known.lines as Array<{ n?: number }>)[0]!.n = 2;
    known.n = 2;
    attempt(() => orders.save(known));
    refusing = false;
    await orders.persist();
    const stored = await rows();
    // What it was to write is still an edit to be saved.
    orders.save(known);
    await orders.persist();
    const out = { thrown: thrown.length, stored, then: (await rows()).filter(([, n]) => n === 2) };
    expect(out).toEqual({ thrown: 4, stored: [["a", 1], ["a1", 1], ["a2", 1], ["before", 1]], then: [["a", 2], ["a1", 2]] });
    return out;
  });
});

describe("a save() that throws with much queued before it", () => {
  it("has the next persist() tell, and store none of it", async () => {
    let refusing = false;
    const store = new InMemoryBackend();
    const orm = new RepositoryManager({
      backend: new HooksBackend(store, {
        beforeSave: (model) => {
          if (refusing && model === "fot_order") throw new Error("no orders today");
        }
      })
    });
    const orders = orm.define({ name: "fot_order", properties: { lines: relationToMany<{ uuid: string }>({ model: "fot_line", remoteProperty: "order" }) } });
    const lines = orm.define({ name: "fot_line", properties: { order: relationToOne<{ uuid: string }>({ model: "fot_order", remoteProperty: "lines" }) } });
    await orm.ready();
    const order = (uuid: string) => orders.createInstance({ uuid, lines: [lines.createInstance({ uuid: `${uuid}-1` })] });
    for (let i = 0; i < 600; i++) orders.save(order(`o${i}`));
    refusing = true;
    expect(() => orders.save(order("x"))).toThrow("no orders today");
    refusing = false;
    await expect(orders.persist()).rejects.toThrow("no orders today");
    expect(await lines.all().count()).toBe(0);
    orders.save(order("y"));
    await orders.persist();
    expect([await orders.all().count(), await lines.all().count()]).toEqual([1, 1]);
  });
});

/** Several managers over one backend, whose writes meet on its queue: a flush of one stores those of all. */
describe("several managers over one backend", () => {
  onEveryEngine(engines, "are each told what became of their writes, whoever flushed them", async (backend) => {
    const one = await open(backend);
    const two = await openOver(backend);
    const three = await openOver(new HooksBackend(backend, {})); // a layer of its own, over the same queue
    const steps: unknown[] = [];
    const step = async (...calls: Promise<unknown>[]) => void steps.push([await told(...calls), await one.stored()]);
    one.save("a");
    two.save("x", "taken");
    three.save("b");
    await step(two.items.persist());
    const served = await one.items.get("a");
    await step(one.items.persist()); // of "a", which went down with "x"
    await step(one.items.persist());
    await step(three.items.create({ uuid: "c", key: "c" }), three.items.persist());
    // Stored for them by another's: nothing is left to do.
    one.save("a");
    three.save("b");
    await step(two.items.persist());
    await step(one.items.persist(), three.items.persist());
    // While the flush that carries them is under way, a removal too.
    one.items.remove((await one.items.get("a"))!);
    three.save("d");
    two.save("x", "taken");
    await step(two.items.persist(), one.items.persist(), three.items.persist());
    one.items.remove((await one.items.get("a"))!);
    three.save("d");
    await step(two.items.persist(), one.items.persist(), three.items.persist());
    // A write that is stored at once, and a transaction, carry nobody's.
    one.save("e");
    await step(two.items.create({ uuid: "y", key: "taken" }), three.orm.transaction(async () => three.save("z", "taken")));
    await step(one.items.persist(), two.items.persist(), three.items.persist());
    expect(served).toBeNull();
    expect(steps).toEqual([
      [["refused"], ["0", "1"]],
      [["refused"], ["0", "1"]],
      [["ok"], ["0", "1"]],
      [["ok", "refused"], ["0", "1", "c"]],
      [["ok"], ["0", "1", "a", "b", "c"]],
      [["ok", "ok"], ["0", "1", "a", "b", "c"]],
      [["refused", "refused", "refused"], ["0", "1", "a", "b", "c"]],
      [["ok", "ok", "ok"], ["0", "1", "b", "c", "d"]],
      [["refused", "refused"], ["0", "1", "b", "c", "d"]],
      [["ok", "ok", "ok"], ["0", "1", "b", "c", "d", "e"]]
    ]);
    return steps;
  });

  onEveryEngine(engines, "each get an answer that is true of what they wrote, however their flushes meet", async (backend) => {
    const seeded = await open(backend);
    const managers = [await openOver(backend), await openOver(backend), await openOver(new HooksBackend(backend, {}))];
    let seed = 5;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const kept: string[] = [];
    const lost: string[] = [];
    const calls: Promise<unknown>[] = [];
    const queued: string[][] = managers.map(() => []);
    for (let i = 0; i < 150; i++) {
      const at = random(3);
      const { items, save } = managers[at]!;
      const uuid = `r${String(i).padStart(3, "0")}`;
      if (random(3) > 0) {
        save(uuid, random(8) === 0 ? "taken" : uuid);
        queued[at]!.push(uuid);
      } else if (random(3) === 0) {
        calls.push(items.create({ uuid, key: random(3) === 0 ? "taken" : uuid }).then(() => kept.push(uuid), () => lost.push(uuid)));
      }
      if (random(3) === 0) {
        const mine = queued[at]!.splice(0);
        calls.push(items.persist().then(() => kept.push(...mine), () => lost.push(...mine)));
      }
      if (random(4) === 0) await new Promise((resolve) => setTimeout(resolve, random(4)));
    }
    for (const [at, { items }] of managers.entries()) calls.push(items.persist().then(() => kept.push(...queued[at]!), () => lost.push(...queued[at]!)));
    await Promise.all(calls);
    const stored = new Set(await seeded.stored());
    // (What was told to be lost may have been stored: an earlier flush can have carried part of it.)
    expect(kept.filter((uuid) => !stored.has(uuid))).toEqual([]);
    expect([kept.length > 20, lost.length > 5]).toEqual([true, true]);
    return null;
  });

  onEveryEngine(engines, "take no part in what a client of the server stores, nor is it lost to a client's refused write", async (backend) => {
    const { items, save, stored } = await open(backend);
    const client = await openOver(new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend, models: null })), backend.capabilities));
    save("a");
    client.save("x", "taken");
    const refused = await told(client.items.persist(), client.items.upsert(eq("uuid", "y"), { set: { key: "taken" } }));
    client.save("b");
    const stands = [await told(client.items.persist()), await stored()];
    const out = { refused, stands, own: await told(items.persist()), stored: await stored() };
    expect(out).toEqual({ refused: ["refused", "refused"], stands: [["ok"], ["0", "1", "b"]], own: ["ok"], stored: ["0", "1", "a", "b"] });
    return out;
  });
});

/** The items over `backend`, nothing stored yet by it. */
async function openOver(backend: Backend, store: Backend = backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "fot_item", properties: { key: text({ unique: true }), n: integer() } });
  await orm.ready();
  return {
    orm,
    items,
    save: (uuid: string, key = uuid) => void items.save(items.createInstance({ uuid, key, n: 0 })),
    stored: async () =>
      (await store.query({ model: "fot_item", where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx)).map((row) => String(row.uuid))
  };
}
