/**
 * A local benchmark: the common operations, timed on each engine this machine can reach.
 *
 *   pnpm bench                       # in memory and SQLite (in a temp file)
 *   PG_URL=… MYSQL_URL=… MONGO_URL=… pnpm bench
 *   BENCH_ROWS=20000 pnpm bench      # more rows (default 5000)
 *   BENCH_DIMENSIONS=1536 pnpm bench # longer vectors (default 384)
 *
 * A local MySQL 8 without TLS needs `?allowPublicKeyRetrieval=true` on MYSQL_URL (mysql2 3.27+).
 *
 * Sync is timed with each engine as the server's store (`BackendSyncTarget`): one device pushes its
 * writes, a second pulls them, then a round trip of 100 edits.
 *
 * Searches run over up to 2,000 chunks of 40 words and a random vector each, with a text and a vector index
 * that are both `portable`: through the index an engine has of its own (Postgres with pgvector: HNSW), else
 * through what the library keeps.
 *
 * It imports the built package, as an application would (`pnpm bench` builds first). Each engine gets
 * fresh tables, prefixed `bench_`, which it drops at the end. Reads go to the store every time
 * (`readThrough: true`), so a repeated query is timed, not the cache. Numbers depend on the machine and on the
 * server's own settings: compare runs on one machine, before and after a change. Not run in CI.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { RepositoryManager, InMemoryBackend, SYSTEM_CONTEXT, text, integer, vector, relationToOne, eq, gt, between, op } from "../dist/index.js";
import { SQLiteBackend } from "../dist/backends/sqlite/index.js";
import { SyncBackend, BackendSyncTarget } from "../dist/sync/index.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const ROWS = Number(process.env.BENCH_ROWS ?? 5000);
const READS = 200;
const DIMENSIONS = Number(process.env.BENCH_DIMENSIONS ?? 384);

interface Engine {
  name: string;
  open(): Promise<{ backend: unknown; close(): Promise<void> }>;
}

const engines: Engine[] = [
  { name: "memory", open: async () => ({ backend: new InMemoryBackend(), close: async () => {} }) },
  {
    name: "sqlite",
    open: async () => {
      const dir = mkdtempSync(joinPath(tmpdir(), "orm-bench-"));
      const db = new DatabaseSync(joinPath(dir, "bench.db"));
      return { backend: new SQLiteBackend(db), close: async () => (db.close(), rmSync(dir, { recursive: true, force: true })) };
    }
  }
];

if (process.env.PG_URL) {
  engines.push({
    name: "postgres",
    open: async () => {
      const { default: pg } = await import("pg");
      const { PostgresBackend } = await import("../dist/backends/sql/PostgresBackend.js");
      const pool = new pg.Pool({ connectionString: process.env.PG_URL });
      await dropTables((sql) => pool.query(sql));
      return { backend: new PostgresBackend(pool), close: async () => (await dropTables((sql) => pool.query(sql)), await pool.end()) };
    }
  });
}
if (process.env.MYSQL_URL) {
  engines.push({
    name: "mysql",
    open: async () => {
      const { createPool } = await import("mysql2/promise");
      const { MySqlBackend } = await import("../dist/backends/sql/MySqlBackend.js");
      const pool = createPool({ uri: process.env.MYSQL_URL });
      await dropTables((sql) => pool.query(sql));
      return { backend: new MySqlBackend(pool), close: async () => (await dropTables((sql) => pool.query(sql)), await pool.end()) };
    }
  });
}
if (process.env.MONGO_URL) {
  engines.push({
    name: "mongo",
    open: async () => {
      const { MongoClient } = await import("mongodb");
      const { MongoBackend } = await import("../dist/backends/mongo/index.js");
      const client = await new MongoClient(process.env.MONGO_URL!).connect();
      const db = client.db("orm_bench");
      await db.dropDatabase();
      return { backend: new MongoBackend(db as never), close: async () => (await db.dropDatabase(), await client.close()) };
    }
  });
}

async function dropTables(run: (sql: string) => Promise<unknown>): Promise<void> {
  for (const table of ["bench_chunks", "bench_orders", "bench_users", "__sync_changes__", "_object_repository_sequences"]) await run(`DROP TABLE IF EXISTS ${table}`);
}

/** The same numbers on every run and engine. */
function sequence(seed: number): () => number {
  return () => (seed = (seed * 48271) % 2147483647) / 2147483647;
}

