/**
 * A computed field in `select()` reads the fields it needs, on every engine.
 *
 * `select()` fetches only the fields a selection references. The walk that collects the fields a value
 * expression reads covered field/lit/arith/concat/coalesce/neg nodes only, so the fields under a
 * comparison, `allOf`/`anyOf`/`negate`, `cond`, `switchExpr` or a date part were never fetched, and
 * the expression ran against a row without them: a field read null, a `cond` took its `otherwise`, a
 * year was 1970 — the same wrong value on every engine, the reference included. The walk now covers
 * every value-node type (and the compiler makes it cover any added later).
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text, relationToOne } from "../properties/factories.js";
import { field, cond, cmp, allOf, anyOf, negate, switchExpr, year, month, dateToString, mul, add, coalesce, concat } from "../expressions/values.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { Model } from "./Repository.js";

const engines = useEngines("slc_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

const NOW = 1_767_225_600; // 2026-01-01T00:00:00Z in unix seconds

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const milestones = orm.define({ name: "slc_milestones", properties: { title: text(), deadline: integer() } });
  const issues = orm.define({
    name: "slc_issues",
    properties: {
      id: integer(),
      deadline: integer(),
      closed: integer(),
      comments: integer(),
      title: text(),
      milestone: relationToOne<Model<typeof milestones>>({ model: "slc_milestones" })
    }
  });
  await orm.ready();
  const m1 = milestones.createInstance({ uuid: "m1", title: "v1", deadline: NOW });
  milestones.save(m1);
  issues.save(issues.createInstance({ uuid: "1", id: 1, deadline: 0, closed: 1, comments: 0, title: "a", milestone: m1 }));
  issues.save(issues.createInstance({ uuid: "2", id: 2, deadline: NOW, closed: 0, comments: 3, title: "b", milestone: m1 }));
  await milestones.persist();
  await issues.persist();
  return issues;
}

describe("select() computed fields fetch what they read, on every engine", () => {
  for (const engine of every) {
    it(`every value-node type [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      const issues = await seed(backend);
      const ms = mul(field("deadline"), 1000);
      const rows = await issues.all().sort("id").select({
        dueKey: cond(cmp(field("deadline"), "=", 0), 253_370_764_800, field("deadline")),
        late: cmp(field("comments"), ">", 0),
        done: allOf(field("closed"), cmp(field("comments"), "=", 0)),
        busy: anyOf(cmp(field("comments"), ">", 2), cmp(field("closed"), "=", 1)),
        open: negate(field("closed")),
        kind: switchExpr([[allOf(cmp(field("closed"), "=", 1), cmp(field("comments"), "=", 0)), 1]], 2),
        y: year(ms),
        m: month(ms),
        ym: dateToString(ms, "%Y-%m"),
        nested: add(coalesce(cond(cmp(field("id"), ">", 1), field("comments"), 0), 0), 1),
        label: concat(field("title"), "#", field("id")),
        milestone: { title: true, due: cond(cmp(field("deadline"), ">", 0), year(mul(field("deadline"), 1000)), 0) }
      });
      expect(rows).toEqual([
        { dueKey: 253_370_764_800, late: false, done: true, busy: true, open: false, kind: 1, y: 1970, m: 1, ym: "1970-01", nested: 1, label: "a#1", milestone: { title: "v1", due: 2026 } },
        { dueKey: NOW, late: true, done: false, busy: true, open: true, kind: 2, y: 2026, m: 1, ym: "2026-01", nested: 4, label: "b#2", milestone: { title: "v1", due: 2026 } }
      ]);
    });
  }
});
