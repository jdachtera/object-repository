/**
 * What the patches of a transaction went by still holds when it commits, on the stores that write a transaction's changes at
 * its end too: else it is refused with a `TransactionConflictError`, and nothing of it is stored. So no two transactions
 * spend the same credits, and no increment is lost. `retries` runs it again.
 */
import { describe, expect, it } from "vitest";
import { useEngines, withD1, withReplicaSet, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager, type TransactionScope } from "./RepositoryManager.js";
import { array, bigint, boolean, date, decimal, embedded, float, integer, json, relationToMany, relationToOne, text } from "../properties/factories.js";
import { all, and, compare, concat, contains, eq, field, gte, inList, lower, not } from "../expressions/index.js";
import { addToSet, inc, mul, pull, push, set, unset } from "./patch.js";
import { TransactionConflictError } from "../core/errors.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { multiWriteBackend } from "../backends/decorators/MultiWriteBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { command, CommandError } from "../transport/command.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { withoutAsyncContext } from "./txContext.js";
import { isTransactional, type Backend, type ChangeEvent } from "../core/Backend.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import { seededRandom } from "../testing/random.testutil.js";

const { AsyncLocalStorage } = process.getBuiltinModule("node:async_hooks") as typeof import("node:async_hooks");

const engines = useEngines("txc_");
withD1(engines);
withReplicaSet(engines);
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];
/** pg-mem has one state for all of its connections: two transactions at once see what the other hasn't committed. */
const isolates = (engine: Engine) => engine.name !== "Postgres (pg-mem)";
/** The stores a transaction's writes wait for its end on: a database's too, beneath a layer that has no transactions of its own. */
const batching: Engine[] = every
  .filter(isolates)
  .map(({ name, open }) =>
    name === "Postgres" || name === "MySQL"
      ? { name: `hooks over ${name}`, open: async () => open().then((store) => store && new HooksBackend(store, { beforeSave() {} })) }
      : { name, open }
  );

/** One test for each of `list`, over a fresh store. */
function on(list: readonly Engine[], title: string, run: (backend: Backend) => Promise<void>): void {
  it.each(list.map((engine) => [engine.name, engine] as const))(
    `${title} [%s]`,
    async (name, engine) => {
      const backend = await engine.open();
      if (!backend) return;
      try {
        await run(backend);
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
      void name;
    },
    60_000
  );
}

type Ref = { uuid: string };
const define = (backend: Backend, readThrough?: boolean) => {
  const orm = new RepositoryManager({ backend, readThrough });
  const accounts = orm.define({
    name: "txc_accounts",
    properties: {
      name: text(),
      nick: text(),
      credits: integer(),
      n: integer(),
      rate: float(),
      total: decimal({ scale: 2 }),
      big: bigint(),
      at: date(),
      open: boolean(),
      meta: json<Record<string, unknown>>(),
      info: embedded<Record<string, unknown>>(),
      tags: array<string>(),
      owner: relationToOne<Ref>({ model: "txc_accounts" }),
      friends: relationToMany<Ref>({ model: "txc_accounts" })
    },
    indexes: [{ name: "nick", fields: [{ path: "nick", caseInsensitive: true }], unique: true }]
  });
  return { orm, accounts };
};
type Accounts = ReturnType<typeof define>["accounts"];
const mine = (tx: TransactionScope) => tx.repository<Accounts>("txc_accounts");

const FIRST = {
  name: "n", credits: 10, n: 0, rate: 0.1, total: "10.00", big: 12345678901n, at: new Date("2024-02-29T12:00:00.123Z"), open: true,
  meta: { b: [1, { z: 1, a: null }], a: "x" }, info: { b: 1, 10: 2, 2: { y: 1, x: [1, 2] } }, tags: ["a", "b"]
} as const;

async function boot(backend: Backend) {
  const { orm, accounts } = define(backend);
  await orm.ready();
  const make = (uuid: string) => accounts.createInstance({ uuid, nick: `Nick ${uuid}`, ...structuredClone(FIRST) } as never);
  const [a, b, c] = [make("a"), make("b"), make("c")];
  a.owner = b as never;
  a.friends = [b, c] as never;
  accounts.save(b).save(c).save(a);
  await accounts.persist();
  /** Another application on the store, which neither the transaction nor its manager knows of. */
  const others = define(backend).accounts;
  const stored = async (uuid = "a") => (await define(backend).accounts.get(uuid)) as Record<string, unknown> | null;
  return { orm, accounts, others, stored };
}
const isInDatabase = (backend: Backend): boolean => isTransactional(backend) && backend.capabilities.transactions;
const outcomeOf = (running: Promise<unknown>) => running.then(() => "stored", (error: Error) => error.name);
const CONFLICT = "TransactionConflictError";

describe("transactions at once", () => {
  on(every.filter(isolates), "ten don't spend the last ten credits more than once", async (backend) => {
    const { orm, stored } = await boot(backend);
    const spend = () => orm.transaction((tx) => mine(tx).patch("a", { credits: inc(-10), n: inc(1) }, { where: gte("credits", 10) }));
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => spend().then((account) => (account ? "spent" : "refused"), (error: Error) => error.name)));
    expect(outcomes.filter((outcome) => outcome === "spent").length).toBe(1);
    expect(outcomes.filter((outcome) => !["spent", "refused", CONFLICT].includes(outcome))).toEqual([]);
    expect(await stored()).toMatchObject({ credits: 0, n: 1 });
  });

  on(every.filter(isolates), "as many increments are stored as they say they have made", async (backend) => {
    const { orm, stored } = await boot(backend);
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => outcomeOf(orm.transaction((tx) => mine(tx).patch("a", { n: inc(1) })))));
    const made = outcomes.filter((outcome) => outcome === "stored").length;
    expect(made).toBeGreaterThan(0);
    expect(await stored()).toMatchObject({ n: made });
  });

  on(every.filter(isolates), "with retries, all of them are made", async (backend) => {
    const { orm, stored } = await boot(backend);
    const add = () => orm.transaction(async (tx) => {
      await mine(tx).patch("a", { n: inc(1), total: inc("0.01") } as never);
      await mine(tx).patchWhere(inList("uuid", ["b", "c"]), { credits: inc(-1) });
    }, { retries: 200 });
    await Promise.all(Array.from({ length: 10 }, add));
    expect([await stored("a"), await stored("b"), await stored("c")]).toMatchObject([{ n: 10, total: "10.10" }, { credits: 0 }, { credits: 0 }]);
  });

  on(every.filter(isolates), "credits moved from one account to another are neither made nor lost", async (backend) => {
    const { orm, others, stored } = await boot(backend);
    const random = seededRandom(1);
    const outcomes: string[] = [];
    let added = 0;
    const move = async () => {
      const uuids = ["a", "b", "c"].sort(() => random() - 0.5).slice(0, 2);
      const amount = 1 + Math.floor(random() * 4);
      const moved = orm.transaction(async (tx) => {
        // (In one order, so that Postgres and MySQL have no deadlock to find.)
        for (const uuid of [...uuids].sort()) {
          const by = uuid === uuids[0] ? -amount : amount;
          const changed = await mine(tx).patch(uuid, { credits: inc(by) }, by < 0 ? { where: gte("credits", amount) } : {});
          if (!changed) throw new RangeError("not enough");
        }
      }, { retries: 200 });
      outcomes.push(await outcomeOf(moved));
      // Beside them, writes that are no transaction.
      if (await others.patch(uuids[0]!, { n: inc(1) })) added++;
    };
    await Promise.all(Array.from({ length: 12 }, async () => {
      for (let i = 0; i < 6; i++) await move();
    }));
    expect(outcomes.filter((outcome) => outcome !== "stored" && outcome !== "RangeError")).toEqual([]);
    expect(outcomes).toContain("stored");
    const accounts = [await stored("a"), await stored("b"), await stored("c")] as Array<{ credits: number; n: number }>;
    expect(accounts.every(({ credits }) => credits >= 0)).toBe(true);
    expect([accounts.reduce((sum, { credits }) => sum + credits, 0), accounts.reduce((sum, { n }) => sum + n, 0)]).toEqual([30, added]);
  });

  on(every.filter(isolates), "the calls of one transaction at once are all made", async (backend) => {
    const { orm, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      const add = (i: number) => (i % 2 ? mine(tx).patch("a", { n: inc(1) }) : mine(tx).patchWhere(eq("name", "n"), { n: inc(1) }));
      await Promise.all(Array.from({ length: 10 }, (_, i) => add(i)));
    });
    expect([await stored("a"), await stored("b")]).toMatchObject([{ n: 10 }, { n: 5 }]);
  });
});

