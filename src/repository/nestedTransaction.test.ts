/**
 * A transaction inside a transaction is part of it, on every engine: stored when the outermost one commits and never if that
 * rolls back, and taken back by itself where it fails and the outer one goes on.
 */
import { describe, expect, it } from "vitest";
import pg from "pg";
import { createConnection } from "mysql2/promise";
import { useEngines, withD1, withReplicaSet, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager, type TransactionScope } from "./RepositoryManager.js";
import { integer, relationToOne, text } from "../properties/factories.js";
import { eq, inList } from "../expressions/index.js";
import { inc } from "./patch.js";
import { withoutAsyncContext } from "./txContext.js";
import { TransactionConflictError } from "../core/errors.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { multiWriteBackend } from "../backends/decorators/MultiWriteBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { command } from "../transport/command.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";

const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";

const engines = useEngines("txn_");
withD1(engines);
withReplicaSet(engines);
/** One connection for all, whose transactions are the application's as well (`sharedConnection.ts`). */
const connections: Array<{ end(): Promise<unknown> }> = [];
const onOneConnection = (name: string, open: () => Promise<Backend>): Engine => ({
  name,
  open: async () => ((await engines.list.find((engine) => name.startsWith(engine.name))!.open()) ? open() : null)
});
/** pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation), and has no savepoints. */
const every: Engine[] = [
  { name: "reference", open: async () => engines.reference() },
  ...engines.list.filter(({ name }) => name !== "Postgres (pg-mem)"),
  onOneConnection("Postgres, one connection", async () => {
    const client = new pg.Client({ connectionString: PG_URL });
    await client.connect();
    connections.push(client);
    return new PostgresBackend(client);
  }),
  onOneConnection("MySQL, one connection", async () => {
    const connection = await createConnection({ uri: MYSQL_URL });
    connections.push(connection);
    return new MySqlBackend(connection as never);
  })
];
const layered: Engine[] = [
  { name: "a policy", open: async () => new PolicyBackend(new InMemoryBackend(), { read: () => null, write: (_model, record) => record.name !== "forbidden" }) },
  { name: "hooks over Postgres", open: async () => engines.list.find(({ name }) => name === "Postgres")!.open().then((store) => store && new HooksBackend(store, { beforeSave() {} })) },
  { name: "an observer over Postgres", open: async () => engines.list.find(({ name }) => name === "Postgres")!.open().then((store) => store && observe(store)) },
  { name: "a store and its copy", open: async () => multiWriteBackend({ primary: new InMemoryBackend(), secondaries: [new InMemoryBackend()] }) },
  { name: "a replica", open: async () => new SyncBackend({ local: new InMemoryBackend(), remote: new InMemorySyncTarget() }) },
  {
    name: "a server",
    open: async () => {
      const store = new InMemoryBackend();
      const { orm } = define(store);
      await orm.ready();
      return new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend: store, models: orm })), store.capabilities);
    }
  }
];

function on(title: string, run: (backend: Backend, engine: Engine) => Promise<void>, list: readonly Engine[] = [...every, ...layered]): void {
  it.each(list.map((engine) => [engine.name, engine] as const))(`${title} [%s]`, async (_name, engine) => {
    const backend = await engine.open();
    if (!backend) return;
    try {
      await run(backend, engine);
    } finally {
      (backend as Partial<{ close(): void }>).close?.();
      for (const connection of connections.splice(0)) await connection.end();
    }
  }, 60_000);
}

type Ref = { uuid: string };
function define(backend: Backend, readThrough?: boolean) {
  const orm = new RepositoryManager({ backend, readThrough });
  const items = orm.define({ name: "txn_items", properties: { name: text({ unique: true }), n: integer(), m: integer() } });
  const parent = (onDelete: "cascade" | "restrict" | "setNull") => relationToOne<Ref>({ model: "txn_items", onDelete });
  const parts = orm.define({ name: "txn_parts", properties: { item: parent("cascade"), kept: parent("setNull"), held: parent("restrict"), n: integer() } });
  return { orm, items, parts };
}
type Items = ReturnType<typeof define>["items"];
type Parts = ReturnType<typeof define>["parts"];
const mine = (tx: TransactionScope) => tx.repository<Items>("txn_items");
const its = (tx: TransactionScope) => tx.repository<Parts>("txn_parts");

