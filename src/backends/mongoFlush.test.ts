/**
 * How MongoBackend sends a persist, without a server: one write as is, several in a transaction where
 * the deployment has one (asked with `hello`), else put back when one fails — and what it reports when
 * putting back fails too. Also the partial-index compiler's grammar. The live behaviour is held in
 * mongoProvisioning.test.ts and persistAtomicity.test.ts.
 */
import { describe, expect, it } from "vitest";
import { MongoBackend, MongoRestoreError, compilePartialFilter, type MongoCollection, type MongoDatabase, type MongoSession } from "./mongo/MongoBackend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { and, any, between, contains, eq, exists, gt, inList, isNotNull, isNull, notInList, or, size } from "../expressions/index.js";
import { field } from "../expressions/values.js";

const ctx = SYSTEM_CONTEXT;

interface Call {
  collection: string;
  method: string;
  args: unknown[];
}

/**
 * A database stub recording every call. `fail(collection, method, call)` decides whether a call throws;
 * `documents` answers `find`.
 */
function stubDb(options: {
  fail?: (collection: string, method: string, ordered: boolean | undefined) => boolean | Error;
  documents?: Record<string, Record<string, unknown>[]>;
  hello?: () => Promise<Record<string, unknown>>;
  session?: MongoSession;
}): { db: MongoDatabase; calls: Call[] } {
  const calls: Call[] = [];
  const db: MongoDatabase = {
    collection(name: string): MongoCollection {
      const record = (method: string, args: unknown[]) => calls.push({ collection: name, method, args });
      return {
        find: (filter, findOptions) => {
          record("find", [filter, findOptions]);
          return { toArray: async () => options.documents?.[name] ?? [] };
        },
        countDocuments: async () => 0,
        aggregate: () => ({ toArray: async () => [] }),
        createIndex: async (keys, indexOptions) => record("createIndex", [keys, indexOptions]),
        bulkWrite: async (operations, writeOptions) => {
          record("bulkWrite", [operations, writeOptions]);
          const failure = options.fail?.(name, "bulkWrite", writeOptions?.ordered);
          if (failure instanceof Error) throw failure;
          if (failure) throw Object.assign(new Error(`${name} refused`), { code: 11000 });
          return {};
        },
        updateOne: async () => ({}),
        updateMany: async () => ({})
      };
    },
    ...(options.hello ? { command: options.hello } : {}),
    ...(options.session ? { client: { startSession: () => options.session! } } : {})
  };
  return { db, calls };
}

function fakeSession(log: string[]): MongoSession {
  return {
    async withTransaction<T>(fn: () => Promise<T>) {
      log.push("begin");
      try {
        const result = await fn();
        log.push("commit");
        return result;
      } catch (error) {
        log.push("abort");
        throw error;
      }
    },
    async endSession() {
      log.push("end");
    }
  };
}

const queueTwo = (backend: MongoBackend) => {
  backend.save("parents", { uuid: "p1", name: "a" }, ctx);
  backend.save("items", { uuid: "i1", code: "x" }, ctx);
};

