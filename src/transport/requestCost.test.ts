/**
 * What a small request can make a server hold: a list in it that is worked out for every record, or every group, counts as
 * often as there are of them. Each is held to what an application asks for.
 */
import { describe, expect, it, vi } from "vitest";
import { BackendAdapter } from "./BackendAdapter.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import type { Backend } from "../core/Backend.js";
import { isAggregating } from "../core/Backend.js";
import type { AggregatePlan, ValueNode } from "../core/QueryPlan.js";
import type { WireMethod } from "../core/Transport.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { add, concat, eq, field, substr } from "../expressions/index.js";
import { float, integer, text } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";

const engines = useEngines("rco_");
const MODEL = "rco_rows";
const all = { type: "all" };
const uuid: ValueNode = { type: "field", path: "uuid" };
const count = { name: "n", op: "count" };

/** 60 records of a team, and 5 of another that the client doesn't see, behind an adapter that serves 20 rows. */
async function served(backend: Backend, body = "some text") {
  const secured = new PolicyBackend(backend, { read: () => eq("team", "ours") });
  const orm = new RepositoryManager({ backend: secured });
  orm.define({ name: MODEL, properties: { team: text(), t: text(), n: integer(), f: float() } });
  await orm.ready();
  for (let i = 0; i < 65; i++) {
    const team = i < 60 ? "ours" : "theirs";
    backend.save(MODEL, { uuid: `u${String(i).padStart(2, "0")}`, team, t: `${body} ${i % 3}`, n: i % 4, f: i / 4 }, ctx);
  }
  await backend.persist(ctx);
  const adapter = new BackendAdapter({ backend: secured, models: orm, maxRows: 20 });
  const request = async (method: WireMethod, plan: object) => {
    const params = JSON.parse(JSON.stringify({ plan: { model: MODEL, where: all, order: [], paging: { start: 0 }, ...plan } }));
    const { result, error } = await adapter.handle({ method, params }, ctx);
    return error ? `${error.code}: ${error.message}` : (result as JsonObject[]);
  };
  return { request };
}

describe("groups", () => {
  onEveryEngine(engines, "past the most rows that are served are not asked of the store", async (backend) => {
    const asked = isAggregating(backend) ? vi.spyOn(backend, "aggregate") : undefined;
    const { request } = await served(backend);
    const grouped = async (groupBy: ValueNode[], extra: object = {}) => request("aggregate", { groupBy, aggregates: [count], ...extra });
    const answers = [
      await grouped([uuid]),
      await grouped([{ type: "field", path: "n" }]),
      await grouped([]),
      await grouped([uuid], { where: { type: "compare", property: "n", comparator: "=", value: 1 } }),
      await grouped([uuid], { limit: 1_000 })
    ];
    if (asked) for (const [plan] of asked.mock.calls) expect(plan.limit).toBe(21);
    // (Postgres's driver gives a whole number as its digits, which the client's repository reads.)
    const read = ({ key, values }: JsonObject) => JSON.stringify([(key as unknown[]).map(String), values]);
    return answers.map((answer) => (typeof answer === "string" ? answer : answer.map(read).sort()));
  });

  onEveryEngine(engines, "are whole, as many as a plan asks for", async (backend) => {
    await served(backend);
    if (!isAggregating(backend)) return "whole"; // reduced from the records, as the reference
    const [n, f]: ValueNode[] = [{ type: "field", path: "n" }, { type: "field", path: "f" }];
    const plan: AggregatePlan = { model: MODEL, where: { type: "all" }, groupBy: [n!], aggregates: [{ name: "f", op: "sum", value: f }] };
    const every = (await backend.aggregate(plan, ctx)).map((row) => JSON.stringify(row));
    const some = (await backend.aggregate({ ...plan, limit: 3 }, ctx)).map((row) => JSON.stringify(row));
    expect(some).toHaveLength(3);
    for (const row of some) expect(every).toContain(row);
    return "whole";
  });
});

