/**
 * What the instances that an application holds show, and what a save of them writes, once a transaction has used their records: after one
 * that was taken back they are what they would be if it hadn't run, with what the application itself has changed on them; after one that is
 * stored they show what is stored; and nobody outside sees what isn't. (Random programs of all that: `nestedHistories.test.ts`.)
 */
import { describe, expect, it } from "vitest";
import pg from "pg";
import { createPool } from "mysql2/promise";
import { useEngines, withD1, withReplicaSet, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager, type TransactionScope } from "./RepositoryManager.js";
import { computed, integer, relationToMany, relationToOne, text } from "../properties/factories.js";
import { eq, gte } from "../expressions/index.js";
import { inc, unset } from "./patch.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { isTransactional, type Backend } from "../core/Backend.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const { AsyncLocalStorage } = process.getBuiltinModule("node:async_hooks") as typeof import("node:async_hooks");

const engines = useEngines("hld_");
withD1(engines);
withReplicaSet(engines);
const every: Engine[] = [
  { name: "reference", open: async () => engines.reference() },
  ...engines.list.filter(({ name }) => name !== "Postgres (pg-mem)"), // (it keeps the rows of a ROLLBACK)
  {
    name: "hooks over Postgres",
    open: async () => {
      const store = await engines.list.find(({ name }) => name === "Postgres")!.open();
      return store && new HooksBackend(store, { beforeSave() {} });
    }
  }
];
/** The stores that a transaction's writes wait for its end on: others can write a record that it has written. */
const batching = every.filter(({ name }) => name !== "Postgres" && name !== "MySQL");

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

function define(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const properties = { n: integer(), m: integer(), note: text(), double: computed((row: { n?: number }) => (row.n ?? 0) * 2) };
  const [items, notes] = [orm.define({ name: "hld_items", properties }), orm.define({ name: "hld_notes", softDelete: true, properties })];
  return { orm, items, notes };
}
type Items = ReturnType<typeof define>["items"];
type Notes = ReturnType<typeof define>["notes"];
const mine = (tx: TransactionScope) => tx.repository<Items>("hld_items");
const myNotes = (tx: TransactionScope) => tx.repository<Notes>("hld_notes");

/** Items a and b, and a note s, each with n and m 0. `others`: another process on the store. */
async function boot(backend: Backend) {
  const { orm, items, notes } = define(backend);
  await orm.ready();
  for (const uuid of ["a", "b"]) items.save(items.createInstance({ uuid, n: 0, m: 0 }));
  notes.save(notes.createInstance({ uuid: "s", n: 0, m: 0 }));
  await items.persist();
  const others = define(backend);
  await others.orm.ready();
  const stored = async (uuid = "b") => {
    const row = (await define(backend).items.get(uuid)) ?? (await define(backend).notes.get(uuid, { includeDeleted: true }));
    return row && { n: row.n, m: row.m, note: row.note ?? null, isRemoved: "deletedAt" in row && !!row.deletedAt };
  };
  return { orm, items, notes, others, stored };
}
const isInDatabase = (backend: Backend): boolean => isTransactional(backend) && backend.capabilities.transactions;
/** The repository that a transaction's patches are made with where that can be the manager's own (a database's are refused on it). */
const either = (backend: Backend, items: Items, tx: TransactionScope) => (isInDatabase(backend) ? mine(tx) : items);
const row = (n: number, m: number, note: string | null = null, isRemoved = false) => ({ n, m, note, isRemoved });
const fails = async (running: Promise<unknown>): Promise<void> => {
  await expect(running).rejects.toThrow("back");
};
const back = (): never => {
  throw new Error("back");
};

