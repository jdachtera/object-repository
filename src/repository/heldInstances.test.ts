/**
 * What the instances that an application holds show, and what a save of them writes, once a transaction has used their records: after one that
 * was taken back they are what they would be if it hadn't run, with what the application itself has changed on them; after one that is
 * stored they show what is stored; and nobody outside sees what isn't. (Random programs of all that: `nestedHistories.test.ts`.)
 */
import { describe, expect, it } from "vitest";
import { useEngines, withD1, withReplicaSet, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager, type TransactionScope } from "./RepositoryManager.js";
import { integer, relationToMany, relationToOne, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { inc } from "./patch.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { isTransactional, type Backend } from "../core/Backend.js";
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
  const properties = { n: integer(), m: integer(), note: text() };
  return { orm, items: orm.define({ name: "hld_items", properties }), notes: orm.define({ name: "hld_notes", softDelete: true, properties }) };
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
});
