/**
 * MySQL's renameField rebuilds an index whose key parts are expressions over the renamed column — every
 * part of a partial unique index is one (`CASE WHEN <where> THEN <part> END`). They are built from the
 * index's declaration: MySQL's catalog text of them is escaped twice and keeps a non-ASCII literal only
 * as mojibake, so rebuilt from it a quote breaks the DDL and a backslash or non-ASCII literal changes the
 * predicate.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPool, type Pool as MySqlPool } from "mysql2/promise";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { MySqlBackend } from "./sql/MySqlBackend.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";

// Live MySQL only: skipped without MYSQL_URL (the pre-commit run), unless REQUIRE_LIVE_DBS asks for it.
const live = !!process.env.MYSQL_URL || !!process.env.REQUIRE_LIVE_DBS;

let release: () => Promise<void>;
let my: MySqlPool;
const reset = async () => {
  await my.query("DROP TABLE IF EXISTS mrbr_slugs");
  await my.query("DELETE FROM _object_repository_migration_log WHERE name LIKE 'mrbr%'").catch(() => {});
};
beforeAll(async () => {
  if (!live) return;
  release = await exclusiveLiveDbs(process.env.PG_URL!, process.env.MYSQL_URL!);
  my = createPool({ uri: process.env.MYSQL_URL! });
}, 600_000);
afterAll(async () => {
  if (!live) return;
  await reset();
  await my.end();
  await release();
});

for (const status of ["it's", "a\\b", "é", "€日😀", "\\'"]) {
  it.skipIf(!live)(`[MySQL] orm.migrate renames the key of a partial unique index where status = ${JSON.stringify(status)}`, async () => {
    await reset();
    const backend = new MySqlBackend(my);
    const orm = new RepositoryManager({ backend });
    const old = orm.define({
      name: "mrbr_slugs",
      properties: { slug: text(), status: text() },
      indexes: [{ name: "scoped", fields: ["slug"], unique: true, where: eq("status", status) }]
    });
    await orm.ready();
    old.save(old.createInstance({ uuid: "s1", slug: "a", status }));
    await old.persist();
    let migrated = "ok";
    try {
      await orm.migrate([{ name: "mrbr_slugs_path", up: (m) => m.renameField("mrbr_slugs", "slug", "path", "text") }]);
    } catch (error) {
      migrated = String(error).slice(0, 160);
    }
    // After the rename the index must still refuse a second in-scope row with the same key.
    let duplicate = "accepted";
    try {
      await my.query("INSERT INTO mrbr_slugs (uuid, path, status) VALUES ('s2', 'a', ?)", [status]);
    } catch (error) {
      duplicate = /Duplicate entry/.test(String(error)) ? "rejected" : String(error).slice(0, 120);
    }
    const ddl = ((await my.query("SHOW CREATE TABLE mrbr_slugs")) as any)[0][0]["Create Table"] as string;
    expect({ migrated, duplicate, key: ddl.split("\n").find((line) => line.includes("UNIQUE KEY")) }).toMatchObject({ migrated: "ok", duplicate: "rejected" });
  }, 60_000);
}

/** The index built by one manager; the rename run by another that doesn't declare the model. */
async function renameUndeclared(status: string): Promise<{ migrated: string; duplicate: string; outScope: string }> {
  await reset();
  const first = new RepositoryManager({ backend: new MySqlBackend(my) });
  const old = first.define({
    name: "mrbr_slugs",
    properties: { slug: text(), status: text() },
    indexes: [{ name: "scoped", fields: ["slug"], unique: true, where: eq("status", status) }]
  });
  await first.ready();
  old.save(old.createInstance({ uuid: "s1", slug: "a", status }));
  await old.persist();
  const orm = new RepositoryManager({ backend: new MySqlBackend(my) });
  let migrated = "ok";
  try {
    await orm.migrate([{ name: "mrbr_slugs_path", up: (m) => m.renameField("mrbr_slugs", "slug", "path", "text") }]);
  } catch (error) {
    migrated = /Define the model/.test(String(error)) ? "refused" : String(error).slice(0, 160);
  }
  const insert = async (uuid: string, value: string) => {
    try {
      await my.query(`INSERT INTO mrbr_slugs (uuid, ${migrated === "ok" ? "path" : "slug"}, status) VALUES (?, 'a', ?)`, [uuid, value]);
      return "accepted";
    } catch (error) {
      return /Duplicate entry/.test(String(error)) ? "rejected" : String(error).slice(0, 120);
    }
  };
  return { migrated, duplicate: await insert("s2", status), outScope: await insert("s3", "other") };
}

