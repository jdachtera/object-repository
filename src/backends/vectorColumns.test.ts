/**
 * How a `vector()` field is stored. The text `[0.1,0.2]` is its one form for the application, a filter, a
 * migration and every other store; on Postgres with pgvector the column is of the extension's own type, and
 * nothing may show it. Each scenario is held to the reference on every engine, and on Postgres again over a
 * table made without the extension, whose column is text.
 */
import { describe, expect, it } from "vitest";
import pg from "pg";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { seededRandom } from "../testing/random.testutil.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { array, integer, json, text, vector } from "../properties/factories.js";
import { unset } from "../repository/patch.js";
import { eq, exists, gte, inList, isNotNull, isNull, neq, startsWith } from "../expressions/index.js";
import { formatVector, vectorType } from "../core/vector.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import { copyBackend } from "./util/copy.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import type { Migration } from "../migrations/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("vc_");
const MODEL = "vc_docs";

/** Values an engine could print or round another way: exponents, halves cut off, the ends of the range. */
const VALUES = [
  [0.1, -0.25, 0.00005],
  [1e-7, 1e6, 1234567],
  [1.00390625, -1.01171875, 100.00390625],
  [3.4028235e38, -1.5e20, 1e-45],
  [-0, 0, 16777216],
  [0.30000001192092896, 1 / 3, -2 / 3]
];

async function open(backend: Backend, indexes: IndexDecl[] = [], extra = {}) {
  const orm = new RepositoryManager({ backend });
  const docs = orm.define({ name: MODEL, properties: { n: integer(), title: text(), embedding: vector({ dimensions: 3 }), ...extra }, indexes });
  await orm.ready();
  return { orm, docs };
}

