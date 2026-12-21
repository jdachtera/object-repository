/**
 * Give each test file a Postgres schema and a MySQL database of its own, so the files that use the live
 * servers run in parallel rather than one at a time under one global lock (`exclusiveLiveDbs`).
 *
 * A Vitest setup file: it runs before the test file is imported, so `PG_URL` / `MYSQL_URL` already name
 * the file's own schema and database when the file reads them — at module load, inside a hook, or for a
 * second pool standing in for another process. The library reads and writes `current_schema()` and
 * `DATABASE()` only, its bookkeeping tables (`_object_repository_*`) included, so two files can't see
 * each other's tables. Both are dropped when the file ends.
 *
 * Where a server can't be reached, or won't let the test user create a schema (Postgres) or a database
 * named `zt_…` (MySQL: grant it once, `GRANT ALL ON \`zt\_%\`.* TO 'test'@'%'`), that engine's URL is left
 * as it was and `exclusiveLiveDbs` takes its global lock. Mongo needs nothing: every file already uses
 * databases of its own.
 */
import { afterAll } from "vitest";

// The URLs as the run was started with: a worker process that runs several files keeps its environment,
// and each file's own URLs are put back when it ends (below), but take no chances.
process.env.LIVE_BASE_PG_URL ??= process.env.PG_URL ?? "";
process.env.LIVE_BASE_MYSQL_URL ??= withPublicKeyRetrieval(process.env.MYSQL_URL ?? "");
const PG_URL = process.env.LIVE_BASE_PG_URL || "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.LIVE_BASE_MYSQL_URL || withPublicKeyRetrieval("mysql://test:test@127.0.0.1:3306/test");

/**
 * The test servers run without TLS, and MySQL 8's default `caching_sha2_password` then needs the
 * server's RSA key, which mysql2 3.27 no longer fetches unless asked. A test server on localhost (or a
 * CI service container) is the case the option is for; a production URL should use TLS instead.
 */
function withPublicKeyRetrieval(url: string): string {
  if (!url) return url;
  const parsed = new URL(url);
  if (!parsed.searchParams.has("allowPublicKeyRetrieval")) parsed.searchParams.set("allowPublicKeyRetrieval", "true");
  return parsed.toString();
}

/** A name no other file (or concurrent run) uses: this process, the time, and some randomness. */
const name = `zt_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
const cleanups: Array<() => Promise<void>> = [];

async function isolatePostgres(): Promise<void> {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: PG_URL, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.query(`CREATE SCHEMA "${name}"`);
    // Shared by every file's schema: left to the first test needing it, it would live in that file's own
    // schema and vanish with it. A server without pgvector refuses, and the tests that need it skip.
    await client.query("CREATE EXTENSION IF NOT EXISTS vector SCHEMA public").catch(() => {});
  } catch {
    await client.end().catch(() => {});
    return; // unreachable, or not allowed: the shared schema, under the lock
  }
  await client.end().catch(() => {});
  const url = new URL(PG_URL);
  url.searchParams.set("options", `-c search_path=${name}`);
  process.env.PG_URL = url.toString();
  process.env.PG_ISOLATED = "1";
  cleanups.push(async () => {
    const dropper = new pg.Client({ connectionString: PG_URL, connectionTimeoutMillis: 1500 });
    await dropper.connect();
    await dropper.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    await dropper.end();
  });
}

async function isolateMySql(): Promise<void> {
  const { createConnection } = await import("mysql2/promise");
  let connection: Awaited<ReturnType<typeof createConnection>>;
  try {
    connection = await createConnection({ uri: MYSQL_URL, connectTimeout: 1500 });
  } catch {
    return; // unreachable
  }
  try {
    await connection.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  } catch {
    await connection.end().catch(() => {});
    return; // no grant on zt_%: the shared database, under the lock
  }
  await connection.end().catch(() => {});
  const url = new URL(MYSQL_URL);
  url.pathname = `/${name}`;
  process.env.MYSQL_URL = url.toString();
  process.env.MYSQL_ISOLATED = "1";
  cleanups.push(async () => {
    const dropper = await createConnection({ uri: MYSQL_URL, connectTimeout: 1500 });
    await dropper.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await dropper.end();
  });
}

// Only where a live run was asked for: the offline (pre-commit) run sets no URL and skips these suites.
if (process.env.PG_URL || process.env.MYSQL_URL || process.env.REQUIRE_LIVE_DBS) {
  if (process.env.MYSQL_URL) process.env.MYSQL_URL = MYSQL_URL; // with the key option, isolated or not
  await Promise.all([isolatePostgres(), isolateMySql()]);
  afterAll(async () => {
    await Promise.all(cleanups.map((cleanup) => cleanup().catch(() => {})));
    const restore = (key: string, base: string | undefined) => {
      if (base) process.env[key] = base;
      else delete process.env[key];
    };
    restore("PG_URL", process.env.LIVE_BASE_PG_URL);
    restore("MYSQL_URL", process.env.LIVE_BASE_MYSQL_URL);
    delete process.env.PG_ISOLATED;
    delete process.env.MYSQL_ISOLATED;
  });
}
