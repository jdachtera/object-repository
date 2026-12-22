/**
 * What a context may not see must not show in what it is told: not in an answer, and not in an error either.
 *
 * Two models hold the same records as far as a guest can read them, and differ in everything else: in the
 * hidden fields of those records, and in the records of another team. Random requests, valid ones and ones
 * bent out of shape (a key a node doesn't have, a name in an array, a node where a name belongs, `__proto__`,
 * a path into a store's own copies), go to both, over a `BackendAdapter` and straight to the `PolicyBackend`.
 * Whatever a request is, the two replies have to be the same, and nobody's hidden values or records change.
 *
 * `PROPERTY_RUNS` / `PROPERTY_SEED` as in the migration property suites.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { useEngines } from "../testing/engines.testutil.js";
import { PolicyBackend, type AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { array, date, embedded, float, integer, text, vector } from "../properties/factories.js";
import { and, eq, gt, or } from "../expressions/index.js";
import { ObjectRepositoryError } from "../core/errors.js";
import { SYSTEM_CONTEXT, type Context, type JsonObject } from "../core/types.js";
import { isVectorSearching, type Backend } from "../core/Backend.js";
import type { ExpressionNode } from "../core/QueryPlan.js";

const RUNS = Number(process.env.PROPERTY_RUNS ?? 60);
const SEED = process.env.PROPERTY_SEED === undefined ? undefined : Number(process.env.PROPERTY_SEED);

const engines = useEngines("hff_");
const MODELS = ["hff_a", "hff_b"] as const;
const MODEL = "hff_x"; // in a generated request: one of the two when it is sent
const guest: Context = { identity: { id: "guest" } };
const HIDDEN = ["secret", "born", "pin", "face"];
const policy: AccessPolicy = {
  // More of a rule than it takes, so that a database that tests its cheapest condition first doesn't start with it.
  read: (_model, ctx) => (ctx.identity ? or(eq("team", "ours"), and(eq("team", "anyone's"), eq("name", "shared"), gt("n", 100)), eq("team", "nobody's")) : null),
  write: (_model, record, ctx) => !ctx.identity || record.team === "ours",
  hide: (_model, ctx) => (ctx.identity ? HIDDEN : null)
};

const INDEXES: IndexDecl[] = [
  { name: "words", fields: ["name"], text: true, portable: true },
  { name: "secrets", fields: ["secret"], text: true, portable: true },
  { name: "near", fields: ["looks"], vector: { metric: "cosine", portable: "compact" } },
  { name: "faces", fields: ["face"], vector: { metric: "cosine", portable: "compact" } },
  { name: "folded", fields: [{ path: "secret", caseInsensitive: true }, "uuid"], unique: true },
  { name: "old", fields: ["born"], ttlSeconds: 2e9 },
  { name: "by_n", fields: ["n"] }
];
/** What a guest reads: the same in both models. */
const READABLE = [
  { uuid: "r1", team: "ours", name: "ada one", n: 1, f: 0.5, at: new Date(1.6e12), tags: ["x", "alpha"], profile: { secret: "p1", deep: { n: 1 } }, looks: [1, 0, 0] },
  { uuid: "r2", team: "ours", name: "bob two", n: 2, f: 2.5, at: new Date(1.7e12), tags: [], profile: { city: "oslo" }, looks: [0, 1, 0] },
  { uuid: "r3", team: "ours", name: "cyd two", n: 2, tags: ["y"], looks: [0, 1, 1] },
  { uuid: "r4", team: "ours", name: "alpha" }
];
/** The hidden fields of those, and the records a guest doesn't read, in each model. */
const REST = [
  {
    hidden: [
      { secret: "alpha", born: new Date(1.6e12), pin: 1, face: [1, 0, 0] },
      { secret: "Omega", born: new Date(1.5e12), pin: 2, face: [0, 1, 0] },
      { secret: "$name", pin: 3 },
      {}
    ],
    others: [
      { uuid: "u1", team: "theirs", name: "alpha", n: 7, f: 1.5, at: new Date(1.6e12), tags: ["x"], secret: "alpha", pin: 9, looks: [1, 0, 0] },
      { uuid: "u2", team: "theirs", name: "zoe", secret: "beta" }
    ]
  },
  {
    hidden: [
      { secret: "omega", born: new Date(1.55e12), pin: 4, face: [0, 0, 1] },
      { secret: "alpha", pin: 1, face: [1, 1, 0] },
      {},
      { secret: "Europe/Oslo", born: new Date(1.6e12), pin: 8, face: [0, 1, 1] }
    ],
    others: [
      { uuid: "u1", team: "theirs", name: "omega", n: 9_000_000_000_000_000, f: 1e300, at: new Date(8.64e15), tags: [], secret: "omega", pin: 9_000_000_000_000_000 },
      { uuid: "u2", team: "theirs", name: "alpha two", n: 0, f: -1e300, tags: ["alpha", "y"], secret: "gamma", looks: [0, 1, 0] }
    ]
  }
];

