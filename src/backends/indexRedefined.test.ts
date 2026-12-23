/**
 * An index that is there under its name but isn't the one declared: an earlier build of the application declared
 * it otherwise, or an earlier release of the library built it so. `CREATE INDEX IF NOT EXISTS` and MySQL's
 * "duplicate key name" pass over it, so a unique index declared over a plain one was never built, without a word.
 *
 * - A plain index gives way to a unique one, at a start and in a migration, unless records share a value: then it
 *   stays, and `onProvisionError` hears of it.
 * - Any other difference is reported with the migration to write (a migration's `addIndex` fails), and nothing changes.
 * - An index that is as declared isn't touched, however the database prints it.
 */
import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createPool } from "mysql2/promise";
import { MongoClient } from "mongodb";
import { mongoFixtureDb, onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { boolean, date, decimal, embedded, float, integer, relationToOne, text } from "../properties/factories.js";
import { and, between, eq, gt, gte, inList, isNull, isNotNull, lt, neq, not, or, startsWith } from "../expressions/index.js";
import { isProvisionWarning, type Backend, type IndexSpec } from "../core/Backend.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { PropertyMap } from "../properties/infer.js";
import type { MigrationBuilder } from "../migrations/types.js";
import type { SqlBackend } from "./sql/SqlBackend.js";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { MySqlBackend } from "./sql/MySqlBackend.js";
import { MongoBackend } from "./mongo/MongoBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import { D1Backend } from "./sqlite/D1Backend.js";
import { FakeD1 } from "../testing/fakeD1.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("ixr_");
withD1(engines);
withReplicaSet(engines);
const MODEL = "ixr_items";
const PG_MEM = { "Postgres (pg-mem)": "it has no catalog of its indexes to ask" };

/** A build of the application: what it declares, its start, and what that reported. */
async function start(backend: Backend, properties: PropertyMap, indexes: IndexDecl[] = [], migrate?: (m: MigrationBuilder) => void) {
  const reported: Error[] = [];
  const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => reported.push(error as Error) });
  const items = orm.define({ name: MODEL, properties: properties as typeof fields, indexes });
  const ready = await orm.ready().then(
    () => "ready",
    (error: Error) => error.message
  );
  const migrated =
    migrate &&
    (await orm.migrate([{ name: "0001", up: migrate }]).then(
      (report) => report.applied,
      (error: Error & { code?: string }) => error.code ?? error.message
    ));
  return { orm, items, ready, reported, migrated };
}
type Items = Awaited<ReturnType<typeof start>>["items"];

const fields = { email: text(), org: text(), status: text(), n: integer() };
const outcome = (write: Promise<unknown>) =>
  write.then(
    () => "stored",
    (error: { code?: string; message: string }) => error.code ?? error.message
  );
const seed = async (items: Items) => {
  await items.create({ uuid: "s1", email: "first@x", org: "a", status: "live", n: 1 });
  await items.create({ uuid: "s2", email: "second@x", org: "a", status: "gone", n: 2 });
};

describe("a plain index declared unique in a later build", () => {
  const cases: Record<string, { before: [PropertyMap, IndexDecl[]?]; after: [PropertyMap, IndexDecl[]?] }> = {
    "index: true turned unique: true": {
      before: [{ ...fields, email: text({ index: true }) }],
      after: [{ ...fields, email: text({ unique: true }) }]
    },
    "over other fields": {
      before: [fields, [{ name: "key", fields: ["org"] }]],
      after: [fields, [{ name: "key", fields: ["email"], unique: true }]]
    },
    "compound and partial": {
      before: [fields, [{ name: "key", fields: ["email", "n"] }]],
      after: [fields, [{ name: "key", fields: ["org", "email"], unique: true, where: eq("status", "live") }]]
    },
    "case-insensitive": {
      before: [fields, [{ name: "key", fields: ["email"] }]],
      after: [fields, [{ name: "key", fields: [{ path: "email", caseInsensitive: true }], unique: true }]]
    }
  };
  for (const [name, { before, after }] of Object.entries(cases)) {
    onEveryEngine(
      engines,
      `is enforced: ${name}`,
      async (backend) => {
        const old = await start(backend, ...before);
        await seed(old.items);
        const now = await start(backend, ...after);
        const written = [];
        for (const [uuid, email, status] of [
          ["a", "ann@x", "live"],
          ["b", "ann@x", "live"],
          ["c", "ANN@x", "live"],
          ["d", "ann@x", "gone"],
          ["e", "bob@x", "live"]
        ] as const) {
          written.push(await outcome(now.items.create({ uuid, email, org: "o", status, n: 3 })));
        }
        const again = await start(backend, ...after); // and stays as it is
        return {
          ready: now.ready,
          reported: [...now.reported, ...again.reported].map(String),
          written,
          last: await outcome(again.items.create({ uuid: "f", email: "bob@x", org: "o", status: "live", n: 4 }))
        };
      },
      120_000,
      PG_MEM
    );
  }

  onEveryEngine(
    engines,
    "is enforced by a migration that adds it",
    async (backend) => {
      const old = await start(backend, { ...fields, email: text({ index: true }) });
      await seed(old.items);
      // The model as the migrating build has it says nothing of the index: only the migration does.
      const add = (m: MigrationBuilder) => m.addIndex(MODEL, { name: "email", fields: ["email"], unique: true });
      const { items, migrated } = await start(backend, fields, [], add);
      return {
        migrated,
        written: [await outcome(items.create({ uuid: "a", email: "ann@x" })), await outcome(items.create({ uuid: "b", email: "ann@x" }))]
      };
    },
    120_000,
    PG_MEM
  );
});

