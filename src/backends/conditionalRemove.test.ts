/**
 * `Backend.remove(…, where, unmet)`: a removal made only while the record still matches, judged in the flush. What
 * wasn't removed isn't in `PersistResult.removed` and sends no event; with `unmet: "fail"` it fails the flush. On
 * every engine, with conditions it can compute itself and ones it can't, through every layer, and over the wire
 * between a client and a server of which one doesn't know of it.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import { HooksBackend } from "./decorators/HooksBackend.js";
import { multiWriteBackend } from "./decorators/MultiWriteBackend.js";
import { observe } from "./decorators/ObservabilityBackend.js";
import { PolicyBackend, PolicyError } from "./decorators/PolicyBackend.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { and, compare, eq, gt, inList, isNull, lt } from "../expressions/builders.js";
import { field, fold } from "../expressions/values.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import type { Backend, FieldSpec } from "../core/Backend.js";
import type { ExpressionNode } from "../core/QueryPlan.js";
import type { Expression } from "../expressions/Expression.js";
import type { WireRequest } from "../core/Transport.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("crm_");
withD1(engines);
withReplicaSet(engines);

const FIELDS: FieldSpec[] = [
  { name: "n", type: "integer" },
  { name: "tag", type: "text" },
  { name: "meta", type: "embedded" }
];
const model = "crm_item";
const ALL = { model, where: { type: "all" as const }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } };
const node = (filter: Expression): ExpressionNode => filter.serialize();

async function seed(backend: Backend, count = 6): Promise<void> {
  await (backend as Backend & { registerModel?: (...args: unknown[]) => void | Promise<void> }).registerModel?.(model, [], FIELDS);
  for (let i = 0; i < count; i++) backend.save(model, { uuid: `i${i}`, n: i, tag: i % 2 ? "Odd" : "even", meta: { k: i } }, ctx);
  await backend.persist(ctx);
}

/** What a flush says it did, what it told its listeners, and what is left. */
async function flushed(backend: Backend) {
  const heard: string[] = [];
  const stop = backend.changes((event) => event.model === model && heard.push(`${event.kind} ${event.uuid}`), ctx);
  try {
    const outcome = await backend.persist(ctx).then(
      ({ removed }) => removed.map(({ record }) => String(record.uuid)).sort(),
      (error: { code?: string }) => String(error.code)
    );
    return { outcome, heard: heard.sort(), left: (await backend.query(ALL, ctx)).map((row) => row.uuid) };
  } finally {
    stop();
  }
}

/** Conditions of each kind: a store can compute the first, and has to be helped with one or another of the rest. */
const conditions: Record<string, ExpressionNode> = {
  "a plain filter": node(and(lt("n", 3), eq("tag", "even"))),
  "one on an object": node(and(lt("n", 3), inList("meta", [{ k: 0 }, { k: 2 }]))),
  "a folded comparison": node(and(lt("n", 3), compare(fold(field("tag")), "=", "even"))),
  "a filter on a field no model declares": node(and(lt("n", 3), isNull("other"), eq("tag", "even")))
};

