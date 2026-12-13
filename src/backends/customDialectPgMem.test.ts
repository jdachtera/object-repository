// On pg-mem a custom dialect spread from postgresDialect keeps its overrides, rather than giving way to the
// stock collation-free one, for every ALTER, migration statement and read whose filter holds an IN list
// over 1,000 values.
import { expect, it } from "vitest";
import { newDb } from "pg-mem";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { inList } from "../expressions/builders.js";
import { SqlBackend, type SqlExecutor } from "./sql/SqlBackend.js";
import { postgresDialect, type SqlDialect } from "./sql/dialect.js";

it("a custom dialect spread from postgresDialect keeps its overrides on pg-mem", async () => {
  const pool = new (newDb().adapters.createPg().Pool)();
  const exec: SqlExecutor = { run: async (sql, params) => (await pool.query(sql, params as unknown[])).rows };
  const seen: string[] = [];
  const custom: SqlDialect = {
    ...postgresDialect,
    addColumn: (m, n, t) => {
      seen.push(`addColumn ${n}`);
      return postgresDialect.addColumn(m, n, t.replace(' COLLATE "C"', ""));
    },
    column: (n) => {
      seen.push(`column ${n}`);
      return postgresDialect.column(n);
    }
  };
  const first = new RepositoryManager({ backend: new SqlBackend(custom, exec) });
  first.define({ name: "zzsqcd_t", properties: { a: text() } });
  await first.ready();
  const orm = new RepositoryManager({ backend: new SqlBackend(custom, exec) });
  const t = orm.define({ name: "zzsqcd_t", properties: { a: text(), b: integer() } });
  await orm.ready();
  seen.length = 0;
  await t.all().filter(inList("b", Array.from({ length: 1500 }, (_, i) => i))).count();
  const longList = [...seen];
  seen.length = 0;
  await t.all().filter(inList("b", [1, 2])).count();
  const shortList = [...seen];
  expect({ longList: longList.length > 0, shortList: shortList.length > 0 }).toEqual({ longList: true, shortList: true });
});

it("a custom dialect's addColumn override is used on pg-mem", async () => {
  const pool = new (newDb().adapters.createPg().Pool)();
  const exec: SqlExecutor = { run: async (sql, params) => (await pool.query(sql, params as unknown[])).rows };
  const seen: string[] = [];
  const custom: SqlDialect = {
    ...postgresDialect,
    addColumn: (m, n, t) => {
      seen.push(`addColumn ${n}`);
      return postgresDialect.addColumn(m, n, t.replace(' COLLATE "C"', ""));
    }
  };
  const first = new RepositoryManager({ backend: new SqlBackend(custom, exec) });
  first.define({ name: "zzsqcd_u", properties: { a: text() } });
  await first.ready();
  const orm = new RepositoryManager({ backend: new SqlBackend(custom, exec) });
  orm.define({ name: "zzsqcd_u", properties: { a: text(), b: integer() } });
  await orm.ready();
  expect(seen).toEqual(["addColumn b"]);
});
