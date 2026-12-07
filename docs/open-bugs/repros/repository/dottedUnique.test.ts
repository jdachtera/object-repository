/**
 * Review repro: a unique index over a dotted path into an embedded() value.
 */
import { describe, it, expect } from "vitest";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, embedded } from "../properties/factories.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("zzrv_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

async function run(backend: Backend, preCheck: boolean): Promise<string> {
  const orm = new RepositoryManager({ backend });
  const users = orm.define({
    name: "zzrv_users",
    properties: { name: text(), address: embedded<{ city: string }>() },
    indexes: [{ name: "city", fields: ["address.city"], unique: true }]
  });
  await orm.ready();
  users.save(users.createInstance({ uuid: "u1", name: "a", address: { city: "Oslo" } }));
  await users.persist();
  users.save(users.createInstance({ uuid: "u2", name: "b", address: { city: "Oslo" } }));
  let second: string;
  try {
    await users.persist();
    second = "accepted";
  } catch (e) {
    second = `refused (${(e as Error).name})`;
  }
  // same batch
  users.save(users.createInstance({ uuid: "u3", name: "c", address: { city: "Rome" } }));
  users.save(users.createInstance({ uuid: "u4", name: "d", address: { city: "Rome" } }));
  let batch: string;
  try {
    await users.persist();
    batch = "accepted";
  } catch (e) {
    batch = `refused (${(e as Error).name})`;
  }
  return `${preCheck ? "" : ""}second row: ${second}; same batch: ${batch}`;
}

describe("unique over a dotted path into embedded()", () => {
  for (const engine of every) {
    it(engine.name, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      const out = await run(backend, false);
      process.stderr.write(`[${engine.name}] ${out}\n`);
      (backend as Partial<{ close(): void }>).close?.();
      // a unique index over "address.city" refuses a duplicate, across batches and within one batch
      expect(out).toMatch(/second row: refused .*same batch: refused/);
    });
  }
});