// ─── the engines with a catalog, by themselves ───────────────────────────────────────────────────

const pools: Array<{ end(): Promise<unknown> }> = [];
afterAll(() => Promise.all(pools.map((pool) => pool.end())));

interface Store {
  /** A backend of its own over the store, as another process has. */
  open(): SqlBackend;
  /** The statements sent to it since the last `sent.length = 0`. */
  sent: string[];
  /** Whether the connection is lost at a statement: before it runs, or before its answer arrives. */
  cut(at: Cut): void;
  /** The definition of the model's index `name`, or `undefined` without one. */
  index(name?: string): Promise<string | undefined>;
  sql(text: string): Promise<unknown>;
}

type Cut = ((sql: string) => "before" | "after" | undefined) | undefined;

/** Notes the statements that go through `run`, and loses the connection where a `cut` says so. */
function wire() {
  const sent: string[] = [];
  let at: Cut;
  const lost = () => new Error("connection lost");
  const through = <T,>(sql: string, run: () => T): T => {
    sent.push(sql);
    const when = at?.(sql);
    if (when === "before") throw lost();
    const result = run();
    if (when !== "after") return result;
    if (result instanceof Promise) return result.then(() => Promise.reject(lost())) as T;
    throw lost();
  };
  return { sent, through, cut: (next: Cut) => void (at = next) };
}

