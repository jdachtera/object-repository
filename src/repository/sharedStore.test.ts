/**
 * Several who write to one store: managers side by side, or one over a layer and one beneath it, a hook with a manager of
 * its own, a sync. Each write is stored or refused with those it was asked for with, and whoever asked is told which.
 */
import { describe, expect, it } from "vitest";
import "fake-indexeddb/auto";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, relationToMany, relationToOne, text } from "../properties/factories.js";
import { all, eq } from "../expressions/builders.js";
import { keepingFlush } from "../backends/util/keptFlush.js";
import { inc } from "./patch.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { multiWriteBackend } from "../backends/decorators/MultiWriteBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { BackendSyncTarget } from "../sync/BackendSyncTarget.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("shs_");
withD1(engines);
withReplicaSet(engines);

type Row = { uuid: string };
const define = (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "shs_item", properties: { key: text({ unique: true }), n: integer() } });
  const logs = orm.define({ name: "shs_log", properties: { line: text() } });
  const save = (uuid: string, key = uuid) => items.save(items.createInstance({ uuid, key, n: 0 }));
  return { orm, items, logs, save };
};
type Manager = ReturnType<typeof define>;

const rows = async (store: Backend, model = "shs_item") =>
  (await store.query({ model, where: { type: "all" }, order: [], paging: { start: 0 } }, ctx)).map((row) => String(row.uuid)).sort();
const told = async (...calls: Promise<unknown>[]) =>
  (await Promise.allSettled(calls)).map((call) => (call.status === "fulfilled" ? "ok" : (call.reason as Error).name));

/** A manager over `backend`, and the store with one item in it whose key is taken. */
async function open(backend: Backend): Promise<Manager> {
  const manager = define(backend);
  await manager.orm.ready();
  await manager.save("0", "taken").persist();
  return manager;
}