describe("a conditional removal", () => {
  for (const [kind, where] of Object.entries(conditions)) {
    onEveryEngine(engines, `is made where the record matches, and only there: ${kind}`, async (backend) => {
      await seed(backend);
      for (const uuid of ["i0", "i1", "i2", "i4", "none"]) backend.remove(model, { uuid }, ctx, where);
      backend.remove(model, { uuid: "i5" }, ctx); // without one, as ever
      const some = await flushed(backend);
      expect(some).toEqual({ outcome: ["i0", "i2", "i5"], heard: ["removed i0", "removed i2", "removed i5"], left: ["i1", "i3", "i4"] });
      return some;
    });

    onEveryEngine(engines, `fails the flush where others depend on it, and nothing is stored: ${kind}`, async (backend) => {
      await seed(backend);
      const attempt = async (...uuids: string[]) => {
        backend.save(model, { uuid: "new", n: 9, tag: "even", meta: { k: 9 } }, ctx);
        backend.remove(model, { uuid: "i5" }, ctx);
        for (const uuid of uuids) backend.remove(model, { uuid }, ctx, where, "fail");
        return flushed(backend);
      };
      const refused = [await attempt("i0", "i1"), await attempt("i0", "none")];
      for (const one of refused) expect(one).toEqual({ outcome: "REMOVAL_CONDITION", heard: [], left: ["i0", "i1", "i2", "i3", "i4", "i5"] });
      const made = await attempt("i0", "i2");
      expect(made).toEqual({ outcome: ["i0", "i2", "i5"], heard: ["removed i0", "removed i2", "removed i5", "saved new"], left: ["i1", "i3", "i4", "new"] });
      return [refused, made];
    });
  }

  onEveryEngine(engines, "alone in its flush", async (backend) => {
    await seed(backend);
    const out: unknown[] = [];
    for (const unmet of ["ignore", "fail"] as const) {
      for (const uuid of ["i1", unmet === "fail" ? "i0" : "i2"]) {
        backend.remove(model, { uuid }, ctx, conditions["a plain filter"], unmet);
        out.push(await flushed(backend));
      }
    }
    return out;
  });

  onEveryEngine(engines, "is judged on the record as the flush's own saves leave it", async (backend) => {
    await seed(backend);
    const where = node(lt("n", 3));
    backend.save(model, { uuid: "i0", n: 10, tag: "even", meta: { k: 0 } }, ctx, ["n"]);
    backend.save(model, { uuid: "i4", n: 1, tag: "even", meta: { k: 4 } }, ctx, ["n"]);
    for (const uuid of ["i0", "i1", "i4"]) backend.remove(model, { uuid }, ctx, where);
    const out = await flushed(backend);
    expect(out).toMatchObject({ outcome: ["i1", "i4"], left: ["i0", "i2", "i3", "i5"] });
    backend.save(model, { uuid: "i0", n: 11, tag: "even", meta: { k: 0 } }, ctx, ["n"]);
    backend.remove(model, { uuid: "i0" }, ctx, where, "fail");
    return [out.outcome, out.left, (await flushed(backend)).outcome, (await backend.query(ALL, ctx))[0]!.n];
  });

  onEveryEngine(engines, "goes for many records at once, under several conditions", async (backend) => {
    await seed(backend, 1100);
    const [low, high] = [node(lt("n", 200)), node(gt("n", 900))];
    for (let i = 0; i < 1100; i++) backend.remove(model, { uuid: `i${i}` }, ctx, i < 550 ? low : high);
    const { removed } = await backend.persist(ctx);
    const left = await backend.query(ALL, ctx);
    expect([removed.length, left.length]).toEqual([200 + 199, 701]);
    return left.map((row) => row.n).sort((a, b) => Number(a) - Number(b));
  });
});

describe("a conditional removal through the layers", () => {
  const where = conditions["a plain filter"]!;
  const layers: Record<string, (store: Backend) => Backend> = {
    "observe()": (store) => observe(store),
    HooksBackend: (store) => new HooksBackend(store, {}),
    PolicyBackend: (store) => new PolicyBackend(store, { write: () => true }),
    multiWriteBackend: (store) => multiWriteBackend({ primary: store, secondaries: [new InMemoryBackend()] }),
    SyncBackend: (store) => new SyncBackend({ local: store, remote: new InMemorySyncTarget() }),
    "SyncBackend, field by field": (store) => new SyncBackend({ local: store, remote: new InMemorySyncTarget(), fieldLevel: true }),
    "RemoteBackend and BackendAdapter": (store) => new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend: store, models: null })), store.capabilities)
  };
  for (const [name, wrap] of Object.entries(layers)) {
    it(`reaches the store through ${name}`, async () => {
      const backend = wrap(new InMemoryBackend());
      await seed(backend);
      for (const uuid of ["i0", "i1", "none"]) backend.remove(model, { uuid }, ctx, where);
      expect(await flushed(backend)).toMatchObject({ outcome: ["i0"], heard: ["removed i0"], left: ["i1", "i2", "i3", "i4", "i5"] });
      for (const uuid of ["i2", "i3"]) backend.remove(model, { uuid }, ctx, where, "fail");
      expect(await flushed(backend)).toMatchObject({ outcome: "REMOVAL_CONDITION", heard: [], left: ["i1", "i2", "i3", "i4", "i5"] });
      expect((await backend.persist(ctx)).removed).toEqual([]); // and nothing of it is left queued
    });
  }

  it("runs `afterRemove` only for what was removed", async () => {
    const ran: string[] = [];
    const backend = new HooksBackend(new InMemoryBackend(), { beforeRemove: (_m, r) => void ran.push(`before ${r.uuid}`), afterRemove: (_m, r) => void ran.push(`after ${r.uuid}`) });
    await seed(backend);
    for (const uuid of ["i0", "i1"]) backend.remove(model, { uuid }, ctx, where);
    await backend.persist(ctx);
    expect(ran).toEqual(["before i0", "before i1", "after i0"]);
  });

  it("is refused by a policy where it would tell the value of a hidden field", async () => {
    const backend = new PolicyBackend(new InMemoryBackend(), { hide: () => ["tag"] });
    expect(() => backend.remove(model, { uuid: "i0" }, ctx, where)).toThrow(PolicyError);
    backend.remove(model, { uuid: "i0" }, ctx, node(lt("n", 3)));
  });

  it("is one statement for all that share the condition, under a policy too", async () => {
    const db = new DatabaseSync(":memory:");
    const prepare = db.prepare.bind(db);
    const statements: string[] = [];
    db.prepare = (sql: string) => (statements.push(sql), prepare(sql));
    const backend = new PolicyBackend(new SQLiteBackend(db), { read: () => lt("n", 90), hide: () => ["owner"] });
    await seed(backend, 80);
    const [even, low] = [where, node(lt("n", 11))];
    for (let i = 0; i < 80; i++) backend.remove(model, { uuid: `i${i}` }, ctx, i % 2 ? low : even);
    expect((await backend.persist(ctx)).removed.length).toBe(2 + 5);
    expect(statements.filter((sql) => sql.startsWith("DELETE"))).toHaveLength(2);
  });

  it("leaves a secondary of its own judgement, but for a flush the primary refused", async () => {
    const [primary, secondary] = [new InMemoryBackend(), new InMemoryBackend()];
    const backend = multiWriteBackend({ primary, secondaries: [secondary] });
    await seed(backend);
    backend.remove(model, { uuid: "i1" }, ctx, where, "fail");
    backend.remove(model, { uuid: "i0" }, ctx, where, "fail");
    expect((await flushed(backend)).outcome).toBe("REMOVAL_CONDITION");
    expect((await secondary.query(ALL, ctx)).length).toBe(6);
    backend.remove(model, { uuid: "i0" }, ctx, where, "fail");
    await backend.persist(ctx);
    expect((await secondary.query(ALL, ctx)).length).toBe(5);
  });
});