/** A write of the transaction, one of somebody else's between that and the commit, and what becomes of the record. */
type Case = [title: string, mine: (accounts: Accounts) => unknown, theirs: (accounts: Accounts) => unknown, left: Record<string, unknown> | null];
const patch = (spec: Record<string, unknown>, options?: object) => (accounts: Accounts) => accounts.patch("a", spec as never, options as never);
const makeSure = (accounts: Accounts) => accounts.upsert(eq("uuid", "a"), { set: {}, setOnInsert: { n: 1 } });

const REFUSED: Case[] = [
  ["the number it adds to", patch({ n: inc(1) }), patch({ n: 5 }), { n: 5 }],
  ["the amount it adds to", patch({ total: inc("0.10") }), patch({ total: inc("0.20") }), { total: "10.20" }],
  ["the 64-bit integer it multiplies", patch({ big: mul(1) }), patch({ big: inc(1n) }), { big: 12345678902n }],
  ["the list it appends to", patch({ tags: push("c") }), patch({ tags: push("d") }), { tags: ["a", "b", "d"] }],
  ["the set it adds to", patch({ tags: addToSet("c") }), patch({ tags: ["b", "a"] }), { tags: ["b", "a"] }],
  ["the list it takes out of", patch({ tags: pull("a") }), patch({ tags: [] }), { tags: [] }],
  ["another key of the value it reaches into", patch({ "info.b": 5 }), patch({ "info.c": 6 }), { info: { b: 1, 10: 2, 2: { y: 1, x: [1, 2] }, c: 6 } }],
  ["a field its expression reads", patch({ nick: set(concat(field("name"), "!")) }), patch({ name: "other" }), { name: "other", nick: "Nick a" }],
  ["the field of its guard, though that would still hold", patch({ n: 1 }, { where: gte("credits", 1) }), patch({ credits: inc(-1) }), { n: 0, credits: 9 }],
  ["the date of its guard", patch({ n: 1 }, { where: eq("at", FIRST.at as never) }), patch({ at: new Date(5) }), { n: 0, at: new Date(5) }],
  ["the field a computed guard reads", patch({ n: 1 }, { where: compare(lower(field("name")), "=", "n") }), patch({ name: "m" }), { n: 0 }],
  ["the relation of its guard", patch({ n: 1 }, { where: eq("owner.name", "n") }), patch({ owner: "c" as never }), { n: 0 }],
  ["the list of related records of its guard", patch({ n: 1 }, { where: contains("friends", "b") }), patch({ friends: ["c"] as never }), { n: 0 }],
  ["the filter of a patchWhere", (accounts) => accounts.patchWhere(eq("open", true), { n: 1 }), patch({ open: false }), { n: 0, open: false }],
  ["the match of an upsert", (accounts) => accounts.upsert(eq("nick", "Nick a"), { set: { n: 1 } }), patch({ nick: "other" }), { n: 0, nick: "other" }],
  ["any field, for one that is given the record", patch({ n: 1 }, { returning: true }), patch({ rate: 0.2 }), { n: 0, rate: 0.2 }],
  ["a field that is cleared, for the same", patch({ n: 1 }, { returning: true }), patch({ meta: unset() }), { n: 0 }],
  ["that the record is there", patch({ n: 1 }), (accounts) => accounts.removeWhere(eq("uuid", "a")), null],
  ["that it is there, for one that computes nothing of it", (accounts) => accounts.patchWhere(all(), { n: 1 }), (accounts) => accounts.removeWhere(eq("uuid", "a")), null],
  ["that it is there, for an upsert that only makes sure of that", makeSure, (accounts) => accounts.removeWhere(eq("uuid", "a")), null]
];

