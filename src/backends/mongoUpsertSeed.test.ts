/**
 * An upsert's insert holds what the record is created with — the repository's seed of the match's
 * equalities on declared top-level scalars, then `setOnInsert` and `set` — on every engine. Mongo's server
 * also seeds the filter's other equalities: `contains(tags, "x")` stored the string "x" in an `array()`
 * field, `isNull(nick)` an explicit null, a dotted path or an undeclared field their value. They are
 * cleared after the insert (M4). Every engine is compared with the reference.
 */
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, embedded, integer, text } from "../properties/factories.js";
import { and, contains, eq, exists, isNull } from "../expressions/builders.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("mus_");

async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({
    name: "mus_items",
    properties: { name: text(), n: integer(), nick: text(), tags: array<string>(), meta: embedded<{ k?: string }>() }
  });
  await orm.ready();
  return items;
}

async function stored(backend: Backend) {
  const raw = await backend.query({ model: "mus_items", where: { type: "all" }, order: [], paging: { start: 0 } }, {} as never);
  return raw.map((row) => {
    const { uuid: _uuid, createdAt: _c, updatedAt: _u, ...rest } = row as Record<string, unknown>;
    return Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== null && value !== undefined));
  });
}

describe("an upsert's insert holds only what the record is created with", () => {
  onEveryEngine(engines, "contains() on an array() field in the match", async (b) => {
    const items = await open(b);
    await items.upsert(and(eq("name", "a"), contains("tags", "x")), { set: { n: 1 } } as never);
    return stored(b);
  });
  onEveryEngine(engines, "isNull() in the match", async (b) => {
    const items = await open(b);
    await items.upsert(and(eq("name", "a"), isNull("nick")), { set: { n: 1 } } as never);
    return { rows: await stored(b), withNick: await items.all().filter(exists("nick")).count() };
  });
  onEveryEngine(engines, "a dotted path in the match", async (b) => {
    const items = await open(b);
    await items.upsert(and(eq("name", "a"), eq("meta.k", "v")), { set: { n: 1 } } as never);
    return stored(b);
  });
  onEveryEngine(engines, "the same upsert again updates the row it inserted", async (b) => {
    const items = await open(b);
    await items.upsert(eq("name", "a"), { set: { n: 1 } } as never);
    await items.upsert(eq("name", "a"), { set: { n: 2 } } as never);
    return stored(b);
  });
});
