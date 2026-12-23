/**
 * How a nearest-vector search runs on Postgres with pgvector: which plan it gets, what it does to the
 * transaction and the settings of the connection it runs on, and what it does where pgvector's 32-bit
 * arithmetic, or its index, can't hold a value that `vector()` takes.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { seededRandom } from "../testing/random.testutil.js";
import { requireLiveDb } from "../testing/liveDb.testutil.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { integer, vector } from "../properties/factories.js";
import { gte } from "../expressions/index.js";
import { PostgresBackend, type PgClient } from "./sql/PostgresBackend.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { VectorMetric } from "../core/vector.js";

const engines = useEngines("vs_");
const MODEL = "vs_docs";
const METRICS: VectorMetric[] = ["cosine", "dot", "euclidean"];
const NEAR: IndexDecl = { name: "near", fields: ["embedding"], vector: {} };

const random = seededRandom(9);
const vectorOf = (dimensions: number, scale = 1) => Array.from({ length: dimensions }, () => (random() - 0.5) * scale);

async function open(backend: Backend, dimensions: number, indexes: IndexDecl[] = [NEAR]) {
  const reported: string[] = [];
  const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => reported.push(String(error)) });
  const docs = orm.define({ name: MODEL, properties: { n: integer(), embedding: vector({ dimensions }) }, indexes });
  await orm.ready();
  return { orm, docs, reported };
}

let available = false;
beforeAll(async () => {
  const client = new pg.Client({ connectionString: process.env.PG_URL, connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    available = (await client.query("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'")).rows.length > 0;
    await client.end();
  } catch (error) {
    requireLiveDb(error);
  }
});

const closing: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close(); // one left in a transaction would hold its locks
});

/** A case on Postgres with pgvector, alone on it and with the fixture's tables gone. */
const live = (title: string, run: () => Promise<void>) =>
  it(title, async (ctx) => {
    await engines.exclusive("Postgres", async () => {
      if (!available || !(await engines.list.find((engine) => engine.name === "Postgres")!.open())) return ctx.skip("no Postgres with pgvector");
      await run();
    });
  }, 120_000);

const connect = async () => {
  const client = new pg.Client({ connectionString: process.env.PG_URL });
  await client.connect();
  closing.push(() => client.end().catch(() => {}));
  return client;
};
/** A client with `query` alone: one connection, which the library and the application share. */
const bare = (client: pg.Client): PgClient => ({ query: (text, params) => client.query(text, params) });

describe("through an index", () => {
  /** A pool of one connection that also keeps each search's plan, as the search itself gets it. */
  async function planned() {
    const client = await connect();
    const plans: Array<{ plan: string; candidates: number }> = [];
    const query: PgClient["query"] = async (text, params) => {
      if (text.includes("__distance")) {
        const plan = await client.query(`EXPLAIN ${text}`, params);
        const [{ ef }] = (await client.query("SELECT current_setting('hnsw.ef_search', true) AS ef")).rows;
        plans.push({ plan: plan.rows.map((row) => String(row["QUERY PLAN"])).join("\n"), candidates: Number(ef) });
      }
      return client.query(text, params);
    };
    return { plans, backend: new PostgresBackend({ query, connect: async () => ({ query }) }) };
  }

  live("reads it for a large limit too, and finds every match of a strict filter", async () => {
    const { plans, backend } = await planned();
    const { docs } = await open(backend, 16);
    for (let n = 0; n < 1500; n++) docs.save(docs.createInstance({ uuid: `d${n}`, n, embedding: vectorOf(16) }));
    await docs.persist();
    for (const limit of [10, 100, 300]) expect(await docs.all().nearest("embedding", vectorOf(16), { limit })).toHaveLength(limit);
    expect(plans).toHaveLength(3);
    for (const { plan } of plans) expect(plan).toMatch(/Index Scan using vs_docs_near/);
    expect(plans.map((entry) => entry.candidates)).toEqual([100, 400, 1000]);

    const strict = docs.all().filter(gte("n", 1380));
    const exact = await strict.nearest("embedding", vectorOf(16), { limit: 150, exact: true });
    expect(exact).toHaveLength(120);
    expect(await strict.nearest("embedding", vectorOf(16), { limit: 150 })).toHaveLength(120);

    plans.length = 0;
    for (const candidates of [50, 700, 5000]) await docs.all().nearest("embedding", vectorOf(16), { candidates });
    expect(plans.map((entry) => entry.candidates)).toEqual([100, 700, 1000]);
  });

  live("reads one of 16-bit numbers for more than 2,000 dimensions", async () => {
    const { plans, backend } = await planned();
    const { docs, reported } = await open(backend, 2100);
    for (let n = 0; n < 30; n++) docs.save(docs.createInstance({ uuid: `d${n}`, n, embedding: vectorOf(2100) }));
    await docs.persist();
    const query = vectorOf(2100);
    const through = await docs.all().nearest("embedding", query, { limit: 10 });
    expect([reported, plans.map(({ plan }) => /Index Scan using vs_docs_near/.test(plan))]).toEqual([[], [true]]);
    expect(through.map((hit) => hit.score)).toEqual((await docs.all().nearest("embedding", query, { limit: 10, exact: true })).map((hit) => hit.score));
  });
});

