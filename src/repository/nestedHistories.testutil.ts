/**
 * One random program of transactions, and of transactions inside those, against a plain model of what each leaves behind
 * (`transactionModel.testutil.ts`). Transactions fail at every depth, and whoever is around them catches that or fails as well. They write
 * through the scope of the one that runs, of any around it, or the manager's own repository, one step after the other or several at once,
 * while others (the same manager outside of it, another one, or one that has just been started) read and commit between the steps, and
 * while the outermost is being stored or refused, after which it may run again. Instances are held on to from anywhere, changed, and saved
 * later through any of these repositories, in the transaction they are from, one inside it, a later one, or none. The records reference
 * others (people), embed one, and have a computed field.
 *
 * What each call answers, what is read inside and outside after each step, what instances show at the end of each transaction, what live
 * queries tell, and what is stored in the end have to be what the model says.
 */
import { inspect, isDeepStrictEqual } from "node:util";
import { RepositoryManager, type TransactionScope } from "./RepositoryManager.js";
import type { Repository } from "./Repository.js";
import { computed, integer, relationToMany, relationToOne } from "../properties/factories.js";
import { eq, gte, lt } from "../expressions/index.js";
import { inc } from "./patch.js";
import { TransactionConflictError } from "../core/errors.js";
import { isTransactional, type Backend } from "../core/Backend.js";
import { seededRandom } from "../testing/random.testutil.js";
import { FIELDS, NUMBERS, rowOf, World, type Field, type Held, type Row, type Shown } from "./transactionModel.testutil.js";

const { AsyncLocalStorage } = process.getBuiltinModule("node:async_hooks") as typeof import("node:async_hooks");

const UUIDS = ["a", "b", "c", "d", "e"];
const PEOPLE = ["p", "q", "r", "s", "t", "u", "v", "w"];
const MAX_DEPTH = 4;
/** A live query is of the records whose `n` is more, another one of the others. */
const HIGH = 1_000_000;

interface Person {
  uuid: string;
  n: number;
}
interface House {
  uuid?: string;
  number: number;
}
const PROPERTIES = {
  n: integer(),
  m: integer(),
  j: integer(),
  double: computed((row: { n: number }) => row.n * 2),
  owner: relationToOne<Person>({ model: "nhi_people" }),
  friends: relationToMany<Person>({ model: "nhi_people" }),
  house: relationToOne<House>({ model: "nhi_houses", storage: "embed" })
};
type Items = Repository<typeof PROPERTIES>;
type Item = NonNullable<Awaited<ReturnType<Items["get"]>>>;

const define = (backend: Backend, isSoft: boolean, timestamps: boolean, readThrough?: boolean) => {
  const orm = new RepositoryManager({ backend, readThrough });
  const people = orm.define({ name: "nhi_people", properties: { n: integer() } });
  const houses = orm.define({ name: "nhi_houses", properties: { number: integer() } });
  const name = `nhi_${isSoft ? "notes" : "items"}${timestamps ? "_t" : ""}`;
  const items = orm.define({ name, softDelete: isSoft, timestamps, properties: PROPERTIES }) as unknown as Items;
  return { orm, items, people, houses };
};
type People = ReturnType<typeof define>["people"];

const NEW: Row = rowOf({ n: 1, m: 1, j: 1 });
const fieldsOf = (item: Item | null | undefined): Shown | null =>
  item
    ? {
        n: item.n, m: item.m, j: item.j, owner: item.owner?.uuid ?? null, friends: (item.friends ?? []).map(({ uuid }) => uuid),
        house: item.house?.number ?? null
      }
    : null;
const numbersOf = (row: { n: number; m: number; j: number }) => ({ n: row.n, m: row.m, j: row.j });
class Failed extends Error {}

/** The repositories that a step may use, and how the log names them. */
interface Via {
  items: Items;
  people: People;
  name: string;
}

