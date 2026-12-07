/**
 * Review repro: native computed patches into float() that leave the finite range.
 */
import { describe, it, expect } from "vitest";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { float } from "../properties/factories.js";
import { mul } from "../repository/patch.js";
import { div, field } from "../expressions/values.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("zzrv_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

async function outcome(fn: () => Promise<unknown>): Promise<string> {
  try {
    return `ok ${String(await fn())}`;
  } catch (e) {
    return `${(e as Error).name}`;
  }
}

async function run(backend: Backend): Promise<string> {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "zzrv_floats", properties: { f: float(), z: float() } });
  await orm.ready();
  items.save(items.createInstance({ uuid: "a", f: 1e308, z: 0 }));
  items.save(items.createInstance({ uuid: "b", f: 3, z: 0 }));
  await items.persist();
  const overflow = await outcome(async () => (await items.patch("a", { f: mul(10) }))?.f);
  const divZero = await outcome(async () => (await items.patch("b", { f: div(field("f"), field("z")) }))?.f);
  const fresh = new RepositoryManager({ backend }).define({ name: "zzrv_floats", properties: { f: float(), z: float() } });
  const rows = (await fresh.all().list()).map((r) => `${r.uuid}=${String(r.f)}`).sort();
  return `mul overflow: ${overflow}; divide by zero: ${divZero}; stored ${JSON.stringify(rows)}`;
}

describe("float computed patches out of range", () => {
  for (const engine of every) {
    it(engine.name, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      const out = await run(backend);
      process.stderr.write(`[${engine.name}] ${out}\n`);
      (backend as Partial<{ close(): void }>).close?.();
      // reference: float() requires a finite number, so mul(10) on 1e308 is refused and nothing is written
      expect(out).toMatch(/^mul overflow: ValidationError;/);
      expect(out).toContain('"a=1e+308"');
    });
  }
});