async function boot(backend: Backend, readThrough?: boolean) {
  const { orm, items, parts } = define(backend, readThrough);
  await orm.ready();
  items.save(items.createInstance({ uuid: "a", name: "a", n: 1, m: 0 })).save(items.createInstance({ uuid: "b", name: "b", n: 1, m: 0 }));
  await items.persist();
  const stored = async () => (await define(backend).items.all().sort("uuid").list()).map(({ uuid, n }) => `${uuid}${n}`).join(" ");
  const storedParts = async () => (await define(backend).parts.all().sort("uuid").list()).map(({ uuid, n }) => `${uuid}${n ?? ""}`).join(" ");
  return { orm, items, parts, stored, storedParts };
}
const nameOf = (running: Promise<unknown>) => running.then(() => "done", (error: Error) => (error.name === "Error" ? error.message : error.name));
const failing = async (message = "inner"): Promise<never> => {
  throw new Error(message);
};

describe("a transaction inside a transaction", () => {
  on("is rolled back with the outer one", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    const outer = orm.transaction(async (tx) => {
      await mine(tx).patch("a", { n: inc(1) });
      await orm.transaction(async (inner) => {
        await mine(inner).patch("a", { n: inc(10) });
        await mine(inner).create({ uuid: "c", name: "c", n: 1 });
        items.save(items.createInstance({ uuid: "d", name: "d", n: 1 }));
      });
      await tx.transaction((inner) => mine(inner).removeWhere(eq("uuid", "b")));
      await failing("back");
    });
    expect(await nameOf(outer)).toBe("back");
    expect(await stored()).toBe("a1 b1");
    await items.persist();
    expect([await stored(), await items.get("c"), await items.get("d"), (await items.get("b"))?.n]).toEqual(["a1 b1", null, null, 1]);
  });

  on("is stored with it, and not before", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    const told: string[] = [];
    backend.changes(({ model, kind, uuid }) => void (model === "txn_items" && told.push(`${kind} ${uuid}`)), ctx);
    const answer = await orm.transaction(async (tx) => {
      await mine(tx).patch("a", { n: inc(1) });
      const inner = await orm.transaction(async (inner) => {
        items.save(items.createInstance({ uuid: "d", name: "d", n: 1 }));
        await mine(inner).create({ uuid: "c", name: "c", n: 1 });
        return (await mine(inner).patch("a", { n: inc(10) }))?.n;
      });
      expect(told).toEqual([]);
      return inner;
    });
    expect([answer, await stored()]).toEqual([12, "a12 b1 c1 d1"]);
    // Each write is told of at the outermost commit: a store that holds them until then has one of a record.
    expect(new Set(told)).toEqual(new Set(["saved a", "saved c", "saved d"]));
    expect(told.filter((event) => event === "saved c").length).toBe(1);
    expect([(await items.get("a"))?.n, (await items.get("c"))?.n]).toEqual([12, 1]);
  });

  on("that fails takes back what it wrote alone, and the outer one goes on", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    const told: string[] = [];
    backend.changes(({ uuid }) => told.push(uuid), ctx);
    await orm.transaction(async (tx) => {
      const own = mine(tx);
      await own.patch("a", { n: inc(1) });
      const attempt = orm.transaction(async (inner) => {
        await mine(inner).patch("a", { n: inc(10) });
        await mine(inner).create({ uuid: "c", name: "c", n: 1 });
        await mine(inner).removeWhere(eq("uuid", "b"));
        items.save(items.createInstance({ uuid: "d", name: "d", n: 1 }));
        await items.persist();
        expect((await own.patch("a", { m: inc(5) }))?.m).toBe(5); // the outer one's repository is used in the inner one: part of that
        await failing();
      });
      expect(await nameOf(attempt)).toBe("inner");
      expect([(await own.get("a"))?.n, (await own.get("a"))?.m, await own.get("c"), (await own.get("b"))?.n]).toEqual([2, 0, null, 1]);
      await own.create({ uuid: "c", name: "c", n: 5 });
      await own.patch("a", { n: inc(100) });
    });
    expect(await stored()).toBe("a102 b1 c5");
    expect((await define(backend).items.get("a"))?.m).toBe(0);
    expect(told.includes("d")).toBe(false);
    expect([(await items.get("a"))?.n, (await items.get("b"))?.n, (await items.get("c"))?.n, await items.get("d")]).toEqual([102, 1, 5, null]);
  });

  on("that is refused by the store leaves the outer one to go on", async (backend, { name }) => {
    const { orm, stored } = await boot(backend);
    const inDatabase = /Postgres|MySQL/.test(name) && !name.startsWith("hooks");
    const running = orm.transaction(async (tx) => {
      await mine(tx).patch("a", { n: inc(1) });
      const attempt = await nameOf(orm.transaction(async (inner) => {
        await mine(inner).patch("b", { n: inc(1) });
        mine(inner).save(mine(inner).createInstance({ uuid: "c", name: "a", n: 1 }));
      }));
      // (Where all is written at the end, a duplicate is found out there, and refuses the whole.)
      expect(attempt).toBe(inDatabase ? "UniqueConstraintError" : "done");
      const caught = await nameOf(orm.transaction(async (inner) => {
        await mine(inner).patch("b", { n: inc(10) });
        if (inDatabase) expect(await nameOf(mine(inner).create({ uuid: "c", name: "a" }))).toBe("UniqueConstraintError");
      }));
      // On Postgres a statement that fails gives the inner one up, whoever has caught its error.
      expect(caught).toBe(/Postgres/.test(name) && inDatabase ? "UniqueConstraintError" : "done");
      await mine(tx).patch("a", { n: inc(1) });
    });
    expect(await nameOf(running)).toBe(inDatabase ? "done" : "UniqueConstraintError");
    expect(await stored()).toBe(!inDatabase ? "a1 b1" : /Postgres/.test(name) ? "a3 b1" : "a3 b11");
  });

  on("reads what the outer one has written so far, and the outer one what it wrote", async (backend) => {
    const { orm, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      const own = mine(tx);
      const held = (await own.get("a"))!;
      const listed = await own.all().sort("uuid").list();
      own.save(own.createInstance({ uuid: "c", name: "c", n: 1 })); // not persisted: it comes before what the inner one writes
      await own.patch("b", { n: inc(1) });
      await orm.transaction(async (inner) => {
        expect((await mine(inner).get("c"))?.n).toBe(1);
        expect((await mine(inner).patch("c", { n: inc(1) }))?.n).toBe(2);
        expect((await mine(inner).patch("b", { n: inc(1) }, { where: eq("n", 2) }))?.n).toBe(3);
        expect((await mine(inner).patch("a", { n: inc(1) }))?.n).toBe(2);
        const c = (await mine(inner).get("c"))!;
        c.m = 7;
        mine(inner).save(c);
      });
      expect((await own.get("a"))?.n).toBe(2);
      expect([held.n, listed.map((item) => item.n)]).toEqual([2, [2, 3]]); // the same instances, brought up to it
      expect((await own.patch("c", { n: inc(1) }, { where: eq("m", 7) }))?.n).toBe(3);
      held.name = "renamed";
      own.save(held);
    });
    expect(await stored()).toBe("a2 b3 c3");
    expect((await define(backend).items.get("a"))?.name).toBe("renamed");
  });

  on("works at any depth", async (backend) => {
    const { orm, stored } = await boot(backend);
    const levels = async (tx: TransactionScope, depth: number, failAt: readonly number[]): Promise<void> => {
      await mine(tx).patch("a", { n: inc(10 ** depth) });
      if (depth < 4) await nameOf(depth % 2 ? tx.transaction((inner) => levels(inner, depth + 1, failAt)) : orm.transaction((inner) => levels(inner, depth + 1, failAt)));
      await mine(tx).create({ uuid: `d${depth}`, name: `d${depth}`, n: 0 });
      if (failAt.includes(depth)) await failing();
    };
    const run = async (...failAt: number[]) => {
      await orm.transaction((tx) => levels(tx, 1, failAt)).catch(() => {});
      const now = await stored();
      await define(backend).items.patch("a", { n: 1 });
      await define(backend).items.removeWhere(inList("uuid", ["d1", "d2", "d3", "d4"]));
      return now;
    };
    expect(await run()).toBe("a11111 b1 d10 d20 d30 d40");
    expect(await run(4)).toBe("a1111 b1 d10 d20 d30");
    expect(await run(3)).toBe("a111 b1 d10 d20");
    expect(await run(2, 4)).toBe("a11 b1 d10");
    expect(await run(1)).toBe("a1 b1");
  });

  on("runs after the one before, where several are begun at once", async (backend) => {
    const { orm, stored } = await boot(backend);
    let open = 0;
    let most = 0;
    await orm.transaction(async (tx) => {
      const own = mine(tx);
      const one = (i: number) => (i % 2 ? orm.transaction : tx.transaction)
        .call(orm, async (inner) => {
          most = Math.max(most, ++open);
          await mine(inner).patch("a", { n: inc(1) });
          await new Promise((resolve) => setTimeout(resolve, 2));
          await mine(inner).patch("b", { n: inc(1) });
          open--;
          if (i % 3 === 0) await failing(`${i}`);
        });
      const outcomes = await Promise.all([...Array.from({ length: 6 }, (_, i) => nameOf(one(i))), own.patch("a", { n: inc(100) }).then((item) => (item ? "own" : ""))]);
      expect(outcomes).toEqual(["0", "done", "done", "3", "done", "done", "own"]);
    });
    expect([most, await stored()]).toEqual([1, "a105 b5"]);
  });

  on("that the outer callback doesn't wait for is done before the commit", async (backend) => {
    const { orm, stored } = await boot(backend);
    const running: Array<Promise<string>> = [];
    await orm.transaction(async (tx) => {
      for (const uuid of ["a", "b"]) {
        running.push(nameOf(orm.transaction(async (inner) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          await mine(inner).patch(uuid, { n: inc(1) });
          await nameOf(tx.transaction((innermost) => mine(innermost).patch(uuid, { n: inc(1) })));
        })));
      }
    });
    expect([await Promise.all(running), await stored()]).toEqual([["done", "done"], "a3 b3"]);
    // One whose turn hasn't come when the outer one fails doesn't run.
    let ran = false;
    const failed = orm.transaction(async () => {
      running.push(nameOf(orm.transaction((inner) => mine(inner).patch("a", { n: inc(1) }))));
      running.push(nameOf(orm.transaction(async () => void (ran = true))));
      await failing("outer");
    });
    expect([await nameOf(failed), ran, await stored()]).toEqual(["outer", false, "a3 b3"]);
    expect(await running.at(-1)).toMatch(/has failed/);
  });

  on("refuses the use of its scope once it has ended, and leaves what still runs of it to the outer one", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    let ended!: TransactionScope;
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let outermost!: TransactionScope;
    await orm.transaction(async (tx) => {
      outermost = tx;
      let left!: Promise<unknown>;
      await orm.transaction(async (inner) => {
        ended = inner;
        left = gate.then(async () => {
          items.save(items.createInstance({ uuid: "c", name: "c", n: 1 }));
          await orm.transaction((again) => mine(again).patch("a", { n: inc(1) }));
        });
      });
      await expect(mine(ended).patch("a", { n: 5 })).rejects.toThrow(/after the transaction ended/);
      expect(() => mine(ended).save(mine(ended).createInstance({ uuid: "x" }))).toThrow(/after the transaction ended/);
      await expect(ended.transaction(async () => {})).rejects.toThrow(/after the transaction ended/);
      go();
      await left;
    });
    expect(await stored()).toBe("a2 b1 c1");
    await expect(outermost.transaction(async () => {})).rejects.toThrow(/after the transaction ended/);
    await orm.transaction((tx) => mine(tx).patch("a", { n: inc(1) })); // one of its own
    expect(await stored()).toBe("a3 b1 c1");
  });
});

