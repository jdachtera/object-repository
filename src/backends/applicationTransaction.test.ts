/**
 * A connection without a pool is shared with the application, which may have a transaction of its own open on
 * it. What the library writes is part of that one then: it neither commits it nor rolls it back, and undoes
 * no more than its own statements when it fails. Where none is open, a write is a transaction of its own.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { createConnection } from "mysql2/promise";
import { useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { withoutAsyncContext } from "../repository/txContext.js";
import { inc } from "../repository/patch.js";
import { integer, text } from "../properties/factories.js";
import { eq, gte } from "../expressions/index.js";
import { PostgresBackend, type PgClient } from "./sql/PostgresBackend.js";
import { MySqlBackend } from "./sql/MySqlBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import { UniqueConstraintError } from "./util/unique.js";
import type { Backend } from "../core/Backend.js";
import type { ResilienceOptions } from "./sql/resilience.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const MODEL = "apptx_docs";
const engines = useEngines("apptx_");
const closing: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close(); // one left in a transaction would hold its locks
});

/** One connection: a backend over it, and what the application itself runs on it. */
interface Shared {
  backend(resilience?: ResilienceOptions): Backend;
  sql(text: string): Promise<Record<string, unknown>[]>;
}

const pgClient = async () => {
  const client = new pg.Client({ connectionString: process.env.PG_URL });
  await client.connect();
  closing.push(() => client.end());
  return client;
};
const SHARED: Record<string, { engine: string; open(): Promise<Shared> }> = {
  "a pg Client": {
    engine: "Postgres",
    open: async () => {
      const client = await pgClient();
      return { backend: (resilience) => new PostgresBackend(client, resilience), sql: async (text) => (await client.query(text)).rows };
    }
  },
  "a Postgres client of a query method alone": {
    engine: "Postgres",
    open: async () => {
      const client = await pgClient();
      const bare: PgClient = { query: (text, params) => client.query(text, params) };
      return { backend: (resilience) => new PostgresBackend(bare, resilience), sql: async (text) => (await client.query(text)).rows };
    }
  },
  "a MySQL connection": {
    engine: "MySQL",
    open: async () => {
      const connection = await createConnection({ uri: process.env.MYSQL_URL });
      closing.push(() => connection.end());
      return { backend: (resilience) => new MySqlBackend(connection as never, resilience), sql: async (text) => (await connection.query(text))[0] as Record<string, unknown>[] };
    }
  }
};

async function seeded(backend: Backend, sql: Shared["sql"]) {
  const orm = new RepositoryManager({ backend });
  const docs = orm.define({ name: MODEL, properties: { slug: text(), n: integer() }, indexes: [{ name: "slug", fields: ["slug"], unique: true }] });
  await orm.ready();
  for (const n of [1, 2, 3]) docs.save(docs.createInstance({ uuid: `d${n}`, slug: `s${n}`, n }));
  await docs.persist();
  const stored = async () => (await sql(`SELECT uuid, n FROM ${MODEL} ORDER BY uuid`)).map((row) => `${row.uuid}=${row.n}`).join(" ");
  /** `patch` in an `orm.transaction`. */
  const patchIn = (uuid: string, change: { n?: number; slug?: string }) => orm.transaction((tx) => tx.repository<typeof docs>(MODEL).patch(uuid, change));
  return { orm, docs, stored, patchIn };
}