const THEIRS = { n: 5, name: "theirs" };
const GOES_ON: Case[] = [
  ["a field it sets as a whole", patch({ n: 1, tags: ["x"], info: { q: 1 } }), patch({ n: 5, tags: [], info: { r: 2 } }), { n: 1, tags: ["x"], info: { q: 1 } }],
  ["a field it takes away", patch({ rate: unset() }), patch({ rate: 0.3 }), { rate: null }],
  ["a field it doesn't touch", patch({ n: inc(1), total: inc("0.10") }, { where: gte("credits", 10) }), patch({ name: "theirs", big: 5n, tags: ["t"] }), { n: 1, total: "10.10", name: "theirs", big: 5n, tags: ["t"] }],
  ["what it had set itself before", async (accounts) => {
    await accounts.patch("a", { n: 100, credits: 1 });
    await accounts.patch("a", { n: inc(1) }, { where: eq("credits", 1) });
  }, patch({ n: 5, credits: 7 }), { n: 101, credits: 1 }],
  ["nothing: the record is as it was, for one that is given it", patch({ n: inc(1) }, { returning: true }), async (accounts) => {
    // Written once more, each value the same: in another form, or with its keys in another order.
    const { meta, info, ...rest } = FIRST;
    await accounts.patch("a", { ...structuredClone(rest), nick: "Nick a", meta: { a: meta.a, b: [1, { a: null, z: 1 }] }, info: { 2: { x: [1, 2], y: 1 }, 10: 2, b: info.b } } as never);
  }, { n: 1, meta: { b: [1, { z: 1, a: null }], a: "x" } }],
  ["anything of it, for an upsert that only makes sure that it is there", makeSure, patch(THEIRS), THEIRS],
  ["anything of it, for a patch that changes nothing", patch({}), patch(THEIRS), THEIRS],
  ["the same, for one by a filter", (accounts) => accounts.patchWhere(eq("uuid", "a"), {}), patch(THEIRS), THEIRS],
  ["another record", patch({ n: inc(1) }), (accounts) => accounts.patchWhere(inList("uuid", ["b", "c"]), { n: 7, name: "theirs" }), { n: 1 }]
];

describe("a transaction's patch, and what somebody else changes before its commit", () => {
  const run = async (backend: Backend, [, own, theirs, left]: Case, expected: string) => {
    const { orm, others, stored } = await boot(backend);
    const error = await orm.transaction(async (tx) => {
      await own(mine(tx));
      await mine(tx).create({ uuid: "made", name: "beside it" });
      await theirs(others);
    }).then(() => undefined, (thrown: Error) => thrown);
    expect(error?.name ?? "stored").toBe(expected);
    if (error) expect(error).toMatchObject({ code: "TRANSACTION_CONFLICT", model: "txc_accounts", uuid: "a", message: expect.stringMatching(/retries/) });
    const now = await stored();
    if (left === null) expect(now).toBeNull();
    else expect({ rate: null, ...now }).toMatchObject(left);
    expect(await stored("made")).toEqual(error ? null : expect.objectContaining({ name: "beside it" }));
  };
  for (const engine of batching) {
    describe(engine.name, () => {
      const test = (one: Case, expected: string) => async (context: { skip(): void }) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        await run(backend, one, expected);
      };
      for (const one of REFUSED) it(`it is refused where that is ${one[0]}`, test(one, CONFLICT), 60_000);
      for (const one of GOES_ON) it(`it goes on where that is ${one[0]}`, test(one, "stored"), 60_000);
    });
  }
});

describe("what a transaction goes by", () => {
  on(batching, "is a record as it is stored, where it has saved an instance that shows another", async (backend) => {
    const { orm, accounts, others, stored } = await boot(backend);
    const held = (await accounts.get("a"))!;
    await others.patch("a", { n: 5, credits: 3 });
    held.n = 0;
    held.credits = 10; // as the instance was before somebody else wrote: read, and not looked at again
    (accounts as unknown as { cache: { setBaseline(uuid: string, row: unknown): void } }).cache.setBaseline("a", { ...(await raw(backend, "a")), n: 0, credits: 10 });
    await orm.transaction(async (tx) => {
      held.name = "saved";
      accounts.save(held);
      expect(await mine(tx).patch("a", { n: inc(1) }, { where: gte("credits", 5) })).toBeNull();
      await mine(tx).patch("a", { n: inc(1) }, { where: eq("name", "saved") });
      await mine(tx).patchWhere(eq("name", "saved"), { credits: inc(1) });
    });
    expect(await stored()).toMatchObject({ name: "saved", n: 6, credits: 4 });
  });

  on(batching, "a record of its own isn't held to anything", async (backend) => {
    const { orm, others, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      await mine(tx).create({ uuid: "new", name: "new", n: 1 });
      await mine(tx).patch("new", { n: inc(1) }, { returning: true });
      await mine(tx).upsert(eq("uuid", "new"), { set: { credits: 1 } });
      await mine(tx).removeWhere(eq("uuid", "c"));
      await mine(tx).upsert(eq("uuid", "c"), { set: { name: "made again" } });
      await mine(tx).patch("c", { n: inc(1) });
      await others.patch("c", { n: 50, name: "theirs" });
    });
    expect([await stored("new"), await stored("c")]).toMatchObject([{ n: 2, credits: 1 }, { name: "made again", n: 1 }]);
    expect((await stored("c"))!.credits).toBeUndefined();
  });

  on(batching, "that there is no record of a uuid an upsert was given", async (backend) => {
    const { orm, others, stored } = await boot(backend);
    const upsert = (match: Parameters<Accounts["upsert"]>[0], meanwhile: () => unknown) =>
      outcomeOf(orm.transaction(async (tx) => {
        await mine(tx).upsert(match, { set: { n: 1 }, setOnInsert: { name: "mine" } });
        await meanwhile();
      }));
    expect(await upsert(eq("uuid", "x"), () => others.create({ uuid: "x", name: "theirs", n: 9 }))).toBe(CONFLICT);
    expect(await stored("x")).toMatchObject({ name: "theirs", n: 9 });
    expect(await upsert(and(eq("uuid", "y"), eq("name", "mine")), () => others.upsert(eq("uuid", "y"), { set: { name: "theirs" } }))).toBe(CONFLICT);
    expect(await upsert(and(eq("uuid", "x"), eq("name", "mine")), () => {})).toBe("UniqueConstraintError"); // it was there to be seen
    expect(await upsert(eq("uuid", "z"), () => others.create({ uuid: "other", name: "mine" }))).toBe("stored");
    expect(await stored("z")).toMatchObject({ name: "mine", n: 1 });
  });

  on(batching, "and it is told of the unique value that two records can't both have as before", async (backend) => {
    const { orm, others } = await boot(backend);
    const taking = orm.transaction(async (tx) => {
      await mine(tx).upsert(eq("uuid", "x"), { set: { nick: "taken" } });
      await others.create({ uuid: "y", nick: "TAKEN" });
    });
    expect(await outcomeOf(taking)).toBe("UniqueConstraintError");
  });
});