/** Run the program of `seed` on `backend`. It notes in `log` what it does. */
export async function runHistory(backend: Backend, seed: number, log: string[]): Promise<void> {
  const random = seededRandom(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const isBatching = !(isTransactional(backend) && backend.capabilities.transactions);
  const isAtomic = backend.capabilities.transactions;
  /** A MySQL transaction goes on reading what was there at its first read. */
  const isSnapshot = !isBatching && (backend as { dialect?: { name?: string } }).dialect?.name === "mysql";
  const [isSoft, timestamps] = [random() < 0.3, random() < 0.3];
  const readThrough = pick([undefined, isBatching ? pick([true, false]) : undefined]);
  const { orm, items, people, houses } = define(backend, isSoft, timestamps, readThrough);
  const other = define(backend, isSoft, timestamps);
  await orm.ready();
  await other.orm.ready();
  await other.items.removeWhere(gte("n", -1000), { hard: true });
  const world = new World<Item>(isSoft, timestamps);
  await other.people.patchWhere(gte("n", 2), { n: 1 }); // (what the program before has left)
  for (const uuid of PEOPLE) {
    if (!(await other.people.get(uuid))) await other.people.create({ uuid, n: 1 });
    world.people.set(uuid, 1);
  }
  for (const [i, uuid] of UUIDS.slice(0, 3).entries()) {
    const [owner, friends] = [PEOPLE[i]!, [PEOPLE[i + 1]!]];
    const house = other.houses.createInstance({ number: 5 });
    const related = { owner: await other.people.get(owner), friends: await other.people.getMany(friends), house };
    await other.items.create({ uuid, n: 5, m: 5, j: 5, ...related } as Partial<Item>);
    world.create(uuid, rowOf({ n: 5, m: 5, j: 5, owner, friends, house: 5 }));
  }
  /** Another value each time: what is written again as it is known to be stored isn't written. */
  let values = 0;
  const value = () => (values += 1000) + (random() < 0.5 ? HIGH : 0);
  const manager: Via = { items, people, name: "the manager's" };
  const others: Via = { ...other, name: "another manager's" };
  /** Run what isn't part of the transaction that is open. */
  const outside = AsyncLocalStorage.snapshot() as <T>(run: () => T) => T;
  /** On a database: the records that the open transaction may have locked, or an instance of it may be of. */
  const touched = new Set<string>();
  const say = (depth: number, what: string) => void log.push("  ".repeat(depth) + what);
  const note = (told: unknown, expected: unknown, what: string) => {
    if (!isDeepStrictEqual(told, expected)) throw new Error(`${what}: got ${inspect(told)}, not ${inspect(expected)}`);
  };

  /** Whether it is the manager's repository that reads past a database's transaction, to what is committed. */
  const isPast = (via: Via) => via.items === items && !isBatching;
  /** Whose identity map what `via` hands out now is in: that of the transaction it is used in, whosever it is itself. */
  const homeOf = (via: Via): object | undefined => (isPast(via) ? items : (world.layers.at(-1) ?? via.items));
  /** The ones made by one of several calls at once: which of them it was isn't told. */
  const unclear = new WeakSet<Item>();
  const hold = (item: Item | null | undefined, uuid: string, via: Via, made?: Row): Held<Item> | undefined => {
    if (!item || via.items === other.items || unclear.has(item)) return undefined;
    const known = world.held.get(item);
    if (known) return known;
    const within = isPast(via) ? undefined : world.layers.at(-1);
    const held: Held<Item> = { item, uuid, home: homeOf(via), within, edits: {}, saved: [], made };
    world.held.set(item, held);
    return held;
  };

  /** The instances of people that have been changed: if that is taken back it isn't saved any more, but still on them. */
  const edited = new WeakSet<Person>();
  /**
   * That `item` shows the record as `row` has it, but for what has been changed on it; `isOutside`: to one whom the transaction isn't done.
   * `related`: whether all of the people it references are loaded; one that nobody serves shows those that are (and hears of nobody's
   * numbers but what was taken back of them), and one that hasn't been read since they changed may show those from before.
   */
  const shows = (
    item: Item, row: Row, isOutside: boolean, what: string, related: "all" | "before" | { loaded: ReadonlyMap<string, number> } = "all"
  ): void => {
    const changes = world.changesOf(item, isOutside);
    past.set(item, [...(past.get(item) ?? []), fieldsOf(item)!]);
    const [told, expected] = [fieldsOf(item)!, world.shown(item, row, isOutside)];
    if (related === "before") {
      for (const field of ["owner", "friends"] as const) if (!(field in changes)) Object.assign(expected, { [field]: told[field] });
    } else if (related !== "all") {
      if (!("owner" in changes)) expected.owner &&= told.owner && expected.owner;
      if (!("friends" in changes)) expected.friends = expected.friends.filter((friend) => told.friends.includes(friend));
    }
    note(told, expected, what);
    if (related === "before") return;
    if (!("n" in changes)) note(item.double, row.n * 2, `the computed field of ${what}`);
    const people = [...(item.owner && !("owner" in changes) ? [item.owner] : []), ...("friends" in changes ? [] : (item.friends ?? []))];
    const isKnown = (person: Person) => !edited.has(person) && (related === "all" || related.loaded.has(person.uuid));
    for (const { uuid, n } of people.filter(isKnown)) note(n, world.numberOf(uuid, isOutside), `the number of a person in ${what}`);
  };

  const somebody = async (vias: readonly Via[], besides: ReadonlyArray<string | null | undefined> = []): Promise<Person | null> => {
    const uuid = pick(PEOPLE.filter((person) => !besides.includes(person)));
    return uuid ? pick(vias).people.get(uuid) : null;
  };
  /** What each instance has shown: put back to that, it isn't changed for all that is known of it. */
  const past = new WeakMap<Item, Shown[]>();
  /** What the instances of the record show: another one that is changed to the same, or stored with it for a moment, isn't told apart. */
  const heldOf = (uuid: string) => [...world.held.values()].filter((held) => held.uuid === uuid).map(({ item }) => fieldsOf(item)!);
  /** Change one or two fields of an instance, as an application does: to what isn't known of the record anywhere. */
  const edit = async (held: Held<Item>, vias: readonly Via[]): Promise<string> => {
    const { item, edits, uuid } = held;
    const known = [world.view().get(uuid), world.committed.get(uuid), fieldsOf(item)!, ...heldOf(uuid), ...(past.get(item) ?? [])];
    past.set(item, [...(past.get(item) ?? []), fieldsOf(item)!]);
    for (const field of random() < 0.3 ? [pick(FIELDS), pick(FIELDS)] : [pick(FIELDS)]) {
      if (field === "owner") {
        const owner = random() < 0.2 && known.every((row) => row?.owner) ? null : await somebody(vias, known.map((row) => row?.owner));
        if (!owner && known.some((row) => row && !row.owner)) continue;
        item.owner = owner;
        edits.owner = item.owner?.uuid ?? null;
      } else if (field === "friends") {
        const friend = await somebody(vias, known.flatMap((row) => row?.friends ?? []));
        if (!friend) continue;
        if (random() < 0.5) item.friends.push(friend);
        else item.friends = [friend];
        edits.friends = item.friends.map(({ uuid }) => uuid);
      } else if (field === "house") {
        const number = random() < 0.2 && known.every((row) => row?.house) ? null : value();
        if (number && item.house && random() < 0.5) item.house.number = number;
        else item.house = number === null ? null : (houses.createInstance({ number }) as House);
        edits.house = number;
      } else item[field] = edits[field] = value();
    }
    return JSON.stringify(edits);
  };
  /** The instances that are of a record: `isKept`, of one that is there. */
  const usable = () => {
    const view = world.view();
    for (const [item, held] of world.held) if (held.made && view.has(held.uuid)) world.held.delete(item); // somebody has made another
    return [...world.held.values()].filter((held) => (held.made ? true : !held.droppedIn && view.get(held.uuid)?.gone === false));
  };

  /** What a reader through `via` is to be shown of each record, `null` where there is none. */
  const seen = (via: Via, uuid: string, isOutside: boolean): Row | null =>
    isOutside || isPast(via) ? world.live(uuid, world.committed) : world.live(uuid);
  const isRight = (item: Item | null, via: Via, uuid: string, isOutside: boolean, what: string): void => {
    const row = seen(via, uuid, isOutside);
    if (!item || !row) return note(fieldsOf(item), row, what);
    shows(item, row, isOutside || isPast(via), what);
  };
  const read = async (via: Via, depth: number, isOutside: boolean, uuid = pick(UUIDS)): Promise<Item | null> => {
    if (!isOutside && !isPast(via)) touched.add(uuid);
    const what = `get ${uuid} through ${via.name}${isOutside ? ", outside" : ""}`;
    if (depth) say(depth, `(${what})`);
    const item = await via.items.get(uuid);
    isRight(item, via, uuid, isOutside, what);
    return item;
  };
  const isListed = (found: Item[], via: Via, isOutside: boolean): void => {
    // (One that is written at the end finds the records as they are stored, and shows them as it has left them.)
    const expected = UUIDS.filter((uuid) => seen(via, uuid, isOutside) && (!isBatching || world.live(uuid, world.committed)));
    const what = `list() through ${via.name}${isOutside ? ", outside" : ""}`;
    note(found.map(({ uuid }) => uuid).sort(), expected, what);
    for (const item of found) isRight(item, via, item.uuid, isOutside, `${item.uuid} in a ${what}`);
  };
  const list = async (via: Via, isOutside: boolean): Promise<void> => {
    const isInside = !isOutside && !isPast(via);
    if (isInside) say(world.layers.length, `(list through ${via.name})`);
    if (isInside) for (const uuid of UUIDS) touched.add(uuid);
    isListed(await via.items.all().list(), via, isOutside);
  };

  /** What may leave a record without an owner or a house. */
  const EMPTYING = new Set(["create", "creates at once", "upsert", "upserts at once", "make one", "patch a relation"]);
  /**
   * Whether an instance of the record has been given nothing there, and `kind` may store the same: what is stored couldn't be told from
   * what the application has changed then.
   */
  const isAlike = (kind: string, uuid: string): boolean => EMPTYING.has(kind) && [...world.held.values()].some(
    (held) => held.uuid === uuid && Object.values(world.changesOf(held.item, true)).includes(null)
  );
  /** The instance that a call has made the record from. */
  const madeBy = (item: Item, uuid: string, via: Via, row: Row): void => {
    const held = hold(item, uuid, via);
    if (held) world.madeIn(held, row, undefined, true);
  };
  /** Each makes a write, and the model the same: what is told is compared with what it says. */
  const steps: Record<string, (via: Via, uuid: string, vias: readonly Via[]) => Promise<unknown>> = {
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
      return [both && [numbersOf(both.before), numbersOf(both.after)], done && [numbersOf(done.before), numbersOf(done.after)]];
    },
    "patch a relation": async ({ items }, uuid, vias) => {
      const person = await somebody(vias, heldOf(uuid).flatMap(({ owner, friends }) => [owner, ...friends]));
      if (!person) return [];
      const [spec, set] = pick([
        [{ owner: person }, { owner: person.uuid }],
        [{ owner: null }, { owner: null }],
        [{ friends: [person] }, { friends: [person.uuid] }],
        [{ house: null }, { house: null }]
      ] as const);
      const done = world.patch(uuid, [], () => ({ ...set }) as Partial<Row>);
      if (random() < 0.5) return [await items.patchWhere(eq("uuid", uuid), spec as object), done ? 1 : 0];
      const item = await items.patch(uuid, spec as object);
      return [fieldsOf(item), done && world.shown(item!, world.live(uuid)!)];
    },
    patchWhere: async ({ items }) => {
      for (const uuid of UUIDS) touched.add(uuid);
      const told = await items.patchWhere(gte("n", 6), { m: inc(1), n: 0 });
      return [told, UUIDS.filter((uuid) => world.patch(uuid, ["n", "m"], ({ m }) => ({ n: 0, m: m + 1 }), ({ n }) => n >= 6)).length];
    },
    create: async (via, uuid) => {
      const { inserted, instance } = await via.items.create({ uuid, n: 1, m: 1, j: 1 }, { onConflict: "ignore" });
      const expected = world.create(uuid, NEW);
      if (expected) madeBy(instance, uuid, via, NEW);
      return [inserted, expected];
    },
    "creates at once": async (via, uuid) => {
      const create = (n: number) => via.items.create({ uuid, n, m: 1, j: 1 }, { onConflict: "ignore" });
      const both = await Promise.all([create(1), create(2)]);
      const made = both.find(({ inserted }) => inserted);
      const expected = world.create(uuid, { ...NEW, n: made?.instance.n ?? 0 });
      if (made) madeBy(made.instance, uuid, via, { ...NEW, n: made.instance.n! });
      return [both.filter(({ inserted }) => inserted).length, expected ? 1 : 0];
    },
    upsert: async (via, uuid) => {
      const n = value();
      const item = await via.items.upsert(eq("uuid", uuid), { set: { n }, setOnInsert: { m: 2, j: 2 } });
      const row = rowOf({ n, m: 2, j: 2 });
      const isMade = world.upsert(uuid, { n }, row, item);
      if (isMade) madeBy(item, uuid, via, row);
      else if (random() < 0.3) hold(item, uuid, via);
      return [fieldsOf(item), world.shown(item, world.live(uuid)!)];
    },
    "upserts at once": async (via, uuid) => {
      const [n, m] = [value(), value()];
      const upsert = (set: { n: number } | { m: number }) =>
        via.items.upsert(eq("uuid", uuid), { set, setOnInsert: { n: 2, m: 2, j: 2, ...set } });
      const [item, same] = await Promise.all([upsert({ n }), upsert({ m })]);
      if (world.upsert(uuid, { n, m }, rowOf({ n, m, j: 2 }), item)) unclear.add(item);
      return [[fieldsOf(item), item === same], [world.shown(item, world.live(uuid)!), true]];
    },
    removeWhere: async ({ items }, uuid) => [await items.removeWhere(eq("uuid", uuid)), world.removeWhere(uuid) ? 1 : 0],
    "removals at once": async ({ items }, uuid) => {
      const both = await Promise.all([items.removeWhere(eq("uuid", uuid)), items.removeWhere(eq("uuid", uuid))]);
      return [both[0] + both[1], world.removeWhere(uuid) ? 1 : 0];
    },
    remove: async (via, uuid) => {
      const item = await read(via, 0, false, uuid);
      if (item) await persisted(via.items.remove(item));
      if (item) world.remove(uuid, item);
      return [];
    },
    "make one": async (via, uuid, vias) => {
      // (Not one that another instance of it has been given: that couldn't be told from what is stored of this one.)
      const owner = random() < 0.5 ? await somebody(vias, heldOf(uuid).map((held) => held.owner)) : null;
      const row = rowOf({ n: 5, m: 5, j: value(), owner: owner?.uuid ?? null });
      // (Of several that are made under one uuid the last is the one that is served, once it is stored.)
      for (const held of world.held.values()) if (held.made && held.uuid === uuid && held.home === homeOf(via)) held.home = undefined;
      hold(via.items.createInstance({ uuid, ...numbersOf(row), owner } as Partial<Item>), uuid, via, row);
      return [];
    },
    hold: async (via, uuid) => {
      hold(await read(via, 0, false, uuid), uuid, via);
      return [];
    },
    "read at once": async (via, uuid) => {
      const lists = random() < 0.4;
      if (lists && !isPast(via)) for (const uuid of UUIDS) touched.add(uuid);
      const listing = () => (lists ? via.items.all().list() : undefined);
      const [first, second, all] = await Promise.all([via.items.get(uuid), via.items.get(uuid), listing()]);
      for (const item of [first, second]) isRight(item, via, uuid, false, `one of two get(${uuid}) at once through ${via.name}`);
      if (all) isListed(all, via, false);
      return [first === second, true];
    },
    "patch a person": async ({ people }) => {
      const [uuid, n] = [pick(PEOPLE), value()];
      const person = await people.patch(uuid, { n });
      world.setNumber(uuid, n);
      return [person?.n, n];
    },
    "save a person": async ({ people }) => {
      const [uuid, n] = [pick(PEOPLE), value()];
      const person = (await people.get(uuid))!;
      person.n = n;
      edited.add(person as Person);
      await persisted(people.save(person));
      world.setNumber(uuid, n);
      return [];
    }
  };
  /**
   * In a transaction all of them are stored in the end, whether the application asks for that or not. On a database they go in its order.
   */
  const persisted = async (repository: { persist(): Promise<unknown> }): Promise<void> => {
    if (!isBatching || !world.layers.length || random() < 0.5) await repository.persist();
  };
  const restore = async ({ items }: Via, uuid: string) => {
    const item = await items.restore(uuid);
    world.restore(uuid);
    return [fieldsOf(item), world.shown(item!, world.live(uuid)!)];
  };
  /** What is done instead with a record that is removed softly: the other calls find it too, but for these. */
  const PAST_GONE = new Set([
    "patchWhere", "create", "creates at once", "removeWhere", "removals at once", "remove", "hold", "make one", "read at once",
    "patch a person", "save a person"
  ]);
  const saveHeld = async (via: Via, vias: readonly Via[], depth: number) => {
    const all = usable();
    if (!all.length) return;
    const held = pick(all);
    touched.add(held.uuid);
    const what = random() < 0.8 ? await edit(held, vias) : "as it is";
    const others = held.home ? "another one's" : "nobody's";
    const from = held.home === items ? "the manager's" : held.home === world.layers.at(-1) ? "this one's" : others;
    say(depth, `change an instance of ${held.uuid} (${from}${held.made ? ", new" : ""}): ${what}`);
    if (random() < 0.15) return;
    say(depth, `save it through ${via.name}`);
    await persisted(via.items.save(held.item));
    world.save(held, world.layers.at(-1) ?? items);
  };

  /**
   * Whether a record that the transaction has patched is gone: it goes on by what it has read of it, and will be refused. So it ends then.
   */
  let isDoomed = false;
  /** Somebody else, who isn't in the transaction: another manager, one that has just been started, or this one. */
  const stranger = async (depth: number): Promise<void> => {
    const isOpen = world.layers.length > 0;
    if (isOpen && isSnapshot) return;
    const free = UUIDS.filter((uuid) => !isOpen || isBatching || !touched.has(uuid));
    if (!free.length) return;
    const uuid = pick(free);
    const via = random() < 0.4 ? manager : others;
    const layers = world.layers.splice(0); // (it knows nothing of them)
    const row = world.committed.get(uuid);
    const isWritten = layers.some(({ changes }) => changes.some((change) => change.uuid === uuid));
    /** Whether the outermost transaction went by there being the record, or none: it is refused where that isn't so any more. */
    const isRelied = isBatching && !!layers[0]?.relied.some((one) => one.uuid === uuid && !one.was === !row);
    const kind = pick([
      "read", "read", "list", "patch", "set", "set", "save", "remove", "create", "transaction", "person", "start", "start"
    ]);
    const log = (what: string) => say(depth, `(outside, ${via.name}: ${what})`);
    try {
      if (kind === "read") return void (log(`get ${uuid}`), await read(via, 0, true, uuid));
      if (kind === "list") return void (log("list"), await list(via, true));
      if (kind === "create" && !row && (!isWritten || isRelied) && !isAlike(kind, uuid)) {
        log(`create ${uuid}`);
        return void (await steps.create!(via, uuid, []));
      }
      if (kind === "person" && (isBatching || !isOpen)) return void (log("patch a person"), await steps["patch a person"]!(via, uuid, []));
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
        const [field, number] = [pick(NUMBERS), value()];
        log(`set ${field} of ${uuid} to ${number}`);
        await via.items.patch(uuid, { [field]: number });
        world.patch(uuid, [], () => ({ [field]: number }));
      } else if (kind === "save") {
        const item = (await read(via, 0, true, uuid))!;
        const held = world.held.get(item) ?? { item, uuid, home: via.items, edits: {}, saved: [] };
        if (held.saved.length || Object.keys(held.edits).length) return; // (an instance that the transaction has changed)
        log(`change ${uuid}: ${await edit(held, [via])}, and save it`);
        await via.items.save(item).persist();
        world.save(held);
      } else if (kind === "remove" && (!isWritten || (isRelied && !isSoft))) {
        isDoomed = isWritten;
        log(`remove ${uuid}`);
        await via.items.removeWhere(eq("uuid", uuid));
        world.removeWhere(uuid);
      } else if (kind === "start") {
        // One that knows nothing of the record yet: several requests ask for it at once, one of which may be told that it is there.
        const isCreating = random() < 0.4;
        const what = `two get ${uuid} at once${isCreating ? ", one creates it" : ""}, and one of them saves it`;
        say(depth, `(outside, a manager that has just started: ${what})`);
        const fresh = define(backend, isSoft, timestamps);
        const create = async () => {
          for (let i = Math.floor(random() * 3); i > 0; i--) await null;
          return fresh.items.create({ uuid, n: 1, m: 1, j: 1 }, { onConflict: "ignore" });
        };
        const creating = isCreating ? () => create() : () => undefined;
        const [item, second, created] = await Promise.all([fresh.items.get(uuid), fresh.items.get(uuid), creating()]);
        for (const one of [item, second]) shows(one!, row, true, `what a manager that has just started has of ${uuid}`);
        note(created?.inserted ?? false, false, "whether a create() of one that is there has made it");
        const j = value();
        item!.j = j;
        await fresh.items.save(item!).persist();
        fresh.orm.dispose();
        world.patch(uuid, [], () => ({ j }));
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
  const showing = async (home: object, via: Via, isServed: boolean, besides?: string): Promise<void> => {
    const view = world.view();
    for (const [item, held] of world.held) {
      const row = view.get(held.uuid);
      if (held.home !== home || held.made || held.droppedIn || !row || row.gone) continue;
      // (On D1 a write may be answered after a later one, so what is told of two at once needn't be the last of it: the next read tells.)
      if (held.uuid !== besides) shows(item, row, false, `what an instance of ${held.uuid} shows, ${via.name}`, "before");
      if (!isServed) continue;
      note((await via.items.get(held.uuid)) === item, true, `whether ${held.uuid} is served by its instance, ${via.name}`);
      shows(item, row, false, `what the instance of ${held.uuid} shows that is served, ${via.name}`);
      if (!item.owner || "owner" in world.changesOf(item)) continue;
      const isTheirs = (await via.people.get(item.owner.uuid)) === item.owner;
      note(isTheirs, true, `whether ${held.uuid} references the person that is served, ${via.name}`);
    }
  };

  /** The callback of a transaction: a few steps, and then it may fail. */
  const program = async (scopes: TransactionScope[], outer: Via[]): Promise<void> => {
    const depth = scopes.length;
    const scope = scopes.at(-1)!;
    const [its, their] = [scope.repository<Items>(items.modelName), scope.repository<People>("nhi_people")];
    const own: Via = { items: its, people: their, name: `scope ${depth}` };
    const vias = [...outer, own];
    const everybodys = [manager, ...vias];
    /** The manager's own repositories patch in a transaction only where that is written in one flush, and read past it. */
    const repository = () => (random() < 0.5 ? own : pick(isBatching ? everybodys : vias));
    const often = ["hold", "hold", "save", "save", "save", "save", "save", "inside", "inside", "inside", "inside"];
    const kinds = [...Object.keys(steps), "at once", ...often];
    for (let i = 1 + Math.floor(random() * 5); i > 0; i--) {
      const kind = pick(kinds);
      if (kind === "inside") {
        if (depth >= MAX_DEPTH) continue;
        say(depth, "a transaction inside");
        await transaction((run) => (random() < 0.5 ? orm.transaction(run) : pick(scopes).transaction(run)), scopes, vias);
        if (!isDoomed) await showing(world.layers.at(-1)!, own, random() < 0.5);
      } else if (kind === "at once") await atOnce(isBatching ? everybodys : vias, scopes, depth);
      else if (kind === "save") await saveHeld(random() < 0.4 ? manager : pick(vias), everybodys, depth);
      else {
        const [via, uuid] = [repository(), pick(UUIDS)];
        if (isAlike(kind, uuid)) continue;
        touched.add(uuid);
        const isRestored = world.view().get(uuid)?.gone && !PAST_GONE.has(kind);
        say(depth, `${isRestored ? "restore" : kind} ${kind === "patchWhere" ? "" : `${uuid}, `}${via.name}`);
        const [told, expected] = (await (isRestored ? restore : steps[kind]!)(via, uuid, everybodys)) as [unknown, unknown];
        note(told, expected, "what it answers");
      }
      while (!isDoomed && random() < 0.3) await outside(() => stranger(depth));
      if (isDoomed) return;
      while (random() < 0.25) await (random() < 0.7 ? read(pick(everybodys), depth, false) : list(pick(everybodys), false));
      if (random() < 0.2) await outside(() => read(manager, depth, true));
    }
    if (random() < 0.3) {
      say(depth, "fails");
      throw new Failed();
    }
  };

  /** What others do while the outermost transaction is being stored, or taken back. */
  interface Beside {
    done: Promise<void>;
    /** What that leaves, once the transaction is one or the other; and the record that it is about. */
    then?: () => void;
    uuid?: string;
  }
  let beside: Beside | undefined;
  let lastBeside: string | undefined;
  const pause = async () => {
    for (let i = Math.floor(random() * 10); i > 0; i--) await (random() < 0.6 ? null : new Promise((resolve) => setImmediate(resolve)));
  };
  /** (Nothing of it depends on which comes first. `isStored`: whether the transaction is going to be.) */
  const begunBeside = (isStored: boolean): Beside | undefined => {
    const [before, after] = [world.committed, isStored ? world.view() : world.committed];
    const own = (uuid: string) => world.own(uuid);
    const isThere = (uuid: string) => world.live(uuid, before) && world.live(uuid, world.view());
    const free = UUIDS.filter((uuid) => isThere(uuid) && !world.isRelied(uuid) && own(uuid) !== "all");
    // (Where the store writes one record after the other, a standalone Mongo, others can read what isn't all there yet.)
    const kind = pick(["patch", "save", "save", ...(isAtomic ? ["read", "read", "read"] : [])]);
    if (kind === "patch") {
      const uuid = pick(free);
      if (!uuid || (own(uuid) as Set<string>).has("j")) return undefined;
      const [via, j] = [pick([manager, others]), value()];
      say(1, `(beside its end, ${via.name}: set j of ${uuid} to ${j})`);
      const patch = async () => {
        await pause();
        await via.items.patch(uuid, { j });
      };
      return { done: patch(), uuid, then: () => void world.patch(uuid, [], () => ({ j })) };
    }
    if (kind === "save") {
      // An instance of the manager's, which the transaction may have saved: what that has of it goes along.
      const isUsable = ({ home, uuid, made, droppedIn }: Held<Item>) => home === items && free.includes(uuid) && !made && !droppedIn;
      const held = pick([...world.held.values()].filter(isUsable));
      if (!held) return undefined;
      const changes = world.changesOf(held.item, true);
      const written = own(held.uuid) as Set<string>;
      const row = world.live(held.uuid)!;
      if ("owner" in changes || "friends" in changes) return undefined; // (people of the transaction's own, which is over then)
      const isOther = ([field, is]: [string, unknown]) => written.has(field) && !isDeepStrictEqual(row[field as Field], is);
      if ("m" in changes || written.has("m") || Object.entries(changes).some(isOther)) return undefined;
      // (On a database they are in one column, of which the later save writes all: `relations-share-a-column` in docs/OPEN_BUGS.md.)
      if (!isBatching && "house" in changes && (written.has("owner") || written.has("friends"))) return undefined;
      const m = value();
      say(1, `(beside its end, the manager's: set m of its instance of ${held.uuid} to ${m}, and save that)`);
      const save = async () => {
        await pause();
        held.item.m = held.edits.m = m;
        await items.save(held.item).persist();
      };
      return { done: save(), uuid: held.uuid, then: () => world.save(held) };
    }
    say(1, "(beside its end: others read)");
    const people = new Map(PEOPLE.map((uuid) => [uuid, [world.numberOf(uuid, true), world.numberOf(uuid, !isStored)]]));
    const fits = (item: Item | null, uuid: string, how: string) => {
      const rows = [world.live(uuid, before), world.live(uuid, after)];
      if (item && rows[0] && !rows[1]) return; // (removed since: it is the instance of nothing)
      const expected = rows.map((row, i) => row && (item ? world.shown(item, row, i === 0) : row));
      // (Between the two, where it is told of the record and the transaction isn't over, what that has saved of the instance is a change.)
      if (item && rows[1]) expected.push(world.shown(item, rows[1], true));
      // (What it references is as one of them has it, too: one that is told of a change after it was read may show that later.)
      const told = fieldsOf(item);
      const isAs = (row: Shown | null, fields: readonly Field[]) =>
        !!row === !!told && fields.every((field) => isDeepStrictEqual(row?.[field], told?.[field]));
      const parts = [["n", "m", "j", "house"], ["owner"], ["friends"]] as const;
      const isFitting = parts.every((fields) => expected.some((row) => isAs(row, fields)));
      if (!isFitting) note(told, expected, `${how} of ${uuid} beside the end of a transaction`);
      const owner = item && !("owner" in world.changesOf(item, true)) ? item.owner : null;
      if (!owner || edited.has(owner)) return;
      const numbers = people.get(owner.uuid)!;
      if (!numbers.includes(owner.n)) note(owner.n, numbers, `the number of a person in ${how} beside the end`);
    };
    const reads = async () => {
      for (let i = 1 + Math.floor(random() * 3); i > 0; i--) {
        await pause();
        const uuid = pick(UUIDS);
        const how = pick(["a get()", "a get()", "a list()", "a transaction's get()"]);
        if (how === "a get()") fits(await items.get(uuid), uuid, how);
        else if (how === "a list()") for (const item of await items.all().list()) fits(item, item.uuid, how);
        else {
          const own = (tx: TransactionScope) => (random() < 0.5 && isBatching ? items : tx.repository<Items>(items.modelName));
          fits(await orm.transaction((tx) => own(tx).get(uuid)), uuid, how);
        }
      }
    };
    return { done: reads() };
  };

  /** Run a transaction that `begin` begins, inside those of `scopes`, and tell the model what has become of it. */
  const transaction = async (
    begin: (run: (tx: TransactionScope) => Promise<void>) => Promise<unknown>, scopes: TransactionScope[] = [], vias: Via[] = []
  ): Promise<void> => {
    const outermost = !scopes.length;
    let isRunAgain = false;
    const ended = async (isStored: boolean) => {
      const others = beside;
      beside = undefined;
      lastBeside = others?.uuid;
      await others?.done;
      if (isStored) world.commit();
      const { back, people } = isStored ? { back: [], people: new Map() } : world.rollback();
      const view = world.view();
      for (const { item, uuid, made, droppedIn } of back) {
        const row = view.get(uuid);
        const what = `what an instance of ${uuid} shows, taken back`;
        if (made) note(fieldsOf(item), world.shown(item, made), what);
        else if (row && !row.gone && !droppedIn && uuid !== others?.uuid) shows(item, row, false, what, { loaded: people });
      }
      others?.then?.();
    };
    try {
      await begin(async (tx) => {
        if (isRunAgain) {
          note(world.isLost, true, "whether the run before was lost");
          await ended(false);
          say(0, "is lost, and runs again");
        }
        isRunAgain = true;
        world.begin();
        if (outermost) isDoomed = false;
        const run = program([...scopes, tx], vias);
        if (!outermost) return run;
        const isStored = await run.then(() => !world.isLost, () => false);
        if (random() < 0.4) beside = outside(() => begunBeside(isStored));
        beside?.done.catch(() => {});
        await run;
      });
    } catch (error) {
      const isLost = outermost && isBatching && error instanceof TransactionConflictError && world.isLost;
      if (!isLost && !(error instanceof Failed)) throw error;
      if (isLost) say(0, "is refused");
      await ended(false);
      if (!outermost && random() < 0.25) throw error; // whoever is around it doesn't catch it
      return;
    }
    if (outermost && isBatching) note(false, world.isLost, "whether it is refused");
    await ended(true);
  };

  /** What live queries of the manager have told last, where this program has any. */
  const live: { high?: string[]; low?: string[] } = {};
  const uuidsOf = (found: Item[]) => found.map(({ uuid }) => uuid).sort();
  const subscribed = random() < 0.25 ? [
    items.all().filter(gte("n", HIGH)).subscribe((found) => void (live.high = uuidsOf(found))),
    items.all().filter(lt("n", HIGH)).subscribe((found) => void (live.low = uuidsOf(found)))
  ] : [];
  const told = async () => {
    const uuids = UUIDS.filter((uuid) => world.live(uuid));
    const [high, low] = [true, false].map((isHigh) => uuids.filter((uuid) => world.live(uuid)!.n >= HIGH === isHigh));
    for (let i = 0; i < 60 && !isDeepStrictEqual(live, { high, low }); i++) {
      await new Promise((resolve) => setTimeout(resolve, i < 5 ? 0 : 20));
    }
    note(live, { high, low }, "what the live queries have told");
  };

  /** What is stored, what the manager serves, and what the instances of it show. */
  const settled = async () => {
    const live = UUIDS.flatMap((uuid) => (world.live(uuid) ? [[uuid, world.shown({} as Item, world.live(uuid)!)]] : []));
    const fresh = define(backend, isSoft, timestamps);
    const stored = await fresh.items.getMany(UUIDS);
    fresh.orm.dispose();
    note(stored.map((item) => [item.uuid, fieldsOf(item)]), live, "what is stored");
    await showing(items, manager, random() < 0.7, lastBeside);
    for (const item of random() < 0.5 ? await items.getMany(UUIDS) : await items.all().list()) {
      shows(item, world.live(item.uuid)!, false, `what the manager's repository serves of ${item.uuid}`);
    }
    if (timestamps) {
      for (const item of stored) {
        const own = await items.get(item.uuid);
        const at = (record: Item | null) => Number((record as { updatedAt?: Date } | null)?.updatedAt);
        note(at(own), at(item), `updatedAt of ${item.uuid}`);
      }
    }
    if (subscribed.length) await told();
  };

  try {
    if (subscribed.length) await told();
    for (let i = 0; i < 4; i++) {
      // Outside of any, too.
      while (random() < 0.4) {
        const kind = pick([
          "hold", "hold", "make one", "save", "stranger", "stranger", "patch", "create", "upsert", "patch a relation", "read at once"
        ]);
        const uuid = pick(UUIDS);
        if (kind === "save") await saveHeld(manager, [manager], 0);
        else if (kind === "stranger") await stranger(0);
        else if (isAlike(kind, uuid) || (world.view().get(uuid)?.gone && !PAST_GONE.has(kind))) continue;
        else {
          say(0, `${kind} ${uuid}`);
          const [told, expected] = (await steps[kind]!(manager, uuid, [manager])) as [unknown, unknown];
          note(told, expected, "what it answers");
        }
      }
      await items.persist();
      const retries = isBatching && random() < 0.4 ? 2 : 0;
      say(0, `a transaction${retries ? ", with retries" : ""}`);
      touched.clear();
      await transaction((run) => orm.transaction(run, { retries }));
      await settled();
    }
  } finally {
    for (const unsubscribe of subscribed) unsubscribe();
    orm.dispose();
    other.orm.dispose();
  }
}