describe("on a connection it shares", () => {
  const settings = async (client: pg.Client) =>
    (await client.query("SELECT current_setting('enable_seqscan') AS seqscan, current_setting('hnsw.ef_search') AS ef, current_setting('hnsw.iterative_scan') AS iterative")).rows[0];

  async function seeded(client: pg.Client) {
    const opened = await open(new PostgresBackend(bare(client)), 4);
    for (let n = 0; n < 20; n++) opened.docs.save(opened.docs.createInstance({ uuid: `d${n}`, n, embedding: vectorOf(4) }));
    await opened.docs.persist();
    return opened;
  }
  const stored = async (client: pg.Client) => Number((await client.query(`SELECT n FROM ${MODEL} WHERE uuid = 'd1'`)).rows[0].n);

  live("leaves a transaction of the application's own open, with its settings", async () => {
    const client = await connect();
    const { docs } = await seeded(client);
    const before = await settings(client);
    await client.query("BEGIN");
    await client.query("SET LOCAL hnsw.ef_search = 77");
    await client.query(`UPDATE ${MODEL} SET n = 100 WHERE uuid = 'd1'`);
    expect(await docs.all().nearest("embedding", vectorOf(4), { limit: 5 })).toHaveLength(5);
    expect(await settings(client)).toEqual({ ...before, ef: "77" });
    await client.query("ROLLBACK");
    expect(await stored(client)).toBe(1);

    // And none is left behind where there was none.
    expect(await docs.all().nearest("embedding", vectorOf(4), { limit: 5 })).toHaveLength(5);
    expect(await settings(client)).toEqual(before);
    await client.query(`UPDATE ${MODEL} SET n = 5 WHERE uuid = 'd1'`);
    await client.query("ROLLBACK");
    expect(await stored(client)).toBe(5);
  });

  live("leaves another flow's orm.transaction to its own end", async () => {
    const client = await connect();
    const { orm, docs } = await seeded(client);
    let open!: () => void;
    let resume!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    const resumed = new Promise<void>((resolve) => (resume = resolve));
    const failing = orm.transaction(async (tx) => {
      await tx.repository<typeof docs>(MODEL).patch("d1", { n: 100 });
      open();
      await resumed;
      throw new Error("payment failed");
    });
    const failure = failing.catch((error: Error) => error.message);
    await opened;
    await docs.all().nearest("embedding", vectorOf(4), { limit: 5 });
    resume();
    expect(await failure).toBe("payment failed");
    expect(await stored(client)).toBe(1);
  });

  live("doesn't mix with writes started at the same time", async () => {
    const client = await connect();
    const { orm, docs } = await seeded(client);
    const before = await settings(client);
    const search = () => docs.all().nearest("embedding", vectorOf(4), { limit: 5 });
    const rolledBack = orm.transaction(async (tx) => {
      await tx.repository<typeof docs>(MODEL).patch("d1", { n: 100 });
      await search();
      throw new Error("rolled back");
    }).catch(() => {});
    const [first, second, , third] = await Promise.all([search(), search(), rolledBack, search()]);
    for (const hits of [first, second, third]) expect(hits).toHaveLength(5);
    expect(await stored(client)).toBe(1);
    expect(await settings(client)).toEqual(before);
  });

  live("keeps the settings of the transaction it is part of", async () => {
    const pool = new pg.Pool({ connectionString: process.env.PG_URL, max: 2 });
    closing.push(() => pool.end());
    await seeded(await connect());
    const backend = new PostgresBackend(pool);
    const { docs } = await open(backend, 4);
    await backend.transaction(async (tx) => {
      const scoped = tx as PostgresBackend;
      await scoped.patch(MODEL, "d1", { n: { kind: "set", value: 100 } }, SYSTEM_CONTEXT);
      const plan = { model: MODEL, where: gte("n", 100).serialize(), order: [], paging: { start: 0 } };
      expect(await scoped.vectorSearch(plan, { field: "embedding", vector: vectorOf(4), metric: "cosine", limit: 5, exact: false }, SYSTEM_CONTEXT)).toHaveLength(1);
      expect(await scoped.raw({ sql: "SELECT current_setting('enable_seqscan') AS seqscan", params: [] }, SYSTEM_CONTEXT)).toEqual([{ seqscan: "on" }]);
    }, SYSTEM_CONTEXT);
    expect((await docs.get("d1"))!.n).toBe(100);
  });
});