describe("over the wire", () => {
  const where = conditions["a plain filter"]!;
  /** `serve`d by an adapter, its requests as `through` passes them on. */
  function client(store: Backend, through: (request: WireRequest) => WireRequest = (request) => request) {
    const adapter = new BackendAdapter({ backend: store, models: null });
    const requests: WireRequest[] = [];
    const transport = new InProcessTransport({
      handle: (request, c) => (requests.push(request), adapter.handle(through(request), c)),
      subscribe: (onEvent, c) => adapter.subscribe(onEvent, c)
    });
    return { remote: new RemoteBackend(transport, store.capabilities), adapter, requests };
  }

  it("each condition is sent once, whatever the number of removals", async () => {
    const { remote, requests } = client(new InMemoryBackend());
    await seed(remote, 100);
    for (let i = 0; i < 100; i++) remote.remove(model, { uuid: `i${i}` }, ctx, where);
    expect((await remote.persist(ctx)).removed.map(({ record }) => record.uuid).sort()).toEqual(["i0", "i2"]);
    expect((requests.at(-1)!.params as { conditions: unknown[] }).conditions).toEqual([{ where }]);
  });

  it("a server from before removes the records in any case, as it did", async () => {
    const { remote } = client(new InMemoryBackend(), (request) => {
      if (request.method !== "persist") return request;
      const { saves, removes } = request.params as { saves: unknown[]; removes: Array<{ model: string; record: JsonObject }> };
      return { ...request, params: { saves, removes: removes.map(({ model: m, record }) => ({ model: m, record })) } };
    });
    await seed(remote);
    for (const uuid of ["i0", "i1"]) remote.remove(model, { uuid }, ctx, where, "fail");
    expect(await flushed(remote)).toMatchObject({ outcome: ["i0", "i1"], left: ["i2", "i3", "i4", "i5"] });
  });

  it("a client from before sends none", async () => {
    const { remote, adapter } = client(new InMemoryBackend());
    await seed(remote);
    const answer = await adapter.handle({ method: "persist", params: { saves: [], removes: [{ model, record: { uuid: "i1" } }] } }, ctx);
    expect(answer).toMatchObject({ ok: true, result: { removed: [{ model, record: { uuid: "i1" } }] } });
  });

  it("a malformed one is refused, and nothing is removed", async () => {
    const { remote, adapter } = client(new InMemoryBackend());
    await seed(remote);
    const persist = (condition: unknown, conditions: unknown) =>
      adapter.handle({ method: "persist", params: { saves: [], removes: [{ model, record: { uuid: "i1" }, condition }], conditions } }, ctx);
    const related = { type: "related", model: "secrets", local: "uuid", remote: "of", where: { type: "all" } };
    for (const [condition, conditions] of [
      [0, undefined],
      [0, []],
      [1, [{ where }]],
      ["0", [{ where }]],
      [0, [{}]],
      [0, [{ where: { type: "nonsense" } }]],
      [0, [{ where: related }]],
      [0, [{ where, unmet: "maybe" }]],
      [0, { 0: { where } }],
      [null, [{ where }]]
    ] as const) {
      expect([condition, conditions, await persist(condition, conditions)]).toMatchObject([condition, conditions, { ok: false, error: { code: "INVALID_REQUEST" } }]);
    }
    expect((await remote.query(ALL, ctx)).length).toBe(6);
  });
});
