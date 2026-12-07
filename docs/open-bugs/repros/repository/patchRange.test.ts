/**
 * Review repros: C19 vs native computed patches (inc/mul/setExpr) at the edges of a field's range.
 */
import { describe, it, expect } from "vitest";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, date } from "../properties/factories.js";
import { all } from "../expressions/builders.js";
import { inc, mul } from "../repository/patch.js";
import { add, field } from "../expressions/values.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("zzrv_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

const MAX = Number.MAX_SAFE_INTEGER;

async function outcome(fn: () => Promise<unknown>): Promise<string> {
  try {
    const r = await fn();
    return `ok ${JSON.stringify(r)}`;
  } catch (e) {
    return `${(e as Error).name}`;
  }
}

async function run(backend: Backend): Promise<Record<string, unknown>> {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "zzrv_nums", properties: { n: integer(), m: integer(), due: date() } });
  await orm.ready();
  items.save(items.createInstance({ uuid: "a", n: MAX, m: 1, due: new Date(Date.UTC(2026, 0, 1)) }));
  items.save(items.createInstance({ uuid: "b", n: 2 ** 52, m: MAX, due: new Date(Date.UTC(2026, 0, 1)) }));
  await items.persist();
  const out: Record<string, unknown> = {};
  out.incOverflow = await outcome(async () => (await items.patch("a", { n: inc(1) }))?.n);
  out.mulOverflow = await outcome(async () => (await items.patch("b", { n: mul(4) }))?.n);
  out.exprOverflow = await outcome(async () => (await items.patch("b", { n: add(field("n"), field("m")) }))?.n);
  out.whereOverflow = await outcome(async () => items.patchWhere(all(), { n: inc(1) }));
  out.dateOverflow = await outcome(async () => {
    const r = await items.patch("a", { due: inc(9_000_000_000_000_000) });
    return r?.due instanceof Date ? (Number.isNaN(r.due.getTime()) ? "Invalid Date" : r.due.toISOString()) : r?.due;
  });
  const fresh = orm.define === undefined ? null : new RepositoryManager({ backend }).define({ name: "zzrv_nums", properties: { n: integer(), m: integer(), due: date() } });
  const rows = (await fresh!.all().list()).map((r) => ({ uuid: r.uuid, n: r.n, due: r.due instanceof Date ? (Number.isNaN(r.due.getTime()) ? "Invalid Date" : r.due.toISOString()) : r.due }));
  rows.sort((x, y) => (x.uuid < y.uuid ? -1 : 1));
  out.rows = rows;
  return out;
}

describe("computed patches at the edge of the range", () => {
  for (const engine of every) {
    it(engine.name, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      const out = await run(backend);
      console.log(`[${engine.name}]`, JSON.stringify(out));
      (backend as Partial<{ close(): void }>).close?.();
      const ref = await run(engines.reference());
      expect(out).toEqual(ref);
    });
  }
});
