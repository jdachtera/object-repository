/**
 * "Decorators wrap any backend and keep its push-down" (docs/backends.md), held against the whole list of
 * optional capabilities: it is read out of core/Backend.ts, so a new one fails here until every decorator
 * passes it on or says why it doesn't.
 */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { HooksBackend } from "./decorators/HooksBackend.js";
import { PolicyBackend } from "./decorators/PolicyBackend.js";
import { multiWriteBackend } from "./decorators/MultiWriteBackend.js";
import { observe } from "./decorators/ObservabilityBackend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { integer, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { SYSTEM_CONTEXT, type Context } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

/** The optional members of a backend: those of every interface in core/Backend.ts that has methods. */
function optionalMembers(): string[] {
  const path = new URL("../core/Backend.ts", import.meta.url);
  const source = ts.createSourceFile("Backend.ts", readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  const members = new Set<string>();
  source.forEachChild((node) => {
    if (!ts.isInterfaceDeclaration(node) || !node.members.some(ts.isMethodSignature)) return;
    for (const member of node.members) {
      if (node.name.text === "Backend" && !member.questionToken) continue; // every backend has it
      members.add((member.name as ts.Identifier).text);
    }
  });
  return [...members].sort();
}

/** Straight through to the wrapped backend, with the same arguments; there exactly while it has the method. */
const PASSED = "passed on";
/** Its own, whatever it wraps, or built on the wrapped backend's where that has it. */
const OWN = "its own";
/** Anything else is why it isn't there. */
const UNWRAPPED = "migrations and the journal reach the store through migrationTarget()";
const UNSTAMPED = "the write would be neither stamped nor queued for the server";
const NO_COMPILE = "no caller asks a decorator for a compiled query";

const maintenance = Object.fromEntries(
  [
    "columnar", "registeredIndexes", "registeredAs", "lowerMigrationOp", "lowerMigrationOpRecorded", "previewMigrationOps", "applySchemaOps",
    "acquireLease", "releaseLease", "readMigrationJournal", "onSchemaAdvertised", "hasModel"
  ].map((name) => [name, UNWRAPPED])
);
/** `queueRewrite`, and what is to know of it. */
const rewrites = (word: string) => ({ queueRewrite: word, rewritesPerPersist: word, rewritesApart: word });
const queue = { discardPending: OWN, takePending: OWN, restorePending: OWN, registerModel: OWN, migrationTarget: OWN };
const reads = Object.fromEntries(
  ["count", "aggregate", "window", "compilesRelated", "join", "recurse", "textSearch", "textScoresSpanTable", "textMatchesAny", "vectorSearch", "raw"].map((name) => [name, PASSED])
);

const DECORATORS: Record<string, { wrap(inner: Backend): Backend; members: Record<string, string> }> = {
  "observe()": {
    wrap: (inner) => observe(inner),
    members: { ...maintenance, ...queue, ...reads, compile: NO_COMPILE, migrationApplied: PASSED, resave: PASSED, queueCheck: PASSED, patchInTurn: PASSED, patch: PASSED, patchMany: PASSED, ...rewrites(PASSED), upsert: PASSED, transaction: PASSED }
  },
  HooksBackend: {
    wrap: (inner) => new HooksBackend(inner, {}),
    members: {
      ...maintenance, ...queue, ...reads, compile: NO_COMPILE, migrationApplied: PASSED, resave: PASSED, queueCheck: PASSED, patchInTurn: PASSED, count: OWN,
      ...rewrites("the hooks would not run"), patch: "the hooks would not run", patchMany: "the hooks would not run", upsert: "the hooks would not run", transaction: "the hooks would not run"
    }
  },
  multiWriteBackend: {
    wrap: (inner) => multiWriteBackend({ primary: inner, secondaries: [new InMemoryBackend()] }),
    members: {
      ...maintenance, ...queue, ...reads, compile: NO_COMPILE, resave: PASSED, queueCheck: PASSED, patchInTurn: PASSED,
      migrationApplied: "migrations refuse to run through it",
      ...rewrites("each store would compute the record from its own"), patch: OWN, patchMany: OWN, upsert: "the secondary, an in-memory store, has none", transaction: "no transaction spans two stores"
    }
  },
  PolicyBackend: {
    wrap: (inner) => new PolicyBackend(inner, {}),
    members: {
      ...maintenance, ...queue, compile: NO_COMPILE, migrationApplied: PASSED, textScoresSpanTable: PASSED, textMatchesAny: PASSED, resave: OWN, queueCheck: OWN,
      patchInTurn: PASSED,
      count: OWN, aggregate: OWN, window: OWN, textSearch: OWN, vectorSearch: OWN, raw: OWN, patch: OWN, patchMany: OWN,
      ...rewrites("what it computes would not be judged"),
      compilesRelated: "the other model has read rules of its own", join: "the other model has read rules of its own",
      recurse: "each level is read under the rules",
      upsert: "judged as the patch or the insert it comes down to", transaction: "the writes inside would not be judged"
    }
  },
  SyncBackend: {
    wrap: (inner) => new SyncBackend({ local: inner, remote: new InMemorySyncTarget() }),
    members: {
      ...maintenance, ...queue, compile: NO_COMPILE, migrationApplied: OWN, textScoresSpanTable: PASSED, textMatchesAny: PASSED, resave: OWN,
      count: OWN, aggregate: OWN, window: OWN, textSearch: OWN, vectorSearch: OWN,
      compilesRelated: "the other model's removed records would count", join: "the other model's removed records would count",
      recurse: "the walk would go through removed records", raw: "a statement of the caller's reads removed records too",
      queueCheck: OWN, patchInTurn: OWN,
      ...rewrites(UNSTAMPED), patch: UNSTAMPED, patchMany: UNSTAMPED, upsert: UNSTAMPED, transaction: UNSTAMPED
    }
  }
};

/** A backend that has every optional member. */
function everything(): Backend & Record<string, ReturnType<typeof vi.fn>> {
  const inner: Record<string, unknown> = Object.fromEntries(optionalMembers().map((name) => [name, vi.fn(async () => null)]));
  const store = new InMemoryBackend();
  for (const name of ["query", "queryUuids", "save", "remove", "persist", "changes"] as const) inner[name] = (store[name] as (...args: unknown[]) => unknown).bind(store);
  return Object.assign(inner, { capabilities: store.capabilities, textScoresSpanTable: true, textMatchesAny: true }) as never;
}

/** One that has none of them. */
function bare(): Backend {
  const inner = everything() as unknown as Record<string, unknown>;
  for (const name of optionalMembers()) delete inner[name];
  return inner as never;
}

describe.each(Object.entries(DECORATORS))("%s", (_name, { wrap, members }) => {
  it("has a word on every optional capability of core/Backend.ts", () => {
    expect(Object.keys(members).sort()).toEqual(optionalMembers());
  });

  it("has those it says it has, and no other", () => {
    const wrapped = wrap(everything()) as unknown as Record<string, unknown>;
    const there = Object.keys(members).filter((name) => wrapped[name] !== undefined);
    expect(there.sort()).toEqual(Object.keys(members).filter((name) => members[name] === PASSED || members[name] === OWN).sort());
  });

  it("passes on what the wrapped backend has, with every argument, and nothing it hasn't", async () => {
    const inner = everything();
    const wrapped = wrap(inner) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const without = wrap(bare()) as unknown as Record<string, unknown>;
    for (const name of Object.keys(members).filter((name) => members[name] === PASSED)) {
      expect([name, without[name]]).toEqual([name, undefined]);
      if (name === "textScoresSpanTable" || name === "textMatchesAny") {
        expect(wrapped[name]).toBe(true);
        continue;
      }
      const args = [{ model: "m" }, "b", "c", "d", "e", "f"];
      await wrapped[name]!(...args);
      expect(inner[name]).toHaveBeenCalledWith(...args);
    }
  });

  it("takes up what the wrapped backend gains later, as a RemoteBackend does with its handshake", () => {
    const inner = bare() as unknown as Record<string, unknown>;
    const wrapped = wrap(inner as never) as unknown as Record<string, unknown>;
    if (members.vectorSearch !== PASSED) return;
    expect(wrapped.vectorSearch).toBeUndefined();
    inner.vectorSearch = vi.fn();
    expect(typeof wrapped.vectorSearch).toBe("function");
    delete inner.vectorSearch;
    expect(wrapped.vectorSearch).toBeUndefined();
  });
});

describe("a PolicyBackend's aggregates and windows", () => {
  const guest: Context = { identity: { id: "guest" } };

  async function sales(store: Backend) {
    const secured = new PolicyBackend(store, { read: (_model, ctx) => (ctx.identity ? eq("region", "eu") : null), hide: (_model, ctx) => (ctx.identity ? ["margin"] : null) });
    const define = (context: Context) =>
      new RepositoryManager({ backend: secured, context }).define({ name: "sale", properties: { region: text(), kind: text(), amount: integer(), margin: integer() } });
    const all = define(SYSTEM_CONTEXT);
    for (const [region, kind, amount, margin] of [["eu", "a", 10, 1], ["eu", "a", 20, 2], ["eu", "b", 5, 3], ["us", "a", 100, 4]] as const) {
      all.save(all.createInstance({ region, kind, amount, margin }));
    }
    await all.persist();
    return define(guest);
  }

  async function answers(store: Backend) {
    const seen = await sales(store);
    const refused = (run: Promise<unknown>) => run.then(() => "answered", (error: Error) => error.name);
    return {
      grouped: (await seen.all().groupBy("kind", (a) => ({ total: a.sum("amount"), n: a.count() }))).sort((a, b) => a.key.localeCompare(b.key)),
      hiddenValue: await seen.all().aggregate((a) => ({ margin: a.sum("margin") })),
      hiddenFilter: await refused(seen.all().filter(eq("margin", 1)).aggregate((a) => ({ n: a.count() }))),
      ranked: (await seen.all().sort("amount", true).windowed({ partitionBy: "kind" }, (w) => ({ n: w.rowNumber() }))).map(({ kind, amount, n, margin }) => [kind, amount, n, margin ?? null]).sort()
    };
  }

  it("run in the store, over what the caller may read, with the reference's answer", async () => {
    const store = new SQLiteBackend(new DatabaseSync(":memory:"));
    const [aggregate, window] = [vi.spyOn(store, "aggregate"), vi.spyOn(store, "window")];
    const want = await answers(new InMemoryBackend());
    expect(await answers(store)).toEqual(want);
    expect(want).toMatchObject({ grouped: [{ key: "a", total: 30, n: 2 }, { key: "b", total: 5, n: 1 }], hiddenValue: { margin: 0 }, hiddenFilter: "PolicyError", ranked: [["a", 10, 2, null], ["a", 20, 1, null], ["b", 5, 1, null]] });
    expect(aggregate).toHaveBeenCalledTimes(1); // the one that names no hidden field
    expect(window).toHaveBeenCalledTimes(1);
  });
});

it("a text search goes through the store's index, whatever wraps the store", async () => {
  const properties = { title: text() };
  const indexes = [{ name: "words", fields: ["title"], text: true }];
  const run = async (wrap: (store: Backend) => Backend) => {
    const store = new SQLiteBackend(new DatabaseSync(":memory:"));
    const native = vi.spyOn(store, "textSearch");
    const orm = new RepositoryManager({ backend: wrap(store) });
    const docs = orm.define({ name: "doc", properties, indexes });
    await orm.ready();
    for (const title of ["a creamery", "cream soup", "bread"]) docs.save(docs.createInstance({ uuid: title, title }));
    await docs.persist();
    const hits = await docs.all().search("cream", { fields: ["title"], index: "words" });
    return { hits: hits.map((hit) => [hit.record.uuid, hit.score]), native: native.mock.calls.length };
  };
  const want = await run((store) => store);
  expect(want).toMatchObject({ hits: [["cream soup", expect.any(Number)]], native: 1 });
  for (const [name, { wrap }] of Object.entries(DECORATORS)) expect([name, await run(wrap)]).toEqual([name, want]);
});
