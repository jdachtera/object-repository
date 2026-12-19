/**
 * A computed patch (`set(expr)`, a bare value expression, `inc`, `mul`) is held to the field's schema,
 * as a literal `set` is.
 *
 * Left to the engines, `patch(id, { n: div(field("a"), field("b")) })` into an `integer()` field would
 * store 0.666…, round to 1, or fail the statement. Every engine refuses it with the same
 * `ValidationError` and writes nothing. SQLite and Mongo compute a patch in the store when the result is
 * sure to fit the field (integer arithmetic into an `integer()`, any arithmetic into a `float()`, text
 * into a `text()`), and otherwise read, compute, validate and write, as the other engines always do.
 * Run on every engine.
 */
import { describe, it, expect, vi } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { inc, mul as mulBy, set } from "./patch.js";
import { text, integer, float, boolean, json } from "../properties/factories.js";
import { eq, gt, add, concat, cmp, div, field, mul, sub } from "../expressions/index.js";
import { ValidationError } from "../properties/schema.js";
import type { StandardSchemaV1 } from "../core/standardSchema.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const engines = useEngines("cp_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

const nonNegative: StandardSchemaV1<unknown, number> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (v) => (Number.isInteger(v) && (v as number) >= 0 ? { value: v as number } : { issues: [{ message: "Expected a non-negative integer" }] })
  }
};

function define(orm: RepositoryManager) {
  return orm.define({
    name: "cp_lines",
    properties: {
      a: integer(),
      b: integer(),
      n: integer(),
      f: float(),
      label: text(),
      flag: boolean(),
      stock: integer({ schema: nonNegative }),
      meta: json<{ a: number }>()
    }
  });
}

async function boot(backend: Backend, rows: Array<{ uuid: string; b: number }> = [{ uuid: "1", b: 3 }]) {
  const orm = new RepositoryManager({ backend });
  const lines = define(orm);
  await orm.ready();
  for (const { uuid, b } of rows) lines.save(lines.createInstance({ uuid, a: 2, b, n: 33, f: 0, label: "x", flag: false, stock: 3 }));
  await lines.persist();
  return lines;
}

/** The stored rows, read by a second manager over the same store. */
async function stored(backend: Backend) {
  const lines = define(new RepositoryManager({ backend }));
  return (await lines.all().sort("uuid").list()).map(({ uuid, n, f, label, flag, stock, meta }) => ({ uuid, n, f, label, flag, stock, meta: meta ?? null }));
}

const untouched = { uuid: "1", n: 33, f: 0, label: "x", flag: false, stock: 3, meta: null };