describe("onDelete, inside", () => {
  on("goes by what the outer one has saved, and is taken back with the inner one", async (backend) => {
    const { orm, items, parts, storedParts, stored } = await boot(backend);
    const [a, b] = [(await items.get("a"))!, (await items.get("b"))!];
    parts.save(parts.createInstance({ uuid: "p", item: a, n: 1 })).save(parts.createInstance({ uuid: "q", item: a, n: 2 })).save(parts.createInstance({ uuid: "r", kept: a, n: 3 }));
    await parts.persist();
    await orm.transaction(async (tx) => {
      const p = (await its(tx).get("p"))!;
      p.item = (await mine(tx).get("b"))!;
      its(tx).save(p); // moved, and not to go with "a"
      expect(await nameOf(orm.transaction(async (inner) => {
        mine(inner).remove((await mine(inner).get("a"))!);
        await mine(inner).persist();
        await failing();
      }))).toBe("inner");
      expect((await its(tx).get("q"))?.n).toBe(2);
      await orm.transaction(async (inner) => {
        mine(inner).remove((await mine(inner).get("a"))!);
      });
      expect(await mine(tx).get("a")).toBeNull();
    });
    void b;
    expect([await stored(), await storedParts()]).toEqual(["b1", "p1 r3"]);
    expect((await define(backend).parts.get("r"))?.kept ?? null).toBeNull();
    const [p] = await parts.all().filter(eq("uuid", "p")).list();
    expect(p!.n).toBe(1);
    await parts.patch("r", { held: "b" as never });
    await orm.transaction(async (tx) => {
      await its(tx).patch("r", { n: 4 });
      expect(await nameOf(orm.transaction(async (inner) => mine(inner).remove((await mine(inner).get("b"))!)))).toBe("ReferenceRestrictError");
      expect(await nameOf(orm.transaction((inner) => mine(inner).removeWhere(eq("uuid", "b"))))).toBe("ReferenceRestrictError");
    });
    expect([await stored(), await storedParts()]).toEqual(["b1", "p1 r4"]);
  });
});

