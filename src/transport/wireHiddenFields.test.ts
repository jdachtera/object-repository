/**
 * What a guest may not read stays unread whatever a request looks like. A check and a store that each read a
 * request by their own idea of its shape can be played against each other: an aggregate that also calls itself
 * a literal, a name wrapped in an array, a text a store takes for a field. So a request is rebuilt from its
 * known keys before anything looks at it, and nothing in it reaches a store's language but as data.
 *
 * `hiddenFieldsFuzz.test.ts` looks for more of these; here are the ones there were.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { PolicyBackend, type AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { date, embedded, integer, text } from "../properties/factories.js";
import { and, endsWith, eq, gt, or, startsWith } from "../expressions/index.js";
import { SYSTEM_CONTEXT, type Context, type JsonObject } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { ExpressionNode, QueryPlan } from "../core/QueryPlan.js";

const engines = useEngines("whf_");
const MODEL = "whf_users";
const guest: Context = { identity: { id: "guest" } };
const policy: AccessPolicy = {
  hide: (_model, ctx) => (ctx.identity ? ["secret", "born", "vault"] : null),
  read: (_model, ctx) => (ctx.identity ? or(eq("team", "a"), and(eq("team", "all"), eq("name", "shared"), gt("n", 100)), eq("team", "none")) : null)
};
/** `Abc-bob` sorts before `hash-ada`, folded too, while the names and keys go the other way. */
const USERS = [
  { uuid: "u1", name: "Ada", team: "a", n: 1, secret: "hash-ada", born: new Date(1.7e12), vault: { key: "k1" } },
  { uuid: "u2", name: "Bob", team: "a", n: 2, secret: "Abc-bob", born: new Date(1.6e12), vault: { key: "k2" } },
  { uuid: "u3", name: "Cat", team: "b", n: 9_000_000_000_000_000, secret: "hash-cat", born: new Date(1.5e12) }
];

const define = (backend: Backend, context: Context, indexes: IndexDecl[] = []) => {
  const orm = new RepositoryManager({ backend, context });
  const users = orm.define({
    name: MODEL,
    properties: { name: text(), team: text(), n: integer(), secret: text(), born: date(), vault: embedded<{ key: string }>() },
    indexes: [{ name: "folded", fields: [{ path: "secret", caseInsensitive: true }], unique: true }, { name: "expires", fields: ["born"], ttlSeconds: 2e9 }, ...indexes]
  });
  return { orm, users };
};

async function serve(store: Backend, indexes?: IndexDecl[], rules = policy) {
  const secured = new PolicyBackend(store, rules);
  const { orm, users } = define(secured, SYSTEM_CONTEXT, indexes);
  await orm.ready();
  for (const user of USERS) users.save(users.createInstance(user));
  await users.persist();
  const adapter = new BackendAdapter({ backend: secured, models: orm });
  /** The reply over the wire, as the client has it. */
  const send = async (method: string, params: unknown) => {
    const { ok, result, error } = await adapter.handle(JSON.parse(JSON.stringify({ method, params })) as never, guest);
    return ok ? result : error!.code;
  };
  return { secured, adapter, send, users };
}

const field = (path: unknown) => ({ type: "field", path });
const lit = (value: unknown) => ({ type: "lit", value });
const byUser = [field("uuid")];
const everything = { type: "all" };
const aggregate = (stage: object, groupBy: unknown[] = byUser, where: unknown = everything) => ({ plan: { model: MODEL, where, groupBy, aggregates: [{ name: "x", ...stage }] } });
const query = (where: unknown, order: unknown[] = [{ property: "uuid", descending: false }]) => ({ plan: { model: MODEL, where, order, paging: { start: 0 }, project: ["name"] } });
const compare = (property: unknown, value: unknown = "Abc-bob", comparator = "=") => ({ type: "compare", property, comparator, value });
const byGroup = (rows: unknown) => (Array.isArray(rows) ? rows.sort((a: { key: unknown }, b: { key: unknown }) => (JSON.stringify(a.key) < JSON.stringify(b.key) ? -1 : 1)) : rows);

