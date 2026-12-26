/**
 * Several calls at once that meet in one record, outside of transactions and in one: each is answered the record as it is stored, whole,
 * and a save of what one was answered writes nothing but what has been changed on it.
 */
import { describe, expect, it } from "vitest";
import { useEngines, withD1, withReplicaSet, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager, type TransactionScope } from "./RepositoryManager.js";
import { integer, relationToMany, relationToOne, text, vector } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { inc } from "./patch.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { ValidationError } from "../properties/schema.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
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

  on("that is there, by a persist(): what is changed on it afterwards is all that is stored of it", async (backend) => {
    const { fresh, stored } = await boot(backend);
    const others = await fresh();
    for (const [round, onConflict] of (["ignore", "fail", "ignore", "fail"] as const).entries()) {
      const uuid = `queued ${round}`;
      await others.items.create({ uuid, n: 100, note: "theirs" });
      const { orm, items } = await fresh();
      const mine = items.queueCreate({ uuid, n: 1 }, { onConflict });
      const storing = items.persist().catch(() => {});
      const item = (round < 2 ? await items.get(uuid) : mine)!;
      await storing;
      item.m = 7;
      await items.save(item).persist();
      expect(await stored(uuid)).toEqual({ n: 100, m: 7, note: "theirs", others: [] });
      expect(await items.get(uuid)).toMatchObject({ n: 100, m: 7, note: "theirs" });
      // One that is refused for something else is new all the same.
      const other = items.queueCreate({ uuid: `${uuid} too`, n: 1 });
      items.queueCreate({ uuid, n: 1 });
      await expect(items.persist()).rejects.toThrow(UniqueConstraintError);
      await items.save(other).persist();
      expect(await stored(`${uuid} too`)).toEqual({ n: 1, others: [] });
      orm.dispose();
    }
  });

  on("beside a live query: that, a list, get() and the caller have one object", async (backend) => {
    const { fresh } = await boot(backend);
    const { orm, items, people } = await fresh();
    const p = await people.get("p");
    let live: Item[] = [];
    const unsubscribe = items.all().subscribe((found) => void (live = found as Item[]));
    for (let round = 0; round < 6; round++) {
      const uuid = `lively ${round}`;
      const given = { uuid, n: round, owner: p, others: [p!] };
      const upsert = () => items.upsert(eq("uuid", uuid), { set: { n: round }, setOnInsert: given });
      const made = round % 2 ? await upsert() : (await items.create(given)).instance;
      await expect.poll(() => live.some((item) => item.uuid === uuid)).toBe(true);
      const listed = (await items.all().list()).find((item) => item.uuid === uuid);
      const all = [live.find((item) => item.uuid === uuid), listed, await items.get(uuid)];
      expect(all.map((item) => item === made)).toEqual([true, true, true]);
      expect([made.owner === p, made.others![0] === p]).toEqual([true, true]);
    }
    unsubscribe();
    orm.dispose();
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
      const upsert = (tx: TransactionScope, set: Partial<Item>) => mine(tx).upsert(eq("uuid", uuid), { set });
      const both = await orm.transaction((tx) => Promise.all([upsert(tx, { n: 5 }), upsert(tx, { m: 6 })]));
      expect([both[0] === both[1], both[0].n, both[0].m]).toEqual([true, 5, 6]);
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
    const waiting: Array<{ asked: () => void; until: Promise<void>; model: string; nth: number }> = [];
    backend.query = async (plan, ctx) => {
      const rows: JsonObject[] = await query(plan, ctx);
      const held = waiting.filter((one) => one.model === plan.model && one.nth-- === 0);
      for (const { asked } of held) asked();
      await Promise.all(held.map(({ until }) => until));
      return rows;
    };
    /** Hold back the next query of `model`, or the `nth` after that. */
    const holdBack = (model: string, nth = 0) => {
      let letGo!: () => void;
      const until = new Promise<void>((resolve) => (letGo = resolve));
      const asked = new Promise<void>((resolve) => void waiting.push({ asked: resolve, until, model, nth }));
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

  it("in a transaction goes on with what is told of meanwhile", async () => {
    const { backend, holdBack } = slow();
    const { orm, items } = define(backend);
    const { items: others } = define(backend);
    await others.create({ uuid: "a", n: 1, m: 1 });
    await orm.transaction(async (tx) => {
      const { asked, letGo } = holdBack("cao_items");
      const patching = mine(tx).patch("a", { n: inc(1) });
      await asked;
      await others.patch("a", { n: 5, m: 5 });
      letGo();
      expect(await patching).toMatchObject({ n: 6, m: 5 });
      expect(await mine(tx).get("a")).toMatchObject({ n: 6, m: 5 });
    });
    expect(await items.get("a")).toMatchObject({ n: 6, m: 5 });
  });

  it("searching, too, whichever of its queries that is", async () => {
    const { backend, holdBack } = slow();
    const texts = (manager: RepositoryManager) => manager.define({
      name: "cao_texts",
      properties: { note: text(), n: integer(), at: vector({ dimensions: 2 }) },
      indexes: [
        { name: "words", fields: ["note"], text: true, portable: true },
        { fields: ["at"], vector: { metric: "cosine", portable: "compact" } }
      ]
    });
    const [others, here] = [texts(new RepositoryManager({ backend })), texts(new RepositoryManager({ backend, readThrough: false }))];
    const searches = [
      () => here.all().search("word", { fields: ["note"], index: "words" }),
      () => here.all().nearest("at", [1, 0], { limit: 2 }),
      () => here.all().nearest("at", [1, 0], { limit: 2, exact: true })
    ];
    let n = 0;
    for (const [i, search] of searches.entries()) {
      for (let nth = 0; ; nth++) {
        const [kept, gone] = [`kept ${i} ${nth}`, `gone ${i} ${nth}`];
        for (const uuid of [kept, gone]) await others.create({ uuid, note: "a word", n: 0, at: [1, 0] });
        const { asked, letGo } = holdBack("cao_texts", nth);
        const searching = search();
        const isAsked = await Promise.race([asked.then(() => true), searching.then(() => false)]);
        if (isAsked) await others.patch(kept, { n: ++n });
        else letGo();
        await others.removeWhere(eq("uuid", gone));
        letGo();
        expect((await searching).map(({ record }) => record.uuid)).toContain(kept);
        expect([(await here.get(kept))!.n, await here.get(gone)]).toEqual([isAsked ? n : 0, null]);
        await others.removeWhere(eq("uuid", kept));
        if (!isAsked) break;
      }
    }
    expect(n).toBeGreaterThan(3);
  });

  /** `backend`, whose change events are told as `tell` is called: what another process writes, or a server of late. */
  function late(backend: Backend) {
    const listeners: Array<Parameters<Backend["changes"]>[0]> = [];
    const told = Object.assign(Object.create(backend) as Backend, {
      changes: (listener: (typeof listeners)[number]) => {
        listeners.push(listener);
        return () => {};
      }
    });
    const tell = (record: JsonObject, model = "cao_items") => {
      for (const listener of listeners) listener({ model, uuid: String(record.uuid), kind: "saved", record });
    };
    return { told, tell };
  }

  it("goes by what the store answers, not by a change that is told of late or with what its writer knew of the other fields", async () => {
    for (const readThrough of [false, true]) {
      const { backend, holdBack } = slow();
      const { told, tell } = late(backend);
      const orm = new RepositoryManager({ backend: told, readThrough });
      const items = orm.define({ name: "cao_items", properties: { n: integer(), m: integer() } });
      await define(backend).items.create({ uuid: "a", n: 1, m: 0 });
      const reads = [async () => (await items.all().list())[0]!, async () => (await items.all().filter(eq("n", 1)).slice(0, 1).list())[0]!];
      if (readThrough) reads.push(async () => (await items.get("a"))!);
      let m = (await items.get("a"))!.m!;
      for (const read of reads) {
        await items.patch("a", { m: ++m });
        const { asked, letGo } = holdBack("cao_items");
        const reading = read();
        await asked;
        tell({ uuid: "a", n: 1, m: 0 });
        letGo();
        const item = await reading;
        expect(item.m).toBe(m);
        item.m! += 1;
        await items.save(item).persist();
        expect((await define(backend).items.get("a"))!.m).toBe(++m);
      }
      orm.dispose();
    }
  });

  it("that has begun after another process's change doesn't answer what one that began earlier has found", async () => {
    const { backend, holdBack } = slow();
    const { told, tell } = late(backend);
    const orm = new RepositoryManager({ backend: told, readThrough: true });
    const items = orm.define({ name: "cao_items", properties: { n: integer(), m: integer() } });
    const others = define(backend).items;
    await others.create({ uuid: "a", n: 1 });
    for (const [n, read] of [async () => (await items.all().list())[0]!, async () => (await items.get("a"))!].entries()) {
      const early = holdBack("cao_items");
      const [earlier] = [items.all().list(), await early.asked];
      await others.patch("a", { n: n + 2 });
      const later = holdBack("cao_items");
      const [reading] = [read(), await later.asked];
      tell({ uuid: "b", n: 1 }); // of another record
      early.letGo();
      expect((await earlier)[0]!.uuid).toBe("a");
      later.letGo();
      expect((await reading).n).toBe(n + 2);
      expect((await items.get("a"))!.n).toBe(n + 2);
    }
    orm.dispose();
  });

  it("of a page: the next one begins where that has ended, whatever is written and removed meanwhile", async () => {
    const { backend, holdBack } = slow();
    const { items: others } = define(backend);
    for (let n = 0; n < 9; n++) await others.create({ uuid: `r${n}`, n });
    const { items } = define(backend);
    const seen: string[] = [];
    let after: string | null = null;
    for (let round = 0; ; round++) {
      const { asked, letGo } = holdBack("cao_items");
      const reading: ReturnType<ReturnType<Items["all"]>["page"]> = items.all().sort("n").page({ limit: 2, after });
      await asked;
      // The last one of the page goes to the end, or the first one is removed.
      if (round === 0) await others.patch("r1", { n: 100 });
      if (round === 1) await others.removeWhere(eq("uuid", "r3"));
      letGo();
      const page = await reading;
      seen.push(...page.items.map(({ uuid }) => uuid));
      if (!page.hasMore) break;
      after = page.nextCursor;
    }
    expect(seen.filter((uuid) => uuid !== "r3")).toEqual(["r0", "r2", "r4", "r5", "r6", "r7", "r8", "r1"]);
  });

  /** What `read` answers, unless it takes too long. */
  const soon = <T>(read: Promise<T>) => Promise.race([read, new Promise<"waits">((resolve) => setTimeout(resolve, 1_000, "waits"))]);

  it("keeps nobody waiting for a record that is known, though that references one that isn't there", async () => {
    const { backend, holdBack } = slow();
    const others = define(backend);
    const p = (await others.people.create({ uuid: "p", name: "p" })).instance;
    await others.items.create({ uuid: "a", n: 1, owner: p });
    await others.people.removeWhere(eq("uuid", "p"));
    const { items } = define(backend);
    const a = await items.get("a");
    const { asked, letGo } = holdBack("cao_people");
    const listing = items.all().list();
    await asked;
    expect(await soon(items.get("a"))).toBe(a);
    letGo();
    expect(await listing).toEqual([a]);
  });

  it("and never ends keeps nobody waiting who comes across the same records", async () => {
    const { backend, holdBack } = slow();
    const others = define(backend);
    const boss = (await others.people.create({ uuid: "q", name: "q" })).instance;
    const p = (await others.people.create({ uuid: "p", name: "p", boss })).instance;
    await others.items.create({ uuid: "a", n: 1, owner: p, others: [p] });
    for (const nth of [0, 1, 2]) {
      const reads = [
        ({ items }) => items.get("a"),
        async ({ items }) => (await items.all().list())[0],
        async ({ items }) => (await items.getMany(["a"]))[0]
      ] satisfies Array<(its: ReturnType<typeof define>) => Promise<Item | null | undefined>>;
      for (const read of reads) {
        const its = define(backend);
        const { asked } = holdBack("cao_people", nth);
        void its.items.get("a");
        await asked;
        for (let i = 0; i < 2; i++) {
          const item = await soon(read(its));
          expect(item === "waits" ? item : shown(item)).toEqual(["p", undefined, "p", "q"]);
        }
      }
    }
  });

  it("asks a backend that reads the same record for that: it is answered", async () => {
    for (const isAlways of [false, true]) {
      const backend = new InMemoryBackend();
      const others = define(backend);
      const p = (await others.people.create({ uuid: "p", name: "p" })).instance;
      await others.items.create({ uuid: "a", n: 1, owner: p });
      const { items } = define(backend);
      const query = backend.query.bind(backend);
      let isAsked = false;
      backend.query = async (plan, ctx) => {
        const isFirst = plan.model === "cao_people" && !isAsked;
        isAsked ||= isFirst;
        if (isFirst || (isAlways && plan.model === "cao_people")) await items.get("a");
        return query(plan, ctx);
      };
      const item = await soon(items.get("a"));
      expect(item === "waits" ? item : item?.owner?.name).toBe("p");
    }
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

  it("leaves alone what the application has changed on an instance, also where its record is removed meanwhile", async () => {
    for (const isMadeAgain of [false, true]) {
      const { backend, holdBack } = slow();
      const others = define(backend);
      const [p, q, r] = await Promise.all(["p", "q", "r"].map(async (uuid) => (await others.people.create({ uuid, name: uuid })).instance));
      await others.items.create({ uuid: "a", n: 1, others: [p!, q!] });
      const { items, people } = define(backend);
      const a = (await items.get("a"))!;
      a.others = [(await people.get("p"))!];
      await others.items.patch("a", { others: [q!, r!] });
      const { asked, letGo } = holdBack("cao_people");
      const listing = items.all().list();
      await asked;
      await others.items.removeWhere(eq("uuid", "a"));
      if (isMadeAgain) await others.items.create({ uuid: "a", n: 2, others: [q!] });
      letGo();
      await listing;
      expect(a.others.map(({ uuid }) => uuid)).toEqual(["p"]);
      const now = await items.get("a");
      expect(now && [now === a, now.n, now.others!.map(({ uuid }) => uuid)]).toEqual(isMadeAgain ? [false, 2, ["q"]] : null);
    }
  });

  it("goes through where a record is written and removed while what it references is read", async () => {
    const { backend, holdBack } = slow();
    const others = define(backend);
    const [s, p] = [others.people.createInstance({ uuid: "s", name: "s" }), others.people.createInstance({ uuid: "p", name: "p" })];
    s.boss = others.people.createInstance({ uuid: "t", name: "t" });
    await others.people.save(s.boss as typeof s).save(s).save(p).persist();
    await others.items.create({ uuid: "a", n: 1, owner: p, second: s });
    const { items } = define(backend);
    const [owner, boss] = [holdBack("cao_people"), holdBack("cao_people", 2)];
    const reading = items.get("a");
    await Promise.all([owner.asked, boss.asked]);
    await others.items.patch("a", { owner: null });
    owner.letGo();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await others.items.removeWhere(eq("uuid", "a"));
    boss.letGo();
    expect(await reading).toMatchObject({ uuid: "a", n: 1, owner: null, second: { uuid: "s" } });
    expect(await items.get("a")).toBe(null);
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