describe("after a transaction that was taken back", () => {
  on("a save writes nothing of what that had patched", async (backend) => {
    const { orm, items, others, stored } = await boot(backend);
    const b = (await items.get("b"))!;
    await fails(orm.transaction(async (tx) => (await either(backend, items, tx).patch("b", { m: inc(1) }), back())));
    await orm.transaction(async (tx) => {
      await mine(tx).patch("b", { m: inc(1) });
      b.n = 7;
      await items.save(b).persist();
    });
    expect(await stored()).toEqual(row(7, 1));

    await fails(orm.transaction(async (tx) => (await either(backend, items, tx).patch("b", { m: inc(1) }), back())));
    await others.items.patch("b", { m: 50 });
    b.n = 8;
    await items.save(b).persist();
    expect(await stored()).toEqual(row(8, 50));
  });

  on("nor does one in the outer transaction, of an instance that is still the record's", async (backend) => {
    const { orm, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      const own = mine(tx);
      const b = (await own.get("b"))!;
      await fails(tx.transaction(async () => (await own.patch("b", { note: "inner" }), back())));
      await fails(tx.transaction(async () => {
        b.m = 1;
        await own.save(b).persist();
        back();
      }));
      expect(await own.get("b")).toBe(b);
      await own.patch("b", { n: inc(1) });
      expect([b.n, b.m, b.note ?? null]).toEqual([1, 1, null]); // (its own m is a change that isn't saved again)
      b.m = 2;
      own.save(b);
    });
    expect(await stored()).toEqual(row(1, 2));
  });

  on("what the application had changed and saved in it is still to be saved, and shown to who holds it", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    const b = (await items.get("b"))!;
    await fails(orm.transaction(async (tx) => {
      await mine(tx).patch("b", { m: inc(5) });
      b.n = 7;
      await items.save(b).persist();
      back();
    }));
    expect([await items.get("b") === b, b.n, b.m]).toEqual([true, 7, 0]);
    expect(await stored()).toEqual(row(0, 0));
    await items.save(b).persist();
    expect(await stored()).toEqual(row(7, 0));
  });

  on("a record that it had removed, or restored, is as it was", async (backend) => {
    const { orm, notes, stored } = await boot(backend);
    const s = (await notes.get("s"))!;
    // Removed in the outermost, and in one inside.
    await fails(orm.transaction(async (tx) => (await myNotes(tx).remove(s).persist(), back())));
    s.m = 1;
    await notes.save(s).persist();
    expect([await stored("s"), await notes.get("s") === s]).toEqual([row(0, 1), true]);
    await orm.transaction(async (tx) => {
      const own = myNotes(tx);
      const held = (await own.get("s"))!;
      await fails(tx.transaction(async () => (await own.remove(held).persist(), back())));
      held.m = 3;
      own.save(held);
    });
    expect(await stored("s")).toEqual(row(0, 3));
    // And restored.
    await notes.remove((await notes.get("s"))!).persist();
    const gone = (await notes.get("s", { includeDeleted: true }))!;
    await fails(orm.transaction(async (tx) => (await myNotes(tx).restore("s"), back())));
    gone.m = 4;
    await notes.save(gone).persist();
    expect(await stored("s")).toEqual(row(0, 4, null, true));
    await orm.transaction(async (tx) => {
      const own = myNotes(tx);
      const held = (await own.get("s", { includeDeleted: true }))!;
      await fails(tx.transaction(async () => (await own.restore("s"), back())));
      held.m = 5;
      own.save(held);
    });
    expect(await stored("s")).toEqual(row(0, 5, null, true));
  });

  on("one that was made in it is nobody's, and is stored whole where the application saves it again", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    const made = items.createInstance({ uuid: "new", n: 1, m: 1 });
    await fails(orm.transaction(async (tx) => {
      await items.save(made).persist();
      await mine(tx).patch("new", { m: inc(5) });
      back();
    }));
    expect([await items.get("new"), await stored("new"), made.m]).toEqual([null, null, 1]);
    await items.save(made).persist();
    expect(await stored("new")).toEqual(row(1, 1));
  });

  on("one that a call has made in it is the record's, once it is saved again", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    const ways: Array<(own: Items, uuid: string) => Promise<NonNullable<Awaited<ReturnType<Items["get"]>>>>> = [
      async (own, uuid) => (await own.create({ uuid, n: 1 })).instance,
      (own, uuid) => own.upsert(eq("uuid", uuid), { set: { n: 1 } })
    ];
    for (const [i, make] of ways.entries()) {
      const uuid = `made ${i}`;
      let made!: Awaited<ReturnType<(typeof ways)[0]>>;
      await fails(orm.transaction(async (tx) => ((made = await make(mine(tx), uuid)), back())));
      await items.save(made).persist();
      expect(await items.get(uuid)).toBe(made);
      await items.patch(uuid, { n: 50 });
      made.n! += 1;
      await items.save(made).persist();
      expect((await stored(uuid))!.n).toBe(51);
      // Where there is a record of that uuid, which the transaction had removed, it is that one's.
      await fails(orm.transaction(async (tx) => {
        await mine(tx).removeWhere(eq("uuid", uuid));
        made = await make(mine(tx), uuid);
        made.note = "mine";
        await mine(tx).save(made).persist();
        back();
      }));
      expect(row(made.n!, made.m ?? 0, made.note)).toEqual(row(51, 0, "mine"));
      made.m = 7;
      await items.save(made).persist();
      expect(await stored(uuid)).toEqual(row(51, 7, "mine"));
    }
  });

  on("one got in a transaction inside shows what the outer one has written, and nothing once that has failed as well", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    const ways: Array<(own: Items) => Promise<Awaited<ReturnType<Items["get"]>>>> = [
      (own) => own.get("b"),
      (own) => own.patch("b", { m: 1 }),
      (own) => own.upsert(eq("uuid", "b"), { set: { m: 1 } }),
      async (own) => {
        const b = (await own.get("b"))!;
        b.note = "mine";
        await own.save(b).persist();
        return b;
      }
    ];
    for (const [i, get] of ways.entries()) {
      const note = i === 3 ? "mine" : null; // (what is changed on it by the application stays, unsaved)
      let x!: NonNullable<Awaited<ReturnType<Items["get"]>>>;
      await orm.transaction(async (tx) => {
        await mine(tx).patch("b", { n: 5 });
        await fails(tx.transaction(async (inner) => ((x = (await get(mine(inner)))!), back())));
        expect(row(x.n!, x.m!, x.note)).toEqual(row(5, 0, note));
        x.n! += 1;
        await mine(tx).save(x).persist();
      });
      expect(await stored()).toEqual(row(6, 0, note));

      await fails(orm.transaction(async (tx) => {
        await mine(tx).patch("b", { n: 50 });
        await tx.transaction(async (inner) => void (x = (await get(mine(inner)))!));
        expect(x.n).toBe(50);
        back();
      }));
      expect(row(x.n!, x.m!, x.note)).toEqual(row(6, 0, note));
      x.n! += 1;
      await items.save(x).persist();
      expect(await stored()).toEqual(row(7, 0, note));
      await items.patch("b", { n: 0, m: 0, note: unset() });
    }
  });
});