/** Each SQL engine's store, emptied, every statement of which is noted. */
const STORES: Record<string, (skip: () => void) => Promise<Store>> = {
  SQLite: async () => {
    const db = new DatabaseSync(":memory:");
    const { through, ...control } = wire();
    const prepare = (sql: string) => ({
      all: (...params: never[]) => through(sql, () => db.prepare(sql).all(...params)),
      run: (...params: never[]) => through(sql, () => db.prepare(sql).run(...params))
    });
    const noted = {
      exec: (sql: string) => through(sql, () => db.exec(sql)),
      prepare,
      get isTransaction() {
        return db.isTransaction;
      }
    };
    const index = async (name = "key") =>
      db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(`${MODEL}_${name}`)?.sql as string | undefined;
    return { open: () => new SQLiteBackend(noted as never), ...control, index, sql: async (text) => db.exec(text) };
  },
  D1: async () => {
    const db = new DatabaseSync(":memory:");
    const d1 = new FakeD1(db);
    const { through, ...control } = wire();
    // (A statement of a batch is lost, or its answer, with the batch: before anything of it runs, here.)
    const prepare = (sql: string) => through(sql, () => FakeD1.prototype.prepare.call(d1, sql));
    const index = async (name = "key") =>
      db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(`${MODEL}_${name}`)?.sql as string | undefined;
    return { open: () => new D1Backend(Object.assign(new FakeD1(db), { prepare })), ...control, index, sql: async (text) => db.exec(text) };
  },
  Postgres: async (skip) => {
    if (!(await engines.list.find(({ name }) => name === "Postgres")!.open())) skip();
    const pool = new pg.Pool({ connectionString: process.env.PG_URL, max: 12 });
    pools.push(pool);
    const { through, ...control } = wire();
    const noted = (client: { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }) => ({
      query: async (sql: string, params: unknown[]) => through(sql, () => client.query(sql, params))
    });
    const connect = async () => {
      const client = await pool.connect();
      return { ...noted(client), release: () => client.release() };
    };
    const index = async (name = "key") =>
      (await pool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1", [`${MODEL}_${name}`]))
        .rows[0]?.indexdef;
    return { open: () => new PostgresBackend({ ...noted(pool), connect }), ...control, index, sql: (text) => pool.query(text) };
  },
  MySQL: async (skip) => {
    if (!(await engines.list.find(({ name }) => name === "MySQL")!.open())) skip();
    const pool = createPool({ uri: process.env.MYSQL_URL!, connectionLimit: 12 });
    pools.push(pool);
    const { through, ...control } = wire();
    const noted = (client: object) => ({
      query: async (sql: string, params: unknown[]) =>
        through(sql, () => (client as { query(sql: string, params: unknown[]): Promise<never> }).query(sql, params))
    });
    const getConnection = async () => {
      const connection = await pool.getConnection();
      const bound = Object.fromEntries(
        (["beginTransaction", "commit", "rollback", "release"] as const).map((name) => [name, connection[name].bind(connection)])
      );
      return { ...noted(connection), ...bound };
    };
    const index = async (name = "key") => {
      const [rows] = (await pool.query(
        "SELECT non_unique AS n, column_name AS c, expression AS e FROM information_schema.statistics WHERE table_schema = DATABASE() AND index_name = ? ORDER BY seq_in_index",
        [`${MODEL}_${name}`]
      )) as unknown as [Array<{ n: number; c: string | null; e: string | null }>];
      return rows.length ? `${rows[0]!.n ? "" : "UNIQUE "}INDEX (${rows.map(({ c, e }) => c ?? e).join(", ")})` : undefined;
    };
    return { open: () => new MySqlBackend({ ...noted(pool), getConnection } as never), ...control, index, sql: (text) => pool.query(text) };
  }
};
const DDL = /^\s*(CREATE|ALTER|DROP|LOCK)\b/i;

/** One test per SQL engine, over a store of its own. */
const onSql = (title: string, run: (store: Store, name: string) => Promise<void>, only = Object.keys(STORES)) => {
  for (const name of only) {
    it(`${title} [${name}]`, async (context) => {
      await engines.exclusive(name, async () => run(await STORES[name]!(() => context.skip()), name));
    }, 240_000);
  }
};

const KEY: IndexDecl = { name: "key", fields: ["email"], unique: true };
const PLAIN: IndexDecl = { name: "key", fields: ["email"] };

describe("records that share a value of the declared unique index", () => {
  onSql("leave the plain one in place, are reported, and the model works on until they are gone", async (store) => {
    const old = await start(store.open(), fields, [PLAIN]);
    await seed(old.items);
    await old.items.create({ uuid: "twin", email: "first@x" });
    const before = await store.index();
    const now = await start(store.open(), fields, [KEY]);
    expect(now.ready).toBe("ready");
    expect(now.reported.map(isProvisionWarning)).toEqual([true]);
    expect(now.reported[0]!.message).toMatch(
      /^The index "key" on "ixr_items" isn't the one declared: in the database it isn't unique: .*email.*records share a value.*Remove them/s
    );
    expect(await store.index()).toBe(before);
    expect(await outcome(now.items.create({ uuid: "third", email: "first@x" }))).toBe("stored");
    // A migration that adds it fails, as over a table without the index, and leaves the plain one too.
    const add = await start(store.open(), fields, [], (m) => m.addIndex(MODEL, KEY as IndexSpec));
    expect([add.migrated, await store.index()]).toEqual(["UNIQUE_CONSTRAINT", before]);
    for (const uuid of ["twin", "third"]) await store.sql(`DELETE FROM ${MODEL} WHERE uuid = '${uuid}'`);
    const later = await start(store.open(), fields, [KEY]);
    expect(later.reported).toEqual([]);
    expect(await store.index()).toMatch(/UNIQUE/);
    expect(await outcome(later.items.create({ uuid: "fourth", email: "first@x" }))).toBe("UNIQUE_CONSTRAINT");
  });

  onSql("don't have an index of a new name tried for again by each operation, which holds up the table's writers each time", async (store) => {
    const old = await start(store.open(), fields);
    await seed(old.items);
    await old.items.create({ uuid: "twin", email: "first@x" });
    const { ready, items } = await start(store.open(), fields, [KEY]);
    expect(ready).toMatch(/could not be created/);
    store.sent.length = 0;
    const told = new Set<string>();
    for (let i = 0; i < 300; i++) await items.all().count().catch((error: Error) => told.add(error.message));
    expect([...told]).toEqual([expect.stringMatching(/index "key" could not be created on "ixr_items"/)]);
    expect(store.sent.filter((sql) => /^(CREATE UNIQUE|ALTER TABLE .* ADD UNIQUE)/.test(sql)).length).toBeLessThan(30);
    await store.sql(`DELETE FROM ${MODEL} WHERE uuid = 'twin'`);
    let count: number | undefined;
    for (const until = Date.now() + 60_000; count === undefined && Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 20))) count = await items.all().count().catch(() => undefined);
    expect(count).toBe(2);
    expect(await store.index()).toMatch(/UNIQUE/);
  });
});