describe("lists of a request", () => {
  onEveryEngine(engines, "that each record is held for are bounded", async (backend) => {
    const { request } = await served(backend);
    const counts = Array.from({ length: 201 }, (_, i) => ({ name: `n${i}`, op: "count" }));
    const keys = Array.from({ length: 201 }, (_, i) => ({ property: `x${i}`, descending: false }));
    const page = { start: 0, end: 3 };
    const byUuid = [{ property: "uuid", descending: false }];
    return [
      await request("aggregate", { groupBy: [], aggregates: counts }),
      await request("aggregate", { groupBy: counts.map(() => uuid), aggregates: [] }),
      await request("query", { order: keys }),
      await request("queryUuids", { order: keys }),
      // Fewer are answered (Mongo sorts by 32 at most), and a projection of more fields than there are, too.
      await request("query", { order: [...keys.slice(0, 30), ...byUuid], paging: page }),
      (await request("aggregate", { groupBy: [], aggregates: counts.slice(1) })).length,
      await request("query", { order: byUuid, paging: page, project: ["t", ...Array.from({ length: 5_000 }, (_, i) => `y${i}`)] })
    ].map((answer) => (Array.isArray(answer) ? answer.map((row) => row.uuid ?? row) : answer));
  });
});

describe("a field's path", () => {
  onEveryEngine(engines, "leads no deeper than a stored value may", async (backend) => {
    const { request } = await served(backend);
    const deep = (names: number, where: object) => ({ where: { ...where, property: Array.from({ length: names }, () => "a").join(".") } });
    const start = performance.now();
    const answers = [
      await request("count", deep(100, { type: "exists", shouldExist: true })),
      await request("count", deep(101, { type: "exists", shouldExist: true })),
      await request("count", deep(5_000, { type: "compare", comparator: "=", value: 1 })),
      await request("query", { where: { type: "expr", left: field("b.".repeat(5_000)).serialize(), comparator: "=", right: uuid } })
    ];
    expect(performance.now() - start).toBeLessThan(2_000);
    return answers;
  });
});

describe("the texts of an answer", () => {
  /** What a store answers in one go: the longest text of its rows together. */
  onEveryEngine(engines, "that a store would repeat for every group are made here, where they are counted", async (backend) => {
    const { request } = await served(backend, "x".repeat(1_000));
    const long = "y".repeat(50_000);
    const answered: number[] = [];
    if (isAggregating(backend)) {
      const { exec } = backend as unknown as { exec?: { run(sql: string, params: unknown[]): Promise<unknown[]> } };
      if (exec) {
        const run = exec.run.bind(exec);
        exec.run = async (sql, params) => {
          const rows = await run(sql, params);
          answered.push(JSON.stringify(rows, (_key, value) => (typeof value === "bigint" ? String(value) : (value as unknown))).length);
          return rows;
        };
      }
    }
    const where = { type: "compare", property: "n", comparator: "=", value: 1 }; // 15 records, some 20 KB
    const grouped = (groupBy: ValueNode[], aggregates: object[] = [count]) => request("aggregate", { where, groupBy, aggregates });
    const many = <T,>(make: (i: number) => T): T[] => Array.from({ length: 150 }, (_, i) => make(i));
    const answers = [
      await grouped([{ type: "lit", value: long }, uuid]),
      await grouped([concat(long, field("uuid")).serialize()]),
      await grouped(many((i) => substr(field("t"), i).serialize())),
      await grouped([uuid], many((i) => ({ name: `m${i}`, op: "maxText", value: field("t").serialize() }))),
      await grouped([], many((i) => ({ name: `s${i}`, op: "sum", value: add(field("f"), i).serialize() })))
    ];
    for (const length of answered) expect(length).toBeLessThan(60_000);
    return answers.map((answer) => (typeof answer === "string" ? answer : answer.map((row) => JSON.stringify(row)).sort()));
  });
});
