/**
 * The reference executor. These assertions ARE the specification of what each op means — every
 * backend's native lowering is later held to producing exactly this record set.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { applyOp, reappliesSafely, type ExecuteOptions } from "./execute.js";
import { SchemaUnknownError, MigrationNotSupportedError } from "./errors.js";
import { everything } from "./paging.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { eq } from "../expressions/index.js";
import type { Backend, FieldSpec, IndexSpec, PersistedChange } from "../core/Backend.js";
import type { Context, JsonObject } from "../core/types.js";
import type { Migration, MigrationOp, RecordTransform } from "./types.js";
import { runMigrations } from "./run.js";

const ctx = SYSTEM_CONTEXT;

const options = (over: Partial<ExecuteOptions> = {}): ExecuteOptions => ({
  ctx,
  batchSize: 2, // deliberately tiny, so every case exercises multi-page paging
  migration: "m",
  phase: "expand",
  // Every store here is schema-aware, so the executor requires a declared layout — in real use
  // `RepositoryManager.migrate` fills this from its own model definitions.
  models: { M: { fields: [], indexes: [] } },
  transforms: {},
  ...over
});

async function seeded(rows: JsonObject[]): Promise<InMemoryBackend> {
  const backend = new InMemoryBackend();
  for (const row of rows) backend.save("M", row, ctx);
  await backend.persist(ctx);
  return backend;
}

const readAll = async (backend: Backend): Promise<JsonObject[]> => {
  const rows = await backend.query({ model: "M", where: everything(), order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx);
  return rows;
};

describe("applyOp — reference semantics", () => {
  it("dropField removes the key everywhere it is present", async () => {
    const backend = await seeded([
      { uuid: "a", name: "Ann", legacy: 1 },
      { uuid: "b", name: "Bo" },
      { uuid: "c", name: "Cy", legacy: 3 }
    ]);
    const result = await applyOp(backend, { kind: "dropField", model: "M", field: "legacy" }, options());

    expect(result.rows).toBe(2); // only the two that had it
    expect(await readAll(backend)).toEqual([
      { uuid: "a", name: "Ann" },
      { uuid: "b", name: "Bo" },
      { uuid: "c", name: "Cy" }
    ]);
  });

  it("addField only writes when a fill is given, and never overwrites", async () => {
    const backend = await seeded([{ uuid: "a" }, { uuid: "b", tier: "gold" }]);

    expect((await applyOp(backend, { kind: "addField", model: "M", field: "tier", type: "text" }, options())).rows).toBe(0);

    await applyOp(backend, { kind: "addField", model: "M", field: "tier", type: "text", fill: "free" }, options());
    expect(await readAll(backend)).toEqual([
      { uuid: "a", tier: "free" },
      { uuid: "b", tier: "gold" }
    ]);
  });

  it("copyField respects the overwrite polarity that makes a rename window safe", async () => {
    const rows: JsonObject[] = [
      { uuid: "a", legacy: "L", canonical: "C" }, // a new build already wrote `canonical`
      { uuid: "b", legacy: "L" } // only the old build has written
    ];

    const gentle = await seeded(rows);
    await applyOp(gentle, { kind: "copyField", model: "M", from: "legacy", to: "canonical", type: "text", overwrite: false }, options());
    expect(await readAll(gentle)).toEqual([
      { uuid: "a", legacy: "L", canonical: "C" }, // preserved — must not clobber a new-build write
      { uuid: "b", legacy: "L", canonical: "L" }
    ]);

    const forceful = await seeded(rows);
    await applyOp(forceful, { kind: "copyField", model: "M", from: "legacy", to: "canonical", type: "text", overwrite: true }, options());
    expect(await readAll(forceful)).toEqual([
      { uuid: "a", legacy: "L", canonical: "L" }, // adopted — closing the window takes the legacy value
      { uuid: "b", legacy: "L", canonical: "L" }
    ]);
  });

  it("copyField treats a stored null as unset, as a SQL column's NULL is", async () => {
    const backend = await seeded([{ uuid: "a", from: null }, { uuid: "b" }, { uuid: "c", from: "x", to: null }]);
    await applyOp(backend, { kind: "copyField", model: "M", from: "from", to: "to", type: "text", overwrite: false }, options());

    // A null source has nothing to copy; a null target is unset, so it is filled. SQL can't tell null
    // from absent (a NULL column reads back as absent), so this is the only semantics every store shares.
    expect(await readAll(backend)).toEqual([{ uuid: "a", from: null }, { uuid: "b" }, { uuid: "c", from: "x", to: "x" }]);
  });

  it("renameField moves the value and removes the old key", async () => {
    const backend = await seeded([{ uuid: "a", name: "Ann" }, { uuid: "b" }]);
    await applyOp(backend, { kind: "renameField", model: "M", from: "name", to: "fullName", type: "text" }, options());

    expect(await readAll(backend)).toEqual([{ uuid: "a", fullName: "Ann" }, { uuid: "b" }]);
  });

  it("retypeField coerces through the shared table", async () => {
    const backend = await seeded([{ uuid: "a", n: 3 }, { uuid: "b", n: 4 }]);
    await applyOp(backend, { kind: "retypeField", model: "M", field: "n", from: "integer", to: "text" }, options());

    expect(await readAll(backend)).toEqual([{ uuid: "a", n: "3" }, { uuid: "b", n: "4" }]);
  });

  it("transform rewrites, and removes the records it returns null for", async () => {
    const backend = await seeded([
      { uuid: "a", keep: true, n: 1 },
      { uuid: "b", keep: false, n: 2 },
      { uuid: "c", keep: true, n: 3 }
    ]);
    const double: RecordTransform = (row) => (row.keep ? { ...row, n: (row.n as number) * 2 } : null);

    await applyOp(
      backend,
      { kind: "transform", model: "M", transform: "double", fields: ["n"] },
      options({ transforms: { double } })
    );

    expect(await readAll(backend)).toEqual([
      { uuid: "a", keep: true, n: 2 },
      { uuid: "c", keep: true, n: 6 }
    ]);
  });

  it("transform honours a where filter", async () => {
    const backend = await seeded([{ uuid: "a", tier: "free" }, { uuid: "b", tier: "paid" }]);
    const mark: RecordTransform = (row) => ({ ...row, marked: true });

    await applyOp(
      backend,
      { kind: "transform", model: "M", transform: "mark", fields: ["marked"], where: eq("tier", "paid").serialize() },
      options({ transforms: { mark } })
    );

    expect(await readAll(backend)).toEqual([{ uuid: "a", tier: "free" }, { uuid: "b", tier: "paid", marked: true }]);
  });

  it("transform refuses output outside its field's stored form, and writes nothing", async () => {
    // A rollback's ÷10 on an integer field that held 311: MySQL rounded 31.1 into its INT column,
    // the in-memory store kept 31.1, and Postgres refuses it. Every store now refuses it the same way.
    const backend = await seeded([{ uuid: "a", n: 10, s: "x" }, { uuid: "b", n: 311, s: "y" }]);
    const div10: RecordTransform = (row) => ({ ...row, n: (row.n as number) / 10 });
    const typesAfter = new Map([["n", "integer"], ["s", "text"]]);

    await expect(
      applyOp(backend, { kind: "transform", model: "M", transform: "div10", fields: ["n"] }, options({ transforms: { div10 }, typesAfter, batchSize: 10 }))
    ).rejects.toThrow(/Transform "div10" on "M" wrote 31\.1 to integer field "n" of record "b"/);
    expect(await readAll(backend)).toEqual([{ uuid: "a", n: 10, s: "x" }, { uuid: "b", n: 311, s: "y" }]);

    // Values in their stored form (null included) pass, whichever field they land in.
    const fine: RecordTransform = (row) => ({ ...row, n: row.uuid === "a" ? null : 7, s: "z" });
    await applyOp(backend, { kind: "transform", model: "M", transform: "fine", fields: ["n", "s"] }, options({ transforms: { fine }, typesAfter }));
    expect(await readAll(backend)).toEqual([{ uuid: "a", n: null, s: "z" }, { uuid: "b", n: 7, s: "z" }]);

    const textInInteger: RecordTransform = (row) => ({ ...row, n: "8" });
    await expect(
      applyOp(backend, { kind: "transform", model: "M", transform: "t", fields: ["n"] }, options({ transforms: { t: textInInteger }, typesAfter }))
    ).rejects.toThrow(/wrote "8" to integer field "n"/);
  });

  it("dropModel drains every record", async () => {
    const backend = await seeded([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
    const result = await applyOp(backend, { kind: "dropModel", model: "M" }, options());

    expect(result.rows).toBe(3);
    expect(await readAll(backend)).toEqual([]);
  });

  it("throws for a transform id the migration never declared", async () => {
    const backend = await seeded([{ uuid: "a" }]);
    await expect(
      applyOp(backend, { kind: "transform", model: "M", transform: "missing", fields: [] }, options())
    ).rejects.toThrow(/not in the migration's `transforms` map/);
  });

  it("throws for raw SQL, rather than skipping it", async () => {
    const backend = await seeded([{ uuid: "a" }]);
    await expect(
      applyOp(backend, { kind: "rawSql", dialect: "*", statement: "SELECT 1", params: [], phase: "expand" }, options())
    ).rejects.toThrow(MigrationNotSupportedError);
  });
});

describe("executor invariants", () => {
  /** Wraps a backend to capture the `dirty` hints the executor emits. */
  function capturing(inner: Backend): { backend: Backend; saves: PersistedChange[] } {
    const saves: PersistedChange[] = [];
    const backend: Backend = {
      capabilities: inner.capabilities,
      query: (plan, c) => inner.query(plan, c),
      queryUuids: (plan, c) => inner.queryUuids(plan, c),
      save: (model, rec, c: Context, dirty) => {
        saves.push({ model, record: rec, dirty });
        inner.save(model, rec, c, dirty);
      },
      remove: (model, rec, c) => inner.remove(model, rec, c),
      persist: (c) => inner.persist(c),
      changes: (listener, c) => inner.changes(listener, c)
    };
    return { backend, saves };
  }

  it("always passes an explicit dirty hint that includes uuid", async () => {
    // Without a hint, Mongo writes `$set: <whole record>` and an absent key keeps its stored value,
    // so a save-based dropField would silently no-op there.
    const { backend, saves } = capturing(await seeded([{ uuid: "a", legacy: 1 }]));
    await applyOp(backend, { kind: "dropField", model: "M", field: "legacy" }, options());

    expect(saves).toHaveLength(1);
    expect(saves[0]!.dirty).toEqual(["uuid", "legacy"]);
  });

  it("never lists uuid twice, even when an op names it", async () => {
    const { backend, saves } = capturing(await seeded([{ uuid: "a", n: 1 }]));
    const identity: RecordTransform = (row) => ({ ...row, n: 2 });
    await applyOp(
      backend,
      { kind: "transform", model: "M", transform: "id", fields: ["uuid", "n"] },
      options({ transforms: { id: identity } })
    );

    expect(saves[0]!.dirty).toEqual(["uuid", "n"]);
  });

  it("refuses a generic pass against a columnar backend with no registered layout", async () => {
    const fields: FieldSpec[] = [{ name: "name", type: "text" }];
    const indexes: IndexSpec[] = [];
    const registrations: string[] = [];
    const inner = new InMemoryBackend();
    const schemaAware = Object.assign(inner, {
      columnar: true,
      registerModel: (model: string) => {
        registrations.push(model);
      }
    }) as unknown as Backend;

    await expect(
      applyOp(schemaAware, { kind: "dropField", model: "M", field: "x" }, options({ models: {} }))
    ).rejects.toThrow(SchemaUnknownError);

    // ...and succeeds once the layout is supplied.
    await applyOp(schemaAware, { kind: "dropField", model: "M", field: "x" }, options({ models: { M: { fields, indexes } } }));
    expect(registrations).toContain("M");
  });
});