/** The record as the store hands it over. */
async function raw(backend: Backend, uuid: string) {
  return (await backend.query({ model: "txc_accounts", where: eq("uuid", uuid).serialize(), order: [], paging: { start: 0 } }, ctx))[0]!;
}

describe("records that a transaction removes by a filter", () => {
  on(every.filter(isolates), "are removed by one of several, which is told so", async (backend) => {
    const { orm, accounts, stored } = await boot(backend);
    await accounts.create({ uuid: "coupon", name: "free" });
    const redeem = (uuid: string) => orm.transaction(async (tx) => {
      if (!(await mine(tx).removeWhere(and(eq("uuid", "coupon"), eq("name", "free"))))) return "taken";
      await mine(tx).patch(uuid, { credits: inc(10) });
      return "redeemed";
    }, { retries: 20 });
    expect((await Promise.all(["a", "b", "c"].map(redeem))).sort()).toEqual(["redeemed", "taken", "taken"]);
    const credits = await Promise.all(["a", "b", "c"].map(async (uuid) => (await stored(uuid))!.credits));
    expect(credits.sort()).toEqual([10, 10, 20]);
    expect(await stored("coupon")).toBeNull();
  });

  on(batching, "are held to the filter, and to nothing else", async (backend) => {
    const { orm, others, stored } = await boot(backend);
    const remove = (meanwhile: () => Promise<unknown>) => outcomeOf(orm.transaction(async (tx) => {
      expect(await mine(tx).removeWhere(and(eq("uuid", "c"), gte("credits", 10)))).toBe(1);
      await mine(tx).patch("a", { n: inc(1) });
      await meanwhile();
    }));
    expect(await remove(() => others.patch("c", { credits: 9 }))).toBe(CONFLICT);
    expect([await stored("a"), await stored("c")]).toMatchObject([{ n: 0 }, { credits: 9 }]);
    await others.patch("c", { credits: 10 });
    expect(await remove(() => others.patch("c", { name: "renamed" }))).toBe("stored");
    expect([(await stored("a"))!.n, await stored("c")]).toEqual([1, null]);
  });
});

describe("an upsert that several want to make", () => {
  on(every.filter(isolates), "is made by one of them, where the match says of whom", async (backend) => {
    const { orm, stored } = await boot(backend);
    const claim = (name: string) => orm.transaction(async (tx) => {
      await mine(tx).upsert(and(eq("uuid", "a"), eq("open", true)), { set: { open: false, name } });
      return name;
    }, { retries: 20 }).catch((error: Error) => error.name);
    const outcomes = await Promise.all(["one", "two", "three"].map(claim));
    const [winner] = outcomes.filter((outcome) => outcome !== "UniqueConstraintError");
    expect(outcomes.filter((outcome) => outcome === "UniqueConstraintError").length).toBe(2);
    expect(await stored()).toMatchObject({ open: false, name: winner, credits: 10 });
  });

  on(every.filter(isolates), "doesn't bring a record back that another one removes, with what that had", async (backend) => {
    const { orm, others, stored } = await boot(backend);
    for (let round = 0; round < 4; round++) {
      await others.removeWhere(eq("uuid", "d"));
      await others.create({ uuid: "d", name: "old", credits: 99 });
      await Promise.all([
        orm.transaction((tx) => mine(tx).upsert(eq("uuid", "d"), { set: { n: 1 } }), { retries: 20 }),
        others.removeWhere(eq("uuid", "d"))
      ]);
      const left = await stored("d");
      if (left) expect(left).toMatchObject({ uuid: "d", n: 1 });
      expect(left?.credits ?? null).toBeNull();
    }
  });
});

describe("what a transaction's repositories show of a record", () => {
  on(batching, "is what it has written, also after somebody else has stored another field", async (backend) => {
    const { orm, others, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      const own = mine(tx);
      const a = (await own.patch("a", { n: 5 }))!;
      await others.patch("a", { name: "theirs" });
      expect([a.n, a.name, await own.get("a") === a]).toEqual([5, "theirs", true]);
      a.credits = 25;
      await own.save(a).persist();
      await others.patch("a", { rate: 0.5 });
      expect([a.n, a.credits, a.rate]).toEqual([5, 25, 0.5]);
      // An increment inside, and then a save of the instance in another field.
      await tx.transaction((inner) => mine(inner).patch("a", { credits: inc(3) }));
      expect([a.n, a.credits]).toEqual([5, 28]);
      a.big = 1n;
      own.save(a);
    });
    expect(await stored()).toMatchObject({ n: 5, name: "theirs", credits: 28, rate: 0.5, big: 1n });
  });

  on(batching, "is what somebody else has stored, once one inside that had written the same field is taken back", async (backend) => {
    const { orm, others, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      const own = mine(tx);
      const a = (await own.get("a"))!;
      await own.patch("a", { credits: 11 });
      const inner = tx.transaction(async () => {
        await own.patch("a", { n: 5, credits: 12 });
        await others.patch("a", { n: 7, name: "theirs" });
        const ours = (await own.get("a"))!; // the one that this transaction has of its own
        expect([ours.n, ours.credits, ours.name]).toEqual([5, 12, "theirs"]);
        expect([a.n, a.credits, a.name]).toEqual([7, 11, "theirs"]);
        await own.patch("a", { rate: 2 });
        throw new TypeError("inner");
      });
      expect(await outcomeOf(inner)).toBe("TypeError");
      expect([a.n, a.credits, a.name, a.rate, await own.get("a") === a]).toEqual([7, 11, "theirs", 0.1, true]);
      a.big = 1n;
      own.save(a);
    });
    expect(await stored()).toMatchObject({ n: 7, credits: 11, name: "theirs", rate: 0.1, big: 1n });
  });

  on(batching, "doesn't have an instance of the manager's, saved twice, undo what the scope's has patched in between", async (backend) => {
    const { orm, accounts, others, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      const a = (await accounts.get("a"))!;
      a.credits = 25;
      await accounts.save(a).persist();
      await others.patch("a", { rate: 0.5 });
      await mine(tx).patch("a", { credits: inc(3) });
      a.n = 20;
      accounts.save(a);
    });
    expect(await stored()).toMatchObject({ credits: 28, n: 20, rate: 0.5 });
  });

  on(batching, "is all of what its repositories have patched at once", async (backend) => {
    const { orm, accounts, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      await Promise.all([accounts.get("a"), mine(tx).get("a")]);
      await Promise.all([accounts.patch("a", { credits: inc(1) }), mine(tx).patch("a", { credits: inc(1) }), accounts.patch("a", { n: inc(3) })]);
      const a = (await mine(tx).get("a"))!;
      expect([a.credits, a.n]).toEqual([12, 3]);
      a.n += 1;
      mine(tx).save(a);
    });
    expect(await stored()).toMatchObject({ credits: 12, n: 4 });
  });

  on(every.filter(isolates), "is a record made again, when an instance of the one before is saved in a field", async (backend) => {
    const { orm, accounts, stored } = await boot(backend);
    const before = (await accounts.get("a"))!;
    await orm.transaction(async (tx) => {
      await mine(tx).remove((await mine(tx).get("a"))!).persist();
      await mine(tx).save(mine(tx).createInstance({ uuid: "a", name: "again", nick: "again", n: 1, credits: 100 })).persist();
      before.n = 7;
      await accounts.save(before).persist();
    });
    expect(await stored()).toMatchObject({ name: "again", n: 7, credits: 100 });
  });
});

