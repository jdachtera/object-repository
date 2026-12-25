/**
 * One random program of transactions, and of transactions inside those, against a plain model of what each leaves behind
 * (`transactionModel.testutil.ts`). Transactions fail at every depth, and whoever is around them catches that or fails as well. They write
 * through the scope of the one that runs, of any around it, or the manager's own repository, one step after the other or several at once,
 * while others (the same manager outside of it, and another one) read and commit between the steps. Instances are held on to from
 * anywhere, changed, and saved later through any of these repositories, in the transaction they are from, one inside it, a later one, or none.
 *
 * What each call answers, what is read inside and outside after each step, what instances show at the end of each transaction, and what is
 * stored in the end have to be what the model says.
 */
import { inspect, isDeepStrictEqual } from "node:util";
import { RepositoryManager, type TransactionScope } from "./RepositoryManager.js";
import type { Repository } from "./Repository.js";
import { integer } from "../properties/factories.js";
import { eq, gte } from "../expressions/index.js";
import { inc } from "./patch.js";
import { TransactionConflictError } from "../core/errors.js";
import { isTransactional, type Backend } from "../core/Backend.js";
import { seededRandom } from "../testing/random.testutil.js";
import { FIELDS, World, type Field, type Held, type Row } from "./transactionModel.testutil.js";

const { AsyncLocalStorage } = process.getBuiltinModule("node:async_hooks") as typeof import("node:async_hooks");

const UUIDS = ["a", "b", "c", "d", "e"];
const MAX_DEPTH = 4;

const define = (backend: Backend, isSoft: boolean, timestamps: boolean, readThrough?: boolean) => {
  const orm = new RepositoryManager({ backend, readThrough });
  const properties = { n: integer(), m: integer(), j: integer() };
  const items = orm.define({ name: `nhi_${isSoft ? "notes" : "items"}${timestamps ? "_t" : ""}`, softDelete: isSoft, timestamps, properties });
  return { orm, items: items as unknown as Items };
};
type Property = ReturnType<typeof integer>;
type Items = Repository<{ n: Property; m: Property; j: Property }>;
type Item = NonNullable<Awaited<ReturnType<Items["get"]>>>;

const NEW: Row = { n: 1, m: 1, j: 1, gone: false };
const fieldsOf = (row: Partial<Record<Field, number>> | null | undefined) => (row ? { n: row.n, m: row.m, j: row.j } : null);
class Failed extends Error {}

/** A repository that a step may use, and how the log names it. */
interface Via {
  items: Items;
  name: string;
}