describe("an index that differs otherwise", () => {
  const CI: IndexDecl = { name: "key", fields: [{ path: "email", caseInsensitive: true }], unique: true };
  const LIVE: IndexDecl = { ...KEY, where: eq("status", "live") };
  const differences: Array<[string, IndexDecl, IndexDecl, RegExp]> = [
    ["unique, declared plain", KEY, PLAIN, /it is unique: .*still refuses duplicates/s],
    ["unique over other fields", { ...KEY, fields: ["org", "email"] }, KEY, /it has another key.*guards that instead/s],
    [
      "unique over the same fields in another order",
      { ...KEY, fields: ["org", "email"] },
      { ...KEY, fields: ["email", "org"] },
      /it has another key/
    ],
    ["unique in any case, declared as written", CI, KEY, /it has another key/],
    ["unique as written, declared in any case", KEY, CI, /it has another key/],
    ["unique for some records, declared for all", LIVE, KEY, /for other records/],
    ["unique for all records, declared for some", KEY, LIVE, /for other records/],
    ["unique for some records, declared for others", LIVE, { ...KEY, where: eq("status", "gone") }, /for other records/],
    ["unique for some records, declared for all but those", LIVE, { ...KEY, where: neq("status", "live") }, /for other records/],
    ["unique up to a bound, declared for one more", { ...KEY, where: gt("n", 5) }, { ...KEY, where: gte("n", 5) }, /for other records/],
    ["plain over other fields", { ...PLAIN, fields: ["org", "n"] }, PLAIN, /it has another key.*read without it/s]
  ];
  onSql("is reported with the migration to write, which corrects it", async (store) => {
    for (const [name, before, declared, said] of differences) {
      const old = await start(store.open(), fields, [before]);
      await seed(old.items);
      const there = await store.index();
      const now = await start(store.open(), fields, [declared]);
      expect([name, now.ready, now.reported.map(isProvisionWarning)]).toEqual([name, "ready", [true]]);
      const [{ message }] = now.reported as [Error];
      expect([name, message]).toEqual([name, expect.stringMatching(said)]);
      expect([name, await store.index()]).toEqual([name, there]);
      // An addIndex alone would find it in the way (but for a plain one over a unique one, which serves as it).
      const spec = JSON.parse(/addIndex\("ixr_items", (.*)\);$/s.exec(message)![1]!) as IndexSpec;
      const alone = await start(store.open(), fields, [declared], (m) => m.addIndex(MODEL, spec));
      expect([name, alone.migrated]).toEqual([name, spec.unique || !before.unique ? "INDEX_CONFLICT" : ["0001"]]);
      await store.sql("DELETE FROM _object_repository_migration_log");
      const corrected = await start(store.open(), fields, [declared], (m) => {
        m.dropIndex(MODEL, "key");
        m.addIndex(MODEL, spec);
      });
      expect([name, corrected.migrated]).toEqual([name, ["0001"]]);
      expect([name, (await start(store.open(), fields, [declared])).reported]).toEqual([name, []]);
      await store.sql(`DROP TABLE ${MODEL}`);
      await store.sql("DELETE FROM _object_repository_migration_log");
    }
  });
});

describe("an index renamed in a later build", () => {
  const key = (index: Omit<IndexDecl, "name">) => (name: string): IndexDecl => ({ name, ...index });
  const cases: Record<string, (name: string) => IndexDecl> = {
    unique: key({ fields: ["email"], unique: true }),
    "unique, compound and partial": key({ fields: ["org", "email"], unique: true, where: eq("status", "live") }),
    "unique and case-insensitive": key({ fields: [{ path: "email", caseInsensitive: true }], unique: true }),
    plain: key({ fields: ["email"] })
  };
  for (const [name, index] of Object.entries(cases)) {
    onEveryEngine(engines, `goes on holding, before a migration drops the old one and after: ${name}`, async (backend) => {
      await seed((await start(backend, fields, [index("old")])).items);
      const twice = async (items: Items, uuid: string) => [
        await outcome(items.create({ uuid, email: `${uuid}@x`, org: "a", status: "live" })),
        await outcome(items.create({ uuid: `${uuid}2`, email: `${uuid}@x`, org: "a", status: "live" }))
      ];
      const renamed = await start(backend, fields, [index("new")]);
      const out: Record<string, unknown> = { ready: renamed.ready, renamed: await twice(renamed.items, "a") };
      // The build before it, started again beside it.
      const old = await start(backend, fields, [index("old")]);
      out.old = [old.ready, await twice(old.items, "b")];
      const moved = await start(backend, fields, [index("new")], (m) => m.dropIndex(MODEL, "old"));
      out.moved = [moved.migrated, await twice(moved.items, "c")];
      const last = await start(backend, fields, [index("new")]);
      out.last = [last.ready, last.reported.map(String), await twice(last.items, "d")];
      return out;
    });
  }

  onEveryEngine(engines, "leads a new database, which define() has brought to the end already, there too", async (backend) => {
    const { orm, items } = await start(backend, fields, [cases.unique!("new")]);
    const { applied } = await orm.migrate([
      { name: "0001", up: (m) => m.addIndex(MODEL, { name: "old", fields: ["email"], unique: true }) },
      { name: "0002", up: (m) => (m.dropIndex(MODEL, "old"), m.addIndex(MODEL, { name: "new", fields: ["email"], unique: true })) }
    ]);
    return { applied, twice: [await outcome(items.create({ uuid: "a", email: "x" })), await outcome(items.create({ uuid: "b", email: "x" }))] };
  });

  it("is said on Mongo, which has it once, to be there under the old name", async (context) => {
    await engines.exclusive("Mongo", async () => {
      const backend = await engines.list.find(({ name }) => name === "Mongo")!.open();
      if (!backend) return context.skip();
      const indexes = () => (backend as unknown as { db: { collection(name: string): { listIndexes(): { toArray(): Promise<Array<{ name: string }>> } } } }).db.collection(MODEL).listIndexes().toArray();
      const names = async () => (await indexes()).map(({ name }) => name).filter((name) => !name.startsWith("_id") && name !== "uuid_1");
      const [old, now] = [cases.unique!("old"), cases.unique!("new")];
      await seed((await start(backend, fields, [old])).items);
      const { reported, items } = await start(backend, fields, [now]);
      expect(reported.map((error) => [isProvisionWarning(error), error.message])).toEqual([[true, expect.stringMatching(/"new" on "ixr_items" is in the database as "old".*dropIndex\("ixr_items", "old"\)/s)]]);
      await expect(items.create({ email: "first@x" })).rejects.toMatchObject({ code: "UNIQUE_CONSTRAINT", fields: ["email"] });
      expect(await names()).toEqual(["old"]);
      // Two of one kind, both declared: nothing to say.
      const both = await start(backend, fields, [old, now]);
      expect([both.ready, both.reported]).toEqual(["ready", []]);
      const { migrated } = await start(backend, fields, [now], (m) => m.dropIndex(MODEL, "old"));
      expect([migrated, await names()]).toEqual([["0001"], ["new"]]);
      // A migration is to drop the one before it adds the other: there is no second one to build.
      const add = { name: "0002", up: (m: MigrationBuilder) => m.addIndex(MODEL, { name: "old", fields: ["email"], unique: true }) };
      await expect((await start(backend, fields)).orm.migrate([add])).rejects.toMatchObject({ code: "INDEX_CONFLICT", message: expect.stringMatching(/dropIndex\("ixr_items", "new"\)/) });
    });
  });
});

