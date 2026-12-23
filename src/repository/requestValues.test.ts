/**
 * A repository in a server's route handler, given what a request holds: `patch(req.body.id, …)`,
 * `filter(lt("price", Number(req.query.max)))`. The types say what a caller of the library may pass; a request's JSON
 * doesn't know them, and what isn't a value of the kind has to be none to every engine, not another one to some.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { array, bigint, date, decimal, embedded, float, integer, relationToMany, relationToOne, text } from "../properties/factories.js";
import { add, all, and, any, between, compare as compared, contains, eq, field, gt, gte, inList, lit, lt, lte, neq, not, notInList, or } from "../expressions/index.js";
import type { Expression } from "../expressions/Expression.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { inc, mul, pull, push } from "./patch.js";

const engines = useEngines("rqv_");
withD1(engines);
withReplicaSet(engines);

/** What a handler has in hand: the body of a request, whatever its types say. */
const body = (json: string): never => JSON.parse(json) as never;

const outcome = (act: () => unknown): Promise<unknown> =>
  Promise.resolve().then(act).then((answer) => (answer === null || answer === undefined || Array.isArray(answer) ? answer : "done"), (error: Error) => error.message);

describe("a number from a request", () => {
  const define = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const items = orm.define({
      name: "rqv_item",
      properties: { n: integer({ index: true }), price: float({ index: true }), total: decimal({ scale: 2 }), big: bigint(), meta: embedded<{ n: number }>(), tags: array<string>() }
    });
    await orm.ready();
    return items;
  };
  const max = Number("x"); // `?max=x`

  onEveryEngine(engines, "that is none is compared as nothing is, whichever way, and so is what it doesn't hold", async (backend) => {
    const items = await define(backend);
    for (const n of [-1, 0, 7]) await items.create({ uuid: `i${n}`, n, price: n, total: n as never, big: BigInt(n), meta: { n }, tags: ["x"] });
    const found: Record<string, unknown> = {};
    const count = async (filter: Expression) => [await items.all().filter(filter).count(), (await items.all().filter(filter).list()).length];
    for (const given of [max, undefined as never]) {
      // (No record has the last three: to Mongo, without a value is what `undefined` is.)
      for (const path of ["n", "price", "total", "big", "meta.n", "meta.token", "tags", "undeclared"]) {
        const none: Record<string, Expression> = {
          ...Object.fromEntries(Object.entries({ eq, lt, lte, gt, gte }).map(([name, compare]) => [name, compare(path, given)])),
          ...Object.fromEntries((["<", "<=", ">", ">=", "="] as const).map((op) => [op, compared(field(path), op, lit(given))])),
          between: between(path, given, 100),
          "between, to": between(path, -100, given),
          in: inList(path, [given]),
          contains: contains(path, given)
        };
        for (const [name, filter] of Object.entries(none)) found[`${name} ${path} ${given}`] = await count(filter);
        const every = { neq: neq(path, given), nin: notInList(path, [given]), "not lt": not(lt(path, given)), "not eq": not(eq(path, given)) };
        for (const [name, filter] of Object.entries(every)) found[`${name} ${path} ${given}`] = (await count(filter)).map((n) => n - 3);
      }
      for (const path of ["n", "price", "total", "big"]) found[`in, beside one that is ${path}`] = (await count(inList(path, [given, 7]))).map((n) => n - 1);
      found[`any ${given}`] = await count(or(any("tags", eq("sku", given)), any("tags", not(neq("sku", given))), any("tags", and(eq("value", "x"), eq("sku", given)))));
      found[`any, not ${given}`] = (await count(any("tags", and(eq("value", "x"), neq("sku", given))))).map((n) => n - 3);
      found[`where ${given}`] = (await items.all().where({ "meta.n": given }).list()).map(() => 1);
    }
    expect(Object.entries(found).filter(([, counts]) => (counts as number[]).some((n) => n !== 0))).toEqual([]);
    // A guard: the cap isn't lifted by it.
    expect(await items.patch("i7", { price: 1e6 }, { where: lte("price", 10 - max) })).toBeNull();
    expect(await items.patchWhere(gte("price", max), { price: 1e6 })).toBe(0);
    expect(await items.removeWhere(lte("price", max))).toBe(0);
    return found;
  });

  onEveryEngine(engines, "that is none is nothing to count up by", async (backend) => {
    const items = await define(backend);
    await items.create({ uuid: "i", n: 5, price: 5, total: "5.00", big: 5n, meta: { n: 5 } });
    for (const by of [max, Infinity, undefined, null, [3], true, { n: 1 }]) {
      for (const field of ["n", "price", "total", "big", "meta.n"]) {
        for (const op of [inc, mul]) {
          await expect(items.patch("i", { [field]: op(by as never) } as never), `${field} ${String(by)}`).rejects.toThrow("expected a finite number");
          await expect(items.patchWhere(eq("uuid", "i"), { [field]: op(by as never) } as never)).rejects.toThrow("expected a finite number");
        }
      }
    }
    await expect(items.patch("i", { price: add(field("price"), max) })).rejects.toThrow("cannot compute with NaN");
    await expect(items.all().filter(compared(add(field("price"), max), "<=", 100)).list()).rejects.toThrow("cannot compute with NaN");
    await items.patch("i", { n: inc(1), price: mul(2), total: inc("0.50"), big: inc(1n) });
    const [stored] = await (await define(backend)).all().list();
    const { n, price, total, big, meta } = stored!;
    expect([n, price, total, big, meta]).toEqual([6, 10, "5.50", 6n, { n: 5 }]);
    return [n, price, total, String(big)];
  });

  it("that is none isn't answered with what was found for another", async () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    const items = orm.define({ name: "rqv_cached", properties: { n: integer() } });
    await items.create({ uuid: "a", n: 1 });
    const below = async (bound: number) => (await items.all().filter(lt("n", bound)).list()).length;
    expect([await below(Infinity), await below(max), await below(-Infinity)]).toEqual([1, 0, 0]);
    expect([await below(-Infinity), await below(Infinity)]).toEqual([0, 1]);
  });
});
