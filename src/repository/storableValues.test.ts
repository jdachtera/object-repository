/**
 * Values some store can't hold are refused on every engine, when they are validated — not accepted by
 * some engines and refused (or failed) by others at write time.
 *
 * - `integer()` holds a safe integer. A JS number past 2^53 is already rounded, and the columnar SQL
 *   stores (a `bigint` column) refuse one past 2^63 with a raw driver error while the reference, SQLite,
 *   IndexedDB and Mongo store it. A custom schema or codec doesn't widen that, and neither does a patch
 *   SQLite or Mongo computes in the store.
 * - `text()` can't hold U+0000 (NUL): Postgres refuses it ("invalid byte sequence"), and its rollback loses
 *   the whole persist. A string inside an `array()`/`embedded()` value can't either (Postgres's `jsonb`
 *   extraction refuses it, so a nested filter fails on every row; Mongo refuses NUL in a key). `json()`
 *   is opaque JSON text, where NUL is escaped: it round-trips everywhere and stays allowed.
 * - Half of a surrogate pair, what is left of a text cut inside an emoji, isn't text to a database: the SQL drivers
 *   and Mongo's write U+FFFD for it. So does the JSON of an `array()`, `embedded()` or undeclared field on SQL, where
 *   it would be an escape that Postgres and MySQL refuse to read, and with it every query that looks into the field.
 *   Nor is JSON nested deeper than MySQL (100 levels) or SQLite (1,000) read it stored there.
 * - A filter whose comparand holds NUL answers like the reference everywhere: Postgres can't even bind it,
 *   so the answer can't come from the store there.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer, array, embedded, json, relationToOne } from "../properties/factories.js";
import { ScalarProperty } from "../properties/ScalarProperty.js";
import { ValidationError } from "../properties/schema.js";
import { eq, neq, gt, gte, lt, lte, between, inList, notInList, contains, exists, size, startsWith, includesText, not } from "../expressions/builders.js";
import type { Expression } from "../expressions/Expression.js";
import { onEveryEngine, useEngines, type Engine } from "../testing/engines.testutil.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { StandardSchemaV1 } from "../core/standardSchema.js";
import { inc, mul as mulBy, set } from "./patch.js";
import { add, field } from "../expressions/values.js";

const engines = useEngines("stv_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

/** A permissive custom schema — the kind that bypasses the built-in validators. */
const anyOf = <T>(type: string): StandardSchemaV1<unknown, T> => ({
  "~standard": { version: 1, vendor: "test", validate: (v) => (typeof v === type ? { value: v as T } : { issues: [{ message: type }] }) }
});

/** A money amount over an integer column: runtime 12.34 ↔ stored 1234. */
const cents = () => new ScalarProperty<number, number>({ schema: anyOf<number>("number"), codec: { encode: (v) => Math.round(v * 100), decode: (s) => s / 100 }, type: "integer" });

/** The `ValidationError` message `fn` throws, or "accepted". */
function refusal(fn: () => unknown): string {
  try {
    fn();
    return "accepted";
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    return (error as Error).message;
  }
}

async function refusalAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "accepted";
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    return (error as Error).message;
  }
}