describe("an index that is as declared", () => {
  const properties = {
    ...fields,
    end: text(),
    text: text(),
    price: decimal({ precision: 12, scale: 2 }),
    ratio: float(),
    ok: boolean(),
    at: date(),
    meta: embedded<{ sku?: string }>(),
    owner: relationToOne<{ uuid: string }>({ model: "ixr_owners" })
  };
  const wheres = {
    eq: eq("status", "live"),
    neq: neq("status", "live"),
    negative: gt("n", -5),
    fraction: lt("ratio", 1.5),
    large: gte("ratio", 1e21),
    yes: eq("ok", true),
    no: neq("ok", false),
    one: inList("status", ["a"]),
    some: inList("status", ["a", "it's", "c"]),
    numbers: inList("n", [1, 2, 3]),
    between: between("n", 1, 5),
    unset: isNull("status"),
    set: isNotNull("n"),
    not: not(eq("status", "live")),
    none: not(inList("status", ["a", "b"])),
    nested: and(eq("status", "live"), or(gt("n", 1), isNull("ratio")), between("n", 0, 9)),
    prefix: startsWith("status", "dr"),
    umlaut: eq("status", "für"),
    backslash: eq("status", "a\\b"),
    mark: eq("status", "wh?t"),
    reserved: eq("end", "x"),
    type: eq("text", "x"),
    json: eq("meta.sku", "s1"),
    relation: eq("owner", "o1"),
    time: gt("at", new Date(1.7e12)),
    empty: eq("status", ""),
    id: neq("uuid", "x")
  };
  const DECLARED: IndexDecl[] = [
    ...Object.entries(wheres).map(([name, where]) => ({ name, fields: ["email"], unique: true, where }) as IndexDecl),
    { name: "folded", fields: ["n", { path: "email", caseInsensitive: true }], unique: true },
    { name: "folded_part", fields: [{ path: "email", caseInsensitive: true }, "org"], unique: true, where: eq("status", "live") },
    { name: "nested_key", fields: ["meta.sku", "email"], unique: true },
    { name: "nested_part", fields: ["email", "meta.sku"], unique: true, where: eq("status", "live") },
    { name: "relation_key", fields: ["owner"], unique: true },
    { name: "columns", fields: ["end", "price", "n", "text"], unique: true },
    { name: "plain", fields: ["org", "n"] },
    { name: "search", fields: ["email", "org"], text: true },
    { name: "stemmed", fields: ["status"], text: true, language: "english" }
  ];
  onSql("isn't touched by the next start, nor by a migration that adds it, however the database prints it", async (store) => {
    await start(store.open(), properties, DECLARED);
    for (const migrates of [false, true]) {
      const backend = store.open();
      store.sent.length = 0;
      const add = (m: MigrationBuilder) => backend.registeredIndexes(MODEL)!.forEach((index) => m.addIndex(MODEL, index));
      const { reported, migrated } = await start(backend, properties, DECLARED, migrates ? add : undefined);
      expect(reported.map(String)).toEqual([]);
      expect(migrated).toEqual(migrates ? ["0001"] : undefined);
      expect(store.sent.filter((sql) => DDL.test(sql) && sql.includes(MODEL))).toEqual([]);
    }
  });

  onSql("holds up no other writer while a migration goes over the records", async (store) => {
    const declared: IndexDecl[] = [KEY, { name: "by_org", fields: ["org"] }];
    const { items } = await start(store.open(), fields, declared);
    for (let i = 0; i < 40; i++) await items.create({ uuid: `r${i}`, email: `${i}@x`, n: i });
    const orm = new RepositoryManager({ backend: store.open() });
    orm.define({ name: MODEL, properties: fields, indexes: declared });
    const passed = new Set<unknown>();
    let writer: Promise<number> | undefined;
    const up = (m: MigrationBuilder) => m.transform(MODEL, "add", ["n"]);
    const add = (row: Readonly<JsonObject>) => {
      writer ??= items.create({ uuid: "other", email: "other@x" }).then(() => passed.size); // another process, meanwhile
      passed.add(row.uuid);
      return { ...row, n: Number(row.n ?? 0) + 1 };
    };
    await orm.migrate([{ name: "0001", up, transforms: { add } }], { batchSize: 1 });
    expect(await writer).toBeLessThan(40);
  }, ["Postgres"]);

  onSql("is found again after the migrations that rebuild it", async (store) => {
    const before = [
      { name: "a", fields: ["n", "org"], unique: true },
      { name: "b", fields: ["org", "n"], unique: true, where: eq("org", "x") }
    ] as IndexDecl[];
    const old = await start(store.open(), fields, before);
    await seed(old.items);
    const after = { email: text(), group: text(), status: text(), n: text() };
    const renamed = [
      { name: "a", fields: ["n", "group"], unique: true },
      { name: "b", fields: ["group", "n"], unique: true, where: eq("group", "x") }
    ] as IndexDecl[];
    const backend = store.open();
    const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
    orm.define({ name: MODEL, properties: fields, indexes: before });
    await orm.ready();
    await orm.migrate([
      { name: "0001", up: (m) => (m.retypeField(MODEL, "n", "integer", "text"), m.renameField(MODEL, "org", "group", "text")) }
    ]);
    store.sent.length = 0;
    expect((await start(store.open(), after, renamed)).reported.map(String)).toEqual([]);
    expect(store.sent.filter((sql) => DDL.test(sql) && sql.includes("INDEX"))).toEqual([]);
  });
});

