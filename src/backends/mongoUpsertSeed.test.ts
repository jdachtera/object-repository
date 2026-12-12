/**
 * An upsert's insert holds what the record is created with — the repository's seed of the match's
 * equalities on declared top-level scalars, then `setOnInsert` and `set` — on every engine. Mongo's server
 * also seeds the filter's other equalities: `contains(tags, "x")` stored the string "x" in an `array()`
 * field, `isNull(nick)` an explicit null, a dotted path or an undeclared field their value (M4), and a
 * seeded path under a unique index could collide with an existing record (M13). The filter is sent so
 * the server seeds nothing. Every engine is compared with the reference.
 */
import { describe, expect, it } from "vitest";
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
  onEveryEngine(engines, "a dotted path in the match under a unique index another record holds", async (b) => {
    const orm = new RepositoryManager({ backend: b });
    const items = orm.define({
      name: "mus_keyed",
      properties: { name: text(), n: integer(), meta: embedded<{ k?: string }>() },
      indexes: [{ name: "meta_k", fields: ["meta.k"], unique: true }]
    });
    await orm.ready();
    items.save(items.createInstance({ uuid: "x", name: "x", meta: { k: "v" } }));
    await items.persist();
    let outcome = "ok";
    try {
      await items.upsert(and(eq("name", "a"), eq("meta.k", "v")), { set: { n: 1 } } as never);
    } catch (error) {
      outcome = String(error).slice(0, 80);
    }
    return { outcome, names: (await items.all().list()).map((r) => [r.name, r.n ?? null, r.meta?.k ?? null]).sort() };
  });
  onEveryEngine(engines, "the same upsert again updates the row it inserted", async (b) => {
    const items = await open(b);
    await items.upsert(eq("name", "a"), { set: { n: 1 } } as never);
    await items.upsert(eq("name", "a"), { set: { n: 2 } } as never);
    return stored(b);
  });
});

describe("concurrent upserts on a unique key [Mongo]", () => {
  // The server retries a duplicate key between two concurrent upserts only for a plain equality filter;
  // a filter of paths the insert writes is sent as it is, so none of them is refused (M13 review).
  it("eight upserts of one key at once leave one record and refuse none", async (context) => {
    const mongo = engines.list.find((engine) => engine.name === "Mongo")!;
    const backend = await mongo.open();
    if (!backend) return context.skip();
    const managers = Array.from({ length: 8 }, () => {
      const orm = new RepositoryManager({ backend });
      return { orm, users: orm.define({ name: "mus_users", properties: { email: text(), n: integer() }, indexes: [{ name: "email", fields: ["email"], unique: true }] }) };
    });
    await Promise.all(managers.map((m) => m.orm.ready()));
    let refused = 0;
    for (let round = 0; round < 10; round++) {
      const results = await Promise.allSettled(managers.map((m, i) => m.users.upsert(eq("email", `k${round}`), { set: { n: i } } as never)));
      refused += results.filter((r) => r.status === "rejected").length;
    }
    expect({ refused, records: await managers[0]!.users.all().count() }).toEqual({ refused: 0, records: 10 });
  });
});