const rows = async (backend: Backend): Promise<JsonObject[]> =>
  backend.query({ model: MODEL, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, SYSTEM_CONTEXT);

const everyUse = async (backend: Backend) => {
  const { orm, docs } = await open(backend);
  for (const [n, embedding] of VALUES.entries()) docs.save(docs.createInstance({ uuid: `v${n}`, n, title: `t${n}`, embedding }));
  docs.save(docs.createInstance({ uuid: "none", n: -1 }));
  await docs.persist();
  const out: Record<string, unknown> = { rows: await rows(backend), instances: (await docs.all().sort("uuid").list()).map((doc) => doc.embedding ?? null) };

  const uuids = async (where: Parameters<ReturnType<typeof docs.all>["filter"]>[0]) => (await docs.all().filter(where).sort("uuid").list()).map((doc) => doc.uuid);
  const stored = VALUES.map(formatVector);
  out.equal = await Promise.all(stored.map((value) => uuids(eq("embedding", value as never))));
  out.notEqual = await uuids(neq("embedding", stored[1] as never));
  out.among = await uuids(inList("embedding", [stored[0], stored[2], "[9,9,9]"] as never));
  out.unlike = await Promise.all(["[1,2]", "[0.10,-0.25,0.00005]", "x", ""].map((value) => uuids(eq("embedding", value as never))));
  out.nulls = [await uuids(isNull("embedding")), await uuids(isNotNull("embedding")), await uuids(exists("embedding"))];
  out.asText = [await uuids(startsWith("embedding", "[1") as never), await uuids(gte("embedding", "[1" as never))];
  out.sorted = (await docs.all().sort("embedding").list()).map((doc) => doc.uuid);
  out.distinct = await docs.all().aggregate((a) => ({ embeddings: a.countDistinct("embedding"), all: a.count() }));
  const lastTwo = { order: [{ property: "n", descending: true }], paging: { start: 0, end: 2 }, project: ["embedding"] };
  out.projected = await backend.query({ model: MODEL, where: { type: "all" }, ...lastTwo }, SYSTEM_CONTEXT);

  await docs.patch("v0", { embedding: [5e-5, 2, 3] });
  await docs.patch("v1", { title: "patched" });
  await docs.patch("v2", { embedding: unset() });
  await docs.patchWhere(gte("n", 4), { embedding: [1e-5, 1, 1] });
  await docs.upsert(eq("title", "new"), { set: { embedding: [1e-6, 0.5, 0.125] } });
  await docs.upsert(eq("title", "new"), { set: { embedding: [2e-6, 0.5, 0.125] } });
  const record = (await docs.get("v3"))!;
  record.title = "saved";
  docs.save(record);
  await docs.persist();
  await orm.transaction(async (tx) => {
    const scoped = tx.repository<typeof docs>(MODEL);
    const read = (await scoped.get("v5"))!;
    scoped.save(scoped.createInstance({ uuid: "tx", n: 9, embedding: [...read.embedding!].reverse() }));
  });
  out.written = (await rows(backend)).map(({ uuid, ...row }) => [String(uuid).length > 5 ? "new" : uuid, row]).sort();

  const copy = new InMemoryBackend();
  await copyBackend(backend, copy, { models: [MODEL] });
  expect(await rows(copy)).toEqual(await rows(backend));
  return out;
};

onEveryEngine(engines, "a vector() field reads, filters, sorts and is written as its text", everyUse);

onEveryEngine(engines, "a unique index over a vector() field compares whole vectors", async (backend) => {
  const { docs } = await open(backend, [{ name: "one", fields: ["embedding"], unique: true }]);
  await docs.create({ uuid: "a", embedding: [1e-5, 2, 3] });
  await docs.create({ uuid: "none" });
  await docs.create({ uuid: "none too" });
  const failure = await docs.create({ uuid: "b", embedding: [1e-5, 2, 3] }).catch((error: unknown) => error);
  await docs.create({ uuid: "c", embedding: [1e-5, 3, 2] });
  return [(failure as Error).name, (await rows(backend)).map((row) => row.uuid)];
});

const sql = (backend: Backend) => (text: string) => (backend as PostgresBackend).raw({ sql: text, params: [] }, SYSTEM_CONTEXT);

/** A case on Postgres with pgvector, alone on it. */
const live = (title: string, run: (backend: Backend, query: ReturnType<typeof sql>) => Promise<void>, timeout = 60_000) =>
  it(title, async (ctx) => {
    await engines.exclusive("Postgres", async () => {
      const backend = await engines.list.find((engine) => engine.name === "Postgres")!.open();
      if (!backend) return ctx.skip();
      const query = sql(backend);
      if (!(await query("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'")).length) return ctx.skip("the server has no pgvector");
      await run(backend, query);
    });
  }, timeout);

const typeOf = async (query: ReturnType<typeof sql>, column: string) =>
  (await query(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = '${MODEL}'::regclass AND attname = '${column}' AND NOT attisdropped`))[0]?.type;

describe("on Postgres with pgvector", () => {
  live("the column is a native vector", async (backend, query) => {
    await open(backend);
    expect(await typeOf(query, "embedding")).toMatch(/vector\(3\)$/);
  });

  live("a table whose column is text goes on as text", async (backend, query) => {
    await query(`CREATE TABLE ${MODEL} (uuid text COLLATE "C" PRIMARY KEY, n bigint, title text COLLATE "C", embedding text COLLATE "C", _extra text COLLATE "C")`);
    const found = await everyUse(backend);
    expect(await typeOf(query, "embedding")).toBe("text");
    expect(found).toEqual(await everyUse(new InMemoryBackend()));
    const { docs } = await open(backend, [{ name: "near", fields: ["embedding"], vector: {} }]);
    expect((await docs.all().nearest("embedding", [1e-6, 0.5, 0.125], { limit: 1 }))[0]!.score).toBeCloseTo(1, 6);

    // Converted as the documentation says, index and all: read as native by the next process.
    const before = await rows(backend);
    await query(`ALTER TABLE ${MODEL} ALTER COLUMN embedding TYPE public.vector(3) USING embedding::public.vector(3)`);
    const next = new PostgresBackend(new pg.Pool({ connectionString: process.env.PG_URL, max: 1, allowExitOnIdle: true }));
    const reported: unknown[] = [];
    const orm = new RepositoryManager({ backend: next, onProvisionError: (_model, error) => reported.push(error) });
    const converted = orm.define({ name: MODEL, properties: { n: integer(), title: text(), embedding: vector({ dimensions: 3 }) }, indexes: [{ name: "near", fields: ["embedding"], vector: {} }] });
    await orm.ready();
    expect(await rows(next)).toEqual(before);
    expect((await converted.all().nearest("embedding", [1e-6, 0.5, 0.125], { limit: 1 }))[0]!.score).toBeCloseTo(1, 6);
    expect(reported).toEqual([]);
  });

  live("prints every 32-bit value as the stored form does", async (backend) => {
    const random = seededRandom(3);
    const bits = new Uint32Array(1);
    const single = new Float32Array(bits.buffer);
    const values: number[] = [];
    while (values.length < 24_000) {
      bits[0] = Math.floor(random() * 2 ** 32);
      if (Number.isFinite(single[0])) values.push(single[0]!);
      values.push((random() - 0.5) / 10, Math.floor(random() * 1e6) / 1024, 2 ** Math.floor(random() * 250 - 125));
    }
    const orm = new RepositoryManager({ backend });
    const docs = orm.define({ name: MODEL, properties: { embedding: vector({ dimensions: 1000 }) } });
    await orm.ready();
    for (let i = 0; i < 24; i++) docs.save(docs.createInstance({ uuid: `v${i}`, embedding: values.slice(i * 1000, i * 1000 + 1000) }));
    await docs.persist();
    for (const row of await rows(backend)) expect(row.embedding).toBe(formatVector(values.slice(Number(String(row.uuid).slice(1)) * 1000).slice(0, 1000)));
  });

  live("reads the numbers a driver's own type parser makes of it", async (backend) => {
    const { docs } = await open(backend);
    await docs.create({ uuid: "a", embedding: [0.1, 1e-7, 3] });
    const client = new pg.Client({ connectionString: process.env.PG_URL });
    await client.connect();
    try {
      const [{ oid }] = (await client.query("SELECT oid FROM pg_type WHERE typname = 'vector'")).rows;
      client.setTypeParser(oid, (value: string) => JSON.parse(value) as number[]);
      const parsed = await open(new PostgresBackend({ query: (text, params) => client.query(text, params) }));
      expect((await parsed.docs.get("a"))!.embedding).toEqual([0.1, 1e-7, 3]);
      expect(await parsed.docs.all().nearest("embedding", [0.1, 0, 3])).toHaveLength(1);
    } finally {
      await client.end();
    }
  });

  live("says when a field's dimensions were changed under its column", async (backend) => {
    await open(backend);
    const reported: unknown[] = [];
    const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => reported.push(error) });
    orm.define({ name: MODEL, properties: { embedding: vector({ dimensions: 4 }) } });
    await orm.ready();
    expect(reported.map(String)).toEqual([expect.stringMatching(/"embedding".*declared with 4 dimensions.*vectors of 3/)]);
  });

  live("follows a table it doesn't provision", async (backend) => {
    await open(backend);
    const pool = new pg.Pool({ connectionString: process.env.PG_URL, max: 1, allowExitOnIdle: true });
    const own = new RepositoryManager({ backend: new PostgresBackend(pool, undefined, { ensureSchema: false }) });
    const docs = own.define({ name: MODEL, properties: { embedding: vector({ dimensions: 3 }) } });
    await docs.create({ uuid: "a", embedding: [1e-5, 2, 3] });
    expect((await docs.all().filter(eq("embedding", "[0.00001,2,3]" as never)).list()).map((doc) => doc.uuid)).toEqual(["a"]);
  });
});

describe("in a migration", () => {
  const TYPE = vectorType(3);
  const migrate = async (backend: Backend, up: Migration["up"], before = {}, after = {}) => {
    const { docs } = await open(backend, [], before);
    for (const [n, embedding] of VALUES.entries()) {
      const others = { second: embedding.map((value) => value / 2), listed: embedding.map((value) => value + 0), encoded: embedding, title: "[1,2,3]" };
      docs.save(docs.createInstance({ uuid: `v${n}`, n, embedding, ...others } as never));
    }
    await docs.persist();
    const orm = new RepositoryManager({ backend });
    orm.define({ name: MODEL, properties: { n: integer(), ...after } });
    await orm.migrate([{ name: "0001", up }]);
    return rows(backend);
  };
  const second = { second: vector({ dimensions: 3 }) };

  onEveryEngine(engines, "it is added, filled, copied, renamed and dropped", (backend) =>
    migrate(
      backend,
      (m) => {
        m.addField(MODEL, "filled", TYPE, { fill: "[1e-5,2,3]" });
        m.addField(MODEL, "copied", TYPE);
        m.copyField(MODEL, "embedding", "copied", TYPE);
        m.renameField(MODEL, "second", "renamed", TYPE);
        m.addField(MODEL, "plain", "text");
        m.copyField(MODEL, "embedding", "plain", "text", { fromType: TYPE });
        m.dropField(MODEL, "embedding");
      },
      second,
      { title: text(), filled: vector({ dimensions: 3 }), copied: vector({ dimensions: 3 }), renamed: vector({ dimensions: 3 }), plain: text() }
    )
  );

  onEveryEngine(engines, "it becomes text, and is read from text, an array and JSON", (backend) =>
    migrate(
      backend,
      (m) => {
        for (const [from, type] of [["title", "text"], ["listed", "array"], ["encoded", "json"]] as const) {
          m.addField(MODEL, `${from}Vector`, TYPE);
          m.copyField(MODEL, from, `${from}Vector`, TYPE, { fromType: type });
        }
        m.retypeField(MODEL, "embedding", TYPE, "text");
      },
      { listed: array<number>(), encoded: json() },
      {
        ...{ embedding: text(), title: text(), listed: array<number>(), encoded: json() },
        ...{ titleVector: vector({ dimensions: 3 }), listedVector: vector({ dimensions: 3 }), encodedVector: vector({ dimensions: 3 }) }
      }
    )
  );

  onEveryEngine(engines, "it is renamed over a window in which both builds write", async (backend) => {
    const rename: Migration = { name: "0001", schemaVersion: 2, up: (m) => m.renameField(MODEL, "embedding", "vec", TYPE) };
    const older = await open(backend);
    for (const [n, embedding] of VALUES.entries()) older.docs.save(older.docs.createInstance({ uuid: `v${n}`, n, embedding }));
    await older.docs.persist();
    const newer = (minSupportedSchemaVersion: number) => {
      const orm = new RepositoryManager({ backend, schema: { schemaVersion: 2, minSupportedSchemaVersion } });
      const properties = { n: integer(), title: text(), vec: vector({ dimensions: 3 }), embedding: vector({ dimensions: 3, deprecatedSince: 2, mirrors: "vec" }) };
      return { orm, docs: orm.define({ name: MODEL, properties }) };
    };
    const during = newer(1);
    await during.orm.ready();
    await during.orm.migrate([rename]);
    await during.docs.patch("v0", { vec: [1e-5, 0, 1] });
    await older.docs.patch("v1", { embedding: [2e-5, 0, 1] });
    const near = async (docs: typeof during.docs) => (await docs.all().nearest("vec", [2e-5, 0, 1], { limit: 2 })).map((hit) => hit.record.uuid);
    const out: unknown[] = [await rows(backend), await near(during.docs)];
    const after = newer(2);
    await after.orm.ready();
    await after.orm.migrate([rename], { applyContracts: true });
    out.push(await rows(backend), await near(after.docs));
    return out;
  });

  onEveryEngine(engines, "a model is created with one", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const docs = orm.define({ name: MODEL, properties: { embedding: vector({ dimensions: 3 }) } });
    await orm.migrate([{ name: "0001", up: (m) => m.createModel(MODEL, [{ name: "embedding", type: TYPE }]) }]);
    await docs.create({ uuid: "a", embedding: [1e-5, 2, 3] });
    return rows(backend);
  }, undefined, { "Postgres (pg-mem)": "pg-mem can't run CREATE TABLE IF NOT EXISTS for a table that exists" });

  live("a new column is native, and a native one that becomes text is text", async (backend, query) => {
    const up: Migration["up"] = (m) => (m.addField(MODEL, "added", TYPE), m.retypeField(MODEL, "embedding", TYPE, "text"));
    await migrate(backend, up, {}, { title: text(), embedding: text(), added: vector({ dimensions: 3 }) });
    expect([await typeOf(query, "added"), await typeOf(query, "embedding")]).toEqual([expect.stringMatching(/vector\(3\)$/), "text"]);
  });
});

it("a field of other dimensions can't stand in for one in a rename", () => {
  const properties = { vec: vector({ dimensions: 4 }), embedding: vector({ dimensions: 3, deprecatedSince: 2, mirrors: "vec" }) };
  expect(() => new RepositoryManager({ backend: new InMemoryBackend() }).define({ name: MODEL, properties })).toThrow(/vector\(3\).*mirrors "vec" \(vector\(4\)\)/);
});

it("a new SQLite table has its vectors last, behind what a search of their copies reads", async () => {
  const db = new DatabaseSync(":memory:");
  await open(new SQLiteBackend(db), [{ name: "near", fields: ["embedding"], vector: { portable: "compact" } }], { later: text() });
  const columns = db.prepare(`SELECT name FROM pragma_table_info('${MODEL}')`).all().map((column) => column.name);
  expect(columns).toEqual(["uuid", "n", "title", "later", "__vec_embedding", "_extra", "embedding"]);
});