describe("processes that start together", () => {
  onSql("replace the plain index once, between them", async (store, name) => {
    const old = await start(store.open(), fields, [PLAIN]);
    await seed(old.items);
    store.sent.length = 0;
    const starts = await Promise.all(Array.from({ length: 6 }, () => start(store.open(), fields, [KEY])));
    expect(starts.map(({ ready, reported }) => [ready, reported.map(String)])).toEqual(starts.map(() => ["ready", []]));
    expect(await store.index()).toMatch(/UNIQUE/);
    // (D1 holds nothing it reads before a batch.)
    if (name !== "D1") expect(store.sent.filter((sql) => /^(CREATE UNIQUE|ALTER TABLE .* ADD UNIQUE)/.test(sql))).toHaveLength(1);
    expect(await outcome(starts[0]!.items.create({ uuid: "x", email: "first@x" }))).toBe("UNIQUE_CONSTRAINT");
  });
});

describe("a start that is cut short", () => {
  onSql("while it replaces a plain index leaves that or the unique one, and the next one goes on from there", async (store) => {
    const steps = /^(LOCK|CREATE UNIQUE|DROP INDEX|ALTER|COMMIT)/;
    const setUp = async () => {
      await store.sql(`DROP TABLE IF EXISTS ${MODEL}`);
      await seed((await start(store.open(), fields, [PLAIN])).items);
      store.sent.length = 0;
    };
    await setUp();
    await start(store.open(), fields, [KEY]);
    const count = store.sent.filter((sql) => steps.test(sql)).length;
    expect(count).toBeGreaterThan(0);
    for (let step = 1; step <= count; step++) {
      for (const when of ["before", "after"] as const) {
        await setUp();
        let seen = 0;
        store.cut((sql) => (steps.test(sql) && ++seen === step ? when : undefined));
        const cut = await start(store.open(), fields, [KEY]);
        store.cut(undefined);
        const at = `${when} ${step}`;
        expect([at, cut.ready]).toEqual([at, expect.stringContaining("connection lost")]);
        expect([at, await store.index()]).toEqual([at, expect.stringMatching(/email/)]);
        const next = await start(store.open(), fields, [KEY]);
        expect([at, next.ready, next.reported.map(String), await store.index()]).toEqual([
          at,
          "ready",
          [],
          expect.stringMatching(/UNIQUE/)
        ]);
        expect([at, await store.index("key__new")]).toEqual([at, undefined]);
      }
    }
  });

  it("while it replaces one on Mongo, which has no transaction for that, keeps the constraint on the way", async (context) => {
    await engines.exclusive("Mongo", async () => {
      if (!(await engines.list.find(({ name }) => name === "Mongo")!.open())) return context.skip();
      const client = new MongoClient(process.env.MONGO_URL!);
      pools.push({ end: () => client.close() });
      const db = client.db(mongoFixtureDb("ixr_"));
      const { through, ...control } = wire();
      const collection = (name: string) =>
        new Proxy(db.collection(name), {
          get: (target, method) => {
            const value = Reflect.get(target, method) as unknown;
            if (typeof value !== "function") return value;
            const call = (...args: unknown[]) => value.apply(target, args) as unknown;
            const changes = method === "createIndex" || method === "dropIndex";
            return changes
              ? async (...args: unknown[]) =>
                  through(`${method} ${typeof args[0] === "string" ? args[0] : (args[1] as { name?: string }).name}`, () => call(...args))
              : call;
          }
        });
      const open = () => new MongoBackend({ collection, command: (command: object) => db.command(command) } as never);
      const names = async () =>
        (await db.collection(MODEL).listIndexes().toArray())
          .filter(({ name }) => /key/.test(name))
          .map(({ name, unique }) => `${name}${unique ? " unique" : ""}`);
      const setUp = async () => {
        await db.dropDatabase();
        await seed((await start(open(), fields, [PLAIN])).items);
      };
      const steps = ["createIndex key__new", "dropIndex key", "createIndex key", "dropIndex key__new"];
      for (const [step, sent] of steps.entries()) {
        for (const when of ["before", "after"] as const) {
          await setUp();
          let after = step === 2 ? 1 : 0; // the first try to build it finds the plain one
          control.cut((call) => (call === sent && after-- === 0 ? when : undefined));
          const cut = await start(open(), fields, [KEY]);
          control.cut(undefined);
          const at = `${when} ${sent}`;
          expect([at, cut.ready]).toEqual([at, "connection lost"]);
          const left = await names();
          expect([at, step > 0 || when === "after" ? left.some((name) => name.endsWith("unique")) : left.join()]).toEqual([
            at,
            step > 0 || when === "after" ? true : "key"
          ]);
          const next = await start(open(), fields, [KEY]);
          expect([at, next.ready, await names()]).toEqual([at, "ready", ["key unique"]]);
          expect([at, await outcome(next.items.create({ uuid: "x", email: "first@x" }))]).toEqual([at, "UNIQUE_CONSTRAINT"]);
        }
      }
    });
  }, 240_000);

  onSql(
    "while it builds a text index is made good by the next one: a search finds what was stored before",
    async (store) => {
      const FIND: IndexDecl = { name: "find", fields: ["email"], text: true };
      for (const when of ["before", "after"] as const) {
        await store.sql(`DROP TABLE IF EXISTS ${MODEL}`);
        const old = await start(store.open(), fields);
        await seed(old.items);
        store.cut((sql) => (/USING GIN/.test(sql) ? when : undefined));
        expect((await start(store.open(), fields, [FIND])).ready).toMatch(when === "after" ? /ready|connection lost/ : /connection lost/);
        store.cut(undefined);
        const next = await start(store.open(), fields, [FIND]);
        store.sent.length = 0;
        expect((await next.items.all().search("first", { fields: ["email"], index: "find" })).map(({ record }) => record.uuid)).toEqual([
          "s1"
        ]);
        expect([await store.index("find"), store.sent.some((sql) => /@@/.test(sql))]).toEqual([expect.stringMatching(/gin/), true]);
      }
    },
    ["Postgres"]
  );
});