describe("a pass over records that are already migrated", () => {
  it("still renews the lease on every page", async () => {
    const backend = await seeded([
      { uuid: "a", from: "x", to: "set" },
      { uuid: "b", from: "y", to: "set" },
      { uuid: "c", from: "z", to: "set" },
      { uuid: "d", from: "w", to: "set" }
    ]);
    let beats = 0;
    const result = await applyOp(
      backend,
      { kind: "copyField", model: "M", from: "from", to: "to", type: "text", overwrite: false }, // nothing to do
      options({ heartbeat: async () => void beats++ })
    );
    expect(result.rows).toBe(0);
    expect(beats).toBeGreaterThanOrEqual(2); // batch size 2, four records: two pages
  });
});

describe("a rename of a field the layout doesn't hold", () => {
  it("doesn't add it to the layout the model is registered with", async () => {
    const { runMigrations } = await import("./run.js");
    const registered: FieldSpec[][] = [];
    const store = Object.assign(new InMemoryBackend(), {
      registerModel: (model: string, _indexes: IndexSpec[], fields?: FieldSpec[]) => {
        if (model === "Post") registered.push(fields ?? []);
      }
    }) as unknown as Backend;
    store.save("Post", { uuid: "p1", title: "t", author: "u1" }, ctx); // `author` lives in the overflow
    await store.persist(ctx);
    await runMigrations(store, [{ name: "0001", up: (m) => m.renameField("Post", "author", "writer", "scalar") }], {
      models: { Post: { fields: [{ name: "title", type: "text" }], indexes: [] } },
      skipLock: true
    });
    expect(registered.at(-1)!.map((field) => field.name)).toEqual(["title"]);
  });
});

