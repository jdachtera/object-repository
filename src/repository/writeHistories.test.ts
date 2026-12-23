/**
 * Random histories of writes by several callers, against a model of what each was told: callers of one manager, of two over
 * one store, of one over layers that refuse a write as it is queued or write along with it, and of a server and its client.
 * Every caller has records of its own, so it knows what the store may hold of them: what a call that resolved has made of
 * each, what was there before one that was refused, and either where the store failed (before it stored a flush, or after,
 * with the answer lost). Once all is done, each record has to be stored as one of those, and to be held as it is stored.
 */
import { describe, expect, it } from "vitest";
import { useEngines, withD1, withReplicaSet, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { decimal, integer, text } from "../properties/factories.js";
import { all, eq } from "../expressions/builders.js";
import { inc } from "./patch.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { PolicyBackend, PolicyError } from "../backends/decorators/PolicyBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { SYSTEM_CONTEXT, type Context, type JsonObject } from "../core/types.js";
import { isMultiPatching, type Backend, type ChangeListener } from "../core/Backend.js";

const engines = useEngines("whi_");
withD1(engines);
withReplicaSet(engines);

/** How many histories of each kind, and from which seed on: more than the default to look for what these don't meet. */
const SEEDS = Number(process.env.WRITE_HISTORIES_SEEDS ?? 8);
const FROM = Number(process.env.WRITE_HISTORIES_FROM ?? 1);

/** A record as stored, or `null` for none. */
type State = { key: string; tag: string; n: number; price: string } | null;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const distinct = (states: State[]) => states.filter((state, i) => states.findIndex((other) => same(other, state)) === i);

function random(seed: number) {
  let state = seed * 7919 + 13;
  return (below: number) => (state = (state * 48271) % 2147483647) % below;
}

/** `store`, of whose flushes one in six fails while `failing.on`: before anything is stored, or after, and then nothing is told of it. */
function unreliable(store: Backend, pick: (below: number) => number, failing: { on: boolean }): Backend {
  const untold = new Set<string>();
  const queued = () => {
    const queue = store.takePending!()!;
    store.restorePending!(queue);
    const { saves, removes } = queue as unknown as Record<"saves" | "removes", { record: JsonObject }[]>;
    return [...saves, ...removes].map((change) => String(change.record.uuid));
  };
  return new Proxy(store, {
    get(target, name) {
      if (name === "changes") {
        return (listener: ChangeListener, ctx: Context) => target.changes((event) => void (untold.has(event.uuid) || listener(event)), ctx);
      }
      if (name !== "persist") {
        const value = Reflect.get(target, name, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
      return async (ctx: Context) => {
        const uuids = queued();
        if (!failing.on || !uuids.length || pick(6) > 0) return target.persist(ctx);
        if (pick(2) === 0) {
          target.discardPending!();
          throw new Error("the store is down");
        }
        for (const uuid of uuids) untold.add(uuid);
        await target.persist(ctx).finally(() => uuids.forEach((uuid) => untold.delete(uuid)));
        throw new Error("the answer is lost");
      };
    }
  });
}

/** One write of a history: how it is made, and what it makes of the record (`refused` by its unique key, or as an insert). */
interface Op {
  name: string;
  run(): Promise<unknown>;
  makes(state: State): State | "refused";
  /** A save, not flushed yet: any later flush may store it. */
  left?: (state: State) => State[];
}

const define = (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const properties = { key: text({ unique: true }), tag: text(), n: integer(), price: decimal({ scale: 0 }) };
  const logs = orm.define({ name: "whi_logs", properties: { line: text() } });
  return { orm, items: orm.define({ name: "whi_items", properties }), logs };
};
type Manager = ReturnType<typeof define>;
type Items = Manager["items"];
type Item = ReturnType<Items["createInstance"]>;

/** A write a layer refuses as it is queued: one in seven of those that set a tag. */
const isRefused = (record: JsonObject) => /^t\d*7$/.test(String(record.tag));

/** What a hook has written of its own accord, by its uuid, and whether it was told that it is stored. */
type Logged = Map<string, Promise<unknown>>;

/** A layer that refuses some writes, and writes a line of its own beside each other one, half of them stored at once. */
const hooked = (store: Backend, logged: Logged, logs: () => Manager["logs"]): Backend =>
  new HooksBackend(store, {
    beforeSave: (model, record) => {
      if (model !== "whi_items") return;
      if (isRefused(record)) throw new Error("no such tag");
      const uuid = `l${logged.size}`;
      const line = { uuid, line: String(record.uuid) };
      const call = logged.size % 2 ? logs().create(line) : logs().save(logs().createInstance(line)).persist();
      call.catch(() => {});
      logged.set(uuid, call);
    }
  });

/** Who writes to `store`: each caller has one of these managers, in turn. */
const setups: Record<string, (store: Backend, logged: Logged) => Manager[] | Promise<Manager[]>> = {
  "one manager": (store) => [define(store)],
  "two managers, one of them over layers": (store) => [define(store), define(new HooksBackend(store, {}))],
  "a manager whose hook writes with it": (store, logged) => {
    const own: Manager = define(hooked(store, logged, () => own.logs));
    return [own];
  },
  "a manager whose hook writes with another": (store, logged) => {
    const other = define(store);
    return [define(hooked(store, logged, () => other.logs)), other];
  },
  "a manager over a policy, and one beneath it": (store) => {
    return [define(new PolicyBackend(store, { write: (model, record) => model !== "whi_items" || !isRefused(record) })), define(store)];
  },
  "a server and its client": async (store) => {
    const server = define(store);
    const policed = new PolicyBackend(store, { write: (model, record) => model !== "whi_items" || !isRefused(record) });
    const adapter = new BackendAdapter({ backend: policed, models: server.orm });
    const remote = new RemoteBackend(new InProcessTransport(adapter), store.capabilities);
    await remote.handshake(server.orm.fingerprint(), SYSTEM_CONTEXT);
    return [define(remote), server];
  }
};

async function history(store: Backend, setup: string, seed: number, callers: number, fails: boolean): Promise<string | undefined> {
  const pick = random(seed);
  const failing = { on: false };
  const logged: Logged = new Map();
  const seeding = define(store);
  await seeding.orm.ready();
  for (const repository of [seeding.items, seeding.logs]) await repository.removeWhere(all());
  await seeding.items.create({ uuid: "taken", key: "taken", tag: "", n: 0, price: "0" });
  const managers = await setups[setup]!(unreliable(store, pick, failing), logged);
  for (const { orm } of managers) await orm.ready();
  failing.on = fails;

  const shown = (item: { key?: string; tag?: string; n?: number; price?: unknown } | null): State =>
    item && { key: item.key!, tag: item.tag!, n: item.n!, price: String(item.price) };
  const log: string[] = [];
  const possible = new Map<string, State[]>();
  const left = new Map<string, Array<NonNullable<Op["left"]>>>();
  /** Those of them that may be of a record not stored before: they write all of it then. */
  const leftNew = new Set<string>();
  let tags = 0;

  /** Those a layer refused as they were saved: a new one is held as it was made all the same, for the application to change. */
  const unsaved = new Set<string>();
  /** Save `item` with these values; if that is refused, it is as before (else they'd be edits, for the next save to write). */
  const saved = (repo: Items, item: Item, values: { key?: string; tag: string }): Items => {
    const { key, tag } = item;
    try {
      return repo.save(Object.assign(item, values));
    } catch (error) {
      Object.assign(item, { key, tag });
      unsaved.add(item.uuid);
      throw error;
    }
  };
  const op = async (repo: Items, uuid: string, alone: boolean, returns: boolean): Promise<Op> => {
    const tag = `t${tags++}`;
    const key = pick(4) === 0 ? "taken" : uuid;
    const fresh = { key, tag, n: 0, price: "0" };
    const check = (state: State) => (key === "taken" ? "refused" : state);
    switch (pick(alone ? 9 : 8)) {
      case 0: {
        const item = (await repo.get(uuid)) ?? repo.createInstance({ uuid, ...fresh });
        const { n, price } = shown(item)!;
        // (Of another field a save writes nothing: what a patch whose answer was lost has made of it stays.)
        return {
          name: `save ${key} ${tag}`,
          run: () => saved(repo, item, { key, tag }).persist(),
          makes: (state) => check({ key, tag, n: state?.n ?? n, price: state?.price ?? price })
        };
      }
      case 1:
      case 2: {
        const onConflict = pick(2) ? "fail" : "ignore";
        return {
          name: `create ${key} ${tag} ${onConflict}`,
          run: () => repo.create({ uuid, ...fresh }, { onConflict }),
          makes: (state) => (!state ? check(fresh) : onConflict === "fail" ? "refused" : state)
        };
      }
      case 3:
        return {
          name: `upsert ${key} ${tag}`,
          run: () => repo.upsert(eq("uuid", uuid), { set: { key, tag }, setOnInsert: { n: 0, price: "0" } }),
          makes: (state) => check(state ? { ...state, key, tag } : fresh)
        };
      case 4:
        return { name: "patch n", run: () => repo.patch(uuid, { n: inc(1) }), makes: (state) => state && { ...state, n: state.n + 1 } };
      case 5:
        return {
          name: "patch price",
          run: () => (returns ? repo.patch(uuid, { price: inc("1") }, { returning: true }) : repo.patch(uuid, { price: inc("1") })),
          makes: (state) => state && { ...state, price: String(Number(state.price) + 1) }
        };
      case 6:
        return { name: "removeWhere", run: () => repo.removeWhere(eq("uuid", uuid)), makes: () => null };
      case 7: {
        const item = await repo.get(uuid);
        if (item) return { name: "remove", run: () => (repo.remove(item), repo.persist()), makes: () => null };
        return { name: "nothing", run: async () => {}, makes: (state) => state };
      }
      default: {
        const known = await repo.get(uuid);
        const item = known ?? repo.createInstance({ uuid, ...fresh, key: uuid });
        const whole = { ...shown(item)!, tag };
        if (!known) leftNew.add(uuid);
        const isNew = leftNew.has(uuid);
        return {
          name: `leave ${tag}`,
          run: async () => void saved(repo, item, { tag }),
          makes: (state) => state,
          left: (state) => [...(state ? [{ ...state, tag }] : []), ...(isNew || !state ? [whole] : [])]
        };
      }
    }
  };
  /** What there may be once saves that wait have been stored too: some of them, each on top of those before it. */
  const withLeft = (uuid: string, states: State[]) =>
    (left.get(uuid) ?? []).reduce((found, save) => distinct([...found, ...found.flatMap(save)]), states);
  // (A database gives a transaction up that meets another caller's flush of the same record: MySQL in a deadlock, Postgres
  // when the callback goes on after a write that was refused for it.)
  const failure = (error: Error) => {
    if (error instanceof UniqueConstraintError || error instanceof PolicyError || error.message === "no such tag") return "refused";
    if ((error as { code?: unknown }).code === "FORBIDDEN") return "refused"; // by the server's policy
    return /^the |^Deadlock|transaction is aborted|went wrong|internal/i.test(error.message) ? "lost" : Promise.reject(error);
  };
  const outcome = (call: () => Promise<unknown>) => (async () => call())().then(() => "ok" as const, failure);
  const apply = (states: State[], { makes }: Op, how: "ok" | "refused" | "lost"): State[] => {
    const made = states.map(makes).filter((state): state is State => state !== "refused");
    return how === "ok" ? distinct(made) : how === "refused" ? states : distinct([...states, ...made]);
  };

  const caller = async (name: string, { orm, items }: Manager) => {
    const mine = [`${name}1`, `${name}2`];
    const returns = isMultiPatching((items as unknown as { backend: Backend }).backend);
    for (const uuid of mine) possible.set(uuid, [null]);
    for (let step = 0; step < 14; step++) {
      const uuid = mine[pick(2)]!;
      if (pick(7) === 0) {
        const inside = new Map(mine.map((one) => [one, possible.get(one)!]));
        const names: string[] = [];
        const how = await outcome(() =>
          orm.transaction(async (tx) => {
            for (let i = pick(3); i >= 0; i--) {
              const one = mine[pick(2)]!;
              const write = await op(tx.repository<Items>("whi_items"), one, false, returns);
              if (write.name.includes("taken")) continue; // where the transaction goes on after that is the engine's
              names.push(`${one} ${write.name}`);
              const how = await outcome(write.run);
              inside.set(one, apply(withLeft(one, inside.get(one)!), write, how)); // (what waits may have been stored by then)
            }
            if (pick(3) === 0) throw new UniqueConstraintError("given up", []);
          })
        );
        log.push(`transaction (${names.join("; ")}) ${how}`);
        for (const one of how === "refused" ? [] : mine) {
          const before = how === "lost" ? possible.get(one)! : [];
          possible.set(one, withLeft(one, distinct([...before, ...inside.get(one)!])));
        }
      } else {
        const write = await op(items, uuid, true, returns);
        const how = await outcome(write.run);
        log.push(`${uuid} ${write.name} ${how}`);
        if (write.left) left.set(uuid, [...(left.get(uuid) ?? []), write.left]);
        else if (how === "ok" && !write.name.startsWith("patch") && write.name !== "nothing") {
          left.delete(uuid); // it went ahead
          leftNew.delete(uuid);
        }
        possible.set(uuid, withLeft(uuid, apply(possible.get(uuid)!, write, how)));
      }
      if (pick(4) === 0) await new Promise((resolve) => setTimeout(resolve, pick(2)));
    }
  };
  const managerOf = (i: number) => managers[i % managers.length]!;
  await Promise.all(Array.from({ length: callers }, (_, i) => caller("abc"[i]!, managerOf(i))));
  failing.on = false;
  // (Twice: the first may tell of one that went ahead.)
  for (const { items } of [...managers, ...managers]) await items.persist().catch(() => {});

  const { items: others, logs } = define(store);
  for (const [uuid, call] of logged) {
    const isTold = await call.then(() => true, () => false);
    if (!isTold || (await logs.get(uuid))) continue;
    return [`seed ${seed}: the hook's ${uuid} isn't there, and it was told that it is`, ...log].join("\n  ");
  }
  for (const [uuid, states] of possible) {
    const stored = shown(await others.get(uuid));
    const held = shown(await managerOf("abc".indexOf(uuid[0]!)).items.get(uuid));
    if (states.some((state) => same(state, stored)) && (fails || same(held, stored) || (!stored && unsaved.has(uuid)))) continue;
    const [is, heldAs, couldBe] = [stored, held, states].map((value) => JSON.stringify(value));
    return [`seed ${seed}: ${uuid} is ${is}, held as ${heldAs}, and could be ${couldBe}`, ...log].join("\n  ");
  }
  return undefined;
}

describe("what several callers were told is what is stored", () => {
  const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];
  for (const engine of every) {
    if (engine.name === "Postgres (pg-mem)") continue; // it keeps the rows of a transaction that is rolled back
    for (const setup of Object.keys(setups)) {
      it(`${engine.name}: ${setup}`, async (context) => {
        const store = await engine.open();
        if (!store) return context.skip();
        const wrong: string[] = [];
        for (let seed = FROM; seed < FROM + SEEDS; seed++) {
          for (const [callers, fails] of [[1, false], [1, true], [3, false], [3, true]] as const) {
            // Without transactions, what Mongo puts back of a refused flush can undo what another caller has written meanwhile.
            if (engine.name === "Mongo" && callers > 1) continue;
            const found = await history(store, setup, seed, callers, fails);
            if (found) wrong.push(found);
          }
        }
        expect(wrong.sort((a, b) => a.length - b.length)[0]).toBeUndefined();
      }, 60_000 + SEEDS * 10_000);
    }
  }
});