describe("one manager's transactions, and what else is done with it at once", () => {
  for (const readThrough of [undefined, true, false]) {
    on(batching, `a save of one field leaves what one that is open has patched (readThrough: ${readThrough})`, async (backend) => {
      const { stored } = await boot(backend);
      const { orm, accounts } = define(backend, readThrough);
      let patched!: () => void, saved!: () => void;
      const [isPatched, isSaved] = [new Promise<void>((resolve) => (patched = resolve)), new Promise<void>((resolve) => (saved = resolve))];
      const transaction = orm.transaction(async () => {
        await accounts.patch("a", { credits: inc(2), name: unset() });
        patched();
        await isSaved;
      });
      await isPatched;
      const a = (await accounts.get("a"))!;
      a.n = 9;
      accounts.save(a);
      saved();
      await transaction;
      await accounts.persist();
      expect(await stored()).toMatchObject({ credits: 12, n: 9 });
      expect((await stored())!.name ?? null).toBeNull();
      expect([a.credits, (await accounts.get("a"))!.credits]).toEqual([12, 12]);
    });
  }

  on(every.filter(isolates), "two that patch different fields of a record: it is served with both", async (backend) => {
    const { orm, accounts, stored } = await boot(backend);
    const a = (await accounts.get("a"))!;
    for (const saves of [false, true]) {
      const read: Array<() => void> = [];
      const both = new Promise<void>((resolve) => read.push(resolve));
      let count = 0;
      const one = (write: (own: Accounts) => Promise<unknown>) => orm.transaction(async (tx) => {
        if (saves) await mine(tx).get("a");
        if (!isInDatabase(backend)) await write(mine(tx));
        if (++count === 2) read[0]!();
        await both;
        if (isInDatabase(backend)) await write(mine(tx));
      });
      const save = (values: Partial<typeof a>) => async (own: Accounts) => own.save(Object.assign((await own.get("a"))!, values)).persist();
      const change = saves ? [save({ n: 50 }), save({ credits: 50 })] : [(own: Accounts) => own.patch("a", { n: 20 }), (own: Accounts) => own.patch("a", { credits: inc(1) })];
      await Promise.all(change.map(one));
      const row = { n: saves ? 50 : 20, credits: saves ? 50 : 11 };
      expect(await stored()).toMatchObject(row);
      expect([a, await accounts.get("a")]).toMatchObject(isInDatabase(backend) ? [{}, row] : [row, row]);
    }
  });
});

describe("a refused transaction", () => {
  on(batching, "stores nothing, tells nobody, and leaves what others have queued to their persist()", async (backend) => {
    const { orm, accounts, others, stored } = await boot(backend);
    const second = define(backend);
    await second.orm.ready();
    const told: ChangeEvent[] = [];
    backend.changes((event) => told.push(event), ctx);
    accounts.save(accounts.createInstance({ uuid: "queued", name: "queued" }));
    second.accounts.save(second.accounts.createInstance({ uuid: "queued too", name: "queued" }));
    const held = (await accounts.get("a"))!;
    const running = orm.transaction(async (tx) => {
      await accounts.patch("a", { n: inc(1) }); // joins it
      await mine(tx).patch("b", { n: inc(1) });
      mine(tx).save(mine(tx).createInstance({ uuid: "beside", name: "beside" }));
      await others.patch("a", { n: inc(10) });
      told.length = 0;
    });
    expect(await outcomeOf(running)).toBe(CONFLICT);
    expect(told).toEqual([]);
    expect([await stored("queued"), await stored("queued too"), await stored("beside")]).toEqual([null, null, null]);
    // The manager goes on by what is stored.
    expect(await accounts.get("a")).toMatchObject({ n: 10 });
    expect(await accounts.patch("a", { n: inc(1) })).toMatchObject({ n: 11 });
    expect(held.n === 11 || (await accounts.get("a")) !== held).toBe(true);
    await accounts.persist();
    await second.accounts.persist();
    expect([await stored("queued"), await stored("queued too")]).toMatchObject([{ name: "queued" }, { name: "queued" }]);
  });
});