describe("integer() holds a safe integer on every engine", () => {
  async function scenario(backend: Backend) {
    const orm = new RepositoryManager({ backend });
    const rows = orm.define({ name: "stv_ints", properties: { n: integer(), loose: integer({ schema: anyOf<number>("number") }), amount: cents(), label: text() } });
    await orm.ready();
    const refused = {
      twoTo64: refusal(() => rows.createInstance({ n: 2 ** 64 })),
      twoTo53: refusal(() => rows.createInstance({ n: 2 ** 53 })),
      minInt64: refusal(() => rows.createInstance({ n: -(2 ** 63) })),
      huge: refusal(() => rows.createInstance({ n: 1e300 })),
      fraction: refusal(() => rows.createInstance({ n: 1.5 })),
      customSchema: refusal(() => rows.createInstance({ loose: 2 ** 60 })),
      codec: refusal(() => rows.createInstance({ amount: 2 ** 53 })) // stored as 2^53 · 100
    };
    rows.save(rows.createInstance({ uuid: "max", n: Number.MAX_SAFE_INTEGER, loose: 1, amount: 12.34, label: "max" }));
    rows.save(rows.createInstance({ uuid: "min", n: Number.MIN_SAFE_INTEGER, loose: 2, amount: 0.5, label: "min" }));
    await rows.persist();
    const patched = await refusalAsync(() => rows.patch("max", { n: 2 ** 60 }));
    const upserted = await refusalAsync(() => rows.upsert(eq("label", "new"), { set: { label: "new" }, setOnInsert: { n: 2 ** 60 } }));
    const fresh = new RepositoryManager({ backend }).define({ name: "stv_ints", properties: { n: integer(), loose: integer(), amount: cents(), label: text() } });
    return {
      refused,
      patched,
      upserted,
      stored: (await fresh.all().sort("label").list()).map((r) => [r.uuid, r.n, r.amount]),
      found: (await fresh.all().filter(eq("n", Number.MAX_SAFE_INTEGER)).listUuids())
    };
  }

  for (const engine of every) {
    it(`refuses past 2^53 at validation, keeps ±(2^53 − 1) [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      try {
        const result = await scenario(backend);
        expect(result).toEqual(await scenario(engines.reference()));
        expect(Object.values(result.refused).filter((m) => /safe integer/.test(m))).toHaveLength(6);
        expect(result.refused.fraction).toBe("Expected an integer");
        expect(result.patched).toMatch(/safe integer/);
        expect(result.upserted).toMatch(/safe integer/);
        expect(result.stored).toEqual([
          ["max", Number.MAX_SAFE_INTEGER, 12.34],
          ["min", Number.MIN_SAFE_INTEGER, 0.5]
        ]);
        expect(result.found).toEqual(["max"]);
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    });
  }
});

describe("a computed patch can't take an integer() past 2^53 on any engine", () => {
  // SQLite and Mongo compute inc/mul/setExpr in the store, which can't refuse a value: a guard keeps the
  // overflowing row out of the native update, and the checked path refuses it, as on every other engine.
  async function scenario(backend: Backend) {
    const orm = new RepositoryManager({ backend });
    const counters = orm.define({ name: "stv_counters", properties: { n: integer(), label: text() } });
    await orm.ready();
    counters.save(counters.createInstance({ uuid: "top", n: Number.MAX_SAFE_INTEGER - 1, label: "a" }));
    counters.save(counters.createInstance({ uuid: "low", n: 1, label: "a" }));
    counters.save(counters.createInstance({ uuid: "neg", n: Number.MIN_SAFE_INTEGER + 1, label: "b" }));
    await counters.persist();
    const inc1 = await refusalAsync(() => counters.patch("top", { n: inc(1) })); // reaches MAX exactly
    const inc2 = await refusalAsync(() => counters.patch("top", { n: inc(1) })); // would pass it
    const guarded = await refusalAsync(() => counters.patch("top", { n: inc(5) }, { where: eq("label", "a") }));
    const guardMiss = await counters.patch("top", { n: inc(5) }, { where: eq("label", "zzz") });
    const dec = await refusalAsync(() => counters.patch("neg", { n: inc(-2) }));
    const doubled = await refusalAsync(() => counters.patch("top", { n: mulBy(2) }));
    const computed = await refusalAsync(() => counters.patch("top", { n: set(add(field("n"), 10)) }));
    const missing = await counters.patch("nobody", { n: inc(1) });
    // patchWhere is all or nothing: one row out of range refuses the patch, "low" is left as it was.
    const many = await refusalAsync(() => counters.patchWhere(eq("label", "a"), { n: inc(1) }));
    const fine = await counters.patchWhere(eq("label", "a"), { n: inc(-1) });
    const fresh = new RepositoryManager({ backend }).define({ name: "stv_counters", properties: { n: integer(), label: text() } });
    return {
      inc1,
      inc2,
      guarded,
      guardMiss,
      dec,
      doubled,
      computed,
      missing,
      many,
      fine,
      stored: (await fresh.all().sort("n").list()).map((r) => [r.uuid, r.n])
    };
  }

  for (const engine of every) {
    it(`refuses inc, mul and setExpr results past ±(2^53 − 1), natively or not [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      try {
        const result = await scenario(backend);
        expect(result).toEqual(await scenario(engines.reference()));
        expect(result.inc1).toBe("accepted");
        for (const refused of [result.inc2, result.guarded, result.dec, result.doubled, result.computed, result.many]) expect(refused).toMatch(/safe integer/);
        expect([result.guardMiss, result.missing, result.fine]).toEqual([null, null, 2]);
        expect(result.stored).toEqual([
          ["neg", Number.MIN_SAFE_INTEGER + 1],
          ["low", 0],
          ["top", Number.MAX_SAFE_INTEGER - 1]
        ]);
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    });
  }
});

describe("text with U+0000 is refused on every engine", () => {
  const NUL = "pasted from a log\u0000 file";

  async function scenario(backend: Backend) {
    const orm = new RepositoryManager({ backend });
    const define = () =>
      orm.define({
        name: "stv_docs",
        properties: {
          title: text(),
          loose: text({ schema: anyOf<string>("string") }),
          tags: array<string>(),
          profile: embedded<Record<string, unknown>>(),
          blob: json<Record<string, string>>()
        }
      });
    const docs = define();
    await orm.ready();
    const refused = {
      text: refusal(() => docs.createInstance({ title: NUL })),
      customSchema: refusal(() => docs.createInstance({ loose: NUL })),
      arrayElement: refusal(() => docs.createInstance({ tags: ["ok", NUL] })),
      embeddedValue: refusal(() => docs.createInstance({ profile: { bio: { long: NUL } } })),
      embeddedKey: refusal(() => docs.createInstance({ profile: { "a\u0000b": 1 } }))
    };
    // A clean record in the same batch is not lost (the refusal comes before any store sees the write),
    // and json() — opaque JSON text, NUL escaped — keeps a NUL on every engine.
    docs.save(docs.createInstance({ uuid: "1", title: "clean", tags: ["a"], profile: { tier: "free" }, blob: { s: NUL } }));
    await docs.persist();
    const patched = await refusalAsync(() => docs.patch("1", { title: NUL }));
    const fresh = new RepositoryManager({ backend }).define({ name: "stv_docs", properties: { title: text(), tags: array<string>(), profile: embedded<Record<string, unknown>>(), blob: json<Record<string, string>>() } });
    const row = await fresh.get("1");
    return { refused, patched, row: { title: row?.title, tags: row?.tags, profile: row?.profile, blob: row?.blob } };
  }

  for (const engine of every) {
    it(`refuses NUL in text(), array() and embedded(); json() keeps it [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      try {
        const result = await scenario(backend);
        expect(result).toEqual(await scenario(engines.reference()));
        for (const message of Object.values(result.refused)) expect(message).toMatch(/U\+0000/);
        expect(result.patched).toMatch(/U\+0000/);
        expect(result.row).toEqual({ title: "clean", tags: ["a"], profile: { tier: "free" }, blob: { s: NUL } });
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    });
  }
});

describe("JSON a database can't read isn't stored, and leaves every other record findable", () => {
  const seed = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    orm.define({ name: "stv_owner", properties: { name: text() } });
    const notes = orm.define({
      name: "stv_note",
      properties: { title: text(), tags: array<string>(), meta: embedded<JsonObject>(), owner: relationToOne({ model: "stv_owner" }) }
    });
    await orm.ready();
    notes.save(notes.createInstance({ uuid: "n1", title: "one", tags: ["a"], meta: { city: "oslo" }, owner: { uuid: "o1" } } as never));
    await notes.persist();
    /** What a filter on each of the fields kept as JSON finds. */
    const found = async () => {
      const filters = [contains("tags", "a"), size("tags", 1), eq("meta.city", "oslo"), eq("owner", "o1"), exists("owner")];
      return Promise.all(filters.map(async (filter) => (await backend.queryUuids({ model: "stv_note", where: filter.serialize(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT)).sort()));
    };
    return { notes, found };
  };
  const nested = (levels: number): JsonObject => (levels > 1 ? { in: nested(levels - 1) } : { in: 1 });

  onEveryEngine(engines, "a text cut inside an emoji", async (backend) => {
    const { notes, found } = await seed(backend);
    const cut = "party 🎉".slice(0, -1);
    notes.save(notes.createInstance({ uuid: "n2", title: cut, tags: ["a", cut], meta: { city: cut, [cut]: 1 }, owner: { uuid: cut } } as never));
    await notes.persist();
    const of = async (filter: Expression) => (await notes.all().filter(filter).list()).map((note) => note.uuid);
    return { found: await found(), cut: [await of(contains("tags", cut)), await of(eq("title", cut)), await of(inList("title", [cut])), await of(eq("meta.city", cut))] };
  }, 120_000, { "Postgres (pg-mem)": "it holds texts as JavaScript has them, half pairs and all" });

  // Mongo refuses it by itself, from some 180 levels.
  for (const [name, levels] of [["MySQL", 100], ["SQLite", 1000]] as const) {
    it(`nested deeper than ${name} reads`, async (context) => {
      await engines.exclusive(name, async () => {
        const backend = await engines.list.find((engine) => engine.name === name)!.open();
        if (!backend) return context.skip();
        const { notes, found } = await seed(backend);
        const save = async (uuid: string, fields: object) => {
          backend.save("stv_note", { uuid, ...fields }, SYSTEM_CONTEXT);
          return backend.persist(SYSTEM_CONTEXT);
        };
        await save("n2", { meta: nested(levels) });
        for (const fields of [{ meta: nested(levels + 1) }, { tags: [nested(levels)] }, { undeclared: nested(levels) }]) {
          await expect(save("n3", fields)).rejects.toThrow(ValidationError);
        }
        expect(await found()).toEqual([["n1"], ["n1"], ["n1"], ["n1"], ["n1"]]);
        expect((await notes.all().list()).map((note) => note.uuid).sort()).toEqual(["n1", "n2"]);
      });
    });
  }
});

describe("a comparand holding U+0000 answers like the reference on every engine", () => {
  const names = ["", "a", "a b", "ab", "b", "é"];

  async function scenario(backend: Backend) {
    const orm = new RepositoryManager({ backend });
    const docs = orm.define({ name: "stv_names", properties: { name: text(), tags: array<string>(), profile: embedded<{ tier: string }>() } });
    await orm.ready();
    names.forEach((name, i) => docs.save(docs.createInstance({ uuid: String(i), name, tags: [name], profile: { tier: name } })));
    docs.save(docs.createInstance({ uuid: "none" })); // every field absent
    await docs.persist();
    const q = async (filter: Expression) => (await docs.all().filter(filter).listUuids()).sort();
    return {
      eq: await q(eq("name", "a\u0000")),
      neq: await q(neq("name", "a\u0000")),
      lt: await q(lt("name", "a\u0000b")),
      lte: await q(lte("name", "a\u0000")),
      gt: await q(gt("name", "a\u0000")),
      gte: await q(gte("name", "a\u0000z")),
      betweenLow: await q(between("name", "a\u0000", "b")),
      betweenHigh: await q(between("name", "", "a\u0000")),
      in: await q(inList("name", ["a\u0000", "b"])),
      nin: await q(notInList("name", ["a\u0000", "b"])),
      prefix: await q(startsWith("name", "a\u0000")),
      notSubstring: await q(not(includesText("name", "\u0000"))),
      arrayEq: await q(eq("tags", "a\u0000")),
      arrayContains: await q(contains("tags", "a\u0000")),
      nested: await q(eq("profile.tier", "a\u0000")),
      nestedBelow: await q(lt("profile.tier", "a\u0000")),
      count: await docs.all().filter(eq("name", "a\u0000")).count()
    };
  }

  for (const engine of every) {
    it(`folds a NUL comparand to its exact answer [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      try {
        const result = await scenario(backend);
        expect(result).toEqual(await scenario(engines.reference()));
        // NUL is the lowest code point: below "a\0…" is everything up to "a", above it everything past "a".
        expect(result).toEqual({
          eq: [],
          neq: ["0", "1", "2", "3", "4", "5", "none"],
          lt: ["0", "1"],
          lte: ["0", "1"],
          gt: ["2", "3", "4", "5"],
          gte: ["2", "3", "4", "5"],
          betweenLow: ["2", "3", "4"],
          betweenHigh: ["0", "1"],
          in: ["4"],
          nin: ["0", "1", "2", "3", "5", "none"],
          prefix: [],
          notSubstring: ["0", "1", "2", "3", "4", "5", "none"],
          arrayEq: [],
          arrayContains: [],
          nested: [],
          nestedBelow: ["0", "1"],
          count: 0
        });
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    });
  }
});