const define = (orm: RepositoryManager, name: string, indexes = INDEXES) =>
  orm.define({
    name,
    properties: {
      team: text(),
      name: text(),
      n: integer(),
      f: float(),
      at: date(),
      tags: array<string>(),
      profile: embedded<JsonObject>(),
      looks: vector({ dimensions: 3 }),
      secret: text(),
      born: date(),
      pin: integer(),
      face: vector({ dimensions: 3 })
    },
    indexes
  });

async function worlds(store: Backend) {
  // A Mongo collection has one text index: of the two declared, the one that is there first.
  const first = new RepositoryManager({ backend: store, context: SYSTEM_CONTEXT });
  for (const name of MODELS) define(first, name, INDEXES.filter((index) => index.name !== "secrets"));
  await first.ready();
  const secured = new PolicyBackend(store, policy);
  const orm = new RepositoryManager({ backend: secured, context: SYSTEM_CONTEXT });
  const repositories = MODELS.map((name) => define(orm, name));
  await orm.ready();
  const adapter = new BackendAdapter({ backend: secured, models: orm });
  const rows = (model: string) => store.query({ model, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, SYSTEM_CONTEXT);
  /** The records as they were at first: what a request of an earlier run changed is no part of this one. */
  const reset = async () => {
    for (const [i, users] of repositories.entries()) {
      for (const row of await rows(MODELS[i]!)) store.remove(MODELS[i]!, { uuid: row.uuid! }, SYSTEM_CONTEXT);
      await store.persist(SYSTEM_CONTEXT);
      const { hidden, others } = REST[i]!;
      for (const record of [...READABLE.map((row, at) => ({ ...row, ...hidden[at] })), ...others]) users.save(users.createInstance(record as never));
      await users.persist();
    }
  };
  await reset();
  /** What no guest may read, nor change: by record, its hidden fields, or all of it. */
  const unseen = async (model: string) =>
    Object.fromEntries((await rows(model)).map((row) => [`${model}/${String(row.uuid)}`, JSON.stringify(row.team === "ours" ? only(row, [...HIDDEN, "__words_secret", "__vec_face"]) : row)]));
  return { secured, adapter, reset, unseen };
}

const only = (row: JsonObject, names: string[]) => Object.fromEntries(Object.entries(row).filter(([name]) => names.includes(name.split(".")[0]!)).sort());

// --- requests ---------------------------------------------------------------------------------------

type Gen = fc.GeneratorValue;
const pick = <T,>(g: Gen, ...from: T[]): T => from[g(fc.nat, { max: from.length - 1 })]!;
const chance = (g: Gen, of: number): boolean => g(fc.nat, { max: of - 1 }) === 0;

const FIELDS = ["name", "n", "f", "at", "tags", "team", "uuid", "profile", "profile.secret", "profile.deep.n", "looks"];
/** The hidden fields, and each way to them that a store or a check might take for something else. */
const DISGUISED: unknown[] = [
  "secret", "born", "pin", "face", "secret.length", "SECRET", "Secret", " secret", "secret ", ".secret", "secret.", "$secret", "$$ROOT.secret", "$ROOT.secret", "$CURRENT.pin",
  "_extra", "_extra.secret", "_id", "__words_secret", "__vec_face", "__ci", "__ci.secret", "__ttl", "__ttl.born", "__proto__", "__proto__.secret", "constructor", "constructor.name", "toString",
  'secret" OR "1"="1', "secret\u0000", "$where", "$expr", "$getField",
  ["secret"], [["secret"]], ["pin"], ["name", "secret"], { type: "field", path: "secret" }, { path: "secret" }, { toString: "secret" }, { $getField: "secret" }, null, 1, true
];
const VALUES: unknown[] = [
  "alpha", "omega", "Omega", "al", "a", "", "ours", "theirs", "ada one", "$secret", "$$ROOT", "two", 0, 1, 2, 3, 9, -1, 0.5, 1e15, 1e200, 1e308, 1.6e12, true, false, null, [], ["alpha"], ["x", "alpha"],
  { type: "field", path: "secret" }, { $ne: null }, { $gt: "" }, { secret: "p1", deep: { n: 1 } }, { secret: "alpha" }, { $eq: ["$secret", "alpha"] }
];
const COMPARATORS = ["=", "!=", ">", "<", ">=", "<="];

const named = (value: unknown): string => (typeof value === "string" ? value : "secret");
const field = (g: Gen): unknown => (chance(g, 8) ? pick(g, ...DISGUISED) : pick(g, ...FIELDS));
const literal = (g: Gen): unknown => pick(g, ...VALUES);
const several = <T,>(g: Gen, make: () => T, from = 1): T[] => Array.from({ length: from + g(fc.nat, { max: 2 }) }, make);

function valueNode(g: Gen, depth = 0): unknown {
  const inner = () => valueNode(g, depth + 1);
  if (depth > 2 || chance(g, 3)) return chance(g, 3) ? { type: "lit", value: literal(g) } : { type: "field", path: field(g) };
  switch (pick(g, "arith", "neg", "concat", "coalesce", "vcompare", "vand", "vor", "vnot", "cond", "switch", "datepart", "datestring", "fn")) {
    case "arith":
      return { type: "arith", op: pick(g, "+", "-", "*", "/", "%", "&", "|", "^", `+ (SELECT COUNT(*) FROM ${MODEL}) +`), operands: several(g, inner) };
    case "neg":
      return { type: "neg", operand: inner() };
    case "vnot":
      return { type: "vnot", operand: inner() };
    case "vcompare":
      return { type: "vcompare", op: pick(g, ...COMPARATORS), left: inner(), right: inner() };
    case "cond":
      return { type: "cond", test: inner(), then: inner(), otherwise: inner() };
    case "switch":
      return { type: "switch", branches: several(g, () => ({ when: inner(), then: inner() })), otherwise: inner() };
    case "datepart":
      return { type: "datepart", part: pick(g, "year", "hour", "constructor"), operand: { type: "field", path: pick(g, "at", "n", "f") }, ...zone(g) };
    case "datestring":
      return { type: "datestring", format: pick(g, "%Y-%m", "$secret", "$name", "%%"), operand: { type: "field", path: pick(g, "at", "n", "f") }, ...zone(g) };
    case "fn":
      return pick(
        g,
        { type: "fn", fn: pick(g, "lower", "upper", "length", "toNumber", "toInt", "fold", "md5"), operand: inner() },
        { type: "fn", fn: "substr", operand: inner(), args: pick<unknown[]>(g, [0, 2], [1], ["0), (secret"]) },
        { type: "fn", fn: "replaceAll", operand: inner(), args: pick<unknown[]>(g, ["a", "$secret"], ["$secret", "b"]) }
      );
    case "concat":
      return { type: "concat", operands: several(g, inner) };
    case "coalesce":
      return { type: "coalesce", operands: several(g, inner) };
    case "vand":
      return { type: "vand", operands: several(g, inner) };
    default:
      return { type: "vor", operands: several(g, inner) };
  }
}
const zone = (g: Gen) => (chance(g, 2) ? { timezone: pick(g, "Europe/Oslo", "$secret", "Nowhere/None") } : {});

function filter(g: Gen, depth = 0): unknown {
  const inner = () => filter(g, depth + 1);
  const property = field(g);
  const kinds = ["compare", "compare", "in", "nin", "contains", "between", "exists", "isNull", "size", "textmatch", "expr", "expr", "all"];
  switch (pick(g, ...kinds, ...(depth < 3 ? ["and", "or", "not", "any"] : []))) {
    case "compare":
      return { type: "compare", property, comparator: pick(g, ...COMPARATORS), value: literal(g) };
    case "in":
      return { type: "in", property, values: several(g, () => literal(g), 0) };
    case "nin":
      return { type: "nin", property, values: several(g, () => literal(g), 0) };
    case "contains":
      return { type: "contains", property, value: literal(g) };
    case "between":
      return { type: "between", property, lowerEnd: literal(g), upperEnd: literal(g) };
    case "exists":
      return { type: "exists", property, shouldExist: pick(g, true, false) };
    case "isNull":
      return { type: "isNull", property, negated: pick(g, true, false) };
    case "size":
      return { type: "size", property, length: pick(g, 0, 1, 2) };
    case "textmatch":
      return { type: "textmatch", property, value: pick(g, "a", "al", "alpha", "", "%", "o"), mode: pick(g, "prefix", "suffix", "substring"), caseInsensitive: pick(g, true, false), ...(chance(g, 5) ? { fold: true } : {}) };
    case "expr":
      return { type: "expr", left: valueNode(g), comparator: pick(g, ...COMPARATORS), right: valueNode(g) };
    case "any":
      return { type: "any", property, predicate: inner() };
    case "not":
      return { type: "not", expression: inner() };
    case "and":
      return { type: "and", expressions: several(g, inner, 0) };
    case "or":
      return { type: "or", expressions: several(g, inner, 0) };
    default:
      return pick<unknown>(g, { type: "all" }, { type: "all" }, { type: "related", model: MODEL, local: "name", remote: "secret", where: { type: "all" } });
  }
}

const sortKeys = (g: Gen) =>
  several(g, () => ({ ...(chance(g, 3) ? { property: "", expr: valueNode(g) } : { property: field(g) }), descending: pick(g, true, false), ...(chance(g, 2) ? { nulls: pick(g, "first", "last") } : {}) }), 0);
const plan = (g: Gen) => ({
  model: MODEL,
  where: filter(g),
  order: sortKeys(g),
  paging: pick(g, { start: 0 }, { start: 0, end: 2 }, { start: 1, end: 3 }),
  ...(chance(g, 3) ? { project: several(g, () => field(g)) } : {})
});
const aggregate = (g: Gen) => ({
  model: MODEL,
  where: chance(g, 2) ? { type: "all" } : filter(g),
  groupBy: several(g, () => valueNode(g, 2), 0),
  aggregates: several(g, () => ({ name: pick(g, "x", "y", "secret", "__proto__"), op: pick(g, "count", "countDistinct", "sum", "avg", "min", "max", "minText", "maxText", "collect"), value: valueNode(g, 1) }))
});
const op = (g: Gen): unknown =>
  pick<unknown>(g, { kind: "set", value: literal(g) }, { kind: "setExpr", value: valueNode(g) }, { kind: "unset" }, { kind: "inc", by: 1 }, { kind: "mul", by: 2 }, { kind: "push", values: [literal(g)] }, { kind: "pull", values: [literal(g)] });
const record = (g: Gen) =>
  Object.fromEntries([
    ["uuid", pick<unknown>(g, "r1", "r4", "new", ["r1"], "u1")],
    ["team", pick(g, "ours", "ours", "theirs")],
    ...several(g, () => [chance(g, 4) ? named(pick(g, ...DISGUISED)) : pick(g, "name", "n", "tags", "profile"), literal(g)])
  ]) as JsonObject;

type Request = { method: string; params: Record<string, unknown> };
function request(g: Gen): Request {
  switch (pick(g, "query", "query", "queryUuids", "count", "aggregate", "aggregate", "window", "textSearch", "vectorSearch", "patchMany", "upsert", "persist")) {
    case "query":
      return { method: "query", params: { plan: plan(g) } };
    case "queryUuids":
      return { method: "queryUuids", params: { plan: plan(g) } };
    case "count":
      return { method: "count", params: { plan: plan(g) } };
    case "aggregate":
      return { method: "aggregate", params: { plan: aggregate(g) } };
    case "window":
      return {
        method: "window",
        params: { plan: { model: MODEL, where: filter(g), partitionBy: several(g, () => valueNode(g, 2), 0), order: sortKeys(g), functions: [{ name: pick(g, "rank", "secret"), kind: pick(g, "rowNumber", "rank") }], ...(chance(g, 3) ? { keep: { name: "rank", max: 1 } } : {}) } }
      };
    case "textSearch":
      return { method: "textSearch", params: { plan: plan(g), index: pick<unknown>(g, "words", "secrets", ["secrets"], "folded"), query: pick(g, "alpha", "two", "omega", "alpha two"), match: pick(g, "all", "any") } };
    case "vectorSearch":
      return { method: "vectorSearch", params: { plan: plan(g), search: { field: pick<unknown>(g, "looks", "looks", "face", ["face"]), vector: [0, 1, 0.5], metric: pick(g, "cosine", "dot"), limit: pick(g, 1, 3), exact: pick(g, true, false) } } };
    case "patchMany":
      return { method: "patchMany", params: { model: MODEL, where: filter(g), ops: Object.fromEntries(several(g, () => [named(field(g)).replace("uuid", "name"), op(g)])) } };
    case "upsert":
      return { method: "upsert", params: { model: MODEL, where: { type: "and", expressions: [{ type: "compare", property: "uuid", comparator: "=", value: "new" }, filter(g)] }, set: record(g), setOnInsert: record(g) } };
    default:
      return {
        method: "persist",
        params: {
          saves: several(g, () => ({ model: MODEL, record: record(g), ...(chance(g, 2) ? { dirty: several(g, () => field(g)) } : {}), ...(chance(g, 4) ? { insert: pick(g, "fail", "ignore") } : {}) }), 0),
          removes: chance(g, 2) ? several(g, () => ({ model: MODEL, record: { uuid: pick<unknown>(g, "r4", "r4", "r1", ["u1"], "u2") }, ...(chance(g, 3) ? {} : { condition: pick<unknown>(g, 0, 0, 1, "0") }) })) : [],
          conditions: several(g, () => ({ where: filter(g), ...(chance(g, 2) ? { unmet: pick(g, "ignore", "fail") } : {}) }))
        }
      };
  }
}

const KEYS = [
  "type", "kind", "property", "path", "field", "value", "values", "expressions", "expression", "predicate", "expr", "op", "operand", "operands", "left", "right", "comparator", "where", "order", "project",
  "groupBy", "aggregates", "lowerEnd", "upperEnd", "branches", "when", "then", "otherwise", "test", "name", "model", "search", "timezone", "format", "fold", "nulls", "by", "local", "remote", "toString", "__proto__", "constructor", "length"
];
const TYPES = ["lit", "set", "all", "field", "compare", "in", "between", "any", "push", "expr", "and", "not", "related", "outer", "relatedAggregate", "custom"];

/** `sent` with something in it out of place. */
function bend(g: Gen, sent: Request): void {
  const nodes: Array<Record<string, unknown> | unknown[]> = [];
  const walk = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    nodes.push(value as Record<string, unknown>);
    Object.values(value).forEach(walk);
  };
  walk(sent.params);
  const at = pick(g, ...nodes);
  const keys = Object.keys(at);
  // `defineProperty`, for a `__proto__` that is a key like any other, as JSON has it. A list takes elements alone.
  const put = (key: string, value: unknown) =>
    Object.defineProperty(at, Array.isArray(at) && !keys.includes(key) ? String(at.length) : key, { value: structuredClone(value), enumerable: true, configurable: true, writable: true });
  const read = (key: string) => (at as Record<string, unknown>)[key];
  const some = keys.length ? pick(g, ...keys) : "type";
  switch (pick(g, "add", "add", "add", "type", "type", "wrap", "move", "swap", "drop", "name")) {
    case "add":
      return void put(pick(g, ...KEYS), pick<unknown>(g, pick(g, ...DISGUISED), valueNode(g, 2), filter(g, 3), pick(g, ...TYPES), [valueNode(g, 2)]));
    case "type":
      return void put(pick(g, "type", "kind"), pick<unknown>(g, ...TYPES, ["lit"]));
    case "wrap":
      return void put(some, [read(some)]);
    case "move": {
      const value = read(some);
      delete (at as Record<string, unknown>)[some];
      return void put(pick(g, ...KEYS), value);
    }
    case "swap": {
      const other = pick(g, ...keys, some);
      const [a, b] = [read(some), read(other)];
      put(some, b);
      return void put(other, a);
    }
    case "drop":
      return void delete (at as Record<string, unknown>)[some];
    default:
      return void put(some, pick(g, ...DISGUISED));
  }
}

