/**
 * `exists`, `size` and `contains` pushed down to SQL, held to the in-memory reference on every engine
 * (src/testing/engines.testutil.ts).
 *
 * - `exists` is presence, a stored JSON `null` included: on a declared column `IS NOT NULL` (an absent
 *   field and a null both store SQL `NULL`, and read back as absent), on an embedded path or the `_extra`
 *   overflow a JSON path test that a present `null` passes.
 * - `size` and `contains` only match an array; `contains` is type-exact (1 is neither `true` nor "1").
 */
import { describe, expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, embedded, integer, text } from "../properties/factories.js";
import { and, contains, exists, not, size } from "../expressions/index.js";
import { compileWhere } from "./sql/compile.js";
import { mysqlDialect, postgresDialect } from "./sql/dialect.js";
import { sqliteDialect } from "./sql/sqliteDialect.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/index.js";

const engines = useEngines("jpd_");

async function rows(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({
    name: "jpd_items",
    properties: { n: integer(), label: text(), tags: array(), meta: embedded() }
  });
  await orm.ready();
  const data: Record<string, unknown>[] = [
    { uuid: "a", n: 1, label: "x", tags: [1, 2, 3], meta: { color: "red", size: null } },
    { uuid: "b", n: 2, tags: ["1", true], meta: { color: null } },
    { uuid: "c", label: "", tags: [], meta: {} },
    { uuid: "d", n: 4, tags: [null, 1.5, "a"] },
    { uuid: "e", n: 5, tags: [[1], { k: 1 }] },
    { uuid: "f", label: "y" }
  ];
  for (const row of data) items.save(items.createInstance(row as never));
  await items.persist();
  return items;
}

const filters: Record<string, Expression> = {
  "exists n": exists("n"),
  "not exists n": exists("n", false),
  "exists label (empty text)": exists("label"),
  "exists tags": exists("tags"),
  "exists meta.color (null included)": exists("meta.color"),
  "not exists meta.size": exists("meta.size", false),
  "exists extraField (overflow)": exists("extraField"),
  "exists uuid": exists("uuid"),
  "size 0": size("tags", 0),
  "size 3": size("tags", 3),
  "size 2": size("tags", 2),
  "not size 2": not(size("tags", 2)),
  "contains 1": contains("tags", 1),
  "contains 1.5": contains("tags", 1.5),
  "contains true": contains("tags", true),
  "contains '1'": contains("tags", "1"),
  "contains 'a'": contains("tags", "a"),
  "contains 'A'": contains("tags", "A"),
  "contains null": contains("tags", null),
  "not contains 1": not(contains("tags", 1)),
  "contains [1] (scan)": contains("tags", [1]),
  "and": and(exists("n"), contains("tags", 1), size("tags", 3))
};

onEveryEngine(engines, "exists / size / contains match the reference", async (backend) => {
  const items = await rows(backend);
  const out: Record<string, string[]> = {};
  for (const [name, where] of Object.entries(filters)) out[name] = (await items.all().filter(where).list()).map((r) => r.uuid).sort();
  return out;
});

describe("the JSON tests push down", () => {
  const columns = new Map([
    ["n", "scalar"],
    ["tags", "array"],
    ["meta", "embedded"]
  ]);
  const pushed = ["exists n", "exists meta.color (null included)", "exists extraField (overflow)", "size 3", "contains 1", "contains 'a'", "contains null", "and"];
  for (const [name, dialect] of [
    ["postgres", postgresDialect],
    ["mysql", mysqlDialect],
    ["sqlite", sqliteDialect]
  ] as const) {
    it(name, () => {
      for (const filter of pushed) expect(compileWhere(filters[filter]!.serialize(), dialect, columns), filter).not.toBeNull();
      expect(compileWhere(filters["contains [1] (scan)"]!.serialize(), dialect, columns)).toBeNull();
    });
  }
});