type Commit = (...args: unknown[]) => Promise<unknown>;
/** `backend` as `commits` has what a transaction ends with: its own `transaction()` in a database, the flush elsewhere. */
function layer(backend: Backend, commits: (commit: Commit, args: unknown[]) => Promise<unknown>): Backend {
  const name = isInDatabase(backend) ? "transaction" : "persist";
  return new Proxy(backend, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      const method = (value as Commit).bind(target);
      return property === name ? (...args: unknown[]) => commits(method, args) : method;
    }
  });
}

describe("after a commit that has failed", () => {
  on("what may be stored is written again, where that isn't known", async (backend) => {
    let isLost = false;
    const { orm, items, stored } = await boot(layer(backend, async (commit, args) => {
      const answer = await commit(...args);
      if (isLost) throw new Error("connection lost");
      return answer;
    }));
    const b = (await items.get("b"))!;
    const ways: Array<(tx: TransactionScope) => Promise<unknown>> = [
      (tx) => mine(tx).save(b).persist(),
      () => items.save(b).persist(),
      (tx) => tx.transaction((inner) => mine(inner).save(b).persist())
    ];
    for (const way of ways) {
      b.n = 5;
      isLost = true;
      await expect(orm.transaction(way)).rejects.toThrow("connection lost");
      isLost = false;
      expect(await stored()).toEqual(row(5, 0));
      b.n = 0; // what this process last read, but not what the store holds
      await items.save(b).persist();
      expect(await stored()).toEqual(row(0, 0));
    }
  });

  on("one that is run again by the layer beneath saves what it did the first time (`ResilienceOptions`)", async (backend) => {
    let isBeaten = false;
    const { orm, items, stored } = await boot(layer(backend, async (commit, [run, context]) => {
      if (isBeaten) await fails(commit(async (tx: Backend) => (await (run as Commit)(tx), back()), context));
      return commit(run, context);
    }));
    const b = (await items.get("b"))!;
    let first: typeof b | undefined;
    isBeaten = true;
    await orm.transaction(async (tx) => {
      first ??= (await mine(tx).patch("a", { n: inc(1) }))!;
      await mine(tx).patch("a", { n: inc(1) });
      b.n = 7;
      await items.save(b).persist();
    });
    expect([await stored("a"), await stored()]).toEqual([row(1, 0), row(7, 0)]);
    expect([(await items.get("b"))!.n, b.n, first!.n]).toEqual([7, 7, 0]);
  }, every.filter(({ name }) => name === "Postgres" || name === "MySQL"));
});

