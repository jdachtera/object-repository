/**
 * A dotted path through a declared `array()` field is refused (M12). Mongo matched `tags.name` against
 * every element and read `xs.0` as the first element, where the reference (and the other engines) found
 * no such field and matched nothing. `any()` says which is meant, the same on every engine.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.ts";
import { array, text } from "../properties/factories.ts";
import { any, contains, eq, gt } from "../expressions/builders.ts";
import { field } from "../expressions/values.ts";
import { useEngines, type Engine } from "../testing/engines.testutil.ts";
import type { JsonValue } from "../core/types.ts";

const engines = useEngines("zzapr_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

describe("a dotted path through an array() field", () => {
  for (const engine of every) {
    it(`is refused in a filter and a sort; the array itself still filters [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const rows = orm.define({ name: "zzapr_rows", properties: { name: text(), xs: array<JsonValue>(), items: array<JsonValue>() } });
      await orm.ready();
      rows.save(rows.createInstance({ uuid: "a", name: "a", xs: [5, 1] }));
      rows.save(rows.createInstance({ uuid: "b", name: "b", xs: [0] }));
      await rows.persist();
      await expect(rows.all().filter(gt("xs.0", 0)).list()).rejects.toThrow(/"xs" is an array\(\) field.*position isn't addressable/s);
      await expect(rows.all().filter(eq("xs.sku", "a")).list()).rejects.toThrow(/any\("xs", eq\("sku"/);
      await expect(rows.all().sort("xs.0" as never).list()).rejects.toThrow(/array\(\) field/);
      // Value expressions, any() over a path through an array, and group keys too.
      await expect(rows.all().filter(gt(field("xs.0"), 2)).list()).rejects.toThrow(/array\(\) field/);
      await expect(rows.all().filter(any("items.xs", eq("value", 1))).list()).rejects.toThrow(/array\(\) field/);
      await expect(rows.all().groupByExpr(field("xs.0"), (a) => ({ c: a.count() }))).rejects.toThrow(/array\(\) field/);
      // The array itself still filters as before: membership, for one.
      expect((await rows.all().filter(contains("xs", 5)).listUuids()).sort()).toEqual(["a"]);
      (backend as Partial<{ close(): void }>).close?.();
    });
  }
});