async function time(fn: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await fn();
  return performance.now() - start;
}

async function bench(engine: Engine): Promise<Record<string, string>> {
  const { backend, close } = await engine.open();
  try {
    // Every read asks the store, as on a shared database: the caches would answer repeats from memory.
    const orm = new RepositoryManager({ backend: backend as never, readThrough: true });
    const users = orm.define({ name: "bench_users", properties: { name: text(), age: integer(), city: text() }, indexes: [{ fields: ["age"] }] });
    const orders = orm.define({ name: "bench_orders", properties: { buyer: relationToOne({ model: "bench_users" }), total: integer() } });
    await orm.ready();
    const out: Record<string, string> = {};
    const rate = (ms: number, n: number) => `${Math.round((n / ms) * 1000).toLocaleString("en")}/s`;
    const per = (ms: number, n: number) => `${(ms / n).toFixed(2)} ms`;

    out["insert (persist, batched)"] = rate(
      await time(async () => {
        for (let i = 0; i < ROWS; i++) users.save(users.createInstance({ uuid: `u${i}`, name: `user ${i}`, age: i % 90, city: `c${i % 50}` }));
        await users.persist();
      }),
      ROWS
    );
    const buyers = await users.all().filter(gt("age", -1)).slice(0, 100).list();
    out["insert with relation"] = rate(
      await time(async () => {
        for (let i = 0; i < ROWS; i++) orders.save(orders.createInstance({ uuid: `o${i}`, buyer: buyers[i % buyers.length]!, total: i % 1000 } as never));
        await orders.persist();
      }),
      ROWS
    );
    out["get by uuid"] = per(await time(async () => { for (let i = 0; i < READS; i++) await users.get(`u${(i * 37) % ROWS}`); }), READS);
    out["filter on index (eq)"] = per(await time(async () => { for (let i = 0; i < READS; i++) await users.all().filter(eq("age", i % 90)).list(); }), READS);
    out["range + sort + slice 20"] = per(await time(async () => { for (let i = 0; i < READS; i++) await users.all().filter(between("age", 10, 40)).sort("name").slice(0, 20).list(); }), READS);
    let pages = 0;
    const paging = await time(async () => {
      let page = await users.all().sort("age").page({ limit: 50 });
      for (pages = 1; pages < READS && page.hasMore; pages++) page = await users.all().sort("age").page({ limit: 50, after: page.nextCursor });
    });
    out["keyset page of 50"] = per(paging, pages);
    out["count (filtered)"] = per(await time(async () => { for (let i = 0; i < READS; i++) await users.all().filter(gt("age", i % 90)).count(); }), READS);
    out["groupBy + sum"] = per(await time(async () => { for (let i = 0; i < 20; i++) await orders.all().groupBy("buyer", (a) => ({ n: a.count(), total: a.sum("total") })); }), 20);
    out["patch inc"] = per(await time(async () => { for (let i = 0; i < READS; i++) await orders.patch(`o${i}`, { total: op.inc(1) }); }), READS);
    out["join 100 users × orders"] = per(await time(async () => { for (let i = 0; i < 10; i++) await users.all().filter(gt("age", -1)).slice(0, 100).join(orders.all(), { uuid: "buyer" }); }), 10);

    const chunks = orm.define({
      name: "bench_chunks",
      properties: { doc: integer(), body: text(), embedding: vector({ dimensions: DIMENSIONS }) },
      indexes: [
        { name: "body", fields: ["body"], text: true, portable: true },
        { name: "near", fields: ["embedding"], vector: { portable: "compact" } }
      ]
    });
    await orm.ready();
    const random = sequence(7);
    const CHUNKS = Math.min(ROWS, 2000);
    const embedding = () => Array.from({ length: DIMENSIONS }, () => random() - 0.5);
    // Some words in every tenth chunk, most in few.
    const word = () => `word${Math.floor(random() ** 3 * 3000)}`;
    out["insert chunk (text, vector)"] = rate(
      await time(async () => {
        for (let i = 0; i < CHUNKS; i++) {
          chunks.save(chunks.createInstance({ uuid: `k${i}`, doc: i % 20, body: Array.from({ length: 40 }, word).join(" "), embedding: embedding() }));
          if (i % 500 === 499) await chunks.persist();
        }
        await chunks.persist();
      }),
      CHUNKS
    );
    const searches = async (n: number, run: (i: number) => Promise<unknown>) => per(await time(async () => { for (let i = 0; i < n; i++) await run(i); }), n);
    out["nearest 10 (index)"] = await searches(20, () => chunks.all().nearest("embedding", embedding(), { limit: 10 }));
    out["nearest 10 (exact)"] = await searches(10, () => chunks.all().nearest("embedding", embedding(), { limit: 10, exact: true }));
    out["nearest 10, 1 doc of 20"] = await searches(20, (i) => chunks.all().filter(eq("doc", i % 20)).nearest("embedding", embedding(), { limit: 10 }));
    out["search 2 words (index)"] = await searches(20, (i) => chunks.all().search(`word${i} word${i + 1}`, { fields: ["body"], index: "body", limit: 10 }));

    // Sync, with this engine as the server's store: one device pushes its writes, another pulls them.
    const target = new BackendSyncTarget(backend as never);
    const device = (nodeId: string) => {
      const sync = new SyncBackend({ local: new InMemoryBackend(), remote: target, nodeId });
      const deviceOrm = new RepositoryManager({ backend: sync });
      return { sync, notes: deviceOrm.define({ name: "bench_notes", properties: { text: text(), n: integer() } }) };
    };
    const a = device("A");
    const b = device("B");
    const SYNC_ROWS = Math.min(ROWS, 2000);
    for (let i = 0; i < SYNC_ROWS; i++) a.notes.save(a.notes.createInstance({ uuid: `s${i}`, text: `note ${i}`, n: i }));
    await a.notes.persist();
    out["sync push (changes)"] = rate(await time(() => a.sync.reconcile(SYSTEM_CONTEXT)), SYNC_ROWS);
    out["sync pull (changes)"] = rate(await time(() => b.sync.reconcile(SYSTEM_CONTEXT)), SYNC_ROWS);
    for (let i = 0; i < 100; i++) await a.notes.patch(`s${i}`, { n: i + 1 });
    out["sync round trip, 100 edits"] = per(
      await time(async () => {
        await a.sync.reconcile(SYSTEM_CONTEXT);
        await b.sync.reconcile(SYSTEM_CONTEXT);
      }),
      1
    );
    return out;
  } finally {
    await close();
  }
}

const results: Record<string, Record<string, string>> = {};
for (const engine of engines) {
  process.stdout.write(`${engine.name}… `);
  try {
    results[engine.name] = await bench(engine);
    console.log("done");
  } catch (error) {
    console.log(`failed: ${(error as Error).message}`);
  }
}

const names = Object.keys(results);
const rows = names.length ? Object.keys(results[names[0]!]!) : [];
const width = Math.max(...rows.map((row) => row.length), 9);
console.log(`\n${ROWS} rows, Node ${process.version}\n`);
console.log(["operation".padEnd(width), ...names.map((name) => name.padStart(12))].join("  "));
for (const row of rows) console.log([row.padEnd(width), ...names.map((name) => (results[name]![row] ?? "").padStart(12))].join("  "));