/** Reads that say what they read twice, or not by a name: no plan at all. */
const MALFORMED: Array<[string, string, object]> = [
  ["a value that is no name", "aggregate", aggregate({ op: "maxText", value: field(["secret"]) })],
  ["a group key that is no name", "aggregate", aggregate({ op: "count" }, [field(["secret"])])],
  ["an unknown reduction", "aggregate", aggregate({ op: "MAX", value: field("n") })],
  ["a reduction of nothing", "aggregate", aggregate({ op: "max" })],
  ["an operator that is SQL", "aggregate", aggregate({ op: "sum", value: { type: "arith", op: `+ (SELECT COUNT(*) FROM ${MODEL}) +`, operands: [lit(0), lit(0)] } }, [])],
  ...["query", "queryUuids", "count"].flatMap((method): Array<[string, string, object]> => [
    ["an equality", method, query(compare(["secret"]))],
    ["a comparator that is SQL", method, query(compare("name", "x", "= '' OR 1=1 --"))],
    ["a prefix", method, query({ type: "textmatch", property: ["secret"], mode: "prefix", value: "Abc", caseInsensitive: false })],
    ["a value expression", method, query({ type: "expr", left: field(["secret"]), comparator: "=", right: lit("Abc-bob") })],
    ["an operator that is SQL, in a filter", method, query({ type: "expr", left: { type: "arith", op: `+ (SELECT COUNT(*) FROM ${MODEL} WHERE secret = 'hash-cat') +`, operands: [lit(0), lit(0)] }, comparator: ">", right: lit(0) })],
    ["a null test", method, query({ type: "isNull", property: ["secret"], negated: true })],
    ["a sort", method, query(everything, [{ property: ["secret"], descending: true }])],
    ["a computed sort", method, query(everything, [{ property: "", expr: field([["secret"]]), descending: true }])]
  ])
];

/** Reads that name a hidden field, or a store's own copy of one. */
const REFUSED: Array<[string, string, object]> = [
  ["a filter", "queryUuids", query(compare("secret"))],
  ["a filter on the folded copies", "queryUuids", query(compare("__ci.secret", "abc-bob"))],
  ["a filter on all folded copies", "queryUuids", query(compare("__ci", { secret: "abc-bob" }))],
  ["a filter on the copied dates", "queryUuids", query({ type: "exists", property: "__ttl.born", shouldExist: true })],
  ["a sort by the folded copies", "query", query(everything, [{ property: "__ci.secret", descending: false }])]
];

/** Reads that are what they say, whatever else they carry. The hidden field reads as absent. */
const ANSWERED: Array<[string, string, object]> = [
  ["a reduction that calls itself a literal", "aggregate", aggregate({ op: "maxText", type: "lit", value: field("secret") })],
  ["a reduction that calls itself a patch", "aggregate", aggregate({ op: "collect", kind: "set", value: field("secret") })],
  ["a value that calls itself a patch", "aggregate", aggregate({ op: "maxText", value: { ...field("secret"), kind: "set", value: "x" } })],
  ["a date format that reads like a field", "aggregate", aggregate({ op: "maxText", value: { type: "datestring", format: "$secret", operand: field("n") } })],
  ["a text that reads like a field", "aggregate", aggregate({ op: "maxText", value: { type: "concat", operands: [lit("$secret"), field("name")] } })],
  ["a sort by a number, which is no column", "query", query(everything, [4, 5, 6, 7].map((n) => ({ property: "", expr: lit(n), descending: false })).concat({ property: "uuid", descending: true } as never))]
];