describe("what is served after an inner transaction was taken back", () => {
  for (const readThrough of [true, false]) {
    on(`is nothing of it, whoever has read or written it there (readThrough: ${readThrough})`, async (backend) => {
      const { orm, items, stored } = await boot(backend, readThrough);
      await items.get("a");
      await orm.transaction(async (tx) => {
        const own = mine(tx);
        await own.get("b");
        await own.all().sort("uuid").list();
        await nameOf(orm.transaction(async (inner) => {
          await mine(inner).patch("a", { n: 50 });
          await mine(inner).patch("b", { n: 50 });
          await mine(inner).create({ uuid: "c", name: "c", n: 50 });
          // Read there through the outer one's repository, and the manager's.
          await own.get("a");
          await own.getMany(["a", "b", "c"]);
          await own.all().sort("uuid").list();
          const b = (await own.get("b"))!;
          b.m = 9;
          await own.save(b).persist();
          await items.getMany(["a", "b", "c"]);
          items.save(items.createInstance({ uuid: "d", name: "d", n: 50 }));
          await failing();
        }));
        const seen = async (repository: Items) => (await repository.getMany(["a", "b", "c", "d"])).map(({ uuid, n, m }) => `${uuid}${n}${m}`).join(" ");
        expect([await seen(own), await seen(items)]).toEqual(["a10 b10", "a10 b10"]);
        expect((await own.all().sort("uuid").list()).map(({ uuid, n }) => `${uuid}${n}`)).toEqual(["a1", "b1"]);
        // Saved now, they write what is changed on them now.
        const a = (await own.get("a"))!;
        a.m = 3;
        own.save(a);
      });
      expect(await stored()).toBe("a1 b1");
      expect((await define(backend).items.get("a"))?.m).toBe(3);
    }, [...every, ...layered].filter(({ name }) => readThrough || !name.includes("one connection"))); // (a manager reads what is on that)
  }
});

