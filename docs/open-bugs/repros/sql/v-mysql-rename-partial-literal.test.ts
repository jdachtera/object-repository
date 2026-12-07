// SQL-3: MySQL's native renameField rebuilds a partial unique index from information_schema text, which
// it unescapes only partly: a quote in the predicate's literal breaks the ALTER, and a backslash or a
// non-ASCII literal silently changes the predicate (so duplicates in scope are accepted).
// Reached through orm.migrate when the renamed-to column doesn't exist yet: here the manager running the
// (ungated, so whole) migration declares the model as it was. Also through backend.lowerMigrationOp.
// Observed: "it's" -> the migration fails with a SQL syntax error; "a\\b" and "é" -> the migration succeeds,
// the rebuilt key reads `status = 'a\\\\b'` / `status = 'Ã©'`, and a duplicate in scope is accepted.
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPool, type Pool as MySqlPool } from "mysql2/promise";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";

let release: () => Promise<void>;
let my: MySqlPool;
const reset = async () => {
  await my.query("DROP TABLE IF EXISTS zzsqvp_slugs");
  await my.query("DELETE FROM _object_repository_migration_log WHERE name LIKE 'zzsqvp%'").catch(() => {});
};
beforeAll(async () => {
  release = await exclusiveLiveDbs(process.env.PG_URL!, process.env.MYSQL_URL!);
  my = createPool({ uri: process.env.MYSQL_URL! });
}, 600_000);
afterAll(async () => {
  await reset();
  await my.end();
  await release();
});

for (const status of ["it's", "a\\b", "é"]) {
  it(`[MySQL] orm.migrate renames the key of a partial unique index where status = ${JSON.stringify(status)}`, async () => {
    await reset();
    const backend = new MySqlBackend(my);
    const orm = new RepositoryManager({ backend });
    const old = orm.define({
      name: "zzsqvp_slugs",
      properties: { slug: text(), status: text() },
      indexes: [{ name: "scoped", fields: ["slug"], unique: true, where: eq("status", status) }]
    });
    await orm.ready();
    old.save(old.createInstance({ uuid: "s1", slug: "a", status }));
    await old.persist();
    let migrated = "ok";
    try {
      await orm.migrate([{ name: "zzsqvp_slugs_path", up: (m) => m.renameField("zzsqvp_slugs", "slug", "path", "text") }]);
    } catch (error) {
      migrated = String(error).slice(0, 160);
    }
    // After the rename the index must still refuse a second in-scope row with the same key.
    let duplicate = "accepted";
    try {
      await my.query("INSERT INTO zzsqvp_slugs (uuid, path, status) VALUES ('s2', 'a', ?)", [status]);
    } catch (error) {
      duplicate = /Duplicate entry/.test(String(error)) ? "rejected" : String(error).slice(0, 120);
    }
    const ddl = ((await my.query("SHOW CREATE TABLE zzsqvp_slugs")) as any)[0][0]["Create Table"] as string;
    expect({ migrated, duplicate, key: ddl.split("\n").find((line) => line.includes("UNIQUE KEY")) }).toMatchObject({ migrated: "ok", duplicate: "rejected" });
  }, 60_000);
}
