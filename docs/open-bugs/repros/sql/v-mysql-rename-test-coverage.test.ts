// SQL-14: the scenario of mysqlDialect.test.ts "a migration renames and drops text columns a unique index
// covers" never issues RENAME COLUMN, so withoutFunctionalDependents' rename branch goes untested.
// Traces every statement, on the pool and on any connection checked out of it (transactions).
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPool, type Pool as MySqlPool } from "mysql2/promise";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { exclusiveLiveDbs } from "../testing/liveDb.testutil.js";

let release: () => Promise<void>;
let my: MySqlPool;
beforeAll(async () => {
  release = await exclusiveLiveDbs(process.env.PG_URL!, process.env.MYSQL_URL!);
  my = createPool({ uri: process.env.MYSQL_URL! });
  await my.query("DROP TABLE IF EXISTS zzsqvt_slugs");
  await my.query("DELETE FROM _object_repository_migration_log WHERE name LIKE 'zzsqvt%'").catch(() => {});
}, 600_000);
afterAll(async () => {
  await my.query("DROP TABLE IF EXISTS zzsqvt_slugs");
  await my.query("DELETE FROM _object_repository_migration_log WHERE name LIKE 'zzsqvt%'").catch(() => {});
  await my.end();
  await release();
});

function traced(pool: MySqlPool, log: string[]): MySqlPool {
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (prop === "query" || prop === "execute")
          return (q: any, v: any) => {
            const sql = typeof q === "string" ? q : q.sql;
            if (/ALTER|CREATE|RENAME|DROP/i.test(sql)) log.push(sql.slice(0, 200));
            return (value as Function).call(t, q, v);
          };
        if (prop === "getConnection") return async () => wrap(await (value as Function).call(t));
        return typeof value === "function" ? value.bind(t) : value;
      }
    });
  return wrap(pool);
}

it("[MySQL] the rename-under-a-unique-index migration runs RENAME COLUMN", async () => {
  const log: string[] = [];
  const pool = traced(my, log);
  const before = new RepositoryManager({ backend: new MySqlBackend(pool as never) });
  const old = before.define({ name: "zzsqvt_slugs", properties: { slug: text({ unique: true }), shop: integer() } });
  await before.ready();
  old.save(old.createInstance({ uuid: "s1", slug: "a", shop: 1 }));
  await old.persist();
  log.length = 0;
  const orm = new RepositoryManager({ backend: new MySqlBackend(pool as never) });
  orm.define({ name: "zzsqvt_slugs", properties: { path: text({ unique: true }), shop: integer() } });
  await orm.migrate([{ name: "zzsqvt_slugs_path", up: (m) => m.renameField("zzsqvt_slugs", "slug", "path", "text") }]);
  const ddl = ((await my.query("SHOW CREATE TABLE zzsqvt_slugs")) as any)[0][0]["Create Table"] as string;
  // The scenario is meant to exercise the native rename (withoutFunctionalDependents' rename branch).
  expect({ renamed: log.some((sql) => /RENAME COLUMN/i.test(sql)), slugColumnLeft: /`slug`/.test(ddl), log }).toMatchObject({ renamed: true, slugColumnLeft: false });
}, 60_000);