describe("a hook that writes with a manager of its own", () => {
  onEveryEngine(engines, "leaves what it runs for whole, and is told what became of its lines", async (backend) => {
    await open(backend);
    const audit = define(backend);
    const lines: Promise<unknown>[] = [];
    const hook = (_model: string, record: { uuid?: unknown }) => {
      const uuid = `for ${String(record.uuid)}`;
      const line = audit.logs.save(audit.logs.createInstance({ uuid, line: "" })).persist();
      line.catch(() => {});
      lines.push(line.then(() => `${uuid}: ok`, (error: Error) => `${uuid}: ${error.name}`));
    };
    const app = define(new HooksBackend(backend, { beforeSave: hook }));
    await app.orm.ready();
    const seen: unknown[] = [];
    const after = async (call: Promise<unknown>) => seen.push([...(await told(call)), await rows(backend)]);
    const store = (...uuids: Array<[string, string?]>) =>
      app.orm.transaction(async (tx) => {
        const mine = tx.repository<Manager["items"]>("shs_item");
        for (const [uuid, key = uuid] of uuids) mine.save(mine.createInstance({ uuid, key, n: 0 }));
      });
    await after(store(["a"], ["b", "taken"]));
    await after(store(["c"], ["d"]));
    await after(app.items.create({ uuid: "e", key: "taken" }));
    await after(app.items.create({ uuid: "f", key: "f", n: 0 }));
    await after(app.items.patch("f", { n: inc(1) }));
    const out = { seen, lines: await Promise.all(lines), logs: await rows(backend, "shs_log") };
    const unique = "UniqueConstraintError";
    expect(out).toEqual({
      seen: [[unique, ["0"]], ["ok", ["0", "c", "d"]], [unique, ["0", "c", "d"]], ["ok", ["0", "c", "d", "f"]], ["ok", ["0", "c", "d", "f"]]],
      lines: [`for a: ${unique}`, `for b: ${unique}`, "for c: ok", "for d: ok", `for e: ${unique}`, "for f: ok", "for f: ok"],
      logs: ["for c", "for d", "for f"]
    });
    return out;
  }, undefined, { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" });
});

describe("a hook that persists as a save() queues the records it cascades to", () => {
  /** Whether it stores its line at once, or persists it, with the application's manager or its own. */
  for (const [how, own] of [["persist()", true], ["persist()", false], ["create()", true], ["create()", false]] as const) {
    onEveryEngine(engines, `(${how}, ${own ? "the same manager" : "another"}) has all of them stored, or none`, async (backend) => {
      await open(backend);
      const calls: Promise<unknown>[] = [];
      let refusing = false;
      const other = define(backend);
      const orm = new RepositoryManager({
        backend: new HooksBackend(backend, {
          beforeSave: (model, record) => {
            if (!/order|line/.test(model)) return;
            if (refusing && model === "shs_order") throw new Error("no orders today");
            const logs = own ? mine : other.logs;
            const line = { uuid: `for ${String(record.uuid)}`, line: "" };
            const call = how === "create()" ? logs.create(line) : logs.save(logs.createInstance(line)).persist();
            call.catch(() => {});
            calls.push(call);
          }
        })
      });
      const lines = relationToMany<Row & { key?: string }>({ model: "shs_line", remoteProperty: "order" });
      const orders = orm.define({ name: "shs_order", properties: { n: integer(), lines } });
      const order = relationToOne<Row>({ model: "shs_order", remoteProperty: "lines" });
      const products = orm.define({ name: "shs_line", properties: { key: text({ unique: true }), order } });
      const mine = orm.define({ name: "shs_log", properties: { line: text() } });
      await orm.ready();
      const place = (uuid: string, ...keys: string[]) =>
        orders.save(orders.createInstance({ uuid, n: 1, lines: keys.map((key, i) => products.createInstance({ uuid: `${uuid}${i}`, key })) }));
      const stored = async () => [await rows(backend, "shs_order"), await rows(backend, "shs_line")];
      const settled = async () => (await Promise.allSettled(calls.splice(0))).map((call) => call.status);

      place("a", "x", "y");
      const outcome: unknown[] = [await told(orders.persist()), await settled(), await stored()];
      // Refused by the store: the application is told, too, whether it asks at once or later.
      place("b", "z", "x");
      outcome.push(await told(orders.persist()), (await settled()).slice(0, how === "create()" ? 0 : 3), await stored());
      place("c", "z", "x");
      const lost = await settled();
      outcome.push(how === "create()" ? [] : lost, await told(orders.persist()), await stored());
      // Refused by the hook, once the lines have been queued.
      refusing = true;
      expect(() => place("d", "p", "q")).toThrow("no orders today");
      refusing = false;
      outcome.push(how === "create()" ? [] : await settled(), await told(orders.persist()), await stored());
      const both = [["a"], ["a0", "a1"]];
      const refused = ["UniqueConstraintError"];
      const three = (status: string) => (how === "create()" ? [] : [status, status, status]);
      expect(outcome).toEqual([
        ["ok"], ["fulfilled", "fulfilled", "fulfilled"], both,
        refused, three("rejected"), both,
        three("rejected"), refused, both,
        three("rejected").slice(1), ["ok"], both
      ]);
      await Promise.allSettled(calls);
      return outcome;
    });
  }
});

/** A store whose flushes take as long as `waits` says, one after the other. */
class Slow extends InMemoryBackend {
  waits: number[] = [];
  override async persist(context: typeof ctx) {
    const taken = this.takePending();
    await new Promise((resolve) => setTimeout(resolve, this.waits.shift() ?? 0));
    const since = this.takePending();
    this.restorePending(taken);
    const flushing = super.persist(context);
    this.restorePending(since);
    return flushing;
  }
}

describe("a flush of one manager that takes along what another has queued", () => {
  it("comes after what that one has under way already", async () => {
    const store = new Slow();
    const [one, two] = [await open(store), define(store)];
    const item = one.items.createInstance({ uuid: "a", key: "a", n: 1 });
    store.waits = [20, 0, 0];
    one.items.save(item);
    const first = one.items.persist();
    item.n = 2;
    one.items.save(item);
    two.save("b");
    const second = two.items.persist(); // the later save goes with this one
    expect(await told(first, second, one.items.persist(), one.items.create({ uuid: "c", key: "c" }))).toEqual(["ok", "ok", "ok", "ok"]);
    const [row] = await store.query({ model: "shs_item", where: eq("uuid", "a").serialize(), order: [], paging: { start: 0 } }, ctx);
    expect([row!.n, await rows(store)]).toEqual([2, ["0", "a", "b", "c"]]);
  });

  it("is waited for, and told of, though the record has been written and removed by somebody else since it was queued", async () => {
    const store = new Slow();
    const [one, two] = [await open(store), define(store)];
    const write = async (uuid: string) => {
      one.save(uuid);
      await two.items.create({ uuid, key: uuid, n: 0 });
      await two.items.removeWhere(eq("uuid", uuid));
      two.save(`beside ${uuid}`, uuid === "b" ? "taken" : undefined);
    };
    await write("a");
    store.waits = [20];
    const flushing = two.items.persist();
    expect([await one.items.removeWhere(eq("uuid", "a")), await told(flushing), await rows(store)]).toEqual([1, ["ok"], ["0", "beside a"]]);
    await write("b");
    expect(await told(two.items.persist(), one.items.persist(), one.items.persist())).toEqual(["UniqueConstraintError", "UniqueConstraintError", "ok"]);
    // The same as somebody else has stored of it: then nothing is lost with the flush.
    one.save("c");
    await two.items.create({ uuid: "c", key: "c", n: 0 });
    two.save("x", "taken");
    expect(await told(two.items.persist(), one.items.persist())).toEqual(["UniqueConstraintError", "ok"]);
    expect(await rows(store)).toEqual(["0", "beside a", "c"]);
  });

  it("doesn't wait for one that waits for it, however they meet", async () => {
    const store = new Slow();
    const managers = [await open(store), define(store), define(new HooksBackend(store, {}))];
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 200; i++) {
      const { items, save } = managers[random(3)]!;
      store.waits.push(random(3));
      if (random(4)) save(`r${i}`);
      const kind = random(6);
      if (kind < 2) calls.push(items.persist());
      else if (kind === 2) calls.push(items.create({ uuid: `c${i}`, key: `c${i}` }));
      else if (kind === 3) calls.push(items.removeWhere(eq("uuid", `r${i - 1}`)));
      if (random(5) === 0) await new Promise((resolve) => setTimeout(resolve, random(3)));
    }
    calls.push(...managers.map(({ items }) => items.persist()));
    expect(new Set(await told(...calls))).toEqual(new Set(["ok"]));
  });
});

describe("a manager over a layer that keeps what is queued until it is flushed, and one beneath it", () => {
  const layers: Record<string, (store: Backend) => Backend> = {
    "a PolicyBackend": (store) => new PolicyBackend(store, {}),
    "a PolicyBackend over another": (store) => new PolicyBackend(observe(new PolicyBackend(store, {})), {}),
    "a SyncBackend": (store) => new SyncBackend({ local: store, remote: new InMemorySyncTarget() })
  };
  for (const [name, over] of Object.entries(layers)) {
    onEveryEngine(engines, `${name}: a persist() takes along what is queued beneath, and both are told; a write at once doesn't`, async (backend) => {
      const beneath = await open(backend);
      const above = define(over(backend));
      await above.orm.ready();
      const steps: unknown[] = [];
      const step = async (...calls: Promise<unknown>[]) => steps.push([await told(...calls), await rows(backend)]);
      // As ever: whoever saved it needn't have called persist() for it.
      beneath.save("a");
      above.save("b");
      await step(above.items.persist());
      await step(beneath.items.persist());
      beneath.save("c");
      above.save("x", "taken");
      await step(above.items.persist());
      await step(beneath.items.persist());
      await step(beneath.items.persist());
      // What is stored by itself is so all the way down, refused or not.
      beneath.save("d");
      await step(above.items.create({ uuid: "y", key: "taken" }));
      await step(
        above.orm.transaction(async (tx) => {
          const mine = tx.repository<Manager["items"]>("shs_item");
          mine.save(mine.createInstance({ uuid: "z", key: "taken", n: 0 }));
        })
      );
      await step(above.items.create({ uuid: "e", key: "e" }));
      // The flush beneath takes nothing of what waits above.
      above.save("f");
      await step(beneath.items.persist());
      beneath.save("w", "taken");
      await step(beneath.items.persist());
      await step(above.items.persist());
      const unique = ["UniqueConstraintError"];
      expect(steps).toEqual([
        [["ok"], ["0", "a", "b"]],
        [["ok"], ["0", "a", "b"]],
        [unique, ["0", "a", "b"]],
        [unique, ["0", "a", "b"]],
        [["ok"], ["0", "a", "b"]],
        [unique, ["0", "a", "b"]],
        [unique, ["0", "a", "b"]],
        [["ok"], ["0", "a", "b", "e"]],
        [["ok"], ["0", "a", "b", "d", "e"]],
        [unique, ["0", "a", "b", "d", "e"]],
        [["ok"], ["0", "a", "b", "d", "e", "f"]]
      ]);
      return steps;
    }, undefined, { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" });
  }

  it("what a hook beneath a PolicyBackend refuses leaves nothing of the flush for the next one, and takes nothing with it", async () => {
    const store = new InMemoryBackend();
    const refusing = { beforeSave: (_model: string, record: { uuid?: unknown }) => void (record.uuid === "no" && fail()) };
    const fail = () => {
      throw new Error("not that one");
    };
    const beneath = await open(store);
    const { items, save } = define(new PolicyBackend(new HooksBackend(store, refusing), {}));
    beneath.save("theirs");
    save("a");
    save("no");
    await expect(items.persist()).rejects.toThrow("not that one");
    await beneath.items.persist();
    expect(await rows(store)).toEqual(["0", "theirs"]);
    save("b");
    await items.persist();
    expect(await rows(store)).toEqual(["0", "b", "theirs"]);
  });
});

describe("a store that couldn't begin a flush", () => {
  let databases = 0;
  function open() {
    let tries = 1;
    const factory = {
      open: (...args: [string, number?]) => {
        if (tries-- > 0) throw new Error("another tab has it");
        return indexedDB.open(...args);
      }
    } as unknown as IDBFactory;
    const name = `shared-${databases++}`;
    const stored = async () =>
      (await new IndexedDBBackend({ name }).query({ model: "shs_item", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx))
        .map((row) => `${String(row.uuid)}${String(row.n)}`)
        .sort();
    return { store: new IndexedDBBackend({ name, factory }), stored }; // (opened at the second try)
  }
  const failures = async (...calls: Promise<unknown>[]) => (await Promise.allSettled(calls)).map((call) => call.status);

  it("keeps the writes of all the managers it was to carry, in their order, and refuses none of them later", async () => {
    const { store, stored } = open();
    const [one, two] = [define(store), define(store)];
    const item = one.items.createInstance({ uuid: "a", key: "a", n: 1 });
    one.items.save(item);
    two.save("b");
    const calls: Promise<unknown>[] = [two.items.persist()];
    item.n = 2;
    one.items.save(item);
    calls.push(one.items.persist(), one.items.create({ uuid: "c", key: "c", n: 0 }), two.items.persist());
    item.n = 3;
    one.items.save(item);
    // (Those that wait could be stored by now: ahead of what was queued before them.)
    expect(await failures(...calls)).toEqual(["rejected", "rejected", "rejected", "rejected"]);
    await two.items.persist();
    expect(await stored()).toEqual(["a3", "b0"]);
    expect(await failures(one.items.persist(), two.items.persist(), one.items.create({ uuid: "c", key: "c", n: 0 }))).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect(await stored()).toEqual(["a3", "b0", "c0"]);
  });

  it("whatever another caller does as it says so: nothing is stored twice, nor after all", async () => {
    for (const isAtOnce of [false, true]) {
      for (let moment = 0; moment < 16; moment++) {
        const { store } = open();
        const flushed: string[] = [];
        const persist = store.persist.bind(store);
        store.persist = async (context) => {
          const { saves } = store.takePending() as unknown as { saves: { record: { uuid: string } }[] };
          store.restorePending({ saves, removes: [] } as never);
          const result = await persist(context);
          flushed.push(...saves.map(({ record }) => record.uuid));
          return result;
        };
        const [one, two] = [define(store), define(store)];
        const first = isAtOnce ? one.items.create({ uuid: "a", key: "a" }) : one.save("a").persist();
        const asked = failures(first);
        for (let i = 0; i < moment; i++) await null;
        const [second] = await failures(two.save("b").persist());
        expect(await asked).toEqual(["rejected"]);
        await two.items.persist();
        await one.items.persist();
        expect({ moment, second, flushed: flushed.sort() }).toEqual({ moment, second, flushed: isAtOnce ? ["b"] : ["a", "b"] });
      }
    }
  });

  it("over a PolicyBackend: keeps them for its next persist(), whoever calls that, and what went along beneath it", async () => {
    const { store, stored } = open();
    const policed = new PolicyBackend(store, {});
    const beneath = define(store);
    beneath.save("theirs");
    for (const n of [1, 2]) policed.save("shs_item", { uuid: `a${n}`, n }, ctx);
    await expect(policed.persist(ctx)).rejects.toThrow("another tab has it");
    policed.save("shs_item", { uuid: "a2", n: 3 }, ctx);
    await policed.persist(ctx);
    expect(await stored()).toEqual(["a11", "a23", "theirs0"]);
    expect(await failures(beneath.items.persist())).toEqual(["fulfilled"]);
  });
});

describe("a store that often can't begin a flush", () => {
  /** `store`, of whose flushes one in three can't begin, and is back on its queue (as IndexedDB does it: `keptFlush.ts`). */
  const blocked = (store: Backend, random: (n: number) => number, failing: { on: boolean }): Backend => {
    type Queue = Record<"saves" | "removes", unknown[]>;
    return new Proxy(store, {
      get(target, name) {
        if (name === "persist") {
          return async (context: typeof ctx) => {
            if (!failing.on || random(3)) return target.persist(context);
            const batch = target.takePending!()! as unknown as Queue;
            await new Promise((resolve) => setTimeout(resolve, 0));
            target.restorePending!(batch as never);
            throw keepingFlush(new Error("not now"), () => {
              const all = target.takePending!()! as unknown as Queue;
              const others = (kind: keyof Queue) => all[kind].filter((change) => !batch[kind].includes(change));
              target.restorePending!({ saves: others("saves"), removes: others("removes") } as never);
            });
          };
        }
        const value = Reflect.get(target, name, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
  };
  const over: Record<string, (store: Backend) => Backend[]> = {
    "one manager": (store) => [store],
    "three managers": (store) => [store, store, new HooksBackend(store, {})],
    "managers over layers and beneath them": (store) => {
      const policed = new PolicyBackend(store, {});
      const synced = new SyncBackend({ local: store, remote: new InMemorySyncTarget() });
      return [policed, observe(policed), store, synced];
    },
    "managers over several stores at once": (store) => {
      const several = multiWriteBackend({ primary: store, secondaries: [new InMemoryBackend()] });
      return [several, several];
    }
  };
  for (const [setup, backends] of Object.entries(over)) {
    onEveryEngine(engines, `${setup}: stores all that was saved in the end, the last of each record last`, async (backend) => {
      for (let seed = 1; seed <= 12; seed++) {
        const seeded = define(backend);
        await seeded.orm.ready();
        await seeded.items.removeWhere(all());
        let state = seed * 7919;
        const random = (n: number) => (state = (state * 48271) % 2147483647) % n;
        const failing = { on: true };
        const managers = backends(blocked(backend, random, failing)).map(define);
        for (const { orm } of managers) await orm.ready();
        const last = new Map<string, number>();
        const mine = managers.map(({ items }, i) => [0, 1].map((j) => items.createInstance({ uuid: `m${i}${j}`, key: `m${i}${j}`, n: 0 })));
        const calls: Promise<unknown>[] = [];
        const wrong: string[] = [];
        /** (A write that is stored at once, and fails, is to be made again: it isn't stored later.) */
        const atOnce = (uuid: string, call: Promise<unknown>) => {
          const told = call.then(() => void last.set(uuid, 0), () => void last.set(uuid, NaN));
          calls.push(told);
        };
        for (let step = 1; step <= 60; step++) {
          const i = random(managers.length);
          const { items } = managers[i]!;
          const kind = random(8);
          if (kind < 5) {
            const item = mine[i]![random(2)]!;
            item.n = step;
            items.save(item);
            last.set(item.uuid, step);
          } else if (kind < 7) calls.push(items.persist().catch((error: Error) => void (error.message === "not now" || wrong.push(error.message))));
          else {
            const uuid = `s${step}`;
            const row = { key: uuid, n: 0 };
            // (A multiWriteBackend has no create().)
            atOnce(uuid, setup.includes("several stores") ? items.upsert(eq("uuid", uuid), { set: row }) : items.create({ uuid, ...row }));
          }
          if (random(4) === 0) await new Promise((resolve) => setTimeout(resolve, 0));
        }
        await Promise.all(calls);
        failing.on = false;
        for (const { items } of managers) await items.persist();
        const stored = await backend.query({ model: "shs_item", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx);
        const expected = [...last].filter(([, n]) => !Number.isNaN(n)).sort(([a], [b]) => (a < b ? -1 : 1));
        const found = stored.map((row): [string, number] => [String(row.uuid), Number(row.n)]).sort(([a], [b]) => (a < b ? -1 : 1));
        expect({ seed, found, wrong }).toEqual({ seed, found: expected, wrong: [] });
      }
      return null;
    }, 120_000);
  }
});

describe("what succeeds after a flush whose answer was lost", () => {
  const others: [string, (items: Manager["items"]) => Promise<unknown>][] = [
    ["a patch()", (items) => items.patch("b", { n: inc(1) }, { returning: true })], // in a flush of its own
    ["a create()", (items) => items.create({ uuid: "c", key: "c" })],
    ["a persist() of another record", async (items) => items.save(Object.assign((await items.get("b"))!, { n: 1 })).persist()],
    ["a persist() with nothing to store", (items) => items.persist()]
  ];
  /** A store that keeps what it is told while `isLost`, and says it failed. */
  function losing() {
    const store = Object.assign(new InMemoryBackend(), { isLost: false });
    const persist = store.persist.bind(store);
    const listeners = (store as unknown as { listeners: Set<unknown> }).listeners;
    store.persist = async (context) => {
      if (!store.isLost) return persist(context);
      const those = [...listeners];
      listeners.clear(); // no event told of it, as from a server
      await persist(context);
      for (const listener of those) listeners.add(listener);
      throw new Error("lost");
    };
    return store;
  }
  const storedA = async (store: InMemoryBackend) =>
    (await store.query({ model: "shs_item", where: eq("uuid", "a").serialize(), order: [], paging: { start: 0 } }, ctx))[0]!.n;

  it.each(others)("%s doesn't stand for that: a value it may have stored is written again", async (_, other) => {
    for (const isInTransaction of [false, true]) {
      const store = losing();
      const { orm, items, save } = define(store);
      save("a");
      save("b");
      await items.persist();
      const a = (await items.get("a"))!;
      a.n = 5;
      store.isLost = true;
      const write = () => items.save(a).persist();
      await expect(isInTransaction ? orm.transaction(write) : write()).rejects.toThrow("lost");
      store.isLost = false;
      expect(await storedA(store)).toBe(5);
      await other(items);
      a.n = 0; // what this process last read, but not what the store holds
      await items.save(a).persist();
      expect(await storedA(store)).toBe(0);
    }
  });
});

describe("what a sync stores of the application's writes that aren't persisted yet", () => {
  for (const where of ["on the sync", "on the store beneath it"]) {
    it(`(${where}) is told of by the application's next persist(), stored or refused`, async () => {
      const local = new InMemoryBackend();
      const sync = new SyncBackend({ local, remote: new InMemorySyncTarget() });
      const { items, save } = await open(where === "on the sync" ? sync : local);
      save("a");
      expect(await told(sync.reconcile(ctx), items.persist())).toEqual(["ok", "ok"]);
      save("b", "taken");
      expect(await told(sync.reconcile(ctx))).toEqual(["UniqueConstraintError"]); // (one in the background tells nobody)
      expect([await told(items.persist()), await items.get("b"), await rows(local)]).toEqual([["UniqueConstraintError"], null, ["0", "a"]]);
      expect(await told(items.persist())).toEqual(["ok"]);
    });
  }
});

describe("what beforeCommit of a BackendSyncTarget writes with a manager", () => {
  const change = (uuid: string) => ({ model: "Note", uuid, kind: "saved" as const, record: { uuid }, version: `00000000000001${uuid}:000000:A` });
  it("stands or falls with the push, and the manager's other writes don't", async () => {
    for (const isLater of [false, true]) {
      const store = new InMemoryBackend();
      const { items, save } = await open(store);
      const asked: Promise<unknown>[] = [];
      const target = new BackendSyncTarget(store, {
        beforeCommit: ([first]) => {
          save(first!.uuid, first!.uuid === "1" ? "taken" : first!.uuid);
          const call = items.persist();
          call.catch(() => {});
          asked.push(call);
          return isLater ? Promise.resolve() : undefined;
        }
      });
      save("mine");
      const answer = await target.push([change("1")], ctx).catch((error: Error) => error);
      expect(await rows(store)).toEqual(["0"]);
      expect("rejected" in answer ? answer.rejected?.length : 1).toBe(1);
      await target.push([change("2")], ctx);
      // (Once the hook has awaited something, its writes can't be told from others': they all go with the push, or down with it.)
      expect(await rows(store)).toEqual(["0", "2"]);
      const outcome = await told(items.persist());
      expect([outcome, await rows(store)]).toEqual(isLater ? [["UniqueConstraintError"], ["0", "2"]] : [["ok"], ["0", "2", "mine"]]);
      // (One that is waited for can't wait for the push itself.)
      expect(await told(...asked)).toEqual(isLater ? ["ok", "ok"] : ["UniqueConstraintError", "ok"]);
    }
  });
});

describe("a hook above a layer that keeps its queue, which writes to the store beneath", () => {
  const layers: Record<string, (store: Backend) => Backend> = {
    "a PolicyBackend": (store) => new PolicyBackend(store, {}),
    "a PolicyBackend over another": (store) => new PolicyBackend(observe(new PolicyBackend(store, {})), {}),
    "a SyncBackend": (store) => new SyncBackend({ local: store, remote: new InMemorySyncTarget() })
  };
  for (const [name, over] of Object.entries(layers)) {
    onEveryEngine(engines, `${name}: its lines are stored with the write they are for, or go down with it`, async (backend) => {
      const beneath = await open(backend);
      const audit = define(backend);
      const calls: Promise<unknown>[] = [];
      const layered = new HooksBackend(over(backend), {
        beforeSave: (model, record) => {
          if (model !== "shs_item") return;
          audit.logs.save(audit.logs.createInstance({ uuid: `for ${String(record.uuid)}`, line: "" }));
          if (calls.length % 2) calls.push(audit.logs.persist()); // one that doesn't persist its line leaves that to the write
          else calls.push(Promise.resolve());
        }
      });
      const { orm, items } = define(layered);
      await orm.ready();
      const server = new BackendAdapter({ backend: layered, models: orm });
      const theirs = define(new RemoteBackend(new InProcessTransport(server), backend.capabilities)).items;
      const insert = (uuid: string, key: string) =>
        orm.transaction(async (tx) => {
          const mine = tx.repository<Manager["items"]>("shs_item");
          mine.save(mine.createInstance({ uuid, key, n: 0 }));
        });
      beneath.save("theirs", "taken"); // what others have queued there stays theirs, refused or not
      const outcome: string[] = [];
      for (const [uuid, key] of [["a", "a"], ["b", "b"], ["x", "a"], ["y", "a"]] as const) {
        outcome.push(...(await told(items.create({ uuid, key, n: 0 }))));
        outcome.push(...(await told(insert(`t${uuid}`, `t${key}`))));
        outcome.push(...(await told(theirs.save(theirs.createInstance({ uuid: `c${uuid}`, key: `c${key}`, n: 0 })).persist())));
      }
      outcome.push(...(await told(items.upsert(eq("uuid", "a"), { set: { n: 1 } }))));
      const lines = await told(...calls);
      const own = await told(beneath.items.persist());
      // (The client's error has a name of its own.)
      const isOk = (told: string[]) => told.map((one) => one === "ok");
      const written = ["a", "ta", "ca", "b", "tb", "cb"];
      expect({ outcome: isOk(outcome), own, logs: await rows(backend, "shs_log"), items: await rows(backend) }).toEqual({
        outcome: [true, true, true, true, true, true, false, false, false, false, false, false, true],
        own: ["UniqueConstraintError"],
        logs: written.map((uuid) => `for ${uuid}`).sort(),
        items: ["0", ...written].sort()
      });
      // Whoever asked for a line is told what became of it.
      expect(isOk(lines)).toEqual([true, true, true, true, true, true, true, false, true, false, true, false, true]);
      return null;
    }, undefined, { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" });
  }
});

describe("a write that a hook beneath a PolicyBackend refuses", () => {
  it("is told to its caller, and to nobody who waits for a flush of something else", async () => {
    const store = new Slow();
    const [one, two] = [await open(store), define(store)];
    const beforeSave = (_model: string, record: { uuid?: unknown }) => {
      if (record.uuid === "no") throw new RangeError("not that one");
    };
    const above = define(new PolicyBackend(new HooksBackend(store, { beforeSave }), {}));
    store.waits = [20];
    one.save("a");
    const first = one.items.persist();
    one.save("b");
    const second = one.items.persist(); // waits for its turn
    two.save("c");
    above.save("no");
    expect(await told(above.items.persist(), first, second)).toEqual(["RangeError", "ok", "ok"]);
    expect(await rows(store)).toEqual(["0", "a", "b"]);
    expect([await told(two.items.persist()), await rows(store)]).toEqual([["ok"], ["0", "a", "b", "c"]]);
  });
});
