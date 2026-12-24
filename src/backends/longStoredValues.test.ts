/**
 * A text one user has stored that is too long for what a database does with everybody's. For an index of Postgres's, where it
 * was stored before the field had one: the model works without the index, whose operator is told; it isn't given up for
 * everybody. For MySQL to sort by: the records are sorted in memory.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import mysql from "mysql2/promise";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { IndexSpec } from "../core/Backend.js";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { MySqlBackend, type MySqlConnection } from "./sql/MySqlBackend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { requireLiveDb } from "../testing/liveDb.testutil.js";

const live = !!process.env.PG_URL || !!process.env.REQUIRE_LIVE_DBS;
let pool: pg.Pool | undefined;

beforeAll(async () => {
  if (!live) return;
  try {
    pool = new pg.Pool({ connectionString: process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test" });
    await pool.query("SELECT 1");
  } catch (error) {
    pool = undefined;
    requireLiveDb(error);
  }
});
afterAll(async () => {
  await pool?.end();
});

/** Nothing in it repeats, so that Postgres can't make it short. */
const incompressible = (length: number) => Array.from({ length }, (_, i) => String.fromCharCode(0x4e00 + ((i * 7919 + ((i * i) >> 3)) % 20_000))).join("");
const manyWords = Array.from({ length: 220_000 }, (_, i) => `w${i}`).join(" ");

const cases: Record<string, { body: string; index: IndexSpec; search?: true }> = {
  "an index over a text": { body: incompressible(4000), index: { name: "body", fields: [{ path: "body" }] } },
  "one over several": { body: incompressible(4000), index: { name: "both", fields: [{ path: "owner" }, { path: "body" }] } },
  "a text index": { body: manyWords, index: { name: "words", fields: [{ path: "body" }], text: true }, search: true }
};