describe("after a transaction that is stored", () => {
  on("the manager's repository and the instances it has handed out show what others have stored meanwhile, too", async (backend) => {
    const { orm, items, others, stored } = await boot(backend);
    const held = await items.get("b");
    const ways: Array<(tx: TransactionScope, patch: (its: Items) => Promise<unknown>) => Promise<unknown>> = [
      (_tx, patch) => patch(items),
      (tx, patch) => patch(mine(tx)),
      (tx, patch) => tx.transaction((inner) => patch(mine(inner))),
      (tx, patch) => tx.transaction(() => patch(items))
    ];
    for (const [i, way] of ways.entries()) {
      await orm.transaction(async (tx) => {
        await way(tx, (its) => its.patch("b", { n: inc(1) }));
        await others.items.patch("b", { m: inc(7) });
        await way(tx, (its) => its.patch("b", { note: `way ${i}` }));
      });
      const b = (await items.get("b"))!;
      const now = row(i + 1, 7 * i + 7, `way ${i}`);
      expect([b === held, row(b.n!, b.m!, b.note), await stored()]).toEqual([true, now, now]);
    }
  }, batching);

  on("live queries, cached lists and computed fields go by what one of the manager's was saved with", async (backend) => {
    const { orm, items } = await boot(backend);
    await items.patch("a", { n: 7 });
    await items.patch("b", { n: 6 });
    await items.create({ uuid: "c", n: 5 });
    const high = items.all().filter(gte("n", 5));
    /** The second of them, the highest first. */
    const second = async () => (await high.sort("n", true).slice(1, 2).list()).map(({ uuid }) => uuid);
    let shown: string[] = [];
    const unsubscribe = high.subscribe((found) => void (shown = found.map(({ uuid }) => uuid).sort()));
    try {
      await expect.poll(() => shown).toEqual(["a", "b", "c"]);
      const [a, b] = [(await items.get("a"))!, (await items.get("b"))!];
      expect([await second(), a.double]).toEqual([["b"], 14]);
      await orm.transaction(async () => {
        a.n = 1;
        items.save(a);
      });
      await expect.poll(() => shown).toEqual(["b", "c"]);
      expect([await second(), a.double, (await items.get("a"))!.double]).toEqual([["c"], 2, 2]);
      await orm.transaction(async (tx) => {
        b.n = 2;
        await tx.transaction((inner) => mine(inner).save(b).persist());
        expect((await mine(tx).get("b"))!.double).toBe(4);
      });
      await expect.poll(() => shown).toEqual(["c"]);
      expect([await second(), b.double]).toEqual([[], 4]);
    } finally {
      unsubscribe();
    }
  });

  on("an instance it has stored is the one that is served, also where a create() of its uuid was refused before that", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    for (const [i, onConflict] of (["ignore", undefined] as const).entries()) {
      const b = items.createInstance({ uuid: "b", n: i + 5 });
      const creating = items.create({ uuid: "b", n: 1 }, onConflict && { onConflict });
      if (onConflict) expect((await creating).inserted).toBe(false);
      else await expect(creating).rejects.toThrow(UniqueConstraintError);
      await orm.transaction((tx) => mine(tx).save(b).persist());
      expect([(await items.get("b")) === b, (await stored())!.n]).toEqual([true, i + 5]);
    }
  });

  it.each(["Postgres", "MySQL"])("it is over once its connection is given back, whether another one is free or not [%s]", async (name) => {
    if (!(await engines.list.find((engine) => engine.name === name)!.open())) return;
    const { PG_URL, MYSQL_URL } = process.env;
    const mysql = name === "MySQL" ? createPool({ uri: MYSQL_URL!, connectionLimit: 1 }) : undefined;
    const pool = mysql ?? new pg.Pool({ connectionString: PG_URL!, max: 1 });
    try {
      const { orm, items, stored } = await boot(mysql ? new MySqlBackend(mysql as never) : new PostgresBackend(pool as pg.Pool));
      const a = (await items.get("a"))!;
      const ways: Array<[fails: boolean, run: (tx: TransactionScope) => Promise<unknown>]> = [
        [true, (tx) => mine(tx).patch("a", { m: 5 })],
        [true, (tx) => mine(tx).create({ uuid: "x", n: 1 })],
        [true, (tx) => mine(tx).upsert(eq("uuid", "b"), { set: { m: 1 } })],
        [false, async (tx) => (await mine(tx).patch("a", { m: inc(1) }), (a.note = "held"), items.save(a))]
      ];
      for (const [isFailing, run] of ways) {
        const first = orm.transaction(async (tx) => (await run(tx), isFailing && back()));
        first.catch(() => {});
        // The only connection goes to the second one, which waits for the first.
        await orm.transaction(async (tx) => {
          await first.catch(() => {});
          await mine(tx).patch("b", { n: inc(1) });
        });
        await (isFailing ? fails(first) : first);
      }
      const now = (await items.get("a"))!;
      expect([row(now.n!, now.m!, a.note), await stored("a"), await stored()]).toEqual([row(0, 1, "held"), row(0, 1, "held"), row(4, 0)]);
    } finally {
      await pool.end();
    }
  }, 20_000);

  on("one of the manager's that was saved in it takes what the transaction's own repository has patched", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    const b = (await items.get("b"))!;
    await orm.transaction(async (tx) => {
      await mine(tx).patch("b", { n: 9 });
      b.m = 3;
      await items.save(b).persist();
    });
    expect([b.n, b.m, await items.get("b") === b]).toEqual([9, 3, true]);
    b.n! += 1;
    await items.save(b).persist();
    expect(await stored()).toEqual(row(10, 3));
  });

  on("no increment is lost that was made with another repository than the save, whoever else has written the record", async (backend) => {
    const { orm, items, others, stored } = await boot(backend);
    const b = (await items.get("b"))!;
    await orm.transaction(async (tx) => {
      b.m = 102;
      await items.save(b).persist();
      await mine(tx).patch("b", { m: inc(1) });
      await others.items.patch("b", { note: "theirs" });
      const again = (await items.patch("b", { n: inc(1) }))!;
      expect([again.n, again.m, again.note]).toEqual([1, 103, "theirs"]);
      again.n! += 1;
      items.save(again);
    });
    expect(await stored()).toEqual(row(2, 103, "theirs"));
  }, batching);

  on("a record that one inside has removed and made again keeps the new one's values where the old instance is saved", async (backend) => {
    const { orm, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      const own = mine(tx);
      const a = (await own.get("a"))!;
      await tx.transaction(async (inner) => {
        await mine(inner).removeWhere(eq("uuid", "a"));
        await mine(inner).create({ uuid: "a", n: 1, m: 100 });
      });
      a.n = 7;
      await own.save(a).persist();
      expect((await own.get("a"))!.m).toBe(100);
    });
    expect(await stored("a")).toEqual(row(7, 100));
  });
});