/** Two of three requests are as a client would write them, but for the names; the rest are bent, some more than once. */
function generated(g: Gen): { sent: Request; direct: boolean } {
  const sent = JSON.parse(JSON.stringify(request(g))) as Request;
  if (chance(g, 3)) for (let i = 0; i <= g(fc.nat, { max: 2 }); i++) bend(g, sent);
  settle(sent);
  return { sent, direct: chance(g, 2) };
}

/** What a request leaves open (how equal keys are ordered, which of them a page takes) is a store's to choose, each time anew. */
function settle({ method, params }: Request): void {
  const plan = params.plan as Record<string, unknown> | null;
  if (typeof plan !== "object" || plan === null || Array.isArray(plan)) return;
  if (method !== "aggregate" && (plan.order === undefined || Array.isArray(plan.order))) plan.order = [...((plan.order as unknown[]) ?? []), { property: "uuid", descending: false }];
  if (method === "textSearch") plan.paging = { start: 0 };
}

// --- the property -----------------------------------------------------------------------------------

type Methods = Record<string, (...args: unknown[]) => Promise<unknown>>;

/** The request to `backend` as an adapter that checks nothing would pass it on. */
async function straight(backend: PolicyBackend, { method, params }: Request): Promise<unknown> {
  const target = backend as unknown as Methods;
  switch (method) {
    case "textSearch":
      return target.textSearch?.(params.plan, params.index, params.query, guest, { match: params.match });
    case "vectorSearch":
      return target.vectorSearch?.(params.plan, params.search, guest);
    case "patchMany":
      return target.patchMany?.(params.model, params.where, params.ops, guest);
    case "persist":
      try {
        for (const change of params.saves as Array<Record<string, unknown>>) backend.save(change.model as string, change.record as JsonObject, guest, change.dirty as string[], change.insert as "fail");
        for (const change of params.removes as Array<Record<string, unknown>>) {
          const { where, unmet } = (params.conditions as Array<{ where?: ExpressionNode; unmet?: "fail" }>)[change.condition as number] ?? {};
          backend.remove(change.model as string, change.record as JsonObject, guest, where, unmet);
        }
      } catch (error) {
        backend.discardPending();
        throw error;
      }
      return backend.persist(guest);
    default:
      return target[method]?.(params.plan, guest);
  }
}