for (const [name, { engine, open }] of Object.entries(SHARED)) {
  const live = (title: string, run: (shared: Shared) => Promise<void>) =>
    it(title, async (ctx) => {
      await engines.exclusive(engine, async () => {
        if (!(await engines.list.find((candidate) => candidate.name === engine)!.open())) return ctx.skip();
        await run(await open());
      });
    }, 60_000);

  describe(`on ${name}`, () => {
    live("no write ends a transaction the application has open", async ({ backend, sql }) => {
      const { docs, stored, patchIn } = await seeded(backend(), sql);
      const writes: Record<string, [write: () => Promise<unknown>, after: string]> = {
        create: [() => docs.create({ uuid: "d4", slug: "s4", n: 4 }), "d1=1 d2=2 d3=100 d4=4"],
        persist: [async () => (docs.save(docs.createInstance({ uuid: "d5", slug: "s5", n: 5 })), docs.persist()), "d1=1 d2=2 d3=100 d5=5"],
        patch: [() => docs.patch("d1", { n: inc(10) }), "d1=11 d2=2 d3=100"],
        patchWhere: [() => docs.patchWhere(gte("n", 2), { n: 7 }), "d1=1 d2=7 d3=7"],
        upsert: [() => docs.upsert(eq("slug", "s2"), { set: { n: 20 } }), "d1=1 d2=20 d3=100"],
        remove: [async () => (docs.remove((await docs.get("d1"))!), docs.persist()), "d2=2 d3=100"],
        removeWhere: [() => docs.removeWhere(eq("n", 2)), "d1=1 d3=100"],
        "orm.transaction": [() => patchIn("d2", { n: 30 }), "d1=1 d2=30 d3=100"]
      };
      for (const [write, [run, after]] of Object.entries(writes)) {
        await sql("BEGIN");
        await sql(`UPDATE ${MODEL} SET n = 100 WHERE uuid = 'd3'`);
        await run();
        expect([write, await stored()]).toEqual([write, after]);
        await sql("ROLLBACK");
        expect([write, await stored()]).toEqual([write, "d1=1 d2=2 d3=3"]);
      }
      await sql("BEGIN");
      await sql(`UPDATE ${MODEL} SET n = 100 WHERE uuid = 'd3'`);
      await docs.create({ uuid: "d6", slug: "s6", n: 6 });
      await sql("COMMIT");
      await sql("ROLLBACK"); // of nothing: it is committed
      expect(await stored()).toBe("d1=1 d2=2 d3=100 d6=6");
    });

    live("a write that fails in one takes back its own statements alone", async ({ backend, sql }) => {
      const { orm, docs, stored } = await seeded(backend(), sql);
      await sql("BEGIN");
      await sql(`UPDATE ${MODEL} SET n = 100 WHERE uuid = 'd3'`);
      docs.save(docs.createInstance({ uuid: "a", slug: "a", n: 1 }));
      docs.save(docs.createInstance({ uuid: "b", slug: "s1", n: 1 }));
      await expect(docs.persist()).rejects.toThrow(UniqueConstraintError);
      expect(await stored()).toBe("d1=1 d2=2 d3=100");
      const failed = orm.transaction(async (tx) => {
        await tx.repository<typeof docs>(MODEL).patch("d1", { n: 50 });
        throw new Error("payment failed");
      });
      await expect(failed).rejects.toThrow("payment failed");
      await docs.create({ uuid: "c", slug: "c", n: 9 });
      await sql("COMMIT");
      await sql("ROLLBACK");
      expect(await stored()).toBe("c=9 d1=1 d2=2 d3=100");
    });

    live("transactions started at the same time are each their own, from two backends too", async ({ backend, sql }) => {
      const one = await seeded(backend(), sql);
      const other = await seeded(backend(), sql);
      const flows = [0, 1, 2, 3, 4, 5, 6, 7].map((n) =>
        (n % 2 ? one : other).orm
          .transaction(async (tx) => {
            const docs = tx.repository<typeof one.docs>(MODEL);
            await docs.create({ uuid: `a${n}`, slug: `a${n}`, n });
            await docs.create({ uuid: `b${n}`, slug: n > 3 ? "s1" : `b${n}`, n }); // the last four are refused
          })
          .then(() => "stored", (error: Error) => error.name)
      );
      const refused = "UniqueConstraintError";
      expect(await Promise.all(flows)).toEqual(["stored", "stored", "stored", "stored", refused, refused, refused, refused]);
      await sql("ROLLBACK"); // of nothing: none is left open
      expect(await one.stored()).toBe("a0=0 a1=1 a2=2 a3=3 b0=0 b1=1 b2=2 b3=3 d1=1 d2=2 d3=3");
    });

    live("one inside an orm.transaction is part of it, and another flow's waits for its end", async ({ backend, sql }) => {
      const { orm, docs, stored, patchIn } = await seeded(backend(), sql);
      let inside!: () => void;
      const running = new Promise<void>((resolve) => (inside = resolve));
      const failing = orm.transaction(async (tx) => {
        await tx.repository<typeof docs>(MODEL).patch("d1", { n: 50 });
        inside();
        await patchIn("d2", { n: 60 });
        await expect(patchIn("d3", { slug: "s1" })).rejects.toThrow(UniqueConstraintError);
        expect(await stored()).toBe("d1=50 d2=60 d3=3");
        throw new Error("rolled back");
      });
      const failure = failing.catch((error: Error) => error.message);
      await running;
      await docs.create({ uuid: "o", slug: "o", n: 1 });
      expect(await failure).toBe("rolled back");
      expect(await stored()).toBe("d1=1 d2=2 d3=3 o=1");
    });

    live("neither hangs where the runtime can't tell the two apart", async ({ backend, sql }) => {
      const lookup = vi.spyOn(process, "getBuiltinModule").mockReturnValue(undefined as never);
      const plain = backend();
      lookup.mockRestore();
      await withoutAsyncContext(async () => {
        const { orm, docs, stored, patchIn } = await seeded(plain, sql);
        await orm.transaction(async (tx) => {
          await tx.repository<typeof docs>(MODEL).patch("d1", { n: 50 });
          docs.save(docs.createInstance({ uuid: "o", slug: "o", n: 1 }));
          await docs.persist();
          await patchIn("d2", { n: 60 });
        });
        await Promise.all([1, 2, 3].map((n) => docs.create({ uuid: `x${n}`, slug: `x${n}`, n })));
        expect(await stored()).toBe("d1=50 d2=60 d3=3 o=1 x1=1 x2=2 x3=3");
      });
    });

    live("a write that is part of one isn't tried again without it", async ({ backend, sql }) => {
      const attempts: number[] = [];
      const { orm, stored } = await seeded(backend({ backoffMs: 1, onRetry: ({ attempt }) => attempts.push(attempt) }), sql);
      const broken = Object.assign(new Error("deadlock"), { code: "ER_LOCK_DEADLOCK" });
      const fail = () => orm.transaction(async () => Promise.reject(broken));
      await sql("BEGIN");
      await expect(fail()).rejects.toThrow("deadlock");
      await sql("ROLLBACK");
      expect(attempts).toEqual([]);
      await expect(fail()).rejects.toThrow("deadlock"); // on its own it is
      expect(attempts).toEqual([1, 2, 3]);
      expect(await stored()).toBe("d1=1 d2=2 d3=3");
    });
  });
}

