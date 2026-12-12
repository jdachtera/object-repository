/**
 * A range comparison against an `array()` field matches nothing, as in the reference (arrays have no
 * order). The columnar SQL backend used to push it down as a comparison of the column's JSON text, which
 * a partially pushed-down filter now reaches more often.
 */
import { it, expect } from "vitest";
import { newDb } from "pg-mem";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, text } from "../properties/factories.js";
import { and, gt, includesText, not } from "../expressions/builders.js";

it("gt/not(gt) on an array field give the reference's answer on Postgres (pg-mem)", async () => {
  const answers = [];
  for (const backend of [undefined, new PostgresBackend(new (newDb().adapters.createPg().Pool)())]) {
    const orm = new RepositoryManager(backend ? { backend } : {});
    const rows = orm.define({ name: "arr_range", properties: { tags: array<number>(), name: text() } });
    await orm.ready();
    rows.save(rows.createInstance({ uuid: "a", tags: [1], name: "Alpha" }));
    await rows.persist();
    answers.push({
      gt: (await rows.all().filter(gt("tags", 0)).list()).length,
      notGt: (await rows.all().filter(and(not(gt("tags", 0)), includesText("name", "alpha", { caseInsensitive: true }))).list()).length
    });
  }
  expect(answers[1]).toEqual(answers[0]);
  expect(answers[0]).toEqual({ gt: 0, notGt: 1 });
});
