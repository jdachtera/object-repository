// A rename of a column a unique index covers must run MySQL's native RENAME COLUMN with the index rebuilt over
// the new name (`withoutFunctionalDependents`). The migrating manager declares the layout the table has when
// the rename runs, so provisioning adds no column or index of its own first and the rename goes through the
// native path (a manager that declares the post-rename model adds the new column first and renames by copy).
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPool, type Pool as MySqlPool } from "mysql2/promise";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { MySqlBackend } from "./sql/MySqlBackend.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

// Live MySQL only: skipped without MYSQL_URL (the pre-commit run), unless REQUIRE_LIVE_DBS asks for it.
const live = !!process.env.MYSQL_URL || !!process.env.REQUIRE_LIVE_DBS;

let release: () => Promise<void>;
let my: MySqlPool;
const drop = async () => {
  await my.query("DROP TABLE IF EXISTS zzmyrn_slugs");
};
beforeAll(async () => {
  if (!live) return;
  release = await exclusiveLiveDbs(process.env.PG_URL!, process.env.MYSQL_URL!);
  my = createPool({ uri: process.env.MYSQL_URL! });
  await drop();
}, 600_000);
afterAll(async () => {
  if (!live) return;
  await drop();
  await my.end();
  await release();
});

/** Every DDL statement sent through the pool or a connection checked out of it. */
function traced(pool: MySqlPool, log: string[]): MySqlPool {
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (prop === "query" || prop === "execute")
          return (q: any, v: any) => {
            const sql = typeof q === "string" ? q : q.sql;
            if (/ALTER|CREATE|RENAME|DROP/i.test(sql)) log.push(sql);
            return (value as Function).call(t, q, v);
          };
        if (prop === "getConnection") return async () => wrap(await (value as Function).call(t));
        return typeof value === "function" ? value.bind(t) : value;
      }
    });
  return wrap(pool);
}

it.skipIf(!live)("[MySQL] renaming a column under a unique and a partial unique index runs RENAME COLUMN and keeps both enforced", async () => {
  await drop();
  const log: string[] = [];
  const backend = new MySqlBackend(traced(my, log) as never);
  const orm = new RepositoryManager({ backend });
  const slugs = orm.define({
    name: "zzmyrn_slugs",
    properties: { slug: text({ unique: true }), shop: integer(), kind: text() },
    indexes: [{ name: "live_slug", fields: ["slug"], unique: true, where: eq("kind", "live") }]
  });
  await orm.ready();
  slugs.save(slugs.createInstance({ uuid: "s1", slug: "a", shop: 1, kind: "live" }));
  await slugs.persist();
  log.length = 0;

  await backend.lowerMigrationOp({ kind: "renameField", model: "zzmyrn_slugs", from: "slug", to: "path", type: "text" }, SYSTEM_CONTEXT);

  const ddl = (await my.query("SHOW CREATE TABLE zzmyrn_slugs") as any)[0][0]["Create Table"] as string;
  expect({ renamed: log.some((sql) => /RENAME COLUMN/i.test(sql)), slugColumnLeft: /`slug`/.test(ddl), pathColumn: /`path`/.test(ddl) }).toEqual({
    renamed: true,
    slugColumnLeft: false,
    pathColumn: true
  });
  // The partial unique index is rebuilt over the new column, not dropped.
  const partial = ddl.split("\n").filter((line) => line.includes("live_slug"));
  expect({ partial: partial.length, overPath: partial.every((line) => line.includes("`path`") && /UNIQUE/i.test(line)) }).toEqual({ partial: 1, overPath: true });
  const row = ((await my.query("SELECT path FROM zzmyrn_slugs WHERE uuid = 's1'")) as any)[0][0];
  expect(row.path).toBe("a");
  // Both indexes still refuse a duplicate over the new name.
  await expect(my.query("INSERT INTO zzmyrn_slugs (uuid, path, shop, kind) VALUES ('s2', 'a', 1, 'draft')")).rejects.toThrow(/Duplicate/i);
  await expect(my.query("INSERT INTO zzmyrn_slugs (uuid, path, shop, kind) VALUES ('s3', 'b', 1, 'live')")).resolves.toBeDefined();
}, 60_000);