describe("an instance held in the outer transaction", () => {
  on("takes what one inside patches, also in a field saved before, and keeps an edit that isn't saved", async (backend) => {
    const { orm } = await boot(backend);
    await orm.transaction(async (tx) => {
      const own = mine(tx);
      const [a, b] = [(await own.get("a"))!, (await own.get("b"))!];
      a.m = 7;
      await own.save(a).persist();
      b.m = 5;
      await orm.transaction(async (inner) => {
        await mine(inner).patch("a", { m: inc(1) });
        expect(await own.patch("a", { n: inc(1) })).toMatchObject({ n: 2, m: 8 });
        await mine(inner).patchWhere(eq("name", "a"), { m: inc(1) });
        expect(await own.patch("a", { n: inc(1) })).toMatchObject({ n: 3, m: 9 });
        expect(await mine(inner).get("a")).toMatchObject({ n: 3, m: 9 });
        await mine(inner).patch("b", { n: 20, m: 20 });
      });
      expect(await own.patch("a", { n: inc(1) })).toMatchObject({ n: 4, m: 9 });
      expect([a.n, a.m, await own.get("a") === a]).toEqual([4, 9, true]);
      expect([b.n, b.m, await own.get("b") === b]).toEqual([20, 5, true]);
      a.n = 10;
      own.save(a);
    });
    const { items } = define(backend);
    expect([await items.get("a"), await items.get("b")]).toMatchObject([{ n: 10, m: 9 }, { n: 20, m: 20 }]);
  });

  on("isn't served once the record is removed, by whichever of them", async (backend) => {
    const { orm, stored } = await boot(backend);
    await orm.transaction(async (tx) => {
      const own = mine(tx);
      await own.getMany(["a", "b"]);
      await own.create({ uuid: "c", name: "c", n: 1 });
      await orm.transaction(async (inner) => {
        await mine(inner).getMany(["a", "b", "c"]);
        await mine(inner).removeWhere(inList("uuid", ["a", "c"]));
        await own.removeWhere(eq("uuid", "b"));
        expect([...await mine(inner).getMany(["a", "b", "c"]), ...await own.getMany(["a", "b", "c"])]).toEqual([]);
        expect([await mine(inner).get("b"), await own.get("a"), await own.get("c")]).toEqual([null, null, null]);
      });
      expect([await own.get("a"), await own.get("b"), await own.get("c")]).toEqual([null, null, null]);
    });
    expect(await stored()).toBe("");
  });
});