describe.skipIf(!live)("a stored text that is too long for Postgres to build", () => {
  for (const [title, { body, index, search }] of Object.entries(cases)) {
    it(title, async (context) => {
      if (!pool) return context.skip();
      await pool.query(`DROP TABLE IF EXISTS "lsv_docs"`);
      const define = (indexes: IndexSpec[]) => {
        const told: string[] = [];
        const orm = new RepositoryManager({ backend: new PostgresBackend(pool!), onProvisionError: (_model, error) => told.push(String((error as Error).message)) });
        return { orm, told, docs: orm.define({ name: "lsv_docs", properties: { owner: text(), body: text() }, indexes: indexes as never }) };
      };
      const before = define([]);
      await before.orm.ready();
      await before.docs.create({ uuid: "mine", owner: "ann", body: "a quick fox" });
      await before.docs.create({ uuid: "long", owner: "mallory", body });

      const after = define([index]);
      await after.orm.ready();
      expect(after.told).toEqual([expect.stringMatching(new RegExp(`"${index.name}" on "lsv_docs" wasn't built: a stored value is too long`))]);
      expect((await after.docs.all().filter(eq("owner", "ann")).list()).map((doc) => doc.uuid)).toEqual(["mine"]);
      await after.docs.create({ uuid: "more", owner: "ann", body: "b" });
      const find = async () => (await after.docs.all().search("fox", { fields: ["body"], index: index.name })).map(({ record }) => record.uuid);
      if (search) expect(await find()).toEqual(["mine"]);

      // Without that record it is built, at the next start or registration: the first since no session has a snapshot from
      // before the removal, another test file's say. Postgres indexes a removed row for as long as one could still read it.
      await after.docs.removeWhere(eq("owner", "mallory"));
      let last = define([index]);
      for (const end = Date.now() + 30_000; ; last = define([index])) {
        await last.orm.ready();
        if (!last.told.length || Date.now() > end) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(last.told).toEqual([]);
      const built = await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'lsv_docs'");
      expect(built.rows.map((row) => row.indexname as string)).toContain(`lsv_docs_${index.name}`);
    }, 60_000);
  }

  it("an index is passed over by a role that may run no DO block, and in a transaction of the application's own", async (context) => {
    if (!pool) return context.skip();
    const refused = Object.assign(new Error("permission denied for language plpgsql"), { code: "42501" });
    const asked = pool;
    const query = async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("DO")) throw refused;
      return asked.query(sql, params);
    };
    const client = new pg.Client({ connectionString: process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test" });
    await client.connect();
    try {
      for (const open of [() => new PostgresBackend({ query }), () => new PostgresBackend(client)]) {
        const define = async (index?: true) => {
          const told: string[] = [];
          const orm = new RepositoryManager({ backend: open(), onProvisionError: (_model, error) => told.push(String((error as Error).message)) });
          const docs = orm.define({ name: "lsv_docs", properties: { owner: text({ index }), body: text({ index }) } });
          await orm.ready();
          return { told, found: (await docs.all().filter(eq("owner", "ann")).list()).map((doc) => doc.uuid), docs };
        };
        await pool.query(`DROP TABLE IF EXISTS "lsv_docs"`);
        const { docs } = await define();
        await docs.create({ uuid: "mine", owner: "ann", body: "a quick fox" });
        await docs.create({ uuid: "long", owner: "mallory", body: incompressible(4000) });
        await client.query("BEGIN");
        const { told, found } = await define(true);
        await client.query("COMMIT");
        expect({ told, found }).toEqual({ told: [expect.stringContaining(`"body" on "lsv_docs" wasn't built`)], found: ["mine"] });
        const built = await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'lsv_docs' ORDER BY indexname");
        expect(built.rows.map((row) => row.indexname as string)).toEqual(["lsv_docs_owner", "lsv_docs_pkey"]);
      }
    } finally {
      await client.end();
    }
  });

  it("a unique index leaves the model without it unusable, and says why", async (context) => {
    if (!pool) return context.skip();
    await pool.query(`DROP TABLE IF EXISTS "lsv_docs"`);
    const store = new PostgresBackend(pool);
    await store.registerModel("lsv_docs", [], [{ name: "body", type: "text" }]);
    store.save("lsv_docs", { uuid: "long", body: incompressible(4000) }, SYSTEM_CONTEXT);
    await store.persist(SYSTEM_CONTEXT);
    const again = new PostgresBackend(pool).registerModel("lsv_docs", [{ name: "body", fields: [{ path: "body" }], unique: true }], [{ name: "body", type: "text" }]);
    await expect(again).rejects.toThrow('index "body" could not be created on "lsv_docs"');
  });
});

describe.skipIf(!process.env.MYSQL_URL && !process.env.REQUIRE_LIVE_DBS)("a stored text that is too long for MySQL to sort by", () => {
  let connections: mysql.Pool | undefined;
  beforeAll(async () => {
    const opened = mysql.createPool({ uri: process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test", connectionLimit: 2 });
    try {
      await opened.query("SELECT 1");
      connections = opened;
    } catch (error) {
      requireLiveDb(error);
    }
  });
  afterAll(async () => {
    await connections?.end();
  });

  it("leaves everybody's sorted lists, pages, ranks, joins and trees as they are", async (context) => {
    if (!connections) return context.skip();
    await connections.query("DROP TABLE IF EXISTS `lsv_notes`");
    const results = await Promise.all([new InMemoryBackend(), new MySqlBackend(connections as unknown as MySqlConnection)].map(async (backend) => {
      const orm = new RepositoryManager({ backend });
      const notes = orm.define({ name: "lsv_notes", properties: { owner: text(), title: text(), parent: text() } });
      await orm.ready();
      for (const [uuid, owner, title, parent] of [["a", "ann", "m", "none"], ["b", "mallory", `n${"z".repeat(400_000)}`, "a"], ["c", "ann", "k", "a"], ["d", "ann", "o", "c"]] as const) {
        await notes.create({ uuid, owner, title, parent } as never);
      }
      const uuids = (list: Array<{ uuid: string }>) => list.map(({ uuid }) => uuid);
      const byTitle = notes.all().sort("title");
      const first = await byTitle.page({ limit: 2 });
      const rest = await byTitle.page({ limit: 2, after: first.nextCursor });
      const ranked = await notes.all().sort("title", true).windowed({}, (w) => ({ rank: w.rank() }));
      const each = await notes.all().sort("owner").windowed({ partitionBy: "title" }, (w) => ({ n: w.rowNumber() }));
      const joined = await byTitle.join(notes.all().sort("title", true), { uuid: "parent" });
      const walked = await notes.all().filter(eq("uuid", "a")).sort("title").recurse({ uuid: "parent" });
      return {
        sorted: uuids(await byTitle.list()),
        part: uuids(await byTitle.slice(1, 3).list()),
        pages: [uuids(first.items), uuids(rest.items)],
        ranked: ranked.map(({ uuid, rank }) => [uuid, rank]).sort(),
        each: each.map(({ uuid, n }) => [uuid, n]).sort(),
        joined: joined.map(([one, other]) => [one.uuid, other.uuid]),
        walked: walked.map(({ record, depth }) => [record.uuid, depth])
      };
    }));
    expect(results[1]).toEqual(results[0]);
    expect(results[1]!.sorted).toEqual(["c", "a", "b", "d"]);
  });
});
