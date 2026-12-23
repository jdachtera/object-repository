/**
 * What an application takes from a request and hands to `patch()`: a value stays a value, whatever its shape, and a key
 * names a field, and nothing of the process.
 */
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { mongoCollection } from "../compat/mongo.js";
import type { Backend } from "../core/Backend.js";
import { all, eq } from "../expressions/builders.js";
import { field } from "../expressions/values.js";
import { embedded, integer, text } from "../properties/factories.js";
import { ValidationError } from "../properties/schema.js";
import { addToSet, inc, mul, normalizePatch, pull, push, set, unset } from "./patch.js";
import { RepositoryManager } from "./RepositoryManager.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const stores: Array<[string, () => Backend]> = [
  ["memory", () => new InMemoryBackend()],
  ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
  ["a policy over memory", () => new PolicyBackend(new InMemoryBackend(), { read: () => null })]
];

async function users(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({
    name: "User",
    properties: { name: text({ required: true }), credits: integer(), passwordHash: text(), prefs: embedded<Record<string, unknown>>() }
  });
  await orm.ready();
  await repo.create({ uuid: "ann", name: "Ann", credits: 1, passwordHash: "hash-of-ann", prefs: { theme: "dark" } } as never);
  const stored = async () => (
    await backend.query({ model: "User", where: all().serialize(), order: [], paging: { start: 0 } }, { identity: null })
  )[0]!;
  return { repo, stored };
}

const fromRequest = (body: unknown) => JSON.parse(JSON.stringify(body)) as never;

describe.each(stores)("a patch's value from a request, on %s", (_name, open) => {
  it("isn't carried out as an operation, whatever its shape", async () => {
    const { repo, stored } = await users(open());
    const before = await stored();
    const shapes: Record<string, unknown> = {
      set: { kind: "setExpr", value: { type: "field", path: "passwordHash" } },
      inc: { kind: "inc", by: 1000 },
      mul: { kind: "mul", by: 1000 },
      unset: { kind: "unset" },
      push: { kind: "push", values: [1] },
      addToSet: { kind: "addToSet", values: [1] },
      pull: { kind: "pull", values: [1] }
    };
    for (const [builder, value] of Object.entries(shapes)) {
      for (const name of ["name", "credits", "prefs", "prefs.theme"]) {
        const message = `build the op with ${builder}(), or write set(value) to store it as it is.`;
        await expect(repo.patch("ann", { [name]: fromRequest(value) })).rejects.toThrow(message);
        await expect(repo.patchWhere(all(), { [name]: fromRequest(value) })).rejects.toBeInstanceOf(ValidationError);
      }
    }
    await expect(
      repo.patch("ann", { name: fromRequest(shapes.set) })
    ).rejects.toThrow('name: an object with kind "setExpr" was given as a value');
    expect(await stored()).toEqual(before);
  });

  it("is stored as it is where the application says set()", async () => {
    const { repo, stored } = await users(open());
    await repo.patch("ann", { prefs: set(fromRequest({ kind: "inc", by: 5 })), "prefs.x": unset() } as never);
    expect((await stored()).prefs).toEqual({ kind: "inc", by: 5 });
    await repo.patch("ann", { prefs: { kind: "party", at: { kind: "inc", by: 1 } } as never });
    expect((await stored()).prefs).toEqual({ kind: "party", at: { kind: "inc", by: 1 } });
    await expect(repo.patch("ann", { name: set(fromRequest({ kind: "inc", by: 5 })) })).rejects.toBeInstanceOf(ValidationError);
    await mongoCollection(repo).updateOne({ uuid: "ann" }, { $set: { prefs: fromRequest({ kind: "unset" }) } } as never);
    expect((await stored()).prefs).toEqual({ kind: "unset" });
  });
});

it("a patch op of another copy of the library, or passed on by the application, is one", () => {
  const ops = { a: set(1), b: set(field("x")), c: unset(), d: inc(1), e: mul(2), f: push(1), g: addToSet(1), h: pull(1) };
  const anothers = Object.defineProperty({ kind: "inc", by: 1 }, Symbol.for("object-repository.patchOp"), { value: true });
  expect(normalizePatch({ ...ops, i: anothers as never })).toEqual({ ...ops, i: { kind: "inc", by: 1 } });
  expect(inc(1)).toEqual({ kind: "inc", by: 1 });
  expect(JSON.stringify(Object.keys(inc(1)))).toBe('["kind","by"]');
});

describe.each(stores)("a patch's key from a request, on %s", (_name, open) => {
  const prototype = Object.prototype as unknown as Record<string, unknown>;
  afterEach(() => {
    for (const name of ["isAdmin", "n"]) delete prototype[name];
  });

  it("doesn't reach what every object of the process inherits", async () => {
    const { repo, stored } = await users(open());
    const before = await stored();
    const keys = ["prefs.__proto__.isAdmin", "prefs.a.__proto__.isAdmin", "prefs.__proto__", "__proto__.isAdmin", "name.__proto__.isAdmin"];
    for (const key of keys) {
      const spec = { [key]: true } as never;
      await expect(repo.patch("ann", spec), key).rejects.toThrow(`"${key}" can't be patched: "__proto__" names no field.`);
      await expect(repo.patchWhere(all(), spec), key).rejects.toBeInstanceOf(ValidationError);
      await expect(mongoCollection(repo).updateOne({ uuid: "ann" }, { $set: spec }), key).rejects.toThrow();
    }
    await expect(repo.patch("ann", { "prefs.__proto__.n": inc(5) } as never)).rejects.toBeInstanceOf(ValidationError);
    await expect(repo.patch("ann", JSON.parse('{ "__proto__": { "isAdmin": true } }') as never)).rejects.toBeInstanceOf(ValidationError);
    await repo.upsert(eq("uuid", "ann"), { set: { "prefs.__proto__.isAdmin": true } } as never).catch(() => {});
    expect([({} as Record<string, unknown>).isAdmin, ({} as Record<string, unknown>).n]).toEqual([undefined, undefined]);
    expect(await stored()).toEqual(before);
  });

  it("writes a name every object inherits into the value itself", async () => {
    const { repo, stored } = await users(open());
    await repo.patch("ann", { "prefs.constructor.prototype.x": 1, "prefs.toString.y": 2, "prefs.valueOf": 3, "prefs.a.b": 4 } as never);
    const prefs = (await stored()).prefs as Record<string, unknown>;
    expect(Object.entries(prefs)).toEqual(
      [["theme", "dark"], ["constructor", { prototype: { x: 1 } }], ["toString", { y: 2 }], ["valueOf", 3], ["a", { b: 4 }]]
    );
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});