describe("while a transaction is open", () => {
  on("others are served what is stored, and go by that", async (backend) => {
    const outside = AsyncLocalStorage.snapshot() as <T>(run: () => T) => T;
    const { orm, items, stored } = await boot(backend);
    for (const isHeld of [false, true]) {
      if (isHeld) await items.get("b");
      let seen: Awaited<ReturnType<Items["get"]>> = null;
      await fails(orm.transaction(async (tx) => {
        await either(backend, items, tx).patch("a", { n: inc(2) });
        await either(backend, items, tx).patch("b", { n: inc(2) });
        await outside(async () => {
          seen = await items.get("a");
          expect(seen!.n).toBe(0);
          expect((await items.all().sort("uuid").list()).map(({ n }) => n)).toEqual([0, 0]);
          seen!.m! += 5;
        });
        back();
      }));
      expect([seen!.n, seen!.m]).toEqual([0, 5]);
      await items.save(seen!).persist();
      expect(await stored("a")).toEqual(row(0, 5));
      await items.patch("a", { m: 0 });
    }
  });

  on("what it reads is the record as it is now, with its own changes on it", async (backend) => {
    const { orm, others, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      const own = mine(tx);
      await own.patch("a", { n: 5 });
      await others.items.patch("a", { m: 7 });
      const a = (await own.get("a"))!;
      const listed = (await own.all().filter(eq("uuid", "a")).list())[0]!;
      expect([a.n, a.m, listed.n, listed.m]).toEqual([5, 7, 5, 7]);
      a.m! += 1;
      own.save(a);
    });
    expect(await stored("a")).toEqual(row(5, 8));
  }, batching);
});