describe("a document store without a registered layout", () => {
  it("runs a generic pass, keeping the registration it has", async () => {
    const registrations: string[] = [];
    const store = Object.assign(new InMemoryBackend(), {
      registerModel: (model: string) => {
        registrations.push(model);
      }
    }) as unknown as Backend;
    await expect(applyOp(store, { kind: "dropField", model: "M", field: "x" }, options({ models: {} }))).resolves.toBeDefined();
    expect(registrations).toEqual([]);
  });
});

describe("idempotence", () => {
  const ops: MigrationOp[] = [
    { kind: "dropField", model: "M", field: "legacy" },
    { kind: "copyField", model: "M", from: "a", to: "b", type: "text", overwrite: false },
    { kind: "renameField", model: "M", from: "c", to: "d", type: "text" },
    { kind: "retypeField", model: "M", field: "n", from: "integer", to: "text" },
    { kind: "addField", model: "M", field: "tier", type: "text", fill: "free" }
  ];

  for (const op of ops) {
    it(`${op.kind} is a no-op on a second run`, async () => {
      const backend = await seeded([{ uuid: "a", legacy: 1, a: "A", c: "C", n: 5 }]);
      await applyOp(backend, op, options());
      const afterFirst = await readAll(backend);

      const second = await applyOp(backend, op, options());
      expect(second.rows).toBe(0);
      expect(await readAll(backend)).toEqual(afterFirst);
    });
  }
});