describe("several at once in one transaction", () => {
  const SETTINGS = { sql: "SELECT current_setting('enable_seqscan') AS seqscan, current_setting('hnsw.ef_search', true) AS ef, current_setting('hnsw.iterative_scan', true) AS iterative", params: [] };

  for (const [kind, connection] of [
    ["a pool", async () => new pg.Pool({ connectionString: process.env.PG_URL, max: 2 })],
    ["one connection", async () => bare(await connect())]
  ] as const) {
    live(`run each under its own settings, and leave the transaction its own [${kind}]`, async () => {
      const client = (await connection()) as PgClient & { end?(): Promise<void> };
      closing.push(async () => client.end?.());
      // What each search runs under, as its own connection has it.
      const under: string[] = [];
      const noting = (query: PgClient["query"]): PgClient["query"] => async (text, params) => {
        if (text.includes("__distance")) under.push(String((await query("SELECT current_setting('hnsw.ef_search', true) AS ef", [])).rows[0]!.ef));
        return query(text, params);
      };
      const query = noting((text, params) => client.query(text, params));
      const connect = client.connect && (async () => {
        const taken = (await client.connect!())!;
        return { query: noting((text, params) => taken.query(text, params)), release: () => taken.release?.() };
      });
      const backend = new PostgresBackend(connect ? { query, connect } : { query });
      const { docs } = await open(backend, 4);
      for (let n = 0; n < 400; n++) docs.save(docs.createInstance({ uuid: `d${n}`, n, embedding: vectorOf(4) }));
      await docs.persist();
      await backend.transaction(async (tx) => {
        const scoped = tx as PostgresBackend;
        const before = await scoped.raw(SETTINGS, SYSTEM_CONTEXT);
        const search = (limit: number, via = scoped) =>
          via.vectorSearch({ model: MODEL, where: { type: "all" }, order: [], paging: { start: 0 } }, { field: "embedding", vector: vectorOf(4), metric: "cosine", limit, exact: false }, SYSTEM_CONTEXT);
        under.length = 0;
        // On one connection a search from outside the transaction is in it too.
        const hits = await Promise.all([search(5), search(200), search(30), ...(connect ? [] : [search(150, backend)])]);
        expect(hits.map((found) => found!.length)).toEqual(connect ? [5, 200, 30] : [5, 200, 30, 150]);
        expect(under).toEqual(connect ? ["100", "800", "120"] : ["100", "800", "120", "600"]);
        expect(await scoped.raw(SETTINGS, SYSTEM_CONTEXT)).toEqual(before);
        const failing = search(5).then(() => scoped.raw({ sql: "SELECT 1/0", params: [] }, SYSTEM_CONTEXT));
        await expect(Promise.all([failing, search(5)])).rejects.toThrow(/division by zero/);
        throw new Error("rolled back");
      }, SYSTEM_CONTEXT).catch((error: Error) => expect(error.message).toBe("rolled back"));
      expect(await docs.all().nearest("embedding", vectorOf(4), { limit: 5 })).toHaveLength(5);
    });
  }
});

onEveryEngine(engines, "an exact search is right for lengths whose squares 32 bits can't hold", async (backend) => {
  const out: Record<string, unknown> = {};
  const { docs } = await open(backend, 4, []);
  const add = (group: string, scale: number, count = 12) => {
    for (let i = 0; i < count; i++) docs.save(docs.createInstance({ uuid: `${group}${i}`, n: group.length, embedding: [1, 2, 3, 4].map((k) => Math.sin(i * k + k) * scale) }));
  };
  const search = async (scale: number, metric: VectorMetric) =>
    (await docs.all().nearest("embedding", [1, -2, 0.5, 1].map((value) => value * scale), { exact: true, metric, limit: 4 })).map((hit) => hit.record.uuid);
  add("ordinary", 1);
  docs.save(docs.createInstance({ uuid: "zero", embedding: [0, 0, 0, 0] }));
  for (const [group, scale] of [["tiny", 1e-30], ["huge", 1e25]] as const) {
    add(group, scale);
    await docs.persist();
    // The odd vectors among ordinary ones, and a query as odd as they are.
    for (const metric of METRICS) out[`${group} ${metric}`] = [await search(1, metric), await search(scale, metric)];
  }
  return out;
});

