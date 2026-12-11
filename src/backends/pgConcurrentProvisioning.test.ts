/**
 * Several processes provisioning the same model at once on Postgres all succeed. Postgres can fail a
 * `CREATE INDEX IF NOT EXISTS` (as it can a `CREATE TABLE IF NOT EXISTS`) on its own catalog's unique
 * index when another session is creating the same one; the index is there once that session commits,
 * so the failed build waits for it rather than report the model unprovisioned. Seen once in a full live
 * run, when the fixtures' engines started running concurrently. The window is narrow: this test exercises
 * the concurrent path but doesn't reliably hit it.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import pg from "pg";
import { PostgresBackend } from "./sql/PostgresBackend.ts";
import { requireLiveDb } from "../testing/liveDb.testutil.ts";

const live = !!process.env.PG_URL || !!process.env.REQUIRE_LIVE_DBS;
let pool: pg.Pool | undefined;

beforeAll(async () => {
  if (!live) return;
  try {
    pool = new pg.Pool({ connectionString: process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test", max: 20 });
    await pool.query("SELECT 1");
  } catch (error) {
    pool = undefined;
    requireLiveDb(error);
  }
});
afterAll(async () => {
  await pool?.end();
});

it.skipIf(!live)("sixteen processes building the same table and indexes at once all succeed", async (context) => {
  if (!pool) return context.skip();
  for (let round = 0; round < 20; round++) {
    const model = `zzpcp_items_${round}`;
    await pool.query(`DROP TABLE IF EXISTS "${model}"`);
    const fields = [
      { name: "status", type: "integer" },
      { name: "code", type: "text" }
    ];
    const indexes = [
      { name: "status_id", fields: [{ path: "status" }] },
      { name: "code_u", fields: [{ path: "code" }], unique: true }
    ];
    // Each its own backend, so each provisions for itself, as separate processes do.
    const results = await Promise.allSettled(Array.from({ length: 16 }, () => new PostgresBackend(pool!).registerModel(model, indexes, fields)));
    expect(results.filter((result) => result.status === "rejected").map((result) => String((result as PromiseRejectedResult).reason))).toEqual([]);
  }
});