it.skipIf(!live)("[MySQL] a rename by a manager that doesn't declare the model rebuilds an ASCII predicate from the catalog", async () => {
  expect(await renameUndeclared("it's \\ \"q\"")).toEqual({ migrated: "ok", duplicate: "rejected", outScope: "accepted" });
}, 60_000);

it.skipIf(!live)("[MySQL] ...and refuses one whose literal the catalog can't keep, leaving the column as it was", async () => {
  expect(await renameUndeclared("é")).toEqual({ migrated: "refused", duplicate: "rejected", outScope: "accepted" });
}, 60_000);

it.skipIf(!live)("[MySQL] a second rename in the same process rebuilds the index over the column as it is now called", async () => {
  await reset();
  const orm = new RepositoryManager({ backend: new MySqlBackend(my) });
  const old = orm.define({
    name: "mrbr_slugs",
    properties: { slug: text(), status: text() },
    indexes: [{ name: "scoped", fields: ["slug"], unique: true, where: eq("status", "live") }]
  });
  await orm.ready();
  old.save(old.createInstance({ uuid: "s1", slug: "a", status: "live" }));
  await old.persist();
  await orm.migrate([
    { name: "mrbr_slugs_path", up: (m) => m.renameField("mrbr_slugs", "slug", "path", "text") },
    { name: "mrbr_slugs_url", up: (m) => m.renameField("mrbr_slugs", "path", "url", "text") }
  ]);
  const insert = async (uuid: string, status: string) => {
    try {
      await my.query("INSERT INTO mrbr_slugs (uuid, url, status) VALUES (?, 'a', ?)", [uuid, status]);
      return "accepted";
    } catch (error) {
      return /Duplicate entry/.test(String(error)) ? "rejected" : String(error).slice(0, 120);
    }
  };
  expect({ duplicate: await insert("s2", "live"), outScope: await insert("s3", "draft") }).toEqual({ duplicate: "rejected", outScope: "accepted" });
}, 60_000);

it.skipIf(!live)("[MySQL] retyping a column only a partial index's predicate reads needs no declaration", async () => {
  await reset();
  const first = new RepositoryManager({ backend: new MySqlBackend(my) });
  const old = first.define({
    name: "mrbr_slugs",
    properties: { slug: text(), n: integer() },
    indexes: [{ name: "scoped", fields: ["slug"], unique: true, where: eq("n", 1) }]
  });
  await first.ready();
  old.save(old.createInstance({ uuid: "s1", slug: "a", n: 1 }));
  await old.persist();
  const orm = new RepositoryManager({ backend: new MySqlBackend(my) });
  await orm.migrate([{ name: "mrbr_slugs_nfloat", up: (m) => m.retypeField("mrbr_slugs", "n", "integer", "float") }]);
  const insert = async (uuid: string, n: number) => {
    try {
      await my.query("INSERT INTO mrbr_slugs (uuid, slug, n) VALUES (?, 'a', ?)", [uuid, n]);
      return "accepted";
    } catch (error) {
      return /Duplicate entry/.test(String(error)) ? "rejected" : String(error).slice(0, 120);
    }
  };
  expect({ duplicate: await insert("s2", 1), outScope: await insert("s3", 2) }).toEqual({ duplicate: "rejected", outScope: "accepted" });
}, 60_000);