describe("a transform keeps each record's identity", () => {
  async function seededItems() {
    const backend = new InMemoryBackend();
    backend.save("Item", { uuid: "a", n: 1 }, SYSTEM_CONTEXT);
    backend.save("Item", { uuid: "b", n: 2 }, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    return backend;
  }
  const items = { Item: { fields: [], indexes: [] } };

  it("refuses to change a uuid, which would insert a duplicate the scan then revisits", async () => {
    const backend = await seededItems();
    const migration: Migration = {
      name: "m",
      transforms: { rekey: (row) => ({ ...row, uuid: `${String(row.uuid)}-new` }) },
      up: (m) => m.transform("Item", "rekey", [])
    };
    await expect(runMigrations(backend, [migration], { models: items })).rejects.toThrow(/changed a record's uuid/);
    expect((await backend.query({ model: "Item", where: { type: "all" }, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT)).map((r) => r.uuid).sort()).toEqual(["a", "b"]);
  });

  it("keeps the uuid a transform leaves out", async () => {
    const backend = await seededItems();
    const migration: Migration = {
      name: "m",
      transforms: { strip: (row) => ({ n: Number(row.n) * 10 }) },
      up: (m) => m.transform("Item", "strip", ["n"])
    };
    await runMigrations(backend, [migration], { models: items });
    const rows = await backend.query({ model: "Item", where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, SYSTEM_CONTEXT);
    expect(rows).toEqual([{ uuid: "a", n: 10 }, { uuid: "b", n: 20 }]);
  });
});

describe("what a resume may apply again", () => {
  it("is every op but a transform and a retype that JSON-encodes", () => {
    const safe: MigrationOp[] = [
      { kind: "addField", model: "M", field: "f", type: "text" },
      { kind: "dropField", model: "M", field: "f" },
      { kind: "renameField", model: "M", from: "a", to: "b", type: "text" },
      { kind: "copyField", model: "M", from: "a", to: "b", type: "text", overwrite: false },
      { kind: "retypeField", model: "M", field: "f", from: "integer", to: "float" },
      { kind: "retypeField", model: "M", field: "f", from: "json", to: "json" }
    ];
    const unsafe: MigrationOp[] = [
      { kind: "transform", model: "M", transform: "t", fields: [] },
      { kind: "retypeField", model: "M", field: "f", from: "text", to: "json" } // "abc" → "\"abc\"" → …
    ];
    expect(safe.map(reappliesSafely)).toEqual(safe.map(() => true));
    expect(unsafe.map(reappliesSafely)).toEqual(unsafe.map(() => false));
  });
});

describe("the record pass's writes", () => {
  function counting(inner: Backend) {
    const seen = { saves: [] as PersistedChange[], persists: 0 };
    const backend: Backend = {
      capabilities: inner.capabilities,
      query: (plan, c) => inner.query(plan, c),
      queryUuids: (plan, c) => inner.queryUuids(plan, c),
      save: (model, rec, c: Context, dirty) => {
        seen.saves.push({ model, record: rec, dirty });
        inner.save(model, rec, c, dirty);
      },
      remove: (model, rec, c) => inner.remove(model, rec, c),
      persist: (c) => {
        seen.persists += 1;
        return inner.persist(c);
      },
      changes: (listener, c) => inner.changes(listener, c)
    };
    return { backend, seen };
  }

  it("hints exactly the fields a transform changed or removed", async () => {
    const { backend, seen } = counting(await seeded([{ uuid: "a", n: 1, keep: "x", gone: true }]));
    const edit: RecordTransform = (row) => {
      const next: JsonObject = { ...row, n: 2 };
      delete next.gone;
      return next;
    };
    await applyOp(backend, { kind: "transform", model: "M", transform: "edit", fields: ["n"] }, options({ transforms: { edit } }));
    expect(seen.saves[0]!.dirty).toEqual(["uuid", "n", "gone"]);
  });

  it("sees a transform that edits its argument in place, which is handed a copy", async () => {
    const { backend, seen } = counting(await seeded([{ uuid: "a", n: 1 }]));
    const inPlace: RecordTransform = (row) => {
      (row as JsonObject).n = 5;
      return row;
    };
    await applyOp(backend, { kind: "transform", model: "M", transform: "inPlace", fields: [] }, options({ transforms: { inPlace } }));
    expect(seen.saves[0]!.dirty).toEqual(["uuid", "n"]);
    expect(await readAll(backend)).toEqual([{ uuid: "a", n: 5 }]);
  });

  it("persists nothing for pages that need no change", async () => {
    const { backend, seen } = counting(await seeded([{ uuid: "a", n: 1 }, { uuid: "b", n: 2 }, { uuid: "c", n: 3 }]));
    await applyOp(backend, { kind: "addField", model: "M", field: "n", type: "integer" }, options());
    expect(seen.persists).toBe(0);
  });

  it("reports progress as pages land", async () => {
    const backend = await seeded([{ uuid: "a", x: 1 }, { uuid: "b", x: 1 }, { uuid: "c", x: 1 }]);
    const reports: number[] = [];
    await applyOp(backend, { kind: "dropField", model: "M", field: "x" }, options({ onProgress: (p) => void reports.push(p.rows) }));
    expect(reports).toEqual([2, 3]);
  });

  it("drops a null source on rename without carrying it", async () => {
    const backend = await seeded([{ uuid: "a", old: null, other: 1 }]);
    await applyOp(backend, { kind: "renameField", model: "M", from: "old", to: "new", type: "text" }, options());
    expect(await readAll(backend)).toEqual([{ uuid: "a", other: 1 }]);
  });

  it("clears a mirrored copy only when it is exact", async () => {
    const rows = [{ uuid: "a", from: null, to: "kept" }];
    const loose = await seeded(rows);
    await applyOp(loose, { kind: "copyField", model: "M", from: "from", to: "to", type: "text", overwrite: true }, options());
    expect(await readAll(loose)).toEqual([{ uuid: "a", from: null, to: "kept" }]);
    const exact = await seeded(rows);
    await applyOp(exact, { kind: "copyField", model: "M", from: "from", to: "to", type: "text", overwrite: true, exact: true }, options());
    expect(await readAll(exact)).toEqual([{ uuid: "a", from: null }]);
  });

  it("names the store a raw SQL step can't run on", async () => {
    const op: MigrationOp = { kind: "rawSql", dialect: "*", statement: "SELECT 1", params: [], phase: "expand" };
    await expect(applyOp(new InMemoryBackend(), op, options({ backendName: "TheStore" }))).rejects.toThrow(/TheStore/);
    await expect(applyOp(new InMemoryBackend(), op, options())).rejects.toThrow(/the portable executor/);
  });
});

describe("an index op on a schema-aware store", () => {
  const index = (name: string, unique = false): IndexSpec => ({ name, fields: [{ path: name }], ...(unique ? { unique: true } : {}) });
  function recording(registered: IndexSpec[] = []) {
    const calls: Array<{ fields: FieldSpec[] | undefined; indexes: IndexSpec[] }> = [];
    const backend = Object.assign(new InMemoryBackend(), {
      registerModel: (_model: string, indexes: IndexSpec[], fields?: FieldSpec[]) => void calls.push({ fields, indexes }),
      registeredIndexes: () => registered
    }) as unknown as Backend;
    return { backend, calls };
  }

  it("changes only the named index, keeping the layout's others", async () => {
    const fields: FieldSpec[] = [{ name: "a", type: "text" }];
    const layout = { M: { fields, indexes: [index("a"), index("b")] } };
    const { backend, calls } = recording();
    const registered = new Set<string>();
    await applyOp(backend, { kind: "addIndex", model: "M", index: index("c", true) }, options({ models: layout, registered }));
    await applyOp(backend, { kind: "dropIndex", model: "M", index: "a" }, options({ models: layout }));
    expect(calls).toEqual([
      { fields, indexes: [index("a"), index("b"), index("c", true)] },
      { fields, indexes: [index("b")] }
    ]);
    expect([...registered]).toEqual(["M"]);
  });

  it("changes only the named index against what a document store has registered, when there's no layout", async () => {
    const { backend, calls } = recording([index("a"), index("b")]);
    await applyOp(backend, { kind: "addIndex", model: "M", index: index("c") }, options({ models: {} }));
    await applyOp(backend, { kind: "dropIndex", model: "M", index: "a" }, options({ models: {} }));
    expect(calls.map((call) => call.indexes)).toEqual([[index("a"), index("b"), index("c")], [index("b")]]);
  });

  it("refuses on a columnar store with no layout, which would provision from nothing", async () => {
    const { backend } = recording();
    Object.assign(backend, { columnar: true });
    await expect(applyOp(backend, { kind: "dropIndex", model: "M", index: "a" }, options({ models: {} }))).rejects.toThrow(SchemaUnknownError);
  });

  it("is a no-op on a store with no registrations", async () => {
    expect(await applyOp(new InMemoryBackend(), { kind: "dropIndex", model: "M", index: "a" }, options())).toEqual({ rows: 0 });
  });
});

describe("the layout a columnar store is registered with, step by step", () => {
  it("is the shape at each step, never the final one early", async () => {
    const registered: string[] = [];
    const backend = Object.assign(new InMemoryBackend(), {
      columnar: true,
      registerModel: (model: string, _indexes: IndexSpec[], fields?: FieldSpec[]) => {
        if (model === "M") registered.push((fields ?? []).map((field) => `${field.name}:${field.type}`).join(","));
      }
    });
    backend.save("M", { uuid: "a", old: "x", n: 1, gone: 1 }, ctx);
    await backend.persist(ctx);
    const final: FieldSpec[] = [
      { name: "new", type: "text" },
      { name: "n", type: "float" },
      { name: "added", type: "text" }
    ];
    const migration: Migration = {
      name: "m1",
      transforms: { same: (row) => row },
      up: (m) => {
        m.transform("M", "same", ["n"], undefined, { phase: "expand" });
        m.renameField("M", "old", "new", "text");
        m.retypeField("M", "n", "integer", "float");
        m.addField("M", "added", "text", { fill: "f" });
        m.dropField("M", "gone");
      }
    };
    await runMigrations(backend as unknown as Backend, [migration], { models: { M: { fields: final, indexes: [] } }, skipLock: true });
    expect(registered).toEqual([
      "n:integer,old:text", // the transform: before the rename and the retype
      "new:text,n:integer", // the rename: renamed, not yet retyped
      "new:text,n:float", // the retype
      "new:text,n:float,added:text", // the fill
      "new:text,n:float,added:text", // the drop (`gone` was never declared)
      "new:text,n:float,added:text" // the full registration restored at the end
    ]);
  });
});