describe("while a commit is under way that is refused", () => {
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  /**
   * A transaction that saves the change on the manager's instance of a, and is refused in its first run for what somebody else has made of
   * b by then. `beside` runs from its first commit on, outside of it; `isDone` tells it when all is over.
   */
  async function refused(
    backend: Backend, retries: number, beside: (its: { orm: RepositoryManager; accounts: Accounts }, isDone: () => boolean) => Promise<void>
  ) {
    const { orm, accounts, others, stored } = await boot(backend);
    const a = (await accounts.get("a"))!;
    a.n = 7;
    const outside = AsyncLocalStorage.snapshot() as <T>(run: () => T) => T;
    let [runs, isDone] = [0, false];
    let running: Promise<void> | undefined;
    const outcome = await outcomeOf(orm.transaction(async (tx) => {
      accounts.save(a);
      await mine(tx).patch("b", { n: inc(1) });
      if (runs++) return;
      await outside(() => others.patch("b", { n: 50 }));
      running = outside(() => beside({ orm, accounts }, () => isDone));
    }, { retries }));
    isDone = true;
    await running;
    expect([outcome, runs]).toEqual(retries ? ["stored", 2] : [CONFLICT, 1]);
    return { a, accounts, stored };
  }

  for (const retries of [0, 3]) {
    on(batching, `what it was to save is still changed for who reads the record meanwhile (retries: ${retries})`, async (backend) => {
      const { a, accounts, stored } = await refused(backend, retries, async ({ accounts }, isDone) => {
        while (!isDone()) {
          await Promise.all([accounts.get("a"), accounts.all().list()]);
          await turn();
        }
      });
      expect([a.n, await accounts.get("a") === a, (await stored())!.n]).toEqual([7, true, retries ? 7 : 0]);
      await accounts.save(a).persist();
      expect(await stored()).toMatchObject({ n: 7, credits: 10 });
    });

    on(batching, `and for who saves another field of it meanwhile (retries: ${retries})`, async (backend) => {
      for (const turns of [0, 1, 3]) {
        const { a, accounts, stored } = await refused(backend, retries, async ({ accounts }) => {
          for (let i = 0; i < turns; i++) await turn();
          const a = (await accounts.get("a"))!;
          a.credits = 3;
          await accounts.save(a).persist();
        });
        expect([a.n, a.credits]).toEqual([7, 3]);
        if (!retries) await accounts.save(a).persist();
        expect(await stored()).toMatchObject({ n: 7, credits: 3 });
      }
    });
  }

  on(batching, "a transaction that begins meanwhile is shown nothing of it, and can't store it", async (backend) => {
    const seen = new Set<unknown>();
    const { stored } = await refused(backend, 0, async ({ orm, accounts }, isDone) => {
      const others = async () => {
        for (let i = 1; !isDone(); i++) {
          await orm.transaction(async (tx) => {
            for (const its of [accounts, mine(tx)]) seen.add((await its.get("a"))!.n);
          });
          if (i % 4 === 0) await turn();
        }
      };
      await Promise.all([others(), others(), others()]);
    });
    expect([...seen]).toEqual([0]);
    expect(await stored()).toMatchObject({ n: 0 });
  });
});

