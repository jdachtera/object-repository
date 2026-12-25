/**
 * Several calls at once that meet in one record, outside of transactions and in one: each is answered the record as it is stored, whole,
 * and a save of what one was answered writes nothing but what has been changed on it.
 */
import { describe, expect, it } from "vitest";
import { useEngines, withD1, withReplicaSet, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager, type TransactionScope } from "./RepositoryManager.js";
import { integer, relationToMany, relationToOne, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { inc } from "./patch.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { ValidationError } from "../properties/schema.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("cao_");
withD1(engines);
withReplicaSet(engines);
const every: Engine[] = [
  { name: "reference", open: async () => engines.reference() },
  ...engines.list.filter(({ name }) => name !== "Postgres (pg-mem)"),
  { name: "hooks in memory", open: async () => new HooksBackend(engines.reference(), {}) },
  { name: "a policy in memory", open: async () => new PolicyBackend(engines.reference(), {}) }
];

function on(title: string, run: (backend: Backend) => Promise<void>, list: readonly Engine[] = every): void {
  it.each(list.map((engine) => [engine.name, engine] as const))(`${title} [%s]`, async (_name, engine) => {
    const backend = await engine.open();
    if (!backend) return;
    try {
      await run(backend);
    } finally {
      (backend as Partial<{ close(): void }>).close?.();
    }
  }, 60_000);
}

interface Named {
  uuid: string;
  name?: string;
}
function define(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const people = orm.define({ name: "cao_people", properties: { name: text(), boss: relationToOne<Named>({ model: "cao_people" }) } });
  const items = orm.define({
    name: "cao_items",
    properties: {
      n: integer(),
      m: integer(),
      note: text(),
      owner: relationToOne<Named>({ model: "cao_people" }),
      second: relationToOne<Named>({ model: "cao_people" }),
      others: relationToMany<Named>({ model: "cao_people" })
    }
  });
  const properties = { n: integer(), owner: relationToOne<Named>({ model: "cao_people" }) };
  const notes = orm.define({ name: "cao_notes", softDelete: true, properties });
  return { orm, people, items, notes };
}
type Items = ReturnType<typeof define>["items"];
type Item = NonNullable<Awaited<ReturnType<Items["get"]>>>;
const mine = (tx: TransactionScope) => tx.repository<Items>("cao_items");

/** People p and q, each the other's boss, and an item a that references them. `fresh`: a manager that has read nothing yet. */
async function boot(backend: Backend) {
  const { orm, people, items } = define(backend);
  await orm.ready();
  const [p, q] = [people.createInstance({ uuid: "p", name: "p" }), people.createInstance({ uuid: "q", name: "q" })];
  Object.assign(p, { boss: q });
  Object.assign(q, { boss: p });
  await people.save(p).save(q).persist();
  await items.create({ uuid: "a", n: 1, m: 1, owner: p, second: q, others: [p, q] });
  const stored = async (uuid = "a") => {
    const plan = { model: "cao_items", where: eq("uuid", uuid).serialize(), order: [], paging: { start: 0 } };
    const [row] = await backend.query(plan, SYSTEM_CONTEXT);
    return row && Object.fromEntries(Object.entries(row).filter(([name, value]) => name !== "uuid" && value !== null));
  };
  const fresh = async () => {
    const manager = define(backend);
    await manager.orm.ready();
    return manager;
  };
  return { fresh, stored };
}
const shown = (item: Item | null | undefined) => {
  const owner = item?.owner as (Named & { boss?: Named }) | null | undefined;
  return item && [owner?.name, item.second?.name, (item.others ?? []).map(({ name }) => name).join("+"), owner?.boss?.uuid];
};
const WHOLE = ["p", "q", "p+q", "q"];

describe("reading a record", () => {
  on("each is answered it with its relations, and who saves it afterwards keeps them", async (backend) => {
    const { fresh, stored } = await boot(backend);
    for (let round = 2; round < 12; round++) {
      const { orm, items } = await fresh();
      const [one, two, listed] = await Promise.all([items.get("a"), items.get("a"), round % 2 ? items.all().list() : undefined]);
      expect([shown(one), shown(two), ...(listed ?? []).map(shown)]).toEqual(listed ? [WHOLE, WHOLE, WHOLE] : [WHOLE, WHOLE]);
      const later = (await items.get("a"))!;
      expect([later === one, later === two]).toEqual([true, true]);
      later.n = round;
      await items.save(later).persist();
      orm.dispose();
      expect(await stored()).toEqual({ n: round, m: 1, owner: "p", second: "q", others: ["p", "q"] });
    }
  });

  on("one of them saves it at once", async (backend) => {
    const { fresh, stored } = await boot(backend);
    const save = async (items: Items, n: number) => {
      const item = (await items.get("a"))!;
      item.n = n;
      items.save(item);
    };
    for (let round = 0; round < 10; round++) {
      const { orm, items } = await fresh();
      const isWarm = round % 2 > 0;
      if (isWarm) await items.get("a");
      await Promise.all([items.get("a"), save(items, 10 * round + 2)]);
      await items.persist();
      await orm.transaction((tx) => Promise.all([mine(tx).get("a"), save(mine(tx), 10 * round + 3)]));
      // (Reading through the manager's own repository in a transaction, too.)
      await orm.transaction((tx) => Promise.all([items.get("a"), items.get("a"), save(mine(tx), 10 * round + 4)]));
      orm.dispose();
      expect(await stored()).toEqual({ n: 10 * round + 4, m: 1, owner: "p", second: "q", others: ["p", "q"] });
    }
  });
});

describe("making a record", () => {
  on("that is there: who reads it meanwhile is answered that one, and keeps it", async (backend) => {
    const { fresh, stored } = await boot(backend);
    const others = await fresh();
    for (let round = 0; round < 24; round++) {
      const uuid = `made ${round}`;
      await others.items.create({ uuid, n: 100, note: "theirs" });
      const { orm, items } = await fresh();
      const making = items.create({ uuid, n: 1 }, { onConflict: round % 2 ? "ignore" : "fail" }).catch(() => {});
      for (let i = round % 6; i > 0; i--) await new Promise((resolve) => setImmediate(resolve));
      const item = (await items.get(uuid))!;
      expect([item.n, item.note]).toEqual([100, "theirs"]);
      item.m = 7;
      await items.save(item).persist();
      await making;
      orm.dispose();
      expect(await stored(uuid)).toEqual({ n: 100, m: 7, note: "theirs", others: [] });
    }
  });

  it("upserts of two processes at once: each is answered the record that is stored, and saving that takes nothing from it", async () => {
    // (Each with a connection of its own: neither hears of the other's writes.)
    const [one, two] = [define(new IndexedDBBackend({ name: "cao_upserts" })), define(new IndexedDBBackend({ name: "cao_upserts" }))];
    await one.orm.ready();
    await two.orm.ready();
    for (let round = 0; round < 30; round++) {
      const match = eq("uuid", `u${round}`);
      const upserts = [{ n: 1 }, { m: 2 }, { note: "x" }].map((set, i) => (i % 2 ? one : two).items.upsert(match, { set }));
      const also = [{ n: 1 }, { m: 2 }, { note: "x" }].map((set, i) => (i % 2 ? two : one).items.upsert(match, { set }));
      const [first, second, third] = await Promise.all(upserts);
      expect([first!.n, second!.m, third!.note]).toEqual([1, 2, "x"]);
      for (const [i, item] of (await Promise.all(also)).entries()) await (i % 2 ? two : one).items.save(item).persist();
      const item = (await define(new IndexedDBBackend({ name: "cao_upserts" })).items.get(`u${round}`))!;
      expect([item.n, item.m, item.note]).toEqual([1, 2, "x"]);
    }
  }, 60_000);

  /** In one transaction, whose calls take turns. */
  on("in one transaction: one of several makes it, and nothing of the others is lost", async (backend) => {
    const { fresh, stored } = await boot(backend);
    const { orm } = await fresh();
    for (let round = 0; round < 10; round++) {
      const uuid = `x${round}`;
      const made = await orm.transaction((tx) => Promise.all([1, 2].map((n) => mine(tx).create({ uuid, n }, { onConflict: "ignore" }))));
      expect(made.map(({ inserted }) => inserted).sort()).toEqual([false, true]);
      const removed = await orm.transaction((tx) => Promise.all([1, 2].map(() => mine(tx).removeWhere(eq("uuid", uuid)))));
      expect(removed.sort()).toEqual([0, 1]);
      const both = await orm.transaction((tx) => Promise.all([{ n: 5 }, { m: 6 }].map((set) => mine(tx).upsert(eq("uuid", uuid), { set }))));
      expect([both[0] === both[1], both[0]!.n, both[0]!.m]).toEqual([true, 5, 6]);
      expect(await stored(uuid)).toEqual({ n: 5, m: 6, others: [] });
    }
  });
});

describe("writing a record", () => {
  on("in a transaction and beside it, each another field: it is served as it is stored", async (backend) => {
    const { fresh, stored } = await boot(backend);
    const { orm, items } = await fresh();
    for (let round = 0; round < 40; round++) {
      const uuid = `w${round}`;
      await items.create({ uuid, n: 1, m: 1 });
      const transaction = orm.transaction((tx) => mine(tx).patch(uuid, { n: inc(1) }));
      for (let i = round % 8; i > 0; i--) await (round % 3 ? null : new Promise((resolve) => setImmediate(resolve)));
      await Promise.all([transaction, items.patch(uuid, { m: inc(1) })]);
      const { n, m } = (await items.get(uuid))!;
      expect([n, m, await stored(uuid)]).toEqual([2, 2, { n: 2, m: 2, others: [] }]);
    }
  });
});

describe("a read that takes its time", () => {
  /** In memory, but what a query finds is only told once `letGo` is called. `asked`: resolves once one waits for that. */
  function slow() {
    const backend = new InMemoryBackend();
    const query = backend.query.bind(backend);
    let waiting: { asked: () => void; until: Promise<void>; model: string } | undefined;
    backend.query = async (plan, ctx) => {
      const rows: JsonObject[] = await query(plan, ctx);
      if (waiting?.model === plan.model) {
        const { asked, until } = waiting;
        waiting = undefined;
        asked();
        await until;
      }
      return rows;
    };
    /** Hold back the next query of `model`. */
    const holdBack = (model: string) => {
      let letGo!: () => void;
      const until = new Promise<void>((resolve) => (letGo = resolve));
      const asked = new Promise<void>((resolve) => (waiting = { asked: resolve, until, model }));
      return { asked, letGo };
    };
    return { backend, holdBack };
  }

  it("and has found no record doesn't undo that one has been made since", async () => {
    const { backend, holdBack } = slow();
    const { orm, items } = define(backend);
    const made = items.createInstance({ uuid: "x", n: 1 });
    const { asked, letGo } = holdBack("cao_items");
    const reading = items.get("x");
    await asked;
    await orm.transaction(async () => void items.save(made));
    letGo();
    expect(await reading).toBe(null);
    expect(await items.get("x")).toBe(made);
  });

  it("answers the record as it is where that has been written, or removed and restored, before it is told", async () => {
    const { backend, holdBack } = slow();
    const seed = define(backend);
    const owner = (await seed.people.create({ uuid: "p", name: "p" })).instance;
    await seed.items.create({ uuid: "a", n: 1, owner });
    await seed.notes.create({ uuid: "s", n: 1, owner });
    const { orm, items, notes } = define(backend);
    // While the record itself is read,
    let held = holdBack("cao_items");
    for (const [n, read] of [() => items.get("a"), async () => (await items.all().list())[0]!].entries()) {
      if (n) held = holdBack("cao_items");
      const reading = read();
      await held.asked;
      await seed.items.patch("a", { n: n + 2, owner: null });
      held.letGo();
      const a = (await reading)!;
      expect([a.n, a.owner]).toEqual([n + 2, null]);
      a.m = n;
      await items.save(a).persist();
      expect(await seed.items.get("a")).toMatchObject({ n: n + 2, m: n, owner: null });
    }
    // and while what it references is.
    held = holdBack("cao_people");
    const note = notes.get("s");
    await held.asked;
    await orm.transaction(async (tx) => {
      const own = tx.repository<typeof notes>("cao_notes");
      await own.removeWhere(eq("uuid", "s"));
      await own.restore("s");
    });
    held.letGo();
    expect(await note).toMatchObject({ uuid: "s", n: 1, owner: { uuid: "p" } });
  });
});

it("a live query is told of a change that a read has overtaken", async () => {
  // (A write shows to who reads the store before the store tells of it, on a server's database.)
  const backend = new InMemoryBackend();
  const { orm, items } = define(backend);
  await orm.ready();
  await items.create({ uuid: "a", n: 1 });
  const told: Array<() => void> = [];
  const changes = backend.changes.bind(backend);
  backend.changes = (listener, ctx) => changes((event) => void told.push(() => listener(event)), ctx);
  const reader = new RepositoryManager({ backend, readThrough: true });
  const its = reader.define({ name: "cao_items", properties: { n: integer(), m: integer() } });
  const lists: Array<string[]> = [];
  const unsubscribe = its.all().filter(eq("n", 1)).subscribe((found) => void lists.push(found.map(({ uuid }) => uuid)));
  await expect.poll(() => lists.length).toBe(1);
  await items.patch("a", { n: 2 });
  expect((await its.get("a"))!.n).toBe(2);
  for (const tell of told) tell();
  await expect.poll(() => lists).toEqual([["a"], []]);
  unsubscribe();
});

describe("an upsert() of a record whose instance is held", () => {
  on("shows on that what it was given, whatever was changed there of these fields, and leaves other changes", async (backend) => {
    const { fresh, stored } = await boot(backend);
    const { items } = await fresh();
    const a = (await items.get("a"))!;
    a.n = 4;
    a.note = "mine";
    const answered = await items.upsert(eq("uuid", "a"), { set: { n: 5 } });
    expect([answered === a, a.n, a.note]).toEqual([true, 5, "mine"]);
    expect(await stored()).toMatchObject({ n: 5, m: 1 });
    a.m = 2;
    await items.save(a).persist();
    expect(await stored()).toMatchObject({ n: 5, m: 2, note: "mine" });
  });

  on("leaves nothing on it where it is refused", async (backend) => {
    const { fresh, stored } = await boot(backend);
    const { items } = await fresh();
    const a = (await items.get("a"))!;
    for (const note of [123, undefined]) {
      const refused = items.upsert(eq("uuid", "a"), { set: { n: 7, note: note as unknown as string } });
      await expect(refused).rejects.toThrow(ValidationError);
      expect([(await items.get("a"))!.n, a.n]).toEqual([1, 1]);
      a.m! += 1;
      await items.save(a).persist();
    }
    expect(await stored()).toMatchObject({ n: 1, m: 3 });
  });
});