describe("what the patches of an inner transaction went by", () => {
  const batching = [...every.filter(({ name }) => !/Postgres|MySQL/.test(name)), ...layered.filter(({ name }) => name !== "an observer over Postgres")];
  on("is held to at the outermost commit, unless it was taken back; and it is the outermost that is run again", async (backend) => {
    const { orm, stored } = await boot(backend);
    const others = define(backend).items;
    const runs = { outer: 0, inner: 0 };
    const attempt = (fails: boolean, retries?: number) =>
      nameOf(orm.transaction(async (tx) => {
        runs.outer++;
        await mine(tx).patch("b", { n: inc(1) });
        await nameOf(orm.transaction(async (inner) => {
          runs.inner++;
          await mine(inner).patch("a", { n: inc(1) });
          if (fails) await failing();
        }, { retries: 7 }));
        if (runs.outer === 1) await others.patch("a", { n: inc(100) });
      }, retries === undefined ? {} : { retries }));
    expect(await attempt(false)).toBe("TransactionConflictError");
    expect([runs, await stored()]).toEqual([{ outer: 1, inner: 1 }, "a101 b1"]);
    runs.outer = 0;
    expect(await attempt(true)).toBe("done");
    expect(await stored()).toBe("a201 b2");
    runs.outer = 0;
    expect(await attempt(false, 1)).toBe("done");
    expect([runs, await stored()]).toEqual([{ outer: 2, inner: 4 }, "a302 b3"]);
  }, batching);

  on("is the outer one's own, where that has written it", async (backend) => {
    const { orm, stored } = await boot(backend);
    const others = define(backend).items;
    await orm.transaction(async (tx) => {
      await mine(tx).patch("a", { n: 5 });
      await orm.transaction((inner) => mine(inner).patch("a", { n: inc(1) }, { where: eq("n", 5) }));
      await others.patch("a", { n: 100 });
    });
    expect(await stored()).toBe("a6 b1");
  }, batching);
});

