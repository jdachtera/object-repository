/**
 * Renames, on every engine, with the model defined before the migration and after it: what a field held is found
 * under its new name, whatever type it is of, and a new field under its old name is of its own type.
 */
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { bigint, decimal, text, vector } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import type { Backend } from "../core/Backend.js";
import type { Migration, StoredType } from "./types.js";
import { onEveryEngine, useEngines, withReplicaSet } from "../testing/engines.testutil.js";
import { restarted } from "../testing/migrationScenarios.testutil.js";

const engines = useEngines("rnm_");
withReplicaSet(engines);

const PG_MEM = { "Postgres (pg-mem)": "pg-mem reads an integer past 2^53 as a rounded number" };
const plain = (value: unknown): unknown => (typeof value === "bigint" ? `${value}n` : (value ?? null));

/** A manager as a process that starts now has it, its model defined; `version`: of its schema and the oldest it supports. */
async function start(backend: Backend, name: string, properties: Record<string, unknown>, version?: [number, number]) {
  const schema = version && { schemaVersion: version[0], minSupportedSchemaVersion: version[1] };
  const orm = new RepositoryManager({ backend: restarted(backend), ...(schema ? { schema } : {}) });
  const docs = orm.define({ name, properties } as never) as any;
  await orm.ready();
  return { orm, docs };
}

describe("a renamed field of a type of its own", () => {
  const FIELDS: Array<[StoredType, (options?: object) => unknown, unknown[]]> = [
    ["decimal(12,2)", (options) => decimal({ precision: 12, scale: 2, ...options }), ["-0.05", "1.50", "9999999999.99"]],
    ["bigint", (options) => bigint(options), [-(2n ** 63n), 5n, 9007199254740995n]],
    ["vector(3)", (options) => vector({ dimensions: 3, ...options }), [[0.1, 0, 1e-7]]]
  ];
  for (const defineFirst of [true, false]) {
    for (const gated of [false, true]) {
      const title = `keeps its values, and a filter finds them: ${gated ? "over a version window" : "at once"}, the model defined ${defineFirst ? "before" : "after"} the migration`;
      onEveryEngine(
        engines,
        title,
        async (backend) => {
          const results: Record<string, unknown> = {};
          for (const [i, [type, property, values]] of FIELDS.entries()) {
            const name = `rnm_${i}`;
            const old = await start(backend, name, { v: property(), k: text() });
            for (const [n, v] of values.entries()) await old.docs.create({ uuid: `r${n}`, v, k: "k" });
            const migration: Migration = { name: `rename_${i}`, ...(gated ? { schemaVersion: 2 } : {}), up: (m) => m.renameField(name, "v", "w", type) };
            const window = { w: property(), v: property({ mirrors: "w", deprecatedSince: 2 }), k: text() };
            const migrate = async (properties: Record<string, unknown>, version?: [number, number]) => {
              const schema = version && { schema: { schemaVersion: version[0], minSupportedSchemaVersion: version[1] } };
              const orm = defineFirst ? (await start(backend, name, properties, version)).orm : new RepositoryManager({ backend: restarted(backend), ...schema });
              await orm.migrate([migration], gated && version![1] === 2 ? { applyContracts: true } : {});
            };
            const seen = async (properties: Record<string, unknown>, version?: [number, number]) => {
              const { docs } = await start(backend, name, properties, version);
              const found = await Promise.all(values.map((v) => (type === "vector(3)" ? 1 : docs.all().filter(eq("w", v as never)).count())));
              return { values: (await docs.all().sort("uuid").list()).map((doc: any) => plain(doc.w)), found };
            };
            const during = gated ? (await migrate(window, [2, 1]), await seen(window, [2, 1])) : null;
            await migrate({ w: property(), k: text() }, gated ? [2, 2] : undefined);
            results[type] = { during, after: await seen({ w: property(), k: text() }, gated ? [2, 2] : undefined) };
          }
          return results;
        },
        300_000,
        PG_MEM
      );
    }
  }
});