describe("retries", () => {
  on(batching, "run the callback again, each time in a new transaction, as often as it is said", async (backend) => {
    const { orm, others, stored } = await boot(backend);
    let runs = 0;
    /** Somebody else is quicker, the first `times`. */
    const beaten = (times: number, retries?: number) => {
      runs = 0;
      return outcomeOf(orm.transaction(async (tx) => {
        const at = runs++;
        await mine(tx).create({ uuid: `run ${at}`, name: "made" });
        const account = await mine(tx).patch("a", { n: inc(1) });
        if (at < times) await others.patch("a", { n: inc(100) });
        return account;
      }, retries === undefined ? undefined : { retries }));
    };
    expect([await beaten(1), runs]).toEqual([CONFLICT, 1]);
    expect([await beaten(9, 3), runs]).toEqual([CONFLICT, 4]);
    expect(await stored()).toMatchObject({ n: 500 });
    expect([await beaten(2, 3), runs]).toEqual(["stored", 3]);
    expect(await stored()).toMatchObject({ n: 701 });
    expect([await stored("run 0"), await stored("run 1"), await stored("run 2")]).toMatchObject([null, null, { name: "made" }]);
  });

  it("takes a number, from 0 on", async () => {
    const { orm } = await boot(new InMemoryBackend());
    let runs = 0;
    for (const retries of [Number.NaN, -1, Number(undefined), "x" as never]) {
      await expect(orm.transaction(async () => runs++, { retries })).rejects.toThrow(RangeError);
    }
    expect(runs).toBe(0);
    await orm.transaction(async () => runs++, { retries: Infinity });
    expect(runs).toBe(1);
  });

  on(every.filter(isolates), "a few are enough for twenty that want the same records", async (backend) => {
    const { orm, stored } = await boot(backend);
    const outcomes = await Promise.all(Array.from({ length: 20 }, () =>
      outcomeOf(orm.transaction(async (tx) => {
        await mine(tx).patch("a", { n: inc(1) });
        await mine(tx).patch("b", { n: inc(1) });
      }, { retries: 12 }))));
    expect(new Set(outcomes)).toEqual(new Set(["stored"]));
    expect([await stored("a"), await stored("b")]).toMatchObject([{ n: 20 }, { n: 20 }]);
  });

  on(every.filter(isolates), "not for any other error, one of the callback's own included", async (backend) => {
    const { orm, others } = await boot(backend);
    const runsOf = async (fail: (tx: TransactionScope) => unknown) => {
      let runs = 0;
      const outcome = await outcomeOf(orm.transaction(async (tx) => {
        runs++;
        await fail(tx);
      }, { retries: 5 }));
      return [outcome, runs];
    };
    expect(await runsOf(() => Promise.reject(new TypeError("no")))).toEqual(["TypeError", 1]);
    expect(await runsOf(() => Promise.reject(new TransactionConflictError("txc_accounts", "a")))).toEqual([CONFLICT, 1]); // of another store, say
    expect(await runsOf((tx) => mine(tx).create({ uuid: "a" }))).toEqual(["UniqueConstraintError", 1]);
    expect(await runsOf((tx) => mine(tx).patch("a", { n: "x" } as never))).toEqual(["ValidationError", 1]);
    void others;
  });

  on(every.filter(isolates), "for one that makes a record which another has made meanwhile", async (backend) => {
    const [one, two] = [define(backend), define(backend)];
    await Promise.all([one.orm.ready(), two.orm.ready()]);
    for (let round = 0; round < 8; round++) {
      const uuid = `new${round}`;
      const upsert = ({ orm }: typeof one, set: object) => orm.transaction((tx) => mine(tx).upsert(eq("uuid", uuid), { set }), { retries: 20 });
      await Promise.all([upsert(one, { n: 1 }), upsert(two, { credits: 2 })]);
      const inserted = ({ orm }: typeof one) =>
        orm.transaction(async (tx) => (await mine(tx).create({ uuid: `made${round}` }, { onConflict: "ignore" })).inserted, { retries: 20 });
      expect((await Promise.all([inserted(one), inserted(two)])).sort()).toEqual([false, true]);
    }
    const all = await define(backend).accounts.all().list();
    expect(all.filter(({ uuid }) => uuid.startsWith("new")).map(({ n, credits }) => [n, credits])).toEqual(Array(8).fill([1, 2]));
    expect(all.length).toBe(16);
  });

  on(every.filter(isolates), "for a removal that takes others along, where another writer has changed or removed one of them", async (backend) => {
    const pair = () => {
      const orm = new RepositoryManager({ backend });
      const parents = orm.define({ name: "txc_parents", properties: { name: text() } });
      const parts = orm.define({ name: "txc_parts", properties: { of: relationToOne<Ref>({ model: "txc_parents", onDelete: "cascade" }) } });
      return { orm, parents, parts };
    };
    const [one, two] = [pair(), pair()];
    await one.orm.ready();
    await two.orm.ready();
    const boot = async (uuid: string) => {
      const [parent, other] = [`p${uuid}`, `o${uuid}`].map((name) => one.parents.createInstance({ uuid: name }));
      one.parents.save(parent!).save(other!);
      one.parts.save(one.parts.createInstance({ uuid, of: parent! })).save(one.parts.createInstance({ uuid: `${uuid}2`, of: parent! }));
      await one.parents.persist();
    };
    const remove = ({ orm }: typeof one, uuid: string, meanwhile?: () => Promise<unknown>) =>
      orm.transaction(async (tx) => {
        const removed = await tx.repository<typeof one.parents>("txc_parents").removeWhere(eq("uuid", `p${uuid}`));
        await meanwhile?.();
        return removed;
      }, { retries: 20 });
    // Two that remove the same one at once.
    for (let round = 0; round < 4; round++) {
      await boot(`at once ${round}`);
      expect((await Promise.all([one, two].map((manager) => remove(manager, `at once ${round}`)))).sort()).toEqual([0, 1]);
    }
    if (isInDatabase(backend)) return; // (there the parts are locked)
    // One of them is removed, or goes to another parent, before the commit.
    await boot("x");
    let times = 0;
    expect(await remove(one, "x", async () => void (times++ || (await two.parts.removeWhere(eq("uuid", "x")))))).toBe(1);
    await boot("y");
    const move = async () => two.parts.patch("y", { of: two.parents.createInstance({ uuid: "oy" }) as never });
    let moves = 0;
    expect(await remove(one, "y", async () => void (moves++ || (await move())))).toBe(1);
    expect((await two.parts.all().list()).map(({ uuid }) => uuid)).toEqual(["y"]);
  });

  it("for a deadlock or a serialization failure that the database reports, also as the cause of the callback's error", async () => {
    const { orm } = await boot(new InMemoryBackend());
    const failures = [{ code: "40P01" }, { code: "40001" }, { code: "ER_LOCK_DEADLOCK", errno: 1213 }, { errno: 1213 }];
    for (const details of failures) {
      const failure = Object.assign(new Error("lost"), details);
      for (const error of [failure, new Error("wrapped", { cause: failure }), new AggregateError([new Error("one"), failure])]) {
        let runs = 0;
        await expect(orm.transaction(async () => {
          runs++;
          if (runs < 3) throw error;
          return "done";
        }, { retries: 2 })).resolves.toBe("done");
      }
    }
    for (const details of [{ code: "23505" }, { errno: 1062 }, { errno: 1205 }]) {
      let runs = 0;
      await expect(orm.transaction(async () => {
        runs++;
        throw Object.assign(new Error("other"), details);
      }, { retries: 2 })).rejects.toThrow("other");
      expect(runs).toBe(1);
    }
  });

  on(every.filter(({ name }) => name === "Postgres" || name === "MySQL"), "two transactions that lock each other out both get through", async (backend) => {
    const { orm, stored } = await boot(backend);
    let runs = 0;
    const [reached, both] = [[] as Array<() => void>, new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref())];
    const meet = () => Promise.race([both, new Promise<void>((resolve) => (reached.push(resolve), reached.length === 2 && reached.forEach((go) => go())))]);
    const move = (from: string, to: string) =>
      orm.transaction(async (tx) => {
        runs++;
        await mine(tx).patch(from, { credits: inc(-1) });
        if (runs <= 2) await meet();
        await mine(tx).patch(to, { credits: inc(1) });
      }, { retries: 5 });
    await Promise.all([move("a", "b"), move("b", "a")]);
    expect(runs).toBeGreaterThan(2);
    expect([await stored("a"), await stored("b")]).toMatchObject([{ credits: 10 }, { credits: 10 }]);
  });
});

describe("a soft-deleting model, with a field that is being renamed", () => {
  const open = (backend: Backend) => {
    const orm = new RepositoryManager({ backend, schema: { schemaVersion: 2, minSupportedSchemaVersion: 1 } });
    const notes = orm.define({
      name: "txc_notes",
      properties: { fullName: text(), name: text({ deprecatedSince: 2, mirrors: "fullName" }), count: integer(), total: integer({ deprecatedSince: 2, mirrors: "count" }), n: integer() },
      softDelete: true
    });
    return { orm, notes };
  };
  /** The build before the rename: it knows the old names alone. */
  const older = (backend: Backend) =>
    new RepositoryManager({ backend }).define({ name: "txc_notes", properties: { name: text(), total: integer(), n: integer() }, softDelete: true });

  on(batching, "is held to the field that has the value", async (backend) => {
    const { orm, notes } = open(backend);
    await orm.ready();
    for (const uuid of ["a", "b"]) notes.save(notes.createInstance({ uuid, fullName: "one", count: 1, n: 0 }));
    await notes.persist();
    const old = older(backend);
    const attempt = (own: (mine: typeof notes) => unknown, theirs: () => unknown) =>
      outcomeOf(orm.transaction(async (tx) => {
        await own(tx.repository<typeof notes>("txc_notes"));
        await theirs();
      }));
    expect(await attempt((mine) => mine.patch("a", { n: 1 }, { where: eq("fullName", "one") }), () => old.patch("a", { name: "two" }))).toBe(CONFLICT);
    expect(await attempt((mine) => mine.patch("a", { count: inc(1) }), () => old.patch("a", { total: 5 }))).toBe(CONFLICT);
    expect(await attempt((mine) => mine.patch("a", { count: inc(1) }, { where: eq("fullName", "two") }), () => old.patch("a", { n: 7 }))).toBe("stored");
    expect(await old.get("a")).toMatchObject({ name: "two", total: 6, n: 7 });
    // Two that remove it at once: the second finds it gone.
    expect(await attempt((mine) => mine.removeWhere(eq("uuid", "a")), () => old.removeWhere(eq("uuid", "a")))).toBe(CONFLICT);
    expect(await attempt((mine) => mine.patch("a", { n: inc(1) }), () => {})).toBe("stored"); // (a patch goes by the uuid)
    expect(await old.get("a")).toBeNull();
    expect(await old.get("a", { includeDeleted: true })).toMatchObject({ n: 8 });
    expect(await attempt((mine) => mine.removeWhere(eq("fullName", "one")), () => old.patch("b", { n: 1 }))).toBe("stored");
    expect(await old.get("b")).toBeNull();
  });
});