describe("migrations", () => {
  const history = (m: (n: string, up: (m: MigrationBuilder) => void) => void) => {
    m("0001", (b) => b.addIndex(MODEL, { name: "key", fields: ["org"] }));
    m("0002", (b) => (b.dropIndex(MODEL, "key"), b.addIndex(MODEL, { name: "key", fields: ["email"], unique: true })));
    m("0003", (b) => (b.dropIndex(MODEL, "key"), b.addIndex(MODEL, { name: "key", fields: ["email", "n"] })));
  };
  onEveryEngine(
    engines,
    "lead a new database, which define() has brought to the end already, to where they lead an old one",
    async (backend) => {
      const { orm, reported, items } = await start(backend, fields, [{ name: "key", fields: ["email", "n"] }]);
      const migrations: Array<{ name: string; up: (m: MigrationBuilder) => void }> = [];
      history((name, up) => void migrations.push({ name, up }));
      const { applied } = await orm.migrate(migrations);
      const again = await start(backend, fields, [{ name: "key", fields: ["email", "n"] }]);
      return {
        applied,
        reported: [...reported, ...again.reported].map(String),
        twice: [await outcome(items.create({ uuid: "a", email: "x" })), await outcome(items.create({ uuid: "b", email: "x" }))]
      };
    }
  );

  onEveryEngine(engines, "pass a plain index the application has since declared unique", async (backend) => {
    const { orm } = await start(backend, { ...fields, email: text({ unique: true }) });
    const { applied } = await orm.migrate([{ name: "0001", up: (m) => m.addIndex(MODEL, { name: "email", fields: ["email"] }) }]);
    const { items } = await start(backend, { ...fields, email: text({ unique: true }) });
    return {
      applied,
      twice: [await outcome(items.create({ uuid: "a", email: "x" })), await outcome(items.create({ uuid: "b", email: "x" }))]
    };
  });

  onEveryEngine(engines, "leave the process that ran them with the unique index it declares, though they added a plain one", async (backend) => {
    const { orm, items } = await start(backend, { ...fields, email: text({ unique: true }) });
    await orm.migrate([
      { name: "0001", up: (m) => m.addIndex(MODEL, { name: "email", fields: ["email"] }) },
      { name: "0002", transforms: { count: (row) => ({ ...row, n: Number(row.n ?? 0) + 1 }) }, up: (m) => m.transform(MODEL, "count", ["n"]) }
    ]);
    return [await outcome(items.create({ uuid: "a", email: "x" })), await outcome(items.create({ uuid: "b", email: "x" }))];
  });

  onEveryEngine(engines, "drop a field together with the unique index it is one of the fields of", async (backend) => {
    // (MySQL takes the column out of an index and leaves the rest of it: "org" alone, which both records have.)
    const { items: old } = await start(backend, fields, [{ name: "key", fields: ["org", "n"], unique: true }]);
    await seed(old);
    const { n: _n, ...left } = fields;
    const { orm, items } = await start(backend, left);
    const { applied } = await orm.migrate([{ name: "0001", up: (m) => m.dropField(MODEL, "n") }], { applyContracts: true });
    const next = [await outcome(items.create({ uuid: "a", email: "x", org: "o" })), await outcome(items.create({ uuid: "b", email: "y", org: "o" }))];
    return { applied, next, stored: await items.all().count() };
  });

  // What isn't a column is a value in JSON to a SQL store: an index over the field that isn't there meanwhile was
  // built over that, under the declared one's name, and stayed.
  const again: Record<string, { index: IndexDecl; up: Array<(m: MigrationBuilder) => void> }> = {
    "in one migration": { index: { name: "key", fields: ["n"], unique: true }, up: [(m) => (m.dropField(MODEL, "n"), m.addField(MODEL, "n", "text"))] },
    "in two, a pass over the records in between": {
      index: { name: "key", fields: ["org", "n"], unique: true },
      up: [(m) => m.dropField(MODEL, "n"), (m) => m.transform(MODEL, "touch", ["org"]), (m) => m.addField(MODEL, "n", "text")]
    },
    "where a partial index asks for it": { index: { name: "key", fields: ["email"], unique: true, where: eq("n", "9") }, up: [(m) => (m.dropField(MODEL, "n"), m.addField(MODEL, "n", "text"))] }
  };
  for (const [name, { index, up }] of Object.entries(again)) {
    onEveryEngine(engines, `drop a field and add it again with its unique index in force: ${name}`, async (backend) => {
      await seed((await start(backend, fields)).items);
      const changed = { ...fields, n: text() } as unknown as typeof fields;
      const { orm, items } = await start(backend, changed, [index]);
      const transforms = { touch: (row: JsonObject) => ({ ...row, org: "touched" }) };
      const { applied } = await orm.migrate(up.map((step, i) => ({ name: `000${i}`, transforms, up: step })), { applyContracts: true });
      const row = (uuid: string) => ({ uuid, email: "x", org: "o", n: "9" }) as never;
      const twice = [await outcome(items.create(row("a"))), await outcome(items.create(row("b")))];
      const next = await start(backend, changed, [index]);
      return { applied, twice, ready: next.ready, reported: next.reported.map(String), last: await outcome(next.items.create(row("c"))) };
    }, 120_000, { "Postgres (pg-mem)": "an index of its over a dropped column stays behind" });
  }

  onEveryEngine(engines, "leave a plain index as it is while a gated one still owes the unique one", async (backend) => {
    const old = await start(backend, { ...fields, email: text({ index: true }) });
    await seed(old.items);
    await old.items.create({ uuid: "twin", email: "first@x" });
    const reported: unknown[] = [];
    const orm = new RepositoryManager({
      backend,
      onProvisionError: (_model, error) => reported.push(error),
      schema: { schemaVersion: 2, minSupportedSchemaVersion: 1 }
    });
    const items = orm.define({ name: MODEL, properties: { ...fields, email: text({ unique: true }) } });
    const { deferred } = await orm.migrate([
      {
        name: "0002",
        schemaVersion: 2,
        up: (m) => (m.dropIndex(MODEL, "email"), m.addIndex(MODEL, { name: "email", fields: ["email"], unique: true }))
      }
    ]);
    await orm.ready();
    return {
      deferred: deferred.map(({ migration }) => migration),
      reported,
      third: await outcome(items.create({ uuid: "third", email: "first@x" }))
    };
  });
});

onSql(
  "a unique index Postgres never finished is built",
  async (store) => {
    const old = await start(store.open(), fields);
    await seed(old.items);
    await old.items.create({ uuid: "twin", email: "first@x" });
    // What an operator who builds it beside the running application is left with.
    await expect(store.sql(`CREATE UNIQUE INDEX CONCURRENTLY "${MODEL}_key" ON "${MODEL}" ("email")`)).rejects.toThrow(
      /could not create unique index/
    );
    expect((await start(store.open(), fields, [PLAIN])).reported.map(String)).toEqual([expect.stringMatching(/was never finished/)]);
    await store.sql(`DELETE FROM ${MODEL} WHERE uuid = 'twin'`);
    expect((await start(store.open(), fields, [KEY])).reported).toEqual([]);
    const [{ indisvalid }] = (await store
      .open()
      .raw({ sql: `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${MODEL}_key"'::regclass` }, SYSTEM_CONTEXT)) as [
      { indisvalid: boolean }
    ];
    expect(indisvalid).toBe(true);
  },
  ["Postgres"]
);