describe("on Postgres", () => {
  const live = (title: string, run: (shared: Shared) => Promise<void>) =>
    it(title, async (ctx) => {
      await engines.exclusive("Postgres", async () => {
        if (!(await engines.list.find((candidate) => candidate.name === "Postgres")!.open())) return ctx.skip();
        await run(await SHARED["a pg Client"]!.open());
      });
    }, 60_000);

  live("a write in a transaction that has failed is refused, and leaves its end to the application", async ({ backend, sql }) => {
    const { docs, stored } = await seeded(backend(), sql);
    await sql("BEGIN");
    await sql("SELECT 1 / 0").catch(() => {});
    await expect(docs.patch("d1", { n: 5 })).rejects.toThrow(/current transaction is aborted/);
    await expect(sql("SELECT 1")).rejects.toThrow(/current transaction is aborted/);
    await sql("ROLLBACK");
    await docs.patch("d1", { n: 5 });
    expect(await stored()).toBe("d1=5 d2=2 d3=3");
  });

  live("a table made in one that is rolled back is made again", async ({ backend, sql }) => {
    const orm = new RepositoryManager({ backend: backend() });
    await sql("BEGIN");
    const docs = orm.define({ name: MODEL, properties: { n: integer() } });
    await docs.create({ uuid: "a", n: 1 });
    expect(await docs.all().count()).toBe(1);
    await sql("ROLLBACK");
    await docs.create({ uuid: "b", n: 2 });
    expect((await sql(`SELECT uuid FROM ${MODEL}`)).map((row) => row.uuid)).toEqual(["b"]);
  });
});