describe("through layers", () => {
  const over = (store: Backend): Record<string, Backend> => ({
    "a policy": new PolicyBackend(store, { read: () => null, write: () => true }),
    "a policy that hides a field": new PolicyBackend(store, { hide: () => ["rate"], read: () => not(eq("name", "hidden")) }),
    "hooks over a policy over hooks": new HooksBackend(new PolicyBackend(new HooksBackend(store, { beforeSave() {} }), { write: () => true }), {}),
    "an observer": observe(store),
    "a store and its copy": multiWriteBackend({ primary: store, secondaries: [new InMemoryBackend()] }),
    "a replica": new SyncBackend({ local: store, remote: new InMemorySyncTarget() }),
    "a replica, field by field": new SyncBackend({ local: store, remote: new InMemorySyncTarget(), fieldLevel: true })
  });
  for (const name of Object.keys(over(new InMemoryBackend()))) {
    it(`${name}: a transaction holds what it went by`, async () => {
      for (const engine of batching.filter((engine) => ["reference", "SQLite", "IndexedDB", "Mongo"].includes(engine.name))) {
        const store = await engine.open();
        if (!store) continue;
        await boot(store);
        const backend = over(store)[name]!;
        const { orm } = define(backend);
        const others = define(backend).accounts;
        const stored = async (uuid = "a") => (await define(backend).accounts.get(uuid)) as Record<string, unknown> | null;
        await orm.ready();
        const attempt = (own: (accounts: Accounts) => unknown, theirs: () => unknown) =>
          outcomeOf(orm.transaction(async (tx) => {
            await own(mine(tx));
            await theirs();
          }));
        const spend = patch({ credits: inc(-10), n: inc(1) }, { where: gte("credits", 10) });
        expect([engine.name, await attempt(spend, () => others.patch("a", { credits: 20 }))]).toEqual([engine.name, CONFLICT]);
        expect(await attempt(spend, () => others.patch("a", { credits: 20, name: "theirs" }))).toBe("stored");
        expect(await stored()).toMatchObject({ credits: 10, n: 1 });
        expect(await attempt(patch({ n: inc(1) }), () => others.removeWhere(eq("uuid", "a")))).toBe(CONFLICT);
        expect(await stored()).toBeNull();
        expect(await attempt((accounts) => accounts.upsert(eq("uuid", "x"), { set: { n: 1 } }), () => others.save(others.createInstance({ uuid: "x", n: 5 })).persist())).toBe(CONFLICT);
        expect(await stored("x")).toMatchObject({ n: 5 });
        const add = () => orm.transaction((tx) => mine(tx).patch("b", { n: inc(1) }), { retries: 200 });
        await Promise.all(Array.from({ length: 5 }, add));
        expect(await stored("b")).toMatchObject({ n: 5 });
      }
    }, 60_000);
  }

  it("a server: the records are read again before the commit, and a client's command is told of a conflict as such", async () => {
    const store = new InMemoryBackend();
    const served = define(store);
    await served.orm.ready();
    const { others, stored } = await boot(store);
    const commands = {
      spend: command({
        handler: async (_input: object) => {
          await define(store).orm.transaction(async (tx) => {
            await mine(tx).patch("a", { credits: inc(-1) });
            await others.patch("a", { credits: inc(5) });
          });
        }
      })
    };
    const adapter = new BackendAdapter({ backend: store, models: served.orm, commands });
    const transport = new InProcessTransport(adapter);
    const remote = new RemoteBackend(transport, store.capabilities);
    const client = define(remote);
    await client.orm.ready();
    const attempt = (own: (accounts: Accounts) => unknown, theirs: () => unknown) =>
      outcomeOf(client.orm.transaction(async (tx) => {
        await own(mine(tx));
        await theirs();
      }));
    expect(await attempt(patch({ n: inc(1) }), () => others.patch("a", { n: 5 }))).toBe(CONFLICT);
    expect(await attempt(patch({ n: inc(1) }), () => others.patch("a", { name: "theirs" }))).toBe("stored");
    expect(await stored()).toMatchObject({ n: 6, name: "theirs" });
    expect(await attempt(patch({ n: 1 }), () => others.removeWhere(eq("uuid", "a")))).toBe(CONFLICT);
    expect(await stored()).toBeNull();
    await others.create({ uuid: "a", credits: 1 });
    const error = await client.orm.commands<typeof commands>(transport).spend({}).then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CommandError);
    expect(error).toMatchObject({ code: "TRANSACTION_CONFLICT", message: expect.stringMatching(/run the transaction again/i), details: { model: "txc_accounts", uuid: "a" } });
  });
});

describe("without AsyncLocalStorage (a browser)", () => {
  it("a patch through the transaction's own repository holds as well, and what others have queued isn't lost for it", async () => {
    await withoutAsyncContext(async () => {
      const backend = new InMemoryBackend();
      const { orm, accounts, others, stored } = await boot(backend);
      const attempt = (theirs: () => unknown) =>
        outcomeOf(orm.transaction(async (tx) => {
          await mine(tx).patch("a", { n: inc(1) }, { where: eq("credits", 10) });
          await theirs();
        }));
      accounts.save(accounts.createInstance({ uuid: "queued", name: "queued" }));
      expect(await attempt(() => others.patch("a", { credits: 9 }))).toBe(CONFLICT);
      expect(await stored("queued")).toBeNull();
      await accounts.persist();
      expect(await stored("queued")).toMatchObject({ name: "queued" });
      await others.patch("a", { credits: 10 });
      expect(await attempt(() => others.patch("a", { name: "theirs" }))).toBe("stored");
      expect(await stored()).toMatchObject({ n: 1, name: "theirs" });
    });
  });
});
