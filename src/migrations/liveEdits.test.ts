/**
 * Migrations beside a running application: what another process writes between a record pass's read of a page and
 * its write stands. A record it removed stays removed, a field it changed keeps the change, and where the
 * migration writes that field too, it writes what it makes of the new value.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Decimal128, MongoClient } from "mongodb";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { FakeD1 } from "../testing/fakeD1.testutil.js";
import { requireLiveDb } from "../testing/liveDb.testutil.js";
import { afterColumnsRead, anotherProcess, betweenReadAndWrite } from "../testing/migrationScenarios.testutil.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { MongoBackend } from "../backends/mongo/MongoBackend.js";
import { SqlBackend } from "../backends/sql/SqlBackend.js";
import { resilientExecutor } from "../backends/sql/resilience.js";
import { sqliteDialect } from "../backends/sql/sqliteDialect.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { sqliteExecutor } from "../backends/sqlite/sqliteExecutor.js";
import { D1Backend } from "../backends/sqlite/D1Backend.js";
import { isMultiPatching, isSchemaAware, type Backend, type FieldSpec, type IndexSpec, type PatchOp } from "../core/Backend.js";
import { SYSTEM_CONTEXT, type JsonObject, type JsonValue } from "../core/types.js";
import { eq, gt } from "../expressions/builders.js";
import { everything } from "./paging.js";
import { runMigrations, type RunnerOptions } from "./run.js";
import type { Migration, MigrationBuilder, RecordTransform } from "./types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const ctx = SYSTEM_CONTEXT;
const MODEL = "live_docs";
const engines = useEngines("live_");
engines.list.push({ name: "D1", open: async () => new D1Backend(new FakeD1(new DatabaseSync(":memory:"))) });

const RS_URL = process.env.MONGO_RS_URL;
let replicaSet: MongoClient | undefined;
const replicaSetDb = async () => {
  replicaSet ??= await new MongoClient(RS_URL!, { serverSelectionTimeoutMS: 30_000 }).connect();
  const db = replicaSet.db(`fixture_live_rs_${process.pid}`);
  await db.dropDatabase();
  return db;
};
if (RS_URL) engines.list.push({ name: "Mongo (replica set)", open: async () => new MongoBackend((await replicaSetDb()) as never, undefined, { decimal128: Decimal128 }) });
afterAll(async () => {
  if (!replicaSet) return;
  await replicaSetDb();
  await replicaSet.close();
});

/** The declared fields. Any other one is held in the overflow column on SQL, where every step runs record by record. */
const FIELDS: FieldSpec[] = [
  { name: "title", type: "text" },
  { name: "body", type: "text" },
  { name: "n", type: "integer" },
  { name: "price", type: "float" },
  { name: "meta", type: "scalar" }
];

async function seed(backend: Backend, records: JsonObject[], indexes: IndexSpec[] = []): Promise<void> {
  if (isSchemaAware(backend)) await backend.registerModel(MODEL, indexes, FIELDS);
  for (const record of records) backend.save(MODEL, structuredClone(record), ctx);
  await backend.persist(ctx);
}