describe("the relations of an instance that is saved in a transaction", () => {
  type Ref = { uuid: string; label?: string };
  const withRelations = (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const tags = orm.define({ name: "hld_tags", properties: { label: text() } });
    const posts = orm.define({
      name: "hld_posts",
      properties: {
        title: text(),
        tags: relationToMany<Ref>({ model: "hld_tags" }),
        main: relationToOne<Ref>({ model: "hld_tags" }),
        info: relationToOne<Ref>({ model: "hld_tags", storage: "embed" })
      }
    });
    return { orm, tags, posts };
  };
  type Posts = ReturnType<typeof withRelations>["posts"];
  const its = (tx: TransactionScope) => tx.repository<Posts>("hld_posts");
  async function seed(backend: Backend) {
    const { orm, tags, posts } = withRelations(backend);
    await orm.ready();
    const [x, y, z] = ["x", "y", "z"].map((uuid) => tags.createInstance({ uuid, label: uuid }));
    for (const tag of [x!, y!, z!]) tags.save(tag);
    posts.save(posts.createInstance({ uuid: "p", title: "p", tags: [x!, y!], main: x!, info: { uuid: "i", label: "i" } as never }));
    await posts.persist();
    const stored = async () => {
      const plan = { model: "hld_posts", where: eq("uuid", "p").serialize(), order: [], paging: { start: 0 } };
      const [found] = await backend.query(plan, SYSTEM_CONTEXT);
      return [found!.title, found!.tags, found!.main, (found!.info as Ref).label];
    };
    return { orm, tags, posts, stored };
  }

  on("are stored as they are, also where they name records that aren't there any more", async (backend) => {
    const { tags, stored } = await seed(backend);
    await tags.removeWhere(eq("uuid", "x"));
    for (const way of [0, 1, 2]) {
      const { orm, posts } = withRelations(backend); // (another process, which finds them gone)
      await orm.ready();
      const p = (await posts.get("p"))!;
      expect([p.tags!.map(({ uuid }) => uuid), p.main]).toEqual([["y"], null]);
      p.title = `way ${way}`;
      await orm.transaction(async (tx) => {
        if (way === 1) await its(tx).patch("p", { title: "patched" });
        const save = async () => (way === 0 ? posts : its(tx)).save(p).persist();
        await (way === 2 ? tx.transaction(save) : save());
      });
      expect(await stored()).toEqual([`way ${way}`, ["x", "y"], "x", "i"]);
      p.title = "after";
      await posts.save(p).persist();
      expect(await stored()).toEqual(["after", ["x", "y"], "x", "i"]);
    }
  });

  on("are what the application has made of them, whatever the transaction knows of the record", async (backend) => {
    const { orm, tags, posts, stored } = await seed(backend);
    const p = (await posts.get("p"))!;
    const [x, z] = [(await tags.get("x"))!, (await tags.get("z"))!];
    await withRelations(backend).posts.patch("p", { title: "theirs" });
    await orm.transaction(async (tx) => {
      p.tags = [z] as never;
      p.info!.label = "changed";
      await posts.save(p).persist();
      await tx.transaction(async (inner) => {
        const own = (await its(inner).get("p"))!;
        expect([own.title, own.tags!.map(({ uuid }) => uuid), own.info!.label]).toEqual(["theirs", ["z"], "changed"]);
        expect(own === p || own.info === p.info).toBe(false);
        own.tags = [...own.tags!, (await inner.repository<typeof tags>("hld_tags").get("y"))!];
        await its(inner).save(own).persist();
      });
    });
    expect(await stored()).toEqual(["theirs", ["z", "y"], "x", "changed"]);
    const after = (await posts.get("p"))!;
    expect([after.tags!.map(({ uuid }) => uuid), after.info!.label]).toEqual([["z", "y"], "changed"]);
    expect(after.tags![0]).toBe(await tags.get("z"));
    after.tags = [x] as never;
    await posts.save(after).persist();
    expect(await stored()).toEqual(["theirs", ["x"], "x", "changed"]);
  });

  on("are to the instances that are served, in the transaction and after it", async (backend) => {
    const { orm, tags, posts } = await seed(backend);
    const [p, z] = [(await posts.get("p"))!, (await tags.get("z"))!];
    const itsTags = (tx: TransactionScope) => tx.repository<typeof tags>("hld_tags");
    let round = 0;
    const [first, second] = [posts.createInstance({ uuid: "q", title: "q" }), posts.createInstance({ uuid: "r", title: "r" })];
    // z is held from outside, or got in the transaction, where the manager knows it as well.
    const gets: Array<(tx: TransactionScope) => Promise<typeof z>> = [
      async () => z,
      async () => (await tags.get("z"))!,
      async (tx) => (await itsTags(tx).get("z"))!
    ];
    for (const [i, get] of gets.entries()) {
      for (const isRead of [false, true]) {
        const label = `label ${round++}`;
        const one = isRead ? p : [first, second, posts.createInstance({ uuid: `s${i}`, title: "s" })][i]!;
        await orm.transaction(async (tx) => {
          const own = isInDatabase(backend) ? itsTags(tx) : tags;
          if (isRead) await its(tx).get("p");
          one.main = (await get(tx)) as never;
          one.tags = [...(one.tags ?? []).filter(({ uuid }) => uuid !== "z"), await get(tx)] as never;
          await posts.save(one).persist();
          await own.patch("z", { label: `${label}, inside` });
          const inside = (await its(tx).get(one.uuid))!;
          expect([(inside.main as Ref).label, (inside.tags!.at(-1) as Ref).label]).toEqual([`${label}, inside`, `${label}, inside`]);
        });
        await tags.patch("z", { label });
        const after = (await posts.get(one.uuid))!;
        expect([after === one, after.main === z, after.tags!.at(-1) === z]).toEqual([true, true, true]);
        expect([(after.main as Ref).label, z.label]).toEqual([label, label]);
      }
    }
  });

  on("leave the application's own list as it is, which may be a frozen one", async (backend) => {
    const { tags, posts, orm } = await seed(backend);
    const p = (await posts.get("p"))!;
    for (const isStored of [true, false]) {
      for (const isFrozen of [false, true]) {
        const list = await tags.getMany(["x", "z"]);
        const given = [...list];
        if (isFrozen) Object.freeze(list);
        await orm.transaction(async (tx) => {
          const own = (await its(tx).get("p"))!;
          own.tags = list as never;
          its(tx).save(own).save(its(tx).createInstance({ title: "made", tags: list as never }));
          p.tags = list as never;
          await posts.save(p).persist();
          if (!isStored) throw new Error("taken back");
        }).catch((error: Error) => expect(error.message).toBe("taken back"));
        posts.save(posts.createInstance({ title: "made", tags: list as never }));
        await posts.persist();
        const label = `${isStored} ${isFrozen}`;
        await tags.patch("z", { label });
        expect(list.map((tag, i) => tag === given[i])).toEqual([true, true]);
        expect([list[1] === (await tags.get("z")), list[1]!.label]).toEqual([true, label]);
      }
    }
  });

  on("are never those that a transaction has only had in between", async (backend) => {
    const writing = await seed(backend);
    const reading = withRelations(backend); // (which goes on to know x and y, not z)
    await reading.orm.ready();
    const p = (await reading.posts.get("p"))!;
    const seen: string[] = [];
    const unsubscribe = backend.changes(({ model }) => void (model === "hld_posts" && seen.push((p.main as Ref).uuid)), SYSTEM_CONTEXT);
    await writing.orm.transaction(async (tx) => {
      const [y, z] = [await tx.repository("hld_tags").get("y"), await tx.repository("hld_tags").get("z")];
      await its(tx).patch("p", { main: y as never });
      await its(tx).patch("p", { main: z as never });
    });
    unsubscribe();
    expect([seen.includes("y"), (p.main as Ref).uuid === "y"]).toEqual([false, false]);
    expect([await reading.posts.get("p"), (p.main as Ref).uuid]).toEqual([p, "z"]);
  });

  on("are to those also where another instance goes over that was given somebody else's of the record", async (backend) => {
    const others = await seed(backend);
    const itsTags = (tx: TransactionScope) => tx.repository<typeof others.tags>("hld_tags");
    const loose = await others.orm.transaction((tx) => itsTags(tx).get("z"));
    await others.posts.create({ uuid: "a", title: "a" });
    for (const isInside of [true, false]) {
      await others.posts.patch("p", { main: (await others.tags.get("x")) as never });
      const { orm, tags, posts } = withRelations(backend); // (which hasn't read z)
      await orm.ready();
      const p = (await posts.get("p"))!;
      const move = async (tx: TransactionScope) => {
        const [here, hers] = isInDatabase(backend) ? [its(tx), itsTags(tx)] : [posts, tags];
        (await here.get("a"))!.main = loose as never; // (and it isn't saved)
        await here.patch("p", { main: (await hers.get("z")) as never });
      };
      await orm.transaction(async (tx) => {
        if (!isInside) return move(tx);
        const own = (await its(tx).get("p"))!;
        await tx.transaction(move);
        expect([own.main === (await itsTags(tx).get("z")), (own.main as Ref).uuid]).toEqual([true, "z"]);
      });
      // (On a database the transaction's instances aren't the manager's, which loads z for the next `get()`.)
      if (!isInDatabase(backend)) expect(p.main === (await tags.get("z"))).toBe(true);
      expect([(await posts.get("p")) === p, p.main === (await tags.get("z")), (p.main as Ref).uuid]).toEqual([true, true, "z"]);
    }
  });

  on("stay as they are stored where another one has moved them to a record that isn't loaded here", async (backend) => {
    await (await seed(backend)).posts.persist();
    const moves: Array<(its: ReturnType<typeof withRelations>) => Promise<unknown>> = [
      ({ orm }) => orm.transaction(async (tx) => its(tx).patch("p", { main: (await tx.repository("hld_tags").get("z")) as never })),
      ({ orm }) => orm.transaction(async (tx) => {
        const own = (await its(tx).get("p"))!;
        own.main = (await tx.repository("hld_tags").get("z")) as never;
        its(tx).save(own);
      }),
      async () => {
        const others = withRelations(backend);
        await others.posts.patch("p", { main: (await others.tags.get("z")) as never });
        others.orm.dispose();
      }
    ];
    for (const [i, move] of moves.entries()) {
      const here = withRelations(backend);
      await here.orm.ready();
      await here.posts.patch("p", { main: (await here.tags.get("x")) as never, title: "before" });
      here.orm.dispose();
      const { orm, posts, tags } = withRelations(backend); // (which hasn't read z)
      await orm.ready();
      const p = (await posts.get("p"))!;
      await move({ orm, posts, tags });
      p.title = `after ${i}`;
      await posts.save(p).persist();
      const after = (await posts.get("p"))!;
      expect([after === p, after.title, (after.main as Ref).uuid]).toEqual([true, `after ${i}`, "z"]);
      const plan = { model: "hld_posts", where: eq("uuid", "p").serialize(), order: [], paging: { start: 0 } };
      const [stored] = await backend.query(plan, SYSTEM_CONTEXT);
      expect([stored!.title, stored!.main]).toEqual([`after ${i}`, "z"]);
      // In a transaction, of an instance that is its own.
      await posts.patch("p", { main: (await tags.get("x")) as never });
      await orm.transaction(async (tx) => {
        const own = (await its(tx).get("p"))!;
        const others = withRelations(backend);
        await its(tx).patch("p", { main: (await others.tags.get("y")) as never });
        own.title = "inside";
        await its(tx).save(own).persist();
        expect(((await its(tx).get("p"))!.main as Ref).uuid).toBe("y");
      });
      expect(((await posts.get("p"))!.main as Ref).uuid).toBe("y");
    }
  });

  on("one that is embedded and has been cleared stays so, and one that is saved is nobody else's to change", async (backend) => {
    const { orm, tags, posts } = await seed(backend);
    const p = (await posts.get("p"))!;
    for (const isInside of [false, true]) {
      await posts.patch("p", { info: tags.createInstance({ uuid: "i", label: "i" }) as never });
      await orm.transaction(async (tx) => {
        const clear = (scope: TransactionScope) => its(scope).patchWhere(eq("uuid", "p"), { info: null });
        await (isInside ? tx.transaction(clear) : clear(tx));
        p.title = `cleared ${isInside}`;
        await its(tx).save(p).persist();
        const own = (await its(tx).get("p"))!;
        expect([own.title, own.info ?? null]).toEqual([`cleared ${isInside}`, null]);
        own.title = "again";
        its(tx).save(own);
      });
      expect([p.title, p.info ?? null, (await withRelations(backend).posts.get("p"))!.info ?? null]).toEqual(["again", null, null]);
    }
    await fails(orm.transaction(async (tx) => {
      p.info = tags.createInstance({ uuid: "j", label: "mine" }) as never;
      await its(tx).save(p).persist();
      const own = (await its(tx).get("p"))!;
      own.info!.label = "the transaction's";
      await its(tx).save(own).persist();
      expect((p.info as Ref | null)!.label).toBe("mine");
      back();
    }));
    await posts.save(p).persist();
    expect((await withRelations(backend).posts.get("p"))!.info!.label).toBe("mine");
  });
});