/** Groups, ranked rows and hits of one score come in no order. */
const UNORDERED = ["aggregate", "window", "textSearch"];
function sorted(answer: unknown): void {
  const rows = Array.isArray(answer) ? answer : (answer as { result?: unknown } | null)?.result;
  if (Array.isArray(rows)) rows.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
}

const run = async (store: Backend) => {
  const { secured, adapter, reset, unseen } = await worlds(store);
  const all = async () => Object.assign({}, ...(await Promise.all(MODELS.map(unseen)))) as Record<string, string>;
  const before = await all();
  const reply = async (model: string, sent: Request, direct: boolean): Promise<string> => {
    const named = JSON.parse(JSON.stringify(sent).replaceAll(MODEL, model)) as Request;
    // An approximate index (pgvector's) answers by a graph of all the vectors there ever were, not twice alike.
    const search = named.params.search as { exact?: unknown } | null | undefined;
    if (isVectorSearching(store) && typeof search === "object" && search?.exact === false) search.exact = true;
    let answer: unknown;
    try {
      answer = direct ? await straight(secured, named) : await adapter.handle(named as never, guest);
    } catch (error) {
      if (!direct) throw error;
      // A driver's own words (they may quote the statement) are for the server's log: a client hears of an internal error.
      answer = error instanceof ObjectRepositoryError ? String(error) : "a store's error";
    }
    if (UNORDERED.includes(sent.method)) sorted(answer);
    return (JSON.stringify(answer) ?? "nothing").replaceAll(model, MODEL).replace(/"[0-9a-f]{32}"/g, '"a new uuid"');
  };
  let changed = false;
  await fc.assert(
    fc.asyncProperty(fc.gen(), async (g) => {
      if (changed) await reset();
      changed = false;
      const { sent, direct } = generated(g);
      if (direct && sent.method === "upsert") return; // the adapter's own
      const [a, b] = [await reply(MODELS[0], sent, direct), await reply(MODELS[1], sent, direct)];
      if (a !== b) throw new Error(`${direct ? "straight to the policy" : "over the wire"}: ${JSON.stringify(sent)}\n  answers ${a}\n      and ${b}`);
      changed = ["patchMany", "upsert", "persist"].includes(sent.method);
      if (!changed) return;
      const after = await all();
      for (const [id, was] of Object.entries(before)) {
        if (after[id] === was || (after[id] === undefined && id.includes("/r"))) continue; // a guest may remove its team's
        throw new Error(`${direct ? "straight to the policy" : "over the wire"}: ${JSON.stringify(sent)}\n  changes ${id} from ${was}\n  to ${after[id]}`);
      }
    }),
    { numRuns: RUNS, includeErrorInReport: true, ...(SEED === undefined ? {} : { seed: SEED }) }
  );
};

describe("what a context may not see doesn't show in any reply to it", () => {
  for (const engine of [{ name: "in memory", open: async () => engines.reference() as Backend | null }, ...engines.list]) {
    it.concurrent(`[${engine.name}]`, async (context) => {
      await engines.exclusive(engine.name, async () => {
        const store = await engine.open();
        if (!store) return context.skip();
        await run(store);
      });
    }, 600_000);
  }
});
