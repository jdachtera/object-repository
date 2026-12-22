/**
 * A migration's unique index over a value that has no column (a path into an embedded document, a relation, a
 * field nobody declared) is built by the migration, on every engine: where the schema is left to migrations
 * (`ensureSchema: false`), nothing else builds it, and the step used to count as applied without it.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1 } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { boolean, embedded, json, relationToOne, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import type { Backend, IndexSpec } from "../core/Backend.js";
import type { MigrationBuilder } from "./types.js";

const engines = useEngines("unn_");
withD1(engines);
const MODEL = "unn_items";
const properties = {
  name: text(),
  ok: boolean(),
  meta: embedded<{ sku?: string; lang?: string }>(),
  note: json(),
  owner: relationToOne<{ uuid: string; name: string }>({ model: "unn_owners" })
};
const INDEXES: IndexSpec[] = [
  { name: "sku", fields: [{ path: "meta.sku" }], unique: true },
  { name: "owner_name", fields: [{ path: "owner" }, { path: "name" }], unique: true },
  { name: "lang", fields: [{ path: "name" }, { path: "meta.lang" }], unique: true, where: eq("name", "x").serialize() },
  { name: "by_sku", fields: [{ path: "meta.sku" }] } // plain: it would serve no lookup, and costs nothing but speed
];

/** The backend with its schema left to migrations, as `new …Backend(…, { ensureSchema: false })` has it. */
const migrationsOwnIt = (backend: Backend): Backend => Object.assign(backend, { ensureSchema: false });

function define(backend: Backend, indexes = INDEXES) {
  const orm = new RepositoryManager({ backend });
  const owners = orm.define({ name: "unn_owners", properties: { name: text() } });
  const declared = indexes.map(({ fields, where, ...index }) => ({ ...index, fields, ...(where ? { where: eq("name", "x") } : {}) }));
  return { orm, owners, items: orm.define({ name: MODEL, properties, indexes: declared }) };
}

/** What is stored of records each of which shares a key with an earlier one, or doesn't. */
async function writes({ owners, items }: ReturnType<typeof define>) {
  const [ann, bob] = [await owners.create({ uuid: "ann", name: "Ann" }), await owners.create({ uuid: "bob", name: "Bob" })];
  const records = {
    first: { name: "x", ok: true, meta: { sku: "s1", lang: "en" }, owner: ann },
    sku: { name: "y", ok: true, meta: { sku: "s1" }, owner: bob },
    owner: { name: "x", ok: false, meta: { sku: "s2" }, owner: ann },
    lang: { name: "x", ok: true, meta: { sku: "s3", lang: "en" }, owner: bob },
    outside: { name: "y", ok: false, meta: { sku: "s4", lang: "en" }, owner: ann },
    alsoOutside: { name: "y", ok: false, meta: { sku: "s5", lang: "en" }, owner: null },
    nothing: { name: "z", ok: true },
    again: { name: "z", ok: true }
  };
  const outcomes: Record<string, string> = {};
  for (const [uuid, record] of Object.entries(records))
    outcomes[uuid] = await items.create({ uuid, ...record } as never).then(
      () => "stored",
      (error: { code?: string }) => error.code ?? String(error)
    );
  return outcomes;
}

const createItems = (m: MigrationBuilder, indexes?: IndexSpec[]) => {
  m.createModel("unn_owners", [{ name: "name", type: "text" }]);
  m.createModel(
    MODEL,
    [
      { name: "name", type: "text" },
      { name: "ok", type: "boolean" },
      { name: "meta", type: "embedded" },
      { name: "note", type: "json" }
    ],
    indexes
  );
};

describe.each([
  ["left to migrations", migrationsOwnIt],
  ["provisioned", (backend: Backend) => backend]
] as const)("where the schema is %s", (_where, set) => {
  onEveryEngine(engines, "createModel builds them", async (backend) => {
    const own = set(backend);
    await new RepositoryManager({ backend: own }).migrate([{ name: "0001", up: (m) => createItems(m, INDEXES) }]);
    return writes(define(own));
  });

  onEveryEngine(engines, "addIndex builds them", async (backend) => {
    const own = set(backend);
    await new RepositoryManager({ backend: own }).migrate([{ name: "0001", up: (m) => createItems(m) }]);
    const built = define(own);
    await built.orm.migrate([{ name: "0002", up: (m) => INDEXES.forEach((index) => m.addIndex(MODEL, index)) }]);
    return writes(built);
  });

  onEveryEngine(engines, "addIndex refuses one the records violate", async (backend) => {
    const own = set(backend);
    await new RepositoryManager({ backend: own }).migrate([{ name: "0001", up: (m) => createItems(m) }]);
    const { items } = define(own, []);
    for (const uuid of ["a", "b"]) await items.create({ uuid, name: uuid, meta: { sku: "same" } });
    return define(own)
      .orm.migrate([{ name: "0002", up: (m) => m.addIndex(MODEL, INDEXES[0]!) }])
      .then(
        () => "applied",
        (error: Error) => error.name
      );
  });
});

for (const name of ["SQLite", "D1", "Postgres", "MySQL"]) {
  it(`fails the step where no index can hold the key [${name}]`, async (context) => {
    await engines.exclusive(name, async () => {
      const backend = await engines.list.find((engine) => engine.name === name)!.open();
      if (!backend) return context.skip();
      const own = migrationsOwnIt(backend);
      const bad: IndexSpec = { name: "note_key", fields: [{ path: "note.key" }], unique: true };
      await expect(new RepositoryManager({ backend: own }).migrate([{ name: "0001", up: (m) => createItems(m, [bad]) }])).rejects.toThrow(
        /unique index "note_key" on "unn_items" can't be built/
      );
      await new RepositoryManager({ backend: own }).migrate([{ name: "0001b", up: (m) => createItems(m) }]);
      await expect(define(own, []).orm.migrate([{ name: "0002", up: (m) => m.addIndex(MODEL, bad) }])).rejects.toThrow(
        /unique index "note_key" on "unn_items" can't be built/
      );
    });
  });
}
