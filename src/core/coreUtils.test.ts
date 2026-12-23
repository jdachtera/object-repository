import { describe, it, expect, vi, afterEach } from "vitest";
import { generateUuid } from "./uuid.ts";
import { runInNewContext } from "node:vm";
import { copyStored } from "./copy.ts";
import { schemaFingerprint, schemaDescriptor } from "../properties/fingerprint.ts";
import { text, integer, computed, relationToOne } from "../properties/factories.ts";
import { mapUniqueError } from "../backends/sqlite/uniqueError.ts";
import { UniqueConstraintError } from "../backends/util/unique.ts";
import { neededFields, valueFieldPaths, projectValue, allScalarsSelection } from "../repository/projection.ts";
import { liveQuery } from "../repository/liveQuery.ts";
import { RepositoryManager } from "../repository/RepositoryManager.ts";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.ts";
import { field, add, concat, coalesce, neg, cmp, allOf, anyOf, negate, cond, switchExpr, year, dateToString } from "../expressions/index.ts";

afterEach(() => vi.unstubAllGlobals());

describe("generateUuid", () => {
  it("mints 32 hex chars from the CSPRNG and they differ", () => {
    const a = generateUuid();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(generateUuid()).not.toBe(a);
  });

  it("falls back to Math.random when no crypto is available", () => {
    vi.stubGlobal("crypto", undefined);
    const id = generateUuid();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("schema fingerprint", () => {
  const A = { name: text(), age: integer() };
  it("is independent of property declaration order and sensitive to shape changes", () => {
    expect(schemaFingerprint({ M: A })).toBe(schemaFingerprint({ M: { age: integer(), name: text() } }));
    expect(schemaFingerprint({ M: A })).not.toBe(schemaFingerprint({ M: { name: text(), age: text() } }));
    expect(schemaFingerprint({ M: A })).toMatch(/^[0-9a-f]{16}$/);
  });

  it("describes computed and relation properties without leaking computed bodies", () => {
    const props = {
      name: text(),
      shout: computed((o: { name: string }) => o.name.toUpperCase()),
      owner: relationToOne({ model: "User" }),
    } as never;
    const d = schemaDescriptor({ M: props });
    expect(d.M!.shout).toEqual({ kind: "computed" });
    expect((d.M!.owner as { target: string }).target).toBe("User");
  });
});

describe("mapUniqueError", () => {
  const indexes = new Map([["uq_User_email", { model: "User", fields: ["email"] }]]);

  it("returns undefined for unrelated errors and already-mapped ones", () => {
    expect(mapUniqueError(new Error("boom"), indexes)).toBeUndefined();
    expect(mapUniqueError(new UniqueConstraintError("X", ["a"]), indexes)).toBeUndefined();
  });

  it("resolves model/fields from a registered index name and keeps the cause", () => {
    const cause = new Error("UNIQUE constraint failed: index 'uq_User_email'");
    const mapped = mapUniqueError(cause, indexes)!;
    expect(mapped).toBeInstanceOf(UniqueConstraintError);
    expect(mapped.model).toBe("User");
    expect(mapped.fields).toEqual(["email"]);
    expect((mapped as { cause?: unknown }).cause).toBe(cause);
  });

  it("falls back to the Table.column form, and to unknown when unparseable", () => {
    const col = mapUniqueError(new Error("D1_ERROR: UNIQUE constraint failed: User.uuid"), new Map())!;
    expect([col.model, col.fields]).toEqual(["User", ["uuid"]]);
    const byCode = mapUniqueError(Object.assign(new Error("weird"), { code: "SQLITE_CONSTRAINT_UNIQUE" }), new Map())!;
    expect([byCode.model, byCode.fields]).toEqual(["unknown", []]);
    expect(mapUniqueError("UNIQUE constraint failed: T.c", new Map())!.model).toBe("T");
  });
});

describe("projection helpers", () => {
  it("collects the top-level fields needed by a selection, including those read by expressions", () => {
    const sel = { name: true, total: add(field("a.b"), field("c")), label: concat(field("x"), coalesce(field("y"), field("z"))) };
    expect(neededFields(sel as never).sort()).toEqual(["a", "c", "name", "x", "y", "z"]);
  });

  it("walks neg/lit nodes when collecting expression paths", () => {
    expect(valueFieldPaths(add(field("p"), 1) as never)).toEqual(["p"]);
    expect(valueFieldPaths(neg(field("q")) as never)).toEqual(["q"]);
  });

  it("walks every value-node type: comparisons, boolean logic, conditionals and date parts", () => {
    expect(valueFieldPaths(cmp(field("a"), ">", field("b")))).toEqual(["a", "b"]);
    expect(valueFieldPaths(allOf(field("a"), cmp(field("b"), "=", 1)))).toEqual(["a", "b"]);
    expect(valueFieldPaths(anyOf(field("a"), field("b")))).toEqual(["a", "b"]);
    expect(valueFieldPaths(negate(field("a")))).toEqual(["a"]);
    expect(valueFieldPaths(cond(field("t"), field("a"), field("b")))).toEqual(["t", "a", "b"]);
    expect(valueFieldPaths(switchExpr([[field("w1"), field("a")], [field("w2"), 2]], field("z")))).toEqual(["w1", "a", "w2", "z"]);
    expect(valueFieldPaths(year(field("d")))).toEqual(["d"]);
    expect(valueFieldPaths(dateToString(field("d"), "%Y"))).toEqual(["d"]);
    // nested under a node the old walk did handle
    expect(valueFieldPaths(coalesce(cond(cmp(field("x"), "=", 0), 1, field("y")), 3))).toEqual(["x", "y"]);
    expect(neededFields({ key: cond(cmp(field("deadline"), "=", 0), 1, field("deadline.at")) }).sort()).toEqual(["deadline"]);
  });

  it("refuses a value node it doesn't know, rather than fetching too little", () => {
    expect(() => valueFieldPaths({ serialize: () => ({ type: "mystery" }) } as never)).toThrow(/mystery/);
  });

  it("projects nested objects, arrays, nulls and expressions", () => {
    const value = { a: 1, b: 2, child: { x: 1, y: 2 }, list: [{ x: 1, y: 2 }, { x: 3, y: 4 }], none: null, n: 5 };
    const out = projectValue(value, { a: true, child: { x: true }, list: { y: true }, none: { x: true }, dbl: add(field("n"), field("n")) } as never);
    expect(out).toEqual({ a: 1, child: { x: 1 }, list: [{ y: 2 }, { y: 4 }], none: null, dbl: 10 });
    expect(projectValue({}, { gone: { x: true } } as never)).toEqual({ gone: null });
  });

  it("expands a relation to its scalar fields only", () => {
    expect(allScalarsSelection({ name: text(), owner: relationToOne({ model: "User" }) } as never)).toEqual({ name: true });
  });
});

describe("liveQuery error handling and lifecycle", () => {
  const setup = () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    return orm.define({ name: "Todo", properties: { title: text() } });
  };
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

  it("surfaces a failing run as error while keeping previous data, then recovers", async () => {
    const todos = setup();
    let fail = false;
    const lq = liveQuery(todos.all(), async (c) => {
      if (fail) throw new Error("nope");
      return c.list();
    });
    const unsub = lq.subscribe(() => {});
    await settle();
    expect(lq.getSnapshot().loading).toBe(false);
    fail = true;
    lq.refetch();
    await settle();
    expect(lq.getSnapshot().error).toBeInstanceOf(Error);
    expect(lq.getSnapshot().data).toEqual([]);
    fail = false;
    lq.refetch();
    await settle();
    expect(lq.getSnapshot().error).toBeUndefined();
    unsub();
  });

  it("ignores a slow superseded run and resets to loading after the last unsubscribe", async () => {
    const todos = setup();
    const resolvers: Array<(v: string) => void> = [];
    const lq = liveQuery<unknown, string>(todos.all() as never, () => new Promise<string>((r) => resolvers.push(r)));
    const unsub = lq.subscribe(() => {});
    lq.refetch(); // supersedes the first run
    resolvers[0]!("stale");
    await settle();
    expect(lq.getSnapshot().data).toBeUndefined();
    resolvers[1]!("fresh");
    await settle();
    expect(lq.getSnapshot().data).toBe("fresh");
    unsub();
    expect(lq.getSnapshot()).toEqual({ data: undefined, error: undefined, loading: true });
  });
});

describe("copyStored", () => {
  it("shares no array, object or date with the original, and keeps every own key", () => {
    const original = JSON.parse('{"list":[1,{"a":[2]},null],"__proto__":{"x":1},"none":null}') as Record<string, unknown>;
    const dated: Record<string, unknown> & { at: Date } = { at: new Date(5), ...original };
    const copy = copyStored(dated);
    expect(copy).toEqual(dated);
    expect(Object.keys(copyStored(original))).toEqual(Object.keys(original));
    expect(Object.getPrototypeOf(copyStored(original))).toBe(Object.prototype);
    (copy.list as unknown[]).push(3);
    copy.at.setTime(6);
    expect((original.list as unknown[]).length).toBe(3);
    expect(dated.at.getTime()).toBe(5);
  });

  it("keeps a value with a form of its own", () => {
    class Id {
      constructor(readonly hex: string) {}
      toJSON() {
        return this.hex;
      }
    }
    const id = new Id("ab");
    expect(copyStored({ id }).id).toBe(id);
  });

  it("keeps an object of any class, and copies a plain one from anywhere", () => {
    class Money {
      constructor(readonly cents: number) {}
    }
    const value = { muted: new Set(["news"]), by: new Map([["a", 1]]), limit: new Money(500), bytes: new Uint8Array(2), list: [new Money(1)] };
    const copy = copyStored(value);
    expect(copy).not.toBe(value);
    expect(copy.list).not.toBe(value.list);
    for (const name of ["muted", "by", "limit", "bytes"] as const) expect(copy[name]).toBe(value[name]);
    expect(copy.list[0]).toBe(value.list[0]);
    const elsewhere = runInNewContext("({ a: { b: [1] } })") as { a: { b: number[] } };
    const bare = Object.assign(Object.create(null) as { a?: number[] }, { a: [1] });
    expect(copyStored(elsewhere)).toEqual({ a: { b: [1] } });
    expect(copyStored(elsewhere).a).not.toBe(elsewhere.a);
    expect(copyStored(bare).a).not.toBe(bare.a);
  });
});