describe("another manager's transaction over the same store", () => {
  on("is one of its own, and what is written through the first manager in it is the first one's", async (backend) => {
    const { orm, items, stored } = await boot(backend);
    const theirs = define(backend);
    await theirs.orm.ready();
    const running = orm.transaction(async () => {
      items.save(items.createInstance({ uuid: "c", name: "c", n: 1 }));
      await theirs.orm.transaction(async (tx) => {
        await mine(tx).create({ uuid: "t", name: "t", n: 1 });
        items.save(items.createInstance({ uuid: "d", name: "d", n: 1 }));
        await orm.transaction((inner) => mine(inner).create({ uuid: "e", name: "e", n: 1 }));
      });
      await failing("back");
    });
    expect(await nameOf(running)).toBe("back");
    expect(await stored()).toBe("a1 b1 t1");
  }, [...every, ...layered].filter(({ name }) => !name.includes("one connection"))); // (there theirs is a savepoint of the first)
});

describe("inside a client's command", () => {
  it.each(["reference", "SQLite", "Postgres", "Mongo"])("the outermost one decides what the command has stored [%s]", async (name) => {
    const store = await every.find((engine) => engine.name === name)!.open();
    if (!store) return;
    const { orm, stored } = await boot(store);
    const secured = new PolicyBackend(store, { write: (_model, record) => record.name !== "forbidden" });
    const commands = {
      run: command({
        handler: async ({ fails, forbids }: { fails?: "inner" | "outer"; forbids?: boolean }) => {
          const { orm, items } = define(secured);
          await orm.transaction(async (tx) => {
            await mine(tx).patch("a", { n: inc(1) });
            await nameOf(orm.transaction(async (inner) => {
              await mine(inner).patch("b", { n: inc(1) });
              items.save(items.createInstance({ uuid: "c", name: forbids ? "forbidden" : "c", n: 1 }));
              if (fails === "inner") await failing();
            }));
            if (fails === "outer") throw new TransactionConflictError("txn_items", "a");
          });
          return "ran";
        }
      })
    };
    const client = orm.commands<typeof commands>(new InProcessTransport(new BackendAdapter({ backend: secured, models: orm, commands })));
    expect(await client.run({ fails: "outer" }).catch((error: { code: string }) => error.code)).toBe("TRANSACTION_CONFLICT");
    expect(await stored()).toBe("a1 b1");
    expect(await client.run({ forbids: true }).catch((error: { code: string }) => error.code)).toBe("FORBIDDEN");
    expect(await stored()).toBe("a1 b1");
    expect(await client.run({ fails: "inner" })).toBe("ran");
    expect(await stored()).toBe("a2 b1");
    expect(await client.run({})).toBe("ran");
    expect(await stored()).toBe("a3 b2 c1");
  });
});

describe("without AsyncLocalStorage (a browser)", () => {
  const list = every.filter(({ name }) => ["reference", "IndexedDB", "Postgres", "MySQL"].includes(name));
  on("tx.transaction() is a part of the transaction whose scope it is called on", async (backend) => {
    await withoutAsyncContext(async () => {
      const { orm, stored } = await boot(backend);
      const run = (fails: "inner" | "outer" | "") =>
        nameOf(orm.transaction(async (tx) => {
          const own = mine(tx);
          own.save(own.createInstance({ uuid: "c", name: "c", n: 1 }));
          await nameOf(tx.transaction(async (inner) => {
            expect((await mine(inner).get("c"))?.n).toBe(1);
            await mine(inner).patch("a", { n: inc(1) });
            await own.patch("b", { n: inc(1) }); // through the outer one's: part of the one that runs
            await tx.transaction((innermost) => mine(innermost).patch("a", { n: inc(1) }));
            if (fails === "inner") await failing();
          }));
          await own.patch("a", { n: inc(10) });
          if (fails === "outer") await failing("back");
        }));
      expect([await run("outer"), await stored()]).toEqual(["back", "a1 b1"]);
      expect([await run("inner"), await stored()]).toEqual(["done", "a11 b1 c1"]);
      await define(backend).items.removeWhere(eq("uuid", "c"));
      expect([await run(""), await stored()]).toEqual(["done", "a23 b2 c1"]);
    });
  }, list);
});
