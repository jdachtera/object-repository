/**
 * A local benchmark: the common operations, timed on each engine this machine can reach.
 *
 *   pnpm bench                       # in memory and SQLite (in a temp file)
 *   PG_URL=… MYSQL_URL=… MONGO_URL=… pnpm bench
 *   BENCH_ROWS=20000 pnpm bench      # more rows (default 5000)
 *
 * It imports the built package, as an application would (`pnpm bench` builds first). Each engine gets
 * fresh tables, prefixed `bench_`, which it drops at the end. Reads go to the store every time
 * (`readThrough: true`), so a repeated query is timed, not the cache. Numbers depend on the machine and on the
 * server's own settings: compare runs on one machine, before and after a change. Not run in CI.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { RepositoryManager, InMemoryBackend, text, integer, relationToOne, eq, gt, between, op } from "../dist/index.js";
import { SQLiteBackend } from "../dist/backends/sqlite/index.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const ROWS = Number(process.env.BENCH_ROWS ?? 5000);
const READS = 200;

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
  for (const table of ["bench_orders", "bench_users"]) await run(`DROP TABLE IF EXISTS ${table}`);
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