describe("an instance that isn't the manager's own any more", () => {
  /** Each way for the application to come by one of the record it names, whose n is 0, and note null. */
  type Booted = Awaited<ReturnType<typeof boot>>;
  type Item = NonNullable<Awaited<ReturnType<Items["get"]>>>;
  const ways: Record<string, (booted: Booted, uuid: string) => Promise<Item>> = {
    "read in a transaction": ({ orm }, uuid) => orm.transaction(async (tx) => (await mine(tx).get(uuid))!),
    "listed in one": async ({ orm }, uuid) => (await orm.transaction((tx) => mine(tx).all().filter(eq("uuid", uuid)).list()))[0]!,
    "changed and saved in one": ({ orm }, uuid) =>
      orm.transaction(async (tx) => {
        const item = (await mine(tx).get(uuid))!;
        for (const m of [1, 0]) mine(tx).save(Object.assign(item, { m }));
        return item;
      }),
    "read in one that was taken back": async ({ orm }, uuid) => {
      let item: Item | null = null;
      await fails(orm.transaction(async (tx) => ((item = await mine(tx).get(uuid)), back())));
      return item!;
    },
    "that gave way to the record": async ({ items }, uuid) => {
      const item = items.queueCreate({ uuid, n: 0, m: 0 });
      await expect(items.persist()).rejects.toThrow(UniqueConstraintError);
      return item;
    },
    "of a create() that gave way to it": async ({ items }, uuid) => {
      const { instance } = await items.create({ uuid, n: 0, m: 0 }, { onConflict: "ignore" });
      return instance;
    }
  };
  /** Boot with a record of its own for each of them. */
  const bootAll = async (backend: Backend) => {
    const booted = await boot(backend);
    for (const at of Object.keys(ways).keys()) await booted.others.items.create({ uuid: `r${at}`, n: 0, m: 0 });
    return { ...booted, all: Object.entries(ways).map(([how, make], at) => ({ how, uuid: `r${at}`, make: () => make(booted, `r${at}`) })) };
  };

  on("is stored whole under another uuid, and its record left as it is", async (backend) => {
    const { orm, items, stored, all } = await bootAll(backend);
    for (const { how, uuid, make } of all) {
      const item = await make();
      item.uuid = `${uuid}-copy`;
      await items.save(item).persist();
      expect([how, await stored(uuid), await stored(`${uuid}-copy`)]).toEqual([how, row(0, 0), row(0, 0)]);
      const other = await make().catch(() => item); // (the uuid is taken, still)
      other.uuid = `${uuid}-other`;
      await orm.transaction(async (tx) => {
        mine(tx).save(other);
        other.uuid = `${uuid}-third`;
        mine(tx).save(other);
      });
      const uuids = [uuid, `${uuid}-other`, `${uuid}-third`];
      expect([how, ...(await Promise.all(uuids.map(stored)))]).toEqual([how, row(0, 0), row(0, 0), row(0, 0)]);
    }
  });

  on("nor does one saved in a transaction count for the record it is given the uuid of there", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    const made = items.createInstance({ uuid: "made", n: 1, m: 1 });
    const known = (await items.get("a"))!;
    for (const item of [made, known]) {
      await orm.transaction(async (tx) => {
        item.n = 5;
        mine(tx).save(item);
        item.uuid = `${item.uuid}-copy`;
      });
      await items.save(item).persist();
    }
    expect([await stored("made"), await stored("made-copy")]).toEqual([row(5, 1), row(5, 1)]);
    expect([await stored("a"), await stored("a-copy")]).toEqual([row(5, 0), row(5, 0)]);
  });

  on("is stored whole again once its record is removed", async (backend) => {
    const { orm, items, stored, all } = await bootAll(backend);
    for (const { how, uuid, make } of all) {
      const item = await make();
      await items.removeWhere(eq("uuid", uuid));
      await items.save(item).persist();
      expect([how, await stored(uuid), (await items.get(uuid)) === item]).toEqual([how, row(0, 0), true]);
    }
    const removed = await orm.transaction(async (tx) => {
      const item = (await mine(tx).get("b"))!;
      mine(tx).remove(item);
      return item;
    });
    await items.save(removed).persist();
    expect([await stored("b"), (await items.get("b")) === removed]).toEqual([row(0, 0), true]);
  });
});