describe("a guest is told nothing of a hidden field", () => {
  onEveryEngine(engines, "over the wire", async (store) => {
    const { send } = await serve(store);
    const replies: Record<string, unknown> = {};
    for (const [name, method, params] of [...MALFORMED, ...REFUSED, ...ANSWERED]) replies[`${name} (${method})`] = byGroup(await send(method, params));
    for (const [name, method] of MALFORMED) expect([name, method, replies[`${name} (${method})`]]).toEqual([name, method, "INVALID_REQUEST"]);
    for (const [name, method] of REFUSED) expect([name, replies[`${name} (${method})`]]).toEqual([name, "FORBIDDEN"]);
    expect(JSON.stringify(replies)).not.toMatch(/hash-|Abc-|abc-/);
    return replies;
  });

  onEveryEngine(engines, "by the policy alone, with no adapter before it", async (store) => {
    const { secured } = await serve(store);
    const target = secured as unknown as Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined>;
    const told: unknown[] = [];
    for (const [name, method, params] of [...MALFORMED, ...REFUSED]) {
      const { plan } = JSON.parse(JSON.stringify(params)) as { plan: unknown };
      if (target[method]) await expect(target[method]!(plan, guest), `${name} (${method})`).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    for (const [, method, params] of ANSWERED) told.push(target[method] ? byGroup(await target[method]!((params as { plan: unknown }).plan, guest)) : "not here");
    expect(JSON.stringify(told)).not.toMatch(/hash-|Abc-|abc-/);
    // A model that is no name isn't the one the rules are asked about, while a store may read it as that.
    await expect(secured.query({ ...plan(everything), model: [MODEL] as never }, guest)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(() => secured.remove([MODEL] as never, { uuid: "u3" }, guest)).toThrow("isn't the name");
    if (secured.patchMany) {
      const steal = { name: { kind: "setExpr", type: "lit", value: field("secret") } };
      await expect(secured.patchMany(MODEL, everything as ExpressionNode, steal as never, guest)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    return (await store.query(plan(everything), SYSTEM_CONTEXT)).map((row) => row.name);
  });

  onEveryEngine(engines, "nor of a record it can't read, by a computation that fails over it", async (store) => {
    const { send } = await serve(store);
    const large = { type: "expr", left: { type: "arith", op: "*", operands: [field("n"), lit(1e15)] }, comparator: ">", right: lit(0) };
    const ada = { type: "and", expressions: [compare("name", "Ada"), large] };
    return [
      await send("count", query(large)),
      await send("count", query({ type: "not", expression: large })),
      await send("queryUuids", query(ada)),
      byGroup(await send("aggregate", aggregate({ op: "count" }, byUser, large)))
    ];
  });

  // A rule the store can't test leaves what else there is to the store: it then goes by records the rule keeps out.
  onEveryEngine(engines, "nor by one beside a rule that is judged in memory", async (store) => {
    const replies: unknown[] = [];
    for (const rule of [startsWith("team", "A", { caseInsensitive: true }), startsWith("team", "Á", { fold: true }), or(eq("team", "a"), endsWith("name", "%_"))]) {
      const { send } = await serve(store, [], { ...policy, read: (_model, ctx) => (ctx.identity ? rule : null) });
      const large = { type: "arith", op: "*", operands: [field("n"), lit(1e15)] };
      for (const computed of [large, { type: "arith", op: "&", operands: [large, lit(1)] }]) {
        const where = { type: "expr", left: computed, comparator: ">=", right: lit(0) };
        replies.push(
          await send("count", query(where)),
          await send("queryUuids", query({ type: "and", expressions: [compare("name", "Ada"), where] })),
          await send("query", { plan: { ...query(where).plan, paging: { start: 0, end: 10 }, project: undefined } }),
          byGroup(await send("aggregate", aggregate({ op: "count" }, byUser, where)))
        );
      }
    }
    expect(replies.slice(0, 2)).toEqual([2, ["u1"]]);
    return replies;
  });

  // The value of a statement's every place is bound by its position: one too many before them, and the rule's own
  // conditions are compared with what the guest wrote.
  onEveryEngine(engines, "nor of a record it can't read, by a value bound in the place of another", async (store) => {
    const { send } = await serve(store);
    const swap = { type: "fn", fn: "replaceAll", operand: lit("-"), args: ["b", "b"] };
    const labelled = { type: "concat", operands: [field("name"), swap] };
    const reply = [
      byGroup(await send("aggregate", aggregate({ op: "count" }, [labelled]))),
      byGroup(await send("aggregate", aggregate({ op: "countDistinct", value: labelled }))),
      await send("query", query({ type: "expr", left: swap, comparator: "=", right: lit("-") }, [{ property: "", expr: labelled, descending: true }]))
    ];
    expect(reply).toMatchObject([[{ key: ["Ada-"] }, { key: ["Bob-"] }], [{ key: ["u1"] }, { key: ["u2"] }], [{ name: "Bob" }, { name: "Ada" }]]);
    return reply;
  });

  onEveryEngine(engines, "nor can it take a part of one away", async (store) => {
    const { secured, users } = await serve(store);
    secured.save(MODEL, { uuid: "u1", name: "Ada L.", team: "a", n: 1 }, guest, ["name", "vault.key", "secret"]);
    await secured.persist(guest);
    const ada = (await users.all().filter(eq("uuid", "u1")).list())[0]!;
    expect({ name: ada.name, vault: ada.vault, secret: ada.secret }).toEqual({ name: "Ada L.", vault: { key: "k1" }, secret: "hash-ada" });
    return true;
  });

  // Whether the record goes tells whether it matches: the condition of a removal is a read.
  onEveryEngine(engines, "nor whether a removal's condition holds", async (store) => {
    const { secured, send } = await serve(store);
    const removal = (where: unknown, condition: unknown = 0) => ({ saves: [], removes: [{ model: MODEL, record: { uuid: "u2" }, condition }], conditions: [{ where }] });
    for (const [name, where, code] of [
      ["by its name", compare("secret"), "FORBIDDEN"],
      ["by the folded copies", compare("__ci.secret", "abc-bob"), "FORBIDDEN"],
      ["by no name", compare(["secret"]), "INVALID_REQUEST"],
      ["by a value that is no name", { type: "expr", left: field(["secret"]), comparator: "=", right: lit("Abc-bob") }, "INVALID_REQUEST"],
      ["by SQL", compare("name", "x", "= '' OR 1=1 --"), "INVALID_REQUEST"],
      ["by another model", { type: "related", model: MODEL, local: "name", remote: "secret", where: everything }, "INVALID_REQUEST"]
    ] as const) {
      expect([name, await send("persist", removal(where))]).toEqual([name, code]);
      expect(() => secured.remove(MODEL, { uuid: "u2" }, guest, where as ExpressionNode), name).toThrow("denied");
    }
    expect(await send("persist", removal(everything, "0"))).toBe("INVALID_REQUEST");
    const removed = (reply: unknown) => (reply as { removed: unknown[] }).removed.length;
    expect(removed(await send("persist", removal(compare("name", "Ada"))))).toBe(0);
    expect(removed(await send("persist", removal({ ...compare("name", "Bob"), type: "compare", path: "secret" })))).toBe(1);
    return (await store.query(plan(everything), SYSTEM_CONTEXT)).map((row) => row.name);
  });

  // The database is free to compute the condition first, and does on Postgres where that is less work than to look
  // for the uuids, of which there are several here, in a table it knows to be small.
  onEveryEngine(engines, "nor of a record it can't read, by a removal's condition that fails over it", async (store) => {
    const { send } = await serve(store);
    await (store as Backend & { raw?(query: object, ctx: Context): Promise<unknown> }).raw?.({ sql: `ANALYZE "${MODEL}"` }, SYSTEM_CONTEXT).catch(() => {});
    const negative = { type: "expr", left: { type: "arith", op: "*", operands: [field("n"), lit(1e15)] }, comparator: "<", right: lit(0) };
    const uuids = ["u1", "u2", ...Array.from({ length: 5 }, (_, i) => `new${i}`)];
    const removal = (unmet: string) => ({ saves: [], removes: uuids.map((uuid) => ({ model: MODEL, record: { uuid }, condition: 0 })), conditions: [{ where: negative, unmet }] });
    return [await send("persist", removal("ignore")), await send("persist", removal("fail"))];
  });

  // `$$ROOT` is a document to Mongo, and a field like any other elsewhere.
  it("by a sort through Mongo's own variables", async (context) => {
    await engines.exclusive("Mongo", async () => {
      const store = await engines.list.find((engine) => engine.name === "Mongo")!.open();
      if (!store) return context.skip();
      const { send } = await serve(store);
      for (const property of ["$ROOT.secret", "$CURRENT.secret"]) expect(await send("queryUuids", query(everything, [{ property, descending: false, nulls: "last" }]))).toBe("BACKEND_ERROR");
      const zoned = { type: "datestring", format: "%Y", operand: field("n"), timezone: "$secret" };
      expect(await send("aggregate", aggregate({ op: "maxText", value: zoned }))).toBe("INVALID_REQUEST"); // no timezone has the name
      await expect(store.query({ model: MODEL, where: { type: "expr", left: zoned, comparator: "=", right: lit("x") } } as never, SYSTEM_CONTEXT)).rejects.not.toThrow(/hash-|Abc-/);
    });
  });
});

const plan = (where: unknown): QueryPlan => ({ model: MODEL, where: where as ExpressionNode, order: [{ property: "uuid", descending: false }], paging: { start: 0 } });

describe("a search through one text index finds nothing by a hidden field", () => {
  const search = async (store: Backend, before: IndexDecl[], now: IndexDecl[]) => {
    await define(store, SYSTEM_CONTEXT, before).orm.ready();
    const { adapter } = await serve(store, now, { hide: policy.hide }); // under a read rule, SQLite's own index isn't asked
    const remote = new RemoteBackend(new InProcessTransport(adapter), store.capabilities);
    const client = define(remote, guest, now);
    await remote.handshake(client.orm.fingerprint(), guest);
    const found = async (words: string) => (await client.users.all().search(words, { fields: ["name"], index: "words" })).map(({ record }) => record.uuid);
    expect(await found("hash")).toEqual([]);
    return [await found("bob"), await found("hash")];
  };

  // A Mongo collection has one text index, whichever is asked for.
  onEveryEngine(engines, "that another index covers", (store) => search(store, [{ name: "secrets", fields: ["secret"], text: true }], [{ name: "words", fields: ["name"], text: true }, { name: "secrets", fields: ["secret"], text: true }]));
  onEveryEngine(engines, "that an earlier version of the index covered", (store) => search(store, [{ name: "words", fields: ["name", "secret"], text: true }], [{ name: "words", fields: ["name"], text: true }]));
});

describe("a plan rebuilt under a rule", () => {
  it("is what it was, for whatever the library itself writes", async () => {
    const seen: QueryPlan[] = [];
    const store = new InMemoryBackend();
    const read = store.query.bind(store);
    store.query = (given, ctx) => (seen.push(given), read(given, ctx));
    const { users } = define(new PolicyBackend(store, { hide: () => ["secret"] }), guest);
    await users.all().filter(and(eq("name", "Ada"), or(gt("n", 1), eq("team", "a")))).sort("name").slice(0, 3).list();
    const { model, where, order, paging } = seen.at(-1)!;
    expect({ model, where, order: order[0], paging }).toEqual({
      model: MODEL,
      where: and(eq("name", "Ada"), or(gt("n", 1), eq("team", "a"))).serialize(),
      order: { property: "name", descending: false },
      paging: { start: 0, end: 3 }
    });
  });

  it("is left alone where no rule applies, an application's own node with it", async () => {
    const own = { type: "near", at: [1, 2] } as unknown as ExpressionNode;
    const seen: unknown[] = [];
    const store = Object.assign(new InMemoryBackend(), { query: async (given: QueryPlan) => (seen.push(given), [] as JsonObject[]) });
    const backend = new PolicyBackend(store, { hide: (model) => (model === "whf_other" ? ["secret"] : null) });
    const given = plan(own);
    await backend.query(given, guest);
    expect(seen).toEqual([given]);
    await expect(backend.query({ ...given, model: "whf_other" }, guest)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