describe("a computed patch is validated against the field's schema", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      const open = async (skip: () => void): Promise<Backend> => {
        const backend = await engine.open();
        if (!backend) skip();
        return backend!;
      };

      it("refuses a non-integer result for an integer() field, and writes nothing", async (context) => {
        const backend = await open(() => context.skip());
        const lines = await boot(backend);
        await expect(lines.patch("1", { n: 0.5 })).rejects.toThrow("Expected an integer"); // a literal is checked up front
        await expect(lines.patch("1", { n: div(field("a"), field("b")) })).rejects.toThrow(ValidationError);
        await expect(lines.patch("1", { n: set(mul(field("b"), 0.5)) })).rejects.toThrow("Expected an integer");
        await expect(lines.patch("1", { n: inc(0.5) })).rejects.toThrow("Expected an integer");
        await expect(lines.patch("1", { n: mulBy(1.01) })).rejects.toThrow("Expected an integer");
        await expect(lines.patch("1", { n: div(field("a"), field("b")) }, { where: gt("a", 0) })).rejects.toThrow("Expected an integer");
        await expect(lines.patchWhere(eq("a", 2), { n: div(mul(100, field("a")), field("b")) })).rejects.toThrow("Expected an integer");
        expect(await stored(backend)).toEqual([untouched]);
      });

      it("patchWhere writes no row when one row's result is invalid", async (context) => {
        const backend = await open(() => context.skip());
        const lines = await boot(backend, [{ uuid: "1", b: 1 }, { uuid: "2", b: 2 }, { uuid: "3", b: 3 }]);
        await expect(lines.patchWhere(gt("b", 0), { n: div(10, field("b")), label: "patched" })).rejects.toThrow("Expected an integer");
        expect((await stored(backend)).map((row) => [row.uuid, row.n, row.label])).toEqual([["1", 33, "x"], ["2", 33, "x"], ["3", 33, "x"]]);
        expect(await lines.patchWhere(gt("b", 0), { n: sub(10, field("b")) })).toBe(3);
        expect((await stored(backend)).map((row) => row.n)).toEqual([9, 8, 7]);
      });

      it("refuses a result of the wrong type, and stores a boolean result as a boolean", async (context) => {
        const backend = await open(() => context.skip());
        const lines = await boot(backend);
        await expect(lines.patch("1", { label: add(field("a"), 1) })).rejects.toThrow("Expected a string");
        await expect(lines.patch("1", { n: cmp(field("a"), ">", 1) })).rejects.toThrow("Expected an integer");
        await lines.patch("1", { flag: cmp(field("a"), ">", 1) });
        // a json() field stores a JSON string: a computed one is decoded, checked and stored encoded
        await expect(lines.patch("1", { meta: concat("not ", "json") })).rejects.toThrow(ValidationError);
        await lines.patch("1", { meta: concat('{"a":', field("b"), "}") });
        expect(await stored(backend)).toEqual([{ ...untouched, flag: true, meta: { a: 3 } }]);
      });

      it("holds a computed value to the field's own schema", async (context) => {
        const backend = await open(() => context.skip());
        const lines = await boot(backend);
        await expect(lines.patch("1", { stock: inc(-5) })).rejects.toThrow("Expected a non-negative integer");
        await expect(lines.patchWhere(eq("uuid", "1"), { stock: sub(field("stock"), 4) })).rejects.toThrow("Expected a non-negative integer");
        expect((await lines.patch("1", { stock: inc(-1) }))!.stock).toBe(2);
        expect(await stored(backend)).toEqual([{ ...untouched, stock: 2 }]);
      });

      it("stores a valid computed result", async (context) => {
        const backend = await open(() => context.skip());
        const lines = await boot(backend);
        const patched = await lines.patch("1", { n: mul(field("a"), field("b")), f: div(field("a"), field("b")), label: concat(field("label"), "-", field("n")) });
        expect([patched!.n, patched!.f, patched!.label]).toEqual([6, 2 / 3, "x-33"]);
        await lines.patch("1", { n: inc(2) });
        await lines.patch("1", { n: mulBy(3) });
        expect(await stored(backend)).toEqual([{ ...untouched, n: 24, f: 2 / 3, label: "x-33" }]);
      });
    });
  }
});

describe("SQLite keeps the atomic native patch where the result is sure to fit", () => {
  it("compiles integer arithmetic into an integer() field, and reads first otherwise", async () => {
    const backend = new SQLiteBackend(new DatabaseSync(":memory:"));
    const lines = await boot(backend);
    const patch = vi.spyOn(backend, "patch");
    const patchMany = vi.spyOn(backend, "patchMany");
    // Into an integer(), float() or date() the native update carries a range guard, so `patch` goes
    // through `patchMany` (`uuid = ? AND <result within its field's range>`): still one atomic UPDATE.
    await lines.patch("1", { n: inc(1), f: div(field("a"), field("b")), label: concat(field("label"), "!") });
    await lines.patch("1", { n: add(field("n"), mul(field("a"), field("b"))) }, { where: gt("a", 0) });
    await lines.patchWhere(eq("a", 2), { n: sub(field("n"), 1) });
    // No ranged target: the plain native patch, which on the columnar backend is `patchMany` by uuid.
    await lines.patch("1", { label: concat(field("label"), "!") });
    expect([patch.mock.calls.length, patchMany.mock.calls.length]).toEqual([1, 4]);

    await lines.patch("1", { n: div(field("n"), 3) }); // 39 / 3: not sure to be an integer → read, check, write
    await lines.patch("1", { stock: inc(1) }); // a schema of its own: only a check in JS can apply it
    await lines.patch("1", { flag: cmp(field("a"), ">", 1) }); // SQLite would store 1, not true
    // Each checked value is then written as a compare-and-set: a `set` of it, guarded by what was read.
    expect([patch.mock.calls.length, patchMany.mock.calls.length]).toEqual([1, 7]);
    expect(patchMany.mock.calls.slice(4).map(([, , ops]) => Object.values(ops).map((op) => op.kind))).toEqual([["set"], ["set"], ["set"]]);
    expect(await stored(backend)).toEqual([{ uuid: "1", n: 13, f: 2 / 3, label: "x!!", flag: true, stock: 4, meta: null }]);
  });
});