/** Run the program of `seed` on `backend`. It notes in `log` what it does. */
export async function runHistory(backend: Backend, seed: number, log: string[]): Promise<void> {
  const random = seededRandom(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const isBatching = !(isTransactional(backend) && backend.capabilities.transactions);
  /** A MySQL transaction goes on reading what was there at its first read. */
  const isSnapshot = !isBatching && (backend as { dialect?: { name?: string } }).dialect?.name === "mysql";
  const [isSoft, timestamps] = [random() < 0.3, random() < 0.3];
  const { orm, items } = define(backend, isSoft, timestamps, pick([undefined, isBatching ? pick([true, false]) : undefined]));
  const other = define(backend, isSoft, timestamps);
  await orm.ready();
  await other.orm.ready();
  await items.removeWhere(gte("n", -1000), { hard: true });
  const world = new World<Item>(isSoft, timestamps);
  for (const uuid of UUIDS.slice(0, 3)) {
    await items.create({ uuid, n: 5, m: 5, j: 5 });
    world.create(uuid, { n: 5, m: 5, j: 5, gone: false });
  }
  /** Another value each time: what is written again as it is known to be stored isn't written. */
  let edits = 0;
  const manager: Via = { items, name: "the manager's" };
  /** Run what isn't part of the transaction that is open. */
  const outside = AsyncLocalStorage.snapshot() as <T>(run: () => T) => T;
  /** On a database: the records that the open transaction may have locked, or an instance of it may be of. */
  const touched = new Set<string>();
  const say = (depth: number, what: string) => void log.push("  ".repeat(depth) + what);
  const note = (told: unknown, expected: unknown, what: string) => {
    if (!isDeepStrictEqual(told, expected)) throw new Error(`${what}: got ${inspect(told)}, not ${inspect(expected)}`);
  };

  /** Whose identity map what `via` hands out now is in: that of the transaction it is used in, whosever it is itself. */
  const homeOf = (via: Via): object | undefined => (via.items === items && !isBatching ? items : (world.layers.at(-1) ?? via.items));
  const hold = (item: Item | null | undefined, uuid: string, via: Via, made?: Row) => {
    if (item && !world.held.has(item) && via.items !== other.items) world.held.set(item, { item, uuid, home: homeOf(via), edits: {}, saved: [], made });
  };
  /** Change one or two fields of an instance, as an application does. */
  const edit = (held: Held<Item>) => {
    for (const field of random() < 0.3 ? [pick(FIELDS), pick(FIELDS)] : [pick(FIELDS)]) held.item[field] = held.edits[field] = edits += 1000;
    return JSON.stringify(held.edits);
  };
  /** The instances that are of a record: `isKept`, of one that is there. */
  const usable = () => {
    const view = world.view();
    for (const [item, held] of world.held) if (held.made && view.has(held.uuid)) world.held.delete(item); // somebody has made another
    return [...world.held.values()].filter((held) => (held.made ? true : !held.droppedIn && view.get(held.uuid)?.gone === false));
  };

  /** What a reader through `via` is to be shown of each record, `null` where there is none. */
  const seen = (via: Via, uuid: string, isOutside: boolean): Row | null =>
    isOutside || (via.items === items && !isBatching) ? world.live(uuid, world.committed) : world.live(uuid);
  const read = async (via: Via, depth: number, isOutside: boolean, uuid = pick(UUIDS)): Promise<Item | null> => {
    const isInside = !isOutside && !(via.items === items && !isBatching);
    if (isInside) touched.add(uuid);
    if (depth) say(depth, `(get ${uuid} through ${via.name}${isOutside ? ", outside" : ""})`);
    const item = await via.items.get(uuid);
    const row = seen(via, uuid, isOutside);
    note(fieldsOf(item), row && item ? world.shown(item, row, !isInside) : row && fieldsOf(row), `get ${uuid} through ${via.name}${isOutside ? ", outside" : ""}`);
    return item;
  };
  const list = async (via: Via, isOutside: boolean): Promise<void> => {
    const isInside = !isOutside && !(via.items === items && !isBatching);
    if (isInside) say(world.layers.length, `(list through ${via.name})`);
    if (isInside) for (const uuid of UUIDS) touched.add(uuid);
    const found = await via.items.all().list();
    // (One that is written at the end finds the records as they are stored, and shows them as it has left them.)
    const expected = UUIDS.filter((uuid) => seen(via, uuid, isOutside) && (!isBatching || world.live(uuid, world.committed)));
    note(found.map(({ uuid }) => uuid).sort(), expected, `list() through ${via.name}${isOutside ? ", outside" : ""}`);
    for (const item of found) note(fieldsOf(item), world.shown(item, seen(via, item.uuid, isOutside)!, !isInside), `${item.uuid} in a list() through ${via.name}`);
  };

  /** Each makes a write, and the model the same: what is told is compared with what it says. */
  const steps: Record<string, (via: Via, uuid: string) => Promise<unknown>> = {
    patch: async ({ items }, uuid) => {
      const item = await items.patch(uuid, { n: inc(1) });
      const done = world.patch(uuid, ["n"], ({ n }) => ({ n: n + 1 }));
      return [fieldsOf(item), done && world.shown(item!, world.live(uuid)!)];
    },
    "guarded patch": async ({ items }, uuid) => {
      const item = await items.patch(uuid, { n: inc(-2), m: inc(1) }, { where: gte("n", 5) });
      const done = world.patch(uuid, ["n", "m"], ({ n, m }) => ({ n: n - 2, m: m + 1 }), ({ n }) => n >= 5);
      return [fieldsOf(item), done && world.shown(item!, world.live(uuid)!)];
    },
    "patch, returning": async ({ items }, uuid) => {
      if (timestamps) return []; // (of the same moment or not)
      const both = await items.patch(uuid, { m: inc(1) }, { returning: true });
      const done = world.patch(uuid, [], ({ m }) => ({ m: m + 1 }), () => true, true);
      return [both && [fieldsOf(both.before), fieldsOf(both.after)], done && [fieldsOf(done.before), fieldsOf(done.after)]];
    },
    patchWhere: async ({ items }) => {
      for (const uuid of UUIDS) touched.add(uuid);
      const told = await items.patchWhere(gte("n", 6), { m: inc(1), n: 0 });
      return [told, UUIDS.filter((uuid) => world.patch(uuid, ["n", "m"], ({ m }) => ({ n: 0, m: m + 1 }), ({ n }) => n >= 6)).length];
    },
    create: async (via, uuid) => {
      const { inserted, instance } = await via.items.create({ uuid, n: 1, m: 1, j: 1 }, { onConflict: "ignore" });
      const expected = world.create(uuid, { ...NEW });
      if (expected && random() < 0.5) hold(instance, uuid, via);
      return [inserted, expected];
    },
    upsert: async (via, uuid) => {
      const item = await via.items.upsert(eq("uuid", uuid), { set: { n: 9 }, setOnInsert: { m: 2, j: 2 } });
      world.upsert(uuid, { n: 9 }, { n: 9, m: 2, j: 2, gone: false });
      if (random() < 0.3) hold(item, uuid, via);
      return [fieldsOf(item), world.shown(item, world.live(uuid)!)];
    },
    removeWhere: async ({ items }, uuid) => [await items.removeWhere(eq("uuid", uuid)), world.removeWhere(uuid) ? 1 : 0],
    remove: async (via, uuid) => {
      const item = await read(via, 0, false, uuid);
      if (item) await persisted(via.items.remove(item));
      if (item) world.remove(uuid, item);
      return [];
    },
    "make one": async (via, uuid) => {
      const row: Row = { n: 5, m: 5, j: (edits += 1000), gone: false };
      // (Of several that are made under one uuid the last is the one that is served, once it is stored.)
      for (const held of world.held.values()) if (held.made && held.uuid === uuid && held.home === homeOf(via)) held.home = undefined;
      hold(via.items.createInstance({ uuid, n: row.n, m: row.m, j: row.j }), uuid, via, row);
      return [];
    },
    hold: async (via, uuid) => {
      hold(await read(via, 0, false, uuid), uuid, via);
      return [];
    }
  };
  /** In a transaction all of them are stored in the end, whether the application asks for that or not. On a database they go in its order. */
  const persisted = async (items: Items): Promise<void> => {
    if (!isBatching || !world.layers.length || random() < 0.5) await items.persist();
  };
  const restore = async ({ items }: Via, uuid: string) => {
    const item = await items.restore(uuid);
    world.restore(uuid);
    return [fieldsOf(item), world.shown(item!, world.live(uuid)!)];
  };
  /** What is done instead with a record that is removed softly: the other calls find it too, but for these. */
  const PAST_GONE = new Set(["patchWhere", "create", "removeWhere", "remove", "hold", "make one"]);
  const saveHeld = async (via: Via, depth: number) => {
    const all = usable();
    if (!all.length) return;
    const held = pick(all);
    touched.add(held.uuid);
    const what = random() < 0.8 ? edit(held) : "as it is";
    const from = held.home === items ? "the manager's" : held.home === world.layers.at(-1) ? "this one's" : "another one's";
    say(depth, `change an instance of ${held.uuid} (${from}${held.made ? ", new" : ""}): ${what}`);
    if (random() < 0.15) return;
    say(depth, `save it through ${via.name}`);
    await persisted(via.items.save(held.item));
    world.save(held);
  };

  /** Whether a record that the transaction has patched is gone: it goes on by what it has read of it, will be refused, and is over with that. */
  let isDoomed = false;
  /** Somebody else, who isn't in the transaction: another manager, or this one. */
  const stranger = async (depth: number): Promise<void> => {
    const isOpen = world.layers.length > 0;
    if (isOpen && isSnapshot) return;
    const free = UUIDS.filter((uuid) => !isOpen || isBatching || !touched.has(uuid));
    if (!free.length) return;
    const uuid = pick(free);
    const via = random() < 0.4 ? manager : { items: other.items, name: "another manager's" };
    const layers = world.layers.splice(0); // (it knows nothing of them)
    const row = world.committed.get(uuid);
    const isWritten = layers.some(({ changes }) => changes.some((change) => change.uuid === uuid));
    /** Whether the outermost transaction went by there being the record, or none: it is refused where that isn't so any more. */
    const isRelied = isBatching && !!layers[0]?.relied.some((one) => one.uuid === uuid && !one.was === !row);
    const kind = pick(["read", "read", "list", "patch", "set", "set", "save", "remove", "create", "transaction"]);
    const log = (what: string) => say(depth, `(outside, ${via.name}: ${what})`);
    try {
      if (kind === "read") return void (log(`get ${uuid}`), await read(via, 0, true, uuid));
      if (kind === "list") return void (log("list"), await list(via, true));
      if (kind === "create" && !row && (!isWritten || isRelied)) return void (log(`create ${uuid}`), await steps.create!(via, uuid));
      if (!row || row.gone) return;
      if (kind === "patch" || kind === "transaction") {
        const isTaken = kind === "transaction" && random() < 0.4;
        log(`${kind === "patch" ? "patch" : `a transaction that patches${isTaken ? " and fails" : ""}`} ${uuid}`);
        const patch = async (items: Items) => void (await items.patch(uuid, { m: inc(1) }));
        const manager = via.items === items ? orm : other.orm;
        if (kind === "patch") await patch(via.items);
        else await manager.transaction(async (tx) => {
          await patch(tx.repository(items.modelName));
          if (isTaken) throw new Failed();
        }).catch(unlessFailed);
        if (!isTaken) world.patch(uuid, [], ({ m }) => ({ m: m + 1 }));
      } else if (kind === "set") {
        const [field, value] = [pick(FIELDS), (edits += 1000)];
        log(`set ${field} of ${uuid} to ${value}`);
        await via.items.patch(uuid, { [field]: value });
        world.patch(uuid, [], () => ({ [field]: value }));
      } else if (kind === "save") {
        const item = (await read(via, 0, true, uuid))!;
        const held = world.held.get(item) ?? { item, uuid, home: via.items, edits: {}, saved: [] };
        if (held.saved.length || Object.keys(held.edits).length) return; // (an instance that the transaction has changed)
        log(`change ${uuid}: ${edit(held)}, and save it`);
        await via.items.save(item).persist();
        world.save(held);
      } else if (kind === "remove" && (!isWritten || (isRelied && !isSoft))) {
        isDoomed = isWritten;
        log(`remove ${uuid}`);
        await via.items.removeWhere(eq("uuid", uuid));
        world.removeWhere(uuid);
      }
    } finally {
      world.layers.push(...layers);
    }
  };

  const unlessFailed = (error: unknown) => {
    if (!(error instanceof Failed)) throw error;
  };

  /** Several that are begun at once: which comes first makes no difference to what is there in the end. */
  const atOnce = async (vias: Via[], scopes: TransactionScope[], depth: number): Promise<void> => {
    say(depth, "at once:");
    const view = world.view();
    const there = UUIDS.filter((uuid) => view.has(uuid));
    if (!there.length) return;
    const running: Array<Promise<unknown>> = [];
    const done: Array<() => void> = [];
    const patched = (uuid: string) => done.push(() => void world.patch(uuid, ["n"], ({ n }) => ({ n: n + 1 })));
    for (let i = 2 + Math.floor(random() * 3); i > 0; i--) {
      const [uuid, via] = [pick(there), pick(vias)];
      touched.add(uuid);
      if (random() < 0.6 || scopes.length >= MAX_DEPTH) {
        say(depth + 1, `patch ${uuid}, ${via.name}`);
        running.push(via.items.patch(uuid, { n: inc(1) }));
        patched(uuid);
      } else {
        const [another, isFailing] = [pick(there), random() < 0.4];
        touched.add(another);
        say(depth + 1, `a transaction inside: patch ${uuid}, ${another}${isFailing ? ", fails" : ""}`);
        const inner = async (tx: TransactionScope) => {
          const own = pick([via.items, tx.repository<Items>(items.modelName)]);
          await own.patch(uuid, { n: inc(1) });
          await own.patch(another, { n: inc(1) });
          if (isFailing) throw new Failed();
        };
        running.push((random() < 0.5 ? orm.transaction(inner) : scopes.at(-1)!.transaction(inner)).catch(unlessFailed));
        if (!isFailing) (patched(uuid), patched(another));
      }
    }
    const outcomes = await Promise.allSettled(running);
    for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    for (const change of done) change();
  };

  /** The instances of `home` show their records as they are now, but for what is changed on them; and stay the ones that are served. */
  const showing = async (home: object, via: Via, isServed: boolean): Promise<void> => {
    const view = world.view();
    for (const [item, held] of world.held) {
      const row = view.get(held.uuid);
      if (held.home !== home || held.made || held.droppedIn || !row || row.gone) continue;
      note(fieldsOf(item), world.shown(item, row), `what an instance of ${held.uuid} shows, ${via.name}`);
      if (isServed) note((await via.items.get(held.uuid)) === item, true, `whether ${held.uuid} is served by its instance, ${via.name}`);
    }
  };

  /** The callback of a transaction: a few steps, and then it may fail. */
  const program = async (scopes: TransactionScope[], outer: Via[]): Promise<void> => {
    const depth = scopes.length;
    const scope = scopes.at(-1)!;
    const own: Via = { items: scope.repository<Items>(items.modelName), name: `scope ${depth}` };
    const vias = [...outer, own];
    /** The manager's own repositories patch in a transaction only where that is written in one flush, and read past it. */
    const repository = () => (random() < 0.5 ? own : pick(isBatching ? [manager, ...vias] : vias));
    for (let i = 1 + Math.floor(random() * 5); i > 0; i--) {
      const kind = pick([...Object.keys(steps), "hold", "save", "save", "save", "save", "at once", "inside", "inside", "inside"]);
      if (kind === "inside") {
        if (depth >= MAX_DEPTH) continue;
        say(depth, "a transaction inside");
        await transaction((run) => (random() < 0.5 ? orm.transaction(run) : pick(scopes).transaction(run)), scopes, vias);
        if (!isDoomed) await showing(world.layers.at(-1)!, own, random() < 0.5);
      } else if (kind === "at once") await atOnce(isBatching ? [manager, ...vias] : vias, scopes, depth);
      else if (kind === "save") await saveHeld(random() < 0.4 ? manager : pick(vias), depth);
      else {
        const [via, uuid] = [repository(), pick(UUIDS)];
        touched.add(uuid);
        const isRestored = world.view().get(uuid)?.gone && !PAST_GONE.has(kind);
        say(depth, `${isRestored ? "restore" : kind} ${kind === "patchWhere" ? "" : `${uuid}, `}${via.name}`);
        const [told, expected] = (await (isRestored ? restore : steps[kind]!)(via, uuid)) as [unknown, unknown];
        note(told, expected, "what it answers");
      }
      while (!isDoomed && random() < 0.3) await outside(() => stranger(depth));
      if (isDoomed) return;
      while (random() < 0.25) await (random() < 0.7 ? read(pick([manager, ...vias]), depth, false) : list(pick([manager, ...vias]), false));
      if (random() < 0.2) await outside(() => read(manager, depth, true));
    }
    if (random() < 0.3) {
      say(depth, "fails");
      throw new Failed();
    }
  };

  /** Run a transaction that `begin` begins, inside those of `scopes`, and tell the model what has become of it. */
  const transaction = async (
    begin: (run: (tx: TransactionScope) => Promise<void>) => Promise<unknown>, scopes: TransactionScope[] = [], vias: Via[] = []
  ): Promise<void> => {
    const outermost = !scopes.length;
    try {
      await begin(async (tx) => {
        world.begin();
        if (outermost) isDoomed = false;
        await program([...scopes, tx], vias);
      });
    } catch (error) {
      const isLost = outermost && isBatching && error instanceof TransactionConflictError && world.isLost;
      if (!isLost && !(error instanceof Failed)) throw error;
      if (isLost) say(0, "is refused");
      world.rollback();
      if (!outermost && random() < 0.25) throw error; // whoever is around it doesn't catch it
      return;
    }
    if (outermost && isBatching) note(false, world.isLost, "whether it is refused");
    world.commit();
  };

  /** What is stored, what the manager serves, and what the instances of it show. */
  const settled = async () => {
    const live = UUIDS.flatMap((uuid) => (world.live(uuid) ? [[uuid, fieldsOf(world.live(uuid))]] : []));
    const fresh = define(backend, isSoft, timestamps);
    const stored = await fresh.items.getMany(UUIDS);
    fresh.orm.dispose();
    note(stored.map((item) => [item.uuid, fieldsOf(item)]), live, "what is stored");
    await showing(items, manager, random() < 0.7);
    for (const item of random() < 0.5 ? await items.getMany(UUIDS) : await items.all().list()) {
      note(fieldsOf(item), world.shown(item, world.live(item.uuid)!), `what the manager's repository serves of ${item.uuid}`);
    }
    if (!timestamps) return;
    for (const item of stored) {
      const own = await items.get(item.uuid);
      const at = (record: Item | null) => Number((record as { updatedAt?: Date } | null)?.updatedAt);
      note(at(own), at(item), `updatedAt of ${item.uuid}`);
    }
  };

  for (let i = 0; i < 4; i++) {
    // Outside of any, too.
    while (random() < 0.4) {
      const kind = pick(["hold", "hold", "make one", "save", "stranger", "stranger", "patch", "create"]);
      const uuid = pick(UUIDS);
      if (kind === "save") await saveHeld(manager, 0);
      else if (kind === "stranger") await stranger(0);
      else if (world.view().get(uuid)?.gone && !PAST_GONE.has(kind)) continue;
      else {
        say(0, `${kind} ${uuid}`);
        const [told, expected] = (await steps[kind]!(manager, uuid)) as [unknown, unknown];
        note(told, expected, "what it answers");
      }
    }
    await items.persist();
    say(0, "a transaction");
    touched.clear();
    await transaction((run) => orm.transaction(run));
    await settled();
  }
  orm.dispose();
  other.orm.dispose();
}