describe("MongoBackend.persist: all or nothing", () => {
  it("sends a single write as it is: one write is atomic by itself", async () => {
    const log: string[] = [];
    const { db, calls } = stubDb({ session: fakeSession(log), hello: async () => ({ setName: "rs0", logicalSessionTimeoutMinutes: 30 }) });
    const backend = new MongoBackend(db);
    backend.save("parents", { uuid: "p1", name: "a" }, ctx);
    await backend.persist(ctx);
    expect(log).toEqual([]);
    expect(calls.map((call) => call.method)).toEqual(["bulkWrite"]);
  });

  it("runs several writes in a transaction on a replica set or a mongos, and in none on a standalone server", async () => {
    for (const [hello, transacts] of [
      [{ setName: "rs0", logicalSessionTimeoutMinutes: 30 }, true],
      [{ msg: "isdbgrid", logicalSessionTimeoutMinutes: 30 }, true],
      [{ logicalSessionTimeoutMinutes: 30 }, false],
      [{ setName: "rs0" }, false] // no sessions
    ] as const) {
      const log: string[] = [];
      let asked = 0;
      const { db, calls } = stubDb({
        session: fakeSession(log),
        hello: async () => {
          asked++;
          return hello;
        }
      });
      const backend = new MongoBackend(db);
      queueTwo(backend);
      await backend.persist(ctx);
      queueTwo(backend);
      await backend.persist(ctx);
      expect(asked).toBe(1); // asked once
      expect(log).toEqual(transacts ? ["begin", "commit", "end", "begin", "commit", "end"] : []);
      const writes = calls.filter((call) => call.method === "bulkWrite");
      expect(writes.every((call) => (call.args[1] as { session?: unknown } | undefined)?.session !== undefined)).toBe(transacts);
    }
  });

  it("aborts the transaction when a write fails, and reads nothing to put back", async () => {
    const log: string[] = [];
    const { db, calls } = stubDb({
      session: fakeSession(log),
      hello: async () => ({ setName: "rs0", logicalSessionTimeoutMinutes: 30 }),
      fail: (collection) => collection === "items"
    });
    const backend = new MongoBackend(db);
    queueTwo(backend);
    await expect(backend.persist(ctx)).rejects.toMatchObject({ cause: { message: expect.stringContaining("items refused") } });
    expect(log).toEqual(["begin", "abort", "end"]);
    expect(calls.some((call) => call.method === "find")).toBe(false);
  });

  it("follows the transactions option: false never opens one, true always does", async () => {
    const never: string[] = [];
    const off = stubDb({ session: fakeSession(never), hello: async () => ({ setName: "rs0", logicalSessionTimeoutMinutes: 30 }) });
    const offBackend = new MongoBackend(off.db, undefined, { transactions: false });
    queueTwo(offBackend);
    await offBackend.persist(ctx);
    expect(never).toEqual([]);

    const always: string[] = [];
    const on = stubDb({ session: fakeSession(always) }); // no `command` to ask with
    const onBackend = new MongoBackend(on.db, undefined, { transactions: true });
    queueTwo(onBackend);
    await onBackend.persist(ctx);
    expect(always).toEqual(["begin", "commit", "end"]);

    // Without the driver's client there is no session to open, whatever the option says.
    const bare = stubDb({});
    const bareBackend = new MongoBackend(bare.db, undefined, { transactions: true });
    queueTwo(bareBackend);
    await bareBackend.persist(ctx);
    expect(bare.calls.filter((call) => call.method === "bulkWrite")).toHaveLength(2);
  });

  it("asks again after a hello that failed", async () => {
    const log: string[] = [];
    let attempts = 0;
    const { db } = stubDb({
      session: fakeSession(log),
      hello: async () => {
        if (attempts++ === 0) throw new Error("connection reset");
        return { setName: "rs0", logicalSessionTimeoutMinutes: 30 };
      }
    });
    const backend = new MongoBackend(db);
    queueTwo(backend);
    await backend.persist(ctx);
    expect(log).toEqual([]); // not known to transact: puts back instead
    queueTwo(backend);
    await backend.persist(ctx);
    expect(log).toEqual(["begin", "commit", "end"]);
  });

  it("without a transaction, reads the documents first and puts them back when a write fails", async () => {
    const { db, calls } = stubDb({
      documents: { parents: [{ _id: "o1", uuid: "p1", name: "before" }] },
      fail: (collection, _method, ordered) => collection === "items" && ordered !== false
    });
    const backend = new MongoBackend(db);
    backend.save("parents", { uuid: "p1", name: "after" }, ctx);
    backend.save("parents", { uuid: "p2", name: "new" }, ctx);
    backend.save("items", { uuid: "i1", code: "x" }, ctx);
    await expect(backend.persist(ctx)).rejects.toMatchObject({ cause: { message: expect.stringContaining("items refused") } });
    const restores = calls.filter((call) => call.method === "bulkWrite" && (call.args[1] as { ordered?: boolean } | undefined)?.ordered === false);
    expect(restores.map((call) => [call.collection, call.args[0]])).toEqual([
      [
        "parents",
        [
          // Last written first: what came later may hold a unique value the earlier one is to get back.
          { deleteOne: { filter: { uuid: "p2" } } },
          { replaceOne: { filter: { uuid: "p1" }, replacement: { _id: "o1", uuid: "p1", name: "before" }, upsert: true } }
        ]
      ],
      ["items", [{ deleteOne: { filter: { uuid: "i1" } } }]]
    ]);
  });

  it("puts back only the records an ordered bulkWrite applied before the one that failed", async () => {
    for (const writeErrors of [[{ index: 1 }], { index: 1 }]) {
      const refused = Object.assign(new Error("duplicate key"), { code: 11000, writeErrors });
      const { db, calls } = stubDb({ fail: (_collection, _method, ordered) => ordered !== false && refused });
      const backend = new MongoBackend(db);
      backend.save("items", { uuid: "i1", code: "a" }, ctx);
      backend.save("items", { uuid: "i2", code: "x" }, ctx);
      backend.save("items", { uuid: "i3", code: "b" }, ctx);
      backend.save("items", { uuid: "i1", code: "a2" }, ctx); // the same record twice: put back once
      await expect(backend.persist(ctx)).rejects.toMatchObject({ name: "UniqueConstraintError", cause: refused });
      const restore = calls.find((call) => call.method === "bulkWrite" && (call.args[1] as { ordered?: boolean } | undefined)?.ordered === false);
      expect(restore!.args[0]).toEqual([{ deleteOne: { filter: { uuid: "i1" } } }]);
    }
  });

  it("reports both errors when putting back fails too", async () => {
    const { db } = stubDb({ fail: (collection, _method, ordered) => collection === "items" || ordered === false });
    const backend = new MongoBackend(db);
    queueTwo(backend);
    const error = await backend.persist(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MongoRestoreError);
    expect((error as MongoRestoreError).message).toMatch(/A persist failed \(items refused\), and putting back .* failed too \(parents refused\)/);
    expect(((error as { cause?: Error }).cause as Error).message).toBe("items refused");
    expect(((error as MongoRestoreError).restoreError as Error).message).toBe("parents refused");
  });
});