describe("on SQLite", () => {
  it("a write is refused while the application has one open, and leaves it alone", async () => {
    const db = new DatabaseSync(":memory:");
    const { docs, stored } = await seeded(new SQLiteBackend(db), async (sql) => db.prepare(sql).all() as Record<string, unknown>[]);
    db.exec(`BEGIN; UPDATE ${MODEL} SET n = 100 WHERE uuid = 'd3'`);
    await expect(docs.create({ uuid: "d4", slug: "s4", n: 4 })).rejects.toThrow(/within a transaction/);
    expect(await stored()).toBe("d1=1 d2=2 d3=100");
    db.exec("ROLLBACK");
    expect(await stored()).toBe("d1=1 d2=2 d3=3");
  });

  it("an index that can't replace the plain one leaves that in place there too", async () => {
    const db = new DatabaseSync(":memory:");
    const define = (index: { unique?: boolean }) => {
      const reported: string[] = [];
      const orm = new RepositoryManager({
        backend: new SQLiteBackend(db),
        onProvisionError: (_model, error) => reported.push(String(error))
      });
      return {
        reported,
        docs: orm.define({ name: MODEL, properties: { slug: text() }, indexes: [{ name: "slug", fields: ["slug"], ...index }] })
      };
    };
    const { docs } = define({});
    for (const uuid of ["d1", "d2"]) await docs.create({ uuid, slug: "same" });
    db.exec("BEGIN");
    const now = define({ unique: true });
    expect(await now.docs.all().count()).toBe(2);
    db.exec("COMMIT");
    expect(now.reported).toEqual([expect.stringMatching(/records share a value/)]);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all()).toEqual([
      { sql: `CREATE INDEX "${MODEL}_slug" ON "${MODEL}" ("slug")` }
    ]);
  });

  // A driver that says whether a transaction is open, and one that doesn't.
  for (const [name, driver] of Object.entries({
    "node:sqlite": (db: InstanceType<typeof DatabaseSync>) => db,
    "a driver of exec and prepare alone": (db: InstanceType<typeof DatabaseSync>) => ({
      exec: (sql: string) => db.exec(sql),
      prepare: (sql: string) => db.prepare(sql)
    })
  })) {
    it(`what a read makes in one that is rolled back is made again [${name}]`, async () => {
      for (const ending of ["ROLLBACK", "COMMIT"]) {
        const db = new DatabaseSync(":memory:");
        const define = () =>
          new RepositoryManager({ backend: new SQLiteBackend(driver(db)) }).define({
            name: MODEL,
            properties: { slug: text(), n: integer() },
            indexes: [{ name: "slug", fields: ["slug"], unique: true }, { name: "find", fields: ["slug"], text: true }]
          });
        db.exec("BEGIN");
        const docs = define();
        expect(await docs.all().count()).toBe(0); // makes the table, its index and its search index
        expect(db.isTransaction).toBe(true); // which the application's is still open for
        db.exec(ending);
        expect(await docs.all().count()).toBe(0);
        await docs.create({ uuid: "d1", slug: "hello there", n: 1 });
        await expect(docs.create({ uuid: "d2", slug: "hello there", n: 1 })).rejects.toThrow(UniqueConstraintError);
        const search = async (repository: typeof docs) =>
          (await repository.all().search("hello", { fields: ["slug"], index: "find" })).map(({ record }) => record.uuid);
        expect([await search(docs), await search(define())]).toEqual([["d1"], ["d1"]]);
        // Made for good now: the next read asks nothing of the catalog.
        const asked: string[] = [];
        const { prepare } = DatabaseSync.prototype;
        const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
          this: InstanceType<typeof DatabaseSync>,
          sql: string
        ) {
          asked.push(sql);
          return prepare.call(this, sql);
        });
        await docs.all().count();
        spy.mockRestore();
        expect(asked).toHaveLength(1);
      }
    });
  }
});