describe("a value the index can't hold", () => {
  const WIDE = 2100; // over 2,000 dimensions the index is of 16-bit numbers
  const big = Array.from({ length: WIDE }, (_, i) => (i === 0 ? 70_000 : 1));

  live("costs the index, not the model", async () => {
    const client = await connect();
    const plain = await open(new PostgresBackend(bare(client)), WIDE, []);
    await plain.docs.create({ uuid: "big", n: 1, embedding: big });
    const indexed = await open(new PostgresBackend(bare(client)), WIDE, [{ name: "near", fields: ["embedding"], vector: { metric: "dot" } }]);
    expect(indexed.reported).toEqual([expect.stringMatching(/"near".*wasn't built.*65,520/s)]);
    await indexed.docs.create({ uuid: "small", n: 2, embedding: big.map(() => 1) });
    expect((await indexed.docs.all().nearest("embedding", big)).map((hit) => hit.record.uuid)).toEqual(["big", "small"]);
    // In a transaction, where a failed statement would end it, too.
    await indexed.orm.migrate([{ name: "0001", up: (m) => m.addField(MODEL, "later", "text") }]);
    expect(await indexed.docs.all().count()).toBe(2);
  });

  live("nor does a vector of another length, in a column of text", async () => {
    const client = await connect();
    await client.query(`CREATE TABLE ${MODEL} (uuid text COLLATE "C" PRIMARY KEY, n bigint, embedding text COLLATE "C", _extra text COLLATE "C")`);
    await client.query(`INSERT INTO ${MODEL} VALUES ('old', 1, '[1,2,3]', NULL)`);
    const { docs, reported } = await open(new PostgresBackend(bare(client)), 4);
    expect(reported).toEqual([expect.stringMatching(/"near".*wasn't built.*number of dimensions/s)]);
    expect((await docs.all().list()).map((doc) => doc.uuid)).toEqual(["old"]);
  });
});

describe("the extension", () => {
  /** A database of its own: the extension belongs to the whole of one. */
  async function alone(run: (pool: pg.Pool, url: URL) => Promise<void>) {
    const admin = await connect();
    const name = `zt_vs_${process.pid}_${Date.now().toString(36)}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(process.env.PG_URL!);
    url.pathname = `/${name}`;
    url.search = "";
    const pool = new pg.Pool({ connectionString: url.toString() });
    try {
      await run(pool, url);
    } finally {
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
    }
  }

  live("can be in a schema of any name", () =>
    alone(async (pool) => {
      await pool.query(`CREATE SCHEMA "my-ext's ""?"`);
      await pool.query(`CREATE EXTENSION vector SCHEMA "my-ext's ""?"`);
      const { docs, reported } = await open(new PostgresBackend(pool), 4);
      await docs.create({ uuid: "a", embedding: [1, 2, 3, 4] });
      expect(await docs.all().nearest("embedding", [1, 2, 3, 4])).toMatchObject([{ record: { uuid: "a" } }]);
      expect(await docs.all().nearest("embedding", [1, 2, 3, 4], { exact: true })).toHaveLength(1);
      expect(reported).toEqual([]);
    }));

  live("is created with the first vector column, outside the application's own schema", () =>
    alone(async (pool, url) => {
      await pool.query("CREATE SCHEMA tenant");
      url.searchParams.set("options", "-c search_path=tenant");
      const own = new pg.Pool({ connectionString: url.toString() });
      try {
        const backend = new PostgresBackend(own);
        const orm = new RepositoryManager({ backend });
        // Created in a migration that fails, it is gone again, and what the backend knows of it with it.
        const create = (m: { createModel(model: string, fields: Array<{ name: string; type: string }>): void }) => m.createModel(MODEL, [{ name: "embedding", type: "vector(4)" }]);
        const failure = await orm.migrate([{ name: "0001", up: (m) => (create(m), m.sql("SELECT 1 / 0")) }]).catch((error: Error) => error.message);
        expect(failure).toMatch(/division by zero/);
        const where = async () => (await pool.query("SELECT extnamespace::regnamespace::text AS schema FROM pg_extension WHERE extname = 'vector'")).rows;
        expect(await where()).toEqual([]);

        const { docs } = await open(backend, 4);
        await docs.create({ uuid: "a", embedding: [1, 2, 3, 4] });
        expect(await docs.all().nearest("embedding", [1, 2, 3, 4])).toHaveLength(1);
        expect(await where()).toEqual([{ schema: "public" }]);
        const column = "SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'tenant.vs_docs'::regclass AND attname = 'embedding'";
        expect((await pool.query(column)).rows).toEqual([{ type: "vector(4)" }]);
      } finally {
        await own.end();
      }
    }));
});