const rows = async (backend: Backend): Promise<JsonObject[]> =>
  (await backend.query({ model: MODEL, where: everything(), order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx)).map((row) =>
    Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as JsonObject
  );

const migrate = (backend: Backend, migrations: Migration[], options: RunnerOptions = {}, indexes: IndexSpec[] = []) =>
  runMigrations(backend, migrations, { models: { [MODEL]: { fields: FIELDS, indexes } }, ...options });

/** What the application writes meanwhile: fields of one record (`undefined` clears one), or its removal. */
type Edits = Record<string, Record<string, JsonValue | undefined> | "removed">;
async function write(backend: Backend, edits: Edits): Promise<void> {
  for (const [uuid, edit] of Object.entries(edits)) {
    if (edit === "removed") {
      backend.remove(MODEL, { uuid }, ctx);
      await backend.persist(ctx);
      continue;
    }
    const ops = Object.fromEntries(Object.entries(edit).map(([name, value]): [string, PatchOp] => [name, value === undefined ? { kind: "unset" } : { kind: "set", value }]));
    if (!isMultiPatching(backend)) throw new Error("no patchMany");
    expect(await backend.patchMany(MODEL, eq("uuid", uuid).serialize(), ops, ctx)).toBe(1);
  }
}

/** Run a migration with `edits` landing between its read of the first page and its write; the records it leaves. */
async function racing(backend: Backend, edits: Edits, run: () => Promise<unknown>, onPage = 1): Promise<JsonObject[]> {
  const race = betweenReadAndWrite(backend, MODEL, () => write(backend, edits), onPage);
  await run();
  expect(race.fired()).toBe(true);
  return rows(backend);
}

/** Times ten, so a record done twice shows; a negative `n` is removed. */
const reprice: RecordTransform = (row) => {
  if (Number(row.n) < 0) return null;
  const next: JsonObject = { ...row, n: Number(row.n ?? 0) * 10, body: String(row.body ?? "none").toUpperCase() };
  if (typeof row.meta === "object" && row.meta !== null) next.meta = { ...(row.meta as JsonObject), seen: true };
  return next;
};
const transform: Migration = { name: "0001_reprice", up: (m) => m.transform(MODEL, "reprice", ["n", "body", "meta"]), transforms: { reprice } };

describe("a transform beside a running application", () => {
  onEveryEngine(engines, "a model with indexes keeps no writer waiting for the records the pass hasn't come to", async (backend) => {
    // Registered without its unique index for the pass: the others are there, and nothing is built.
    const indexes: IndexSpec[] = [
      { name: "title", fields: [{ path: "title" }], unique: true },
      { name: "n", fields: [{ path: "n" }] },
      { name: "body", fields: [{ path: "body" }], text: true }
    ];
    await seed(backend, ["a", "b", "c"].map((uuid, i) => ({ uuid, title: uuid, body: "x", n: i + 1 })), indexes);
    return racing(backend, { c: { title: "live" } }, () => migrate(backend, [transform], { batchSize: 1 }, indexes), 2);
  }, 20_000);

  const RECORDS: JsonObject[] = [
    { uuid: "a-other-field", title: "old", body: "one", n: 1 },
    { uuid: "b-written-field", title: "old", body: "two", n: 2 },
    { uuid: "c-to-its-own-result", body: "three", n: 3 },
    { uuid: "d-removed", body: "four", n: 4 },
    { uuid: "e-spared", body: "five", n: -5 },
    { uuid: "f-doomed", body: "six", n: 6 },
    { uuid: "g-object", body: "seven", n: 7, meta: { a: 1, deep: { b: [1, 2] } } },
    { uuid: "h-undeclared", body: "eight", n: 8, note: "old" },
    { uuid: "i-cleared", body: "nine", n: 9 },
    { uuid: "j-untouched", body: "ten", n: 10, meta: { a: 1 }, note: "kept" }
  ];
  const EDITS: Edits = {
    "a-other-field": { title: "live" },
    "b-written-field": { n: 20 },
    "c-to-its-own-result": { n: 30, body: "THREE" },
    "d-removed": "removed",
    "e-spared": { n: 5 },
    "f-doomed": { n: -6 },
    "g-object": { meta: { deep: { b: [3] }, live: null } },
    "h-undeclared": { note: "live" },
    "i-cleared": { body: undefined }
  };
  const WANT: JsonObject[] = [
    { uuid: "a-other-field", title: "live", body: "ONE", n: 10 },
    { uuid: "b-written-field", title: "old", body: "TWO", n: 200 },
    { uuid: "c-to-its-own-result", body: "THREE", n: 300 },
    { uuid: "e-spared", body: "FIVE", n: 50 },
    { uuid: "g-object", body: "SEVEN", n: 70, meta: { deep: { b: [3] }, live: null, seen: true } },
    { uuid: "h-undeclared", body: "EIGHT", n: 80, note: "live" },
    { uuid: "i-cleared", body: "NONE", n: 90 },
    { uuid: "j-untouched", body: "TEN", n: 100, meta: { a: 1, seen: true }, note: "kept" }
  ];

  onEveryEngine(engines, "leaves what it wrote, and transforms it", async (backend) => {
    await seed(backend, RECORDS);
    expect(await racing(backend, EDITS, () => migrate(backend, [transform]))).toEqual(WANT);
  });

  onEveryEngine(engines, "leaves what it wrote on a later page, each page once", async (backend) => {
    await seed(backend, RECORDS);
    const later = Object.fromEntries(Object.entries(EDITS).filter(([uuid]) => uuid > "d"));
    const early = Object.fromEntries(Object.entries(EDITS).filter(([uuid]) => uuid < "d"));
    await write(backend, early);
    expect(await racing(backend, later, () => migrate(backend, [transform], { batchSize: 3 }), 2)).toEqual(WANT);
  });

  onEveryEngine(engines, "leaves a record alone that no longer matches its filter", async (backend) => {
    await seed(backend, [{ uuid: "a", n: 1 }, { uuid: "b", n: 2 }, { uuid: "c", n: 3 }]);
    const positive: Migration = { ...transform, up: (m) => m.transform(MODEL, "reprice", ["n"], gt("n", 0)) };
    expect(await racing(backend, { b: { n: 0 } }, () => migrate(backend, [positive]))).toEqual([
      { uuid: "a", n: 10, body: "NONE" },
      { uuid: "b", n: 0 },
      { uuid: "c", n: 30, body: "NONE" }
    ]);
  });

  onEveryEngine(engines, "that breaks a unique index writes nothing of the page, and leaves the application's edit", async (backend) => {
    const unique: IndexSpec[] = [{ name: "by_title", fields: [{ path: "title" }], unique: true }];
    const records = [{ uuid: "a", title: "x", n: 1 }, { uuid: "b", title: "y", n: 2 }, { uuid: "c", title: "z", n: 3 }];
    await seed(backend, records, unique);
    // Built by the run itself, which every store then enforces, in a migration of its own: Postgres commits it first.
    const build: Migration = {
      name: "0001_unique",
      up: (m) => {
        m.dropIndex(MODEL, "by_title");
        m.addIndex(MODEL, unique[0]!);
      }
    };
    const retitle: Migration = {
      name: "0002_retitle",
      up: (m) => m.transform(MODEL, "retitle", ["title"]),
      transforms: { retitle: (row) => ({ ...row, title: `n${String(Number(row.n) % 2)}` }) }
    };
    const refused = () => expect(migrate(backend, [build, retitle], {}, unique)).rejects.toThrow(/unique/i);
    const failed = await racing(backend, { b: { n: 5 } }, refused, 2);
    expect(failed).toEqual([records[0], { ...records[1], n: 5 }, records[2]]);
  }, undefined, { Postgres: "registering the index for the pass keeps every other writer of the table out until the phase commits" });
});

describe("the other steps a store runs record by record", () => {
  /** Whether the engine has tables: a step on a declared field is a statement of its own there. */
  const SQL = ["SQLite", "Postgres", "Postgres (pg-mem)", "MySQL", "D1"];
  const statement = (why: string, names = SQL) => Object.fromEntries(names.map((name) => [name, why]));
  interface Case {
    label: string;
    up: (m: MigrationBuilder) => void;
    records: JsonObject[];
    edits: Edits;
    want: JsonObject[];
    /** The migration's destructive half, released in a deploy of its own, is what the edits race. */
    release?: boolean;
    skip?: Record<string, string>;
  }
  // `x…` fields are undeclared: in the overflow column on SQL, which moves them record by record as well.
  const CASES: Case[] = [
    {
      label: "copyField into what is unset",
      up: (m) => m.copyField(MODEL, "xOld", "xNew", "text"),
      records: [{ uuid: "a", xOld: "one", title: "old" }, { uuid: "b", xOld: "two" }, { uuid: "c", xOld: "three" }, { uuid: "d", xOld: "four" }],
      edits: { a: { title: "live" }, b: { xOld: "live" }, c: { xNew: "its own" }, d: "removed" },
      want: [{ uuid: "a", xOld: "one", xNew: "one", title: "live" }, { uuid: "b", xOld: "live", xNew: "live" }, { uuid: "c", xOld: "three", xNew: "its own" }]
    },
    {
      label: "copyField with overwrite",
      up: (m) => m.copyField(MODEL, "xOld", "xNew", "scalar", { overwrite: true }),
      records: [{ uuid: "a", xOld: { k: 1 }, xNew: 0, title: "old" }, { uuid: "b", xOld: { k: 2 }, xNew: 0 }, { uuid: "d", xOld: { k: 4 } }],
      edits: { a: { title: "live" }, b: { xOld: { k: [2, 3] } }, d: "removed" },
      want: [{ uuid: "a", xOld: { k: 1 }, xNew: { k: 1 }, title: "live" }, { uuid: "b", xOld: { k: [2, 3] }, xNew: { k: [2, 3] } }]
    },
    {
      label: "renameField",
      up: (m) => m.renameField(MODEL, "xOld", "xNew", "text"),
      records: [{ uuid: "a", xOld: "one", title: "old" }, { uuid: "b", xOld: "two" }, { uuid: "c", xOld: "three" }, { uuid: "d", xOld: "four" }],
      edits: { a: { title: "live" }, b: { xOld: "live" }, c: { xOld: undefined }, d: "removed" },
      want: [{ uuid: "a", xNew: "one", title: "live" }, { uuid: "b", xNew: "live" }, { uuid: "c" }]
    },
    {
      label: "a rename's release, over what an older build writes",
      up: (m) => m.renameField(MODEL, "xOld", "xNew", "text"),
      release: true,
      records: [{ uuid: "a", xOld: "one", title: "old" }, { uuid: "b", xOld: "two" }, { uuid: "c", xOld: "three" }, { uuid: "d", xOld: "four" }],
      edits: { a: { title: "live" }, b: { xOld: "live" }, c: { xOld: undefined }, d: "removed" },
      want: [{ uuid: "a", xNew: "one", title: "live" }, { uuid: "b", xNew: "live" }, { uuid: "c" }]
    },
    {
      label: "retypeField",
      up: (m) => m.retypeField(MODEL, "xOld", "integer", "json"),
      records: [{ uuid: "a", xOld: 1, title: "old" }, { uuid: "b", xOld: 2 }, { uuid: "d", xOld: 4 }],
      edits: { a: { title: "live" }, b: { xOld: 5 }, d: "removed" },
      want: [{ uuid: "a", xOld: "1", title: "live" }, { uuid: "b", xOld: "5" }]
    },
    {
      label: "retypeField of a column whose text the engine writes its own way",
      up: (m) => m.retypeField(MODEL, "price", "float", "text"),
      records: [{ uuid: "a", price: 1e21, title: "old" }, { uuid: "b", price: 1e-7, title: "old" }, { uuid: "d", price: 1e22 }],
      edits: { a: { title: "live" }, d: "removed" },
      want: [{ uuid: "a", price: "1e+21", title: "live" }, { uuid: "b", price: "1e-7", title: "old" }],
      skip: statement("the column's change keeps every other writer out until the migration commits", ["Postgres", "Postgres (pg-mem)"])
    },
    {
      label: "dropField",
      up: (m) => m.dropField(MODEL, "xOld"),
      records: [{ uuid: "a", xOld: 1, title: "old" }, { uuid: "b", xOld: 2, xNew: 2 }, { uuid: "d", xOld: 4 }],
      edits: { a: { title: "live" }, b: { xNew: 3 }, d: "removed" },
      want: [{ uuid: "a", title: "live" }, { uuid: "b", xNew: 3 }],
      skip: statement("one updateMany", ["Mongo", "Mongo (replica set)"])
    },
    {
      label: "addField with a fill",
      up: (m) => m.addField(MODEL, "xNew", "scalar", { fill: { k: 1 } }),
      records: [{ uuid: "a", title: "old" }, { uuid: "b" }, { uuid: "c" }, { uuid: "d" }],
      edits: { a: { title: "live" }, b: { xNew: "its own" }, d: "removed" },
      want: [{ uuid: "a", title: "live", xNew: { k: 1 } }, { uuid: "b", xNew: "its own" }, { uuid: "c", xNew: { k: 1 } }],
      skip: statement("one UPDATE")
    }
  ];

  for (const { label, up, records, edits, want, release, skip } of CASES) {
    onEveryEngine(engines, label, async (backend) => {
      await seed(backend, records);
      const migration: Migration = { name: "0001_step", up, ...(release ? { schemaVersion: 2 } : {}) };
      const models = { [MODEL]: { fields: [...FIELDS, { name: "xNew", type: "text" }], indexes: [] } }; // the column the first half adds
      if (release) await migrate(backend, [migration], { schemaVersion: 2, models });
      const run = () => migrate(backend, [migration], release ? { schemaVersion: 2, minSupportedSchemaVersion: 2, applyContracts: true, models } : {});
      expect(await racing(backend, edits, run)).toEqual(want);
    }, undefined, skip);
  }
});

describe("what another process adds to the schema at the same time", () => {
  const provision = (backend: Backend, added: string[], type = "integer") => {
    if (!isSchemaAware(backend)) throw new Error("not schema-aware");
    return backend.registerModel(MODEL, [], [{ name: "title", type: "text" }, ...added.map((name) => ({ name, type }))]);
  };

  onEveryEngine(engines, "a table an older build creates first gets the columns of this one", async (backend) => {
    const older = anotherProcess(backend);
    const race = afterColumnsRead(backend, MODEL, "provision", () => provision(older, []) as Promise<void>);
    await provision(backend, ["added"]);
    expect(race.fired()).toBe(older !== backend);
    backend.save(MODEL, { uuid: "a", title: "x", added: 5 }, ctx);
    await backend.persist(ctx);
    return backend.query({ model: MODEL, where: gt("added", 4).serialize(), order: [], paging: { start: 0 } }, ctx);
  });

  for (const reading of ["provision", "addField"] as const) {
    onEveryEngine(engines, `a column of another type is reported (${reading})`, async (backend) => {
      await provision(backend, []);
      const other = anotherProcess(backend);
      if (other === backend) return; // no columns
      afterColumnsRead(backend, MODEL, reading, () => provision(other, ["added"], "text") as Promise<void>);
      const add: Migration = { name: "0001_added", up: (m) => m.addField(MODEL, "added", "integer") };
      const run = reading === "provision" ? provision(backend, ["added"]) : migrate(backend, [add], { models: {} });
      await expect(run).rejects.toThrow(/"added".*another process.*text values, not integer/);
    });
  }

  onEveryEngine(engines, "a column a migration adds with a fill is filled for the records there", async (backend) => {
    await provision(backend, []);
    backend.save(MODEL, { uuid: "a", title: "x" }, ctx);
    await backend.persist(ctx);
    const other = anotherProcess(backend);
    afterColumnsRead(backend, MODEL, "addField", () => provision(other, ["added"]) as Promise<void>);
    await migrate(backend, [{ name: "0001_added", up: (m) => m.addField(MODEL, "added", "integer", { fill: 7 }) }], { models: { [MODEL]: { fields: [{ name: "title", type: "text" }, { name: "added", type: "integer" }], indexes: [] } } });
    return rows(backend);
  });
});

describe("a column SQLite rebuilds for its new type", () => {
  const retype: Migration = { name: "0001_text", up: (m) => m.retypeField(MODEL, "price", "float", "text") };
  /** A database file, and `during` run once in the rebuild, before the old column goes. */
  const rebuilding = async (during: (other: InstanceType<typeof DatabaseSync>) => void, test: (backend: Backend) => Promise<void>) => {
    const directory = mkdtempSync(join(tmpdir(), "live-edits-"));
    const [own, other] = [0, 1].map(() => new DatabaseSync(join(directory, "store.db")));
    try {
      const prepare = own!.prepare.bind(own);
      let pending = true;
      own!.prepare = (sql: string) => {
        if (pending && /DROP COLUMN/.test(sql)) {
          pending = false;
          during(other!);
        }
        return prepare(sql);
      };
      const backend = new SQLiteBackend(own!);
      await seed(backend, [{ uuid: "a", price: 1.5 }, { uuid: "b", price: 1e21 }]);
      await test(backend);
      expect(pending).toBe(false);
    } finally {
      own!.close();
      other!.close();
      rmSync(directory, { recursive: true });
    }
  };

  it("loses no write of another process", async () => {
    let refused = false;
    const write = (other: InstanceType<typeof DatabaseSync>) => void other.prepare(`UPDATE "${MODEL}" SET price = 2.5 WHERE uuid = 'a'`).run();
    await rebuilding(
      (other) => {
        try {
          write(other);
        } catch (error) {
          refused = /locked/.test(String(error)); // it waits for the migration, as any writer of the file does for another
        }
      },
      async (backend) => {
        await migrate(backend, [retype]);
        expect(refused || (await rows(backend))[0]!.price === "2.5").toBe(true);
        expect((await rows(backend))[1]).toEqual({ uuid: "b", price: "1e+21" });
      }
    );
  });

  it("is rebuilt from the start when the process dies half-way", async () => {
    await rebuilding(
      () => {
        throw new Error("the process dies here");
      },
      async (backend) => {
        await expect(migrate(backend, [retype])).rejects.toThrow("dies here");
        await migrate(backend, [retype]);
        expect(await rows(backend)).toEqual([{ uuid: "a", price: "1.5" }, { uuid: "b", price: "1e+21" }]);
      }
    );
  });
});

/** The stores that can't hold a record between reading and writing it: what lands in between is found by the write itself. */
describe("a write that lands while the store writes the page", () => {
  /** A store, and a way to have `action` run just before each batch of writes to the model's table is sent. */
  interface Interposed {
    backend: Backend;
    /** Another client's: of one, a write waits for those under way of its documents (Mongo). */
    others?: Backend;
    beforeWrites(action: () => Promise<void>): void;
    close(): Promise<void>;
  }
  const d1 = async (): Promise<Interposed> => {
    const database = new FakeD1(new DatabaseSync(":memory:"));
    return {
      backend: new D1Backend(database),
      beforeWrites(action) {
        const batch = database.batch.bind(database);
        database.batch = async (statements) => {
          await action();
          return batch(statements);
        };
      },
      close: async () => {}
    };
  };
  const mongo = (url: string | undefined, transactions: boolean) => async (): Promise<Interposed | null> => {
    let client: MongoClient;
    try {
      client = await new MongoClient(url ?? "mongodb://127.0.0.1:27017", { serverSelectionTimeoutMS: 2000 }).connect();
    } catch (error) {
      requireLiveDb(error);
      return null;
    }
    const db = client.db(`fixture_live_writes_${process.pid}`);
    await db.dropDatabase();
    let before = async (): Promise<void> => {};
    const theirs = { client: { startSession: () => client.startSession() }, command: db.command.bind(db), collection: (name: string) => db.collection(name) };
    const interposed = {
      client,
      command: db.command.bind(db),
      collection(name: string) {
        const collection = db.collection(name);
        const bulkWrite = collection.bulkWrite.bind(collection);
        if (name === MODEL) collection.bulkWrite = async (...args) => before().then(() => bulkWrite(...args));
        return collection;
      }
    };
    return {
      backend: new MongoBackend(interposed as never, undefined, { transactions }),
      others: new MongoBackend(theirs as never, undefined, { transactions }),
      beforeWrites: (action) => void (before = action),
      close: async () => {
        await db.dropDatabase();
        await client.close();
      }
    };
  };
  type Stores = Array<[string, () => Promise<Interposed | null>]>;
  const HELD_TO_WHAT_WAS_READ: Stores = [["D1", d1], ["Mongo", mongo(process.env.MONGO_URL, false)]];
  const TRANSACTIONAL: Stores = RS_URL ? [["Mongo (replica set)", mongo(RS_URL, true)]] : [];

  const inStore = (title: string, stores: Stores, scenario: (store: Interposed) => Promise<void>) =>
    it.each(stores)(`${title} [%s]`, async (_name, open) => {
      const store = await open();
      if (!store) return;
      try {
        await scenario(store);
      } finally {
        await store.close();
      }
    });

  inStore("is transformed too, and each record once", [...HELD_TO_WHAT_WAS_READ, ...TRANSACTIONAL], async ({ backend, others = backend, beforeWrites }) => {
    await seed(backend, ["a", "b", "c", "d", "e", "f"].map((uuid, i) => ({ uuid, n: i + 1, body: "x" })));
    const rounds: Edits[] = [
      { a: { title: "live" }, b: { n: 20 }, d: "removed" },
      { b: { n: 21 }, f: { n: 60, body: "X" } }, // what the migration was about to make of it
      { c: { n: 30 }, e: { n: -1 } }
    ];
    beforeWrites(async () => {
      const edits = rounds.shift();
      if (edits) await write(others, edits);
    });
    await migrate(backend, [transform]);
    expect(rounds).toEqual([]);
    expect(await rows(backend)).toEqual([
      { uuid: "a", title: "live", n: 10, body: "X" },
      { uuid: "b", n: 210, body: "X" },
      { uuid: "c", n: 300, body: "X" },
      { uuid: "f", n: 600, body: "X" }
    ]);
  });

  inStore("on a record that never stops changing fails the migration, which then resumes", HELD_TO_WHAT_WAS_READ, async ({ backend, others = backend, beforeWrites }) => {
    await seed(backend, ["a", "b", "c"].map((uuid, i) => ({ uuid, n: i + 1, body: "x" })));
    let stop = false;
    let title = 0;
    beforeWrites(async () => (stop ? undefined : write(others, { b: { title: `t${title++}` } })));
    const run = (options: RunnerOptions = {}) => migrate(backend, [transform], options);
    await expect(run()).rejects.toThrow();
    expect((await rows(backend)).map((row) => row.n)).toEqual([1, 2, 3]);
    stop = true;
    await run({ interruptedPage: "reapply" });
    expect((await rows(backend)).map((row) => row.n)).toEqual([10, 20, 30]);
  });
});

it("a document whose fields come back in another order than they are stored in is transformed too [Mongo]", async () => {
  let client: MongoClient;
  try {
    client = await new MongoClient(process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017", { serverSelectionTimeoutMS: 2000 }).connect();
  } catch (error) {
    return requireLiveDb(error);
  }
  const db = client.db(`fixture_live_order_${process.pid}`);
  try {
    const backend = new MongoBackend(db as never, undefined, { transactions: false });
    await seed(backend, [{ uuid: "a", n: 1, body: "x", meta: { 9: "nine" } }, { uuid: "b", n: 2, body: "x" }]);
    await db.collection(MODEL).updateOne({ uuid: "a" }, { $set: { "meta.5": "five" } }); // stored as { 9, 5 }, read as { 5, 9 }
    await migrate(backend, [transform]);
    expect(await rows(backend)).toEqual([{ uuid: "a", n: 10, body: "X", meta: { 5: "five", 9: "nine", seen: true } }, { uuid: "b", n: 20, body: "X" }]);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});

it("a page whose commit got no answer isn't transformed again when the store starts over", async () => {
  const inner = sqliteExecutor(new DatabaseSync(":memory:"));
  let unheard = 0;
  const executor = resilientExecutor(
    {
      ...inner,
      transaction: async (fn) => {
        const result = await inner.transaction!(fn);
        if (unheard-- > 0) throw Object.assign(new Error("the connection went away"), { code: "ECONNRESET" });
        return result;
      }
    },
    { backoffMs: 1 }
  );
  const backend = new SqlBackend(sqliteDialect, executor, { interactiveTransactions: false });
  await seed(backend, [{ uuid: "a", n: 1, body: "x" }, { uuid: "b", n: -2, body: "x" }]);
  const queue = backend.queueRewrite.bind(backend);
  backend.queueRewrite = (...args) => {
    unheard = 1; // the next commit is the page's
    queue(...args);
  };
  await migrate(backend, [transform], { skipLock: true });
  expect(unheard).toBeLessThan(1);
  expect(await rows(backend)).toEqual([{ uuid: "a", n: 10, body: "X" }]);
});

it("a backend that can't rewrite a record in place has it written back whole, as before", async () => {
  const backend: Backend = Object.assign(new InMemoryBackend(), { queueRewrite: undefined });
  await seed(backend, [{ uuid: "a", n: 1, body: "x" }, { uuid: "b", n: -2 }]);
  await migrate(backend, [transform]);
  expect(await rows(backend)).toEqual([{ uuid: "a", n: 10, body: "X" }]);
});
