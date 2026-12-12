/**
 * Bugs of pg-mem, the in-process Postgres the suite runs on beside the live engines. Each is pinned with
 * `it.fails`: it stays green while pg-mem has the bug, and turns red once a pg-mem upgrade fixes it (then
 * flip it to `it` and drop the scenario's skip). Live Postgres answers each correctly.
 */
import { it, expect } from "vitest";
import { newDb } from "pg-mem";

it.fails("pg-mem returns no row for `col IS NOT NULL AND col < x` when col is indexed (osticket SLA scenario skips pg-mem)", () => {
  const db = newDb();
  db.public.none(`create table t (id int, due bigint)`);
  db.public.none(`create index t_due on t (due)`);
  db.public.none(`insert into t values (1, null), (2, 1000)`);
  expect(db.public.many(`select id from t where (due IS NOT NULL AND due < 2000)`).map((r) => r.id)).toEqual([2]);
});