describe("compilePartialFilter", () => {
  const identity = { field: "uuid", encode: (id: string) => id, decode: (stored: unknown) => String(stored) };
  const compile = (where: ReturnType<typeof eq>) => compilePartialFilter(where.serialize(), identity, "posts", "by_slug");
  const nonNull = { $type: ["double", "string", "object", "array", "binData", "objectId", "bool", "date", "int", "long", "decimal"] };

  it("keeps the forms a partialFilterExpression takes, and turns isNotNull into a $type list", () => {
    expect(compile(isNotNull("slug"))).toEqual({ slug: nonNull });
    expect(compile(isNull("slug"))).toEqual({ slug: null });
    expect(compile(eq("status", null))).toEqual({ status: { $type: "null" } });
    expect(compile(and(exists("slug"), between("n", 1, 5), contains("tags", "a")))).toEqual({
      $and: [{ slug: { $exists: true } }, { n: { $gte: 1, $lte: 5 } }, { tags: { $eq: "a" } }]
    });
    expect(compile(or(gt("n", 1), inList("status", ["a", "b"])))).toEqual({ $or: [{ n: { $gt: 1 } }, { status: { $in: ["a", "b"] } }] });
  });

  it("refuses by name what a partial index can't hold", () => {
    const refused: Array<[ReturnType<typeof eq>, string]> = [
      [notInList("status", ["a"]), 'notInList("status", …)'],
      [exists("slug", false), 'exists("slug", false)'],
      [size("tags", 2), 'size("tags", …)'],
      [any("tags", eq("value", "a")), 'any("tags", …)'],
      [gt(field("n"), field("m")), "a value-expression comparison"]
    ];
    for (const [where, named] of refused) {
      expect(() => compile(where)).toThrow(`MongoBackend can't build the partial index "by_slug" on "posts": its where predicate uses ${named}`);
    }
  });
});
