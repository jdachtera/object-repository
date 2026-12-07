// DOCS-4 verify: UPGRADING.md (Unique indexes, "A unique index over a field with no column is built on
// Postgres and MySQL") says to find the duplicates that would fail the index build with
//   SELECT _extra::jsonb -> 'term', taxonomy, COUNT(*) FROM wp_term_taxonomy GROUP BY 1, 2 HAVING COUNT(*) > 1
// Rows with no term (missing key or JSON null) are not duplicates for the index the library builds, but the
// documented query lists them. Correct behaviour: the finder lists only what the index would refuse.
import { it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { text, relationToOne } from "../properties/factories.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";

const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";
let release: () => Promise<void> = async () => {};
beforeAll(async () => { release = await exclusiveLiveDbs(PG_URL, MYSQL_URL); }, 700_000);
afterAll(async () => { await release(); });

it("DOCS-4: the documented Postgres duplicate finder lists only rows the relation unique index would refuse", async () => {
  const pool = new pg.Pool({ connectionString: PG_URL });
  try {
    await pool.query(`DROP TABLE IF EXISTS "zzdv4_tt", "zzdv4_terms" CASCADE`);
    const orm = new RepositoryManager({ backend: new PostgresBackend(pool) });
    orm.define({ name: "zzdv4_terms", properties: { name: text() } });
    const tt = orm.define({
      name: "zzdv4_tt",
      properties: { taxonomy: text(), term: relationToOne({ model: "zzdv4_terms" }) },
      indexes: [{ name: "term_tax", fields: ["term", "taxonomy"], unique: true }]
    });
    await orm.ready();
    // two records with no term, same taxonomy: the library's own index accepts them
    tt.save(tt.createInstance({ taxonomy: "category" }));
    tt.save(tt.createInstance({ taxonomy: "category" }));
    const accepted = await tt.persist().then(() => "accepted", (e: Error) => `refused ${e.message}`);
    // and two rows an earlier release may have written with an explicit JSON null term
    const cols = (await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'zzdv4_tt'`)).rows;
    const idx = (await pool.query(`SELECT indexdef FROM pg_indexes WHERE tablename = 'zzdv4_tt'`)).rows.map((r) => r.indexdef);
    await pool.query(`INSERT INTO "zzdv4_tt" (uuid, taxonomy, _extra) VALUES ('n1', 'category', '{"term":null}'), ('n2', 'category', '{"term":null}')`).catch(async (e) => {
      console.log("insert null-term rows failed:", e.message);
    });
    const extras = (await pool.query(`SELECT uuid, _extra FROM "zzdv4_tt" ORDER BY uuid`)).rows;
    const documented = (await pool.query(`SELECT _extra::jsonb -> 'term' AS term, taxonomy, COUNT(*)::int AS n FROM "zzdv4_tt" GROUP BY 1, 2 HAVING COUNT(*) > 1`)).rows;
    console.log("DOCS-4", JSON.stringify({ accepted, cols, idx, extras, documented }, null, 1));
    expect(accepted).toBe("accepted");
    expect(documented).toEqual([]);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS "zzdv4_tt", "zzdv4_terms" CASCADE`).catch(() => {});
    await pool.end();
  }
});
