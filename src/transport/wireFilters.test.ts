/**
 * The filter a client sends is data from outside. One that names another model (the `related` node of a
 * semi-join, which the repository resolves through that model's own reads before it sends anything) would
 * have a SQL store read that model past `expose`, its read rule and its hidden fields; one that is
 * malformed is the client's mistake, not an internal error.
 */
import { describe, expect, it } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { PolicyBackend, PolicyError } from "../backends/decorators/PolicyBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { text } from "../properties/factories.js";
import { eq, existsIn } from "../expressions/index.js";
import type { Backend } from "../core/Backend.js";
import type { ExpressionNode } from "../core/QueryPlan.js";
import type { Context } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const ann: Context = { identity: { id: "ann" } };
const STORES: Array<[string, () => Backend]> = [["in memory", () => new InMemoryBackend()], ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))]];

/** Codes anyone may read, and secrets of theirs that only their owner may; ann owns none. */
async function serve(store: Backend, secured: Backend = new PolicyBackend(store, { read: (model, ctx) => (model === "Secret" ? eq("owner", ctx.identity?.id ?? "-") : null) })) {
  const define = (orm: RepositoryManager) => ({
    codes: orm.define({ name: "Code", properties: { code: text(), note: text() } }),
    secrets: orm.define({ name: "Secret", properties: { owner: text(), code: text() } })
  });
  const system = new RepositoryManager({ backend: store });
  const { codes, secrets } = define(system);
  await system.ready();
  for (const code of ["x1", "x2"]) codes.save(codes.createInstance({ uuid: code, code }));
  secrets.save(secrets.createInstance({ uuid: "s1", owner: "bob", code: "x1" }));
  await codes.persist();
  const orm = new RepositoryManager({ backend: secured });
  define(orm);
  await orm.ready();
  const client = (expose?: string[]) => {
    const adapter = new BackendAdapter({ backend: secured, models: orm, ...(expose ? { expose } : {}) });
    const remote = new RemoteBackend(new InProcessTransport(adapter), store.capabilities);
    return { adapter, ...define(new RepositoryManager({ backend: remote, context: ann })) };
  };
  return { orm, client, secured };
}

const semijoin: ExpressionNode = { type: "related", model: "Secret", local: "code", remote: "code", where: { type: "compare", property: "owner", comparator: "=", value: "bob" } };
const SMUGGLED: ExpressionNode[] = [semijoin, { type: "not", expression: semijoin }, { type: "and", expressions: [{ type: "all" }, { type: "or", expressions: [semijoin] }] }];

/** Every request that takes a filter. */
const requests = (where: unknown) => [
  ...["query", "queryUuids", "count"].map((method) => ({ method, params: { plan: { model: "Code", where, order: [], paging: { start: 0 } } } })),
  { method: "aggregate", params: { plan: { model: "Code", where, groupBy: [], aggregates: [{ name: "n", op: "count" }] } } },
  { method: "patchMany", params: { model: "Code", where, ops: { note: { kind: "set", value: "seen" } } } },
  { method: "upsert", params: { model: "Code", where, set: { note: "seen" }, setOnInsert: { uuid: "new" } } }
];

describe.each(STORES)("a filter from the wire [%s]", (_name, makeStore) => {
  it("can't name another model, exposed or not", async () => {
    for (const expose of [["Code"], undefined]) {
      const { client } = await serve(makeStore());
      const { adapter, codes } = client(expose);
      for (const where of SMUGGLED) {
        for (const request of requests(where)) {
          expect([request.method, await adapter.handle(request as never, ann)]).toEqual([request.method, { ok: false, error: { code: "INVALID_REQUEST", message: expect.stringContaining("another model") } }]);
        }
      }
      expect((await codes.all().list()).map((row) => row.note ?? null)).toEqual([null, null]);
    }
  });

  it("is refused by the policy itself, whatever carried it there", async () => {
    const { secured } = await serve(makeStore());
    for (const where of SMUGGLED) {
      await expect(secured.query({ model: "Code", where, order: [], paging: { start: 0 } }, ann)).rejects.toBeInstanceOf(PolicyError);
    }
  });

  it("leaves a client's own semi-join working, read under the other model's rules", async () => {
    const { client } = await serve(makeStore());
    const { codes } = client();
    expect(await codes.all().filter(existsIn("Secret", { code: "code" })).list()).toEqual([]);
  });

  it("that is malformed is the client's mistake", async () => {
    const errors: unknown[] = [];
    const store = makeStore();
    const { orm } = await serve(store);
    const adapter = new BackendAdapter({ backend: store, models: orm, onError: (error) => errors.push(error) });
    for (const where of [undefined, null, "all", { type: "nonsense" }, { type: "and", expressions: [{ type: "all" }, null] }, { type: "expr", left: { type: "nonsense" } }]) {
      for (const request of requests(where)) {
        expect([request.method, await adapter.handle(request as never, ann)]).toMatchObject([request.method, { ok: false, error: { code: "INVALID_REQUEST" } }]);
      }
    }
    expect(errors).toEqual([]);
  });

  it("in a timezone there is none of is the client's mistake, with a date to read or without", async () => {
    const errors: unknown[] = [];
    const store = makeStore();
    const { orm } = await serve(store);
    const adapter = new BackendAdapter({ backend: store, models: orm, onError: (error) => errors.push(error) });
    const where: ExpressionNode = {
      type: "expr",
      left: { type: "datepart", part: "year", operand: { type: "field", path: "note" }, timezone: "Mars/Olympus" },
      comparator: "=",
      right: { type: "lit", value: 2026 }
    };
    for (const request of requests(where)) {
      const answer = await adapter.handle(request as never, ann);
      expect([request.method, answer]).toMatchObject([request.method, { ok: false, error: { code: "INVALID_REQUEST", message: expect.stringContaining('Unknown timezone "Mars/Olympus"') } }]);
    }
    expect(errors).toEqual([]);
  });
});
