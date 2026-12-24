/**
 * The facade's writes of what a filter matches, while others write the same records: as Mongo's, each is one step with
 * the match, so two callers never have the same document and one that no longer matches is left alone.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { mongoCollection } from "./mongo.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, date, integer, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { multiWriteBackend } from "../backends/decorators/MultiWriteBackend.js";
import { isMultiPatching, type Backend } from "../core/Backend.js";
import type { QueryPlan } from "../core/QueryPlan.js";

const engines = useEngines("cmw_");
withD1(engines);
withReplicaSet(engines);

const jobsOn = async (backend: Backend, softDelete = false) => {
  const orm = new RepositoryManager({ backend });
  const jobs = orm.define({ name: softDelete ? "cmw_soft" : "cmw_job", softDelete: softDelete as never, properties: { status: text(), by: text(), n: integer() } });
  await orm.ready();
  return mongoCollection(jobs);
};

const stored = async (backend: Backend, model = "cmw_job") =>
  (await backend.query({ model, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx)).map((row) => [row.uuid, row.status, row.by ?? null]);

/** `backend`, on which another worker takes job "a" once, right after the next read: the first that is found. */
function contended(backend: Backend, model = "cmw_job"): Backend {
  let armed = true;
  return new Proxy(backend, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== "function") return value;
      if (name !== "query" && name !== "queryUuids") return (value as (...args: unknown[]) => unknown).bind(target);
      return async (plan: QueryPlan, context: unknown) => {
        const found = await (value as (...args: unknown[]) => Promise<unknown>).call(target, plan, context);
        if (armed && plan.model === model && isMultiPatching(target)) {
          armed = false;
          await target.patchMany(model, eq("uuid", "a").serialize(), { status: { kind: "set", value: "taken" } }, ctx);
        }
        return found;
      };
    }
  });
}

describe("writes of the first, or of all, that a filter matches", () => {
  onEveryEngine(engines, "leave a document another writer has changed since it was found, and take the next", async (backend) => {
    const seeded = await jobsOn(backend);
    const out: Record<string, unknown> = {};
    const attempt = async (name: string, act: (jobs: Awaited<ReturnType<typeof jobsOn>>) => Promise<unknown>) => {
      await seeded.deleteMany({});
      for (const _id of ["a", "b", "c"]) await seeded.insertOne({ uuid: _id, status: "new", n: 1 });
      out[name] = [await act(await jobsOn(contended(backend))), await stored(backend)];
    };
    await attempt("deleteOne", async (jobs) => (await jobs.deleteOne({ status: "new" })).deletedCount);
    await attempt("deleteMany", async (jobs) => (await jobs.deleteMany({ status: "new" })).deletedCount);
    await attempt("updateOne", async (jobs) => (await jobs.updateOne({ status: "new" }, { $set: { status: "mine", by: "me" } })).modifiedCount);
    await attempt("findOneAndUpdate", async (jobs) => (await jobs.findOneAndUpdate({ status: "new" }, { $set: { status: "mine", by: "me" }, $inc: { n: 1 } }))?.n);
    await attempt("findOneAndUpdate, before", async (jobs) => (await jobs.findOneAndUpdate({ status: "new" }, { $set: { status: "mine", by: "me" } }, { returnDocument: "before" }))?.status);
    const taken = ["a", "taken", null];
    // (Which is the first isn't said: "a" is, wherever it was contended for.)
    const left = (rows: unknown) => (rows as unknown[][]).filter(([, status]) => status !== "new").length;
    expect((out.deleteOne as unknown[])[0]).toBe(1);
    expect((out.deleteOne as unknown[][])[1]).toHaveLength(2);
    expect(out.deleteMany).toEqual([2, [taken]]);
    expect([(out.updateOne as unknown[])[0], left((out.updateOne as unknown[])[1])]).toEqual([1, 2]);
    expect([(out.findOneAndUpdate as unknown[])[0], left((out.findOneAndUpdate as unknown[])[1])]).toEqual([2, 2]);
    expect((out["findOneAndUpdate, before"] as unknown[])[0]).toBe("new");
    for (const [, rows] of Object.values(out) as Array<[unknown, unknown[]]>) expect(rows).toContainEqual(taken);
    return Object.keys(out);
  });

  onEveryEngine(engines, "give each of several workers a job of its own", async (backend) => {
    const jobs = await jobsOn(backend);
    for (let i = 0; i < 6; i++) await jobs.insertOne({ uuid: `j${i}`, status: "new" });
    const workers = await Promise.all([0, 1, 2, 3].map(() => jobsOn(backend)));
    const work = async (worker: (typeof workers)[number], i: number) => {
      const mine: string[] = [];
      for (let job; (job = await worker.findOneAndUpdate({ status: "new" }, { $set: { status: "done", by: `w${i}` } })); ) mine.push(job.uuid);
      return mine;
    };
    const taken = (await Promise.all(workers.map(work))).flat().sort();
    expect(taken).toEqual(["j0", "j1", "j2", "j3", "j4", "j5"]);
    return taken;
  }, 120_000, { "Postgres (pg-mem)": "pg-mem has no row locks: concurrent guarded updates all see the old row and all win" });

  onEveryEngine(engines, "insert where nothing matches, soft-delete where the model does, and take an update of nothing", async (backend) => {
    const jobs = await jobsOn(backend);
    const upserted = await jobs.updateOne({ status: "only" }, { $setOnInsert: { by: "first" } }, { upsert: true });
    const again = await jobs.updateOne({ status: "only" }, { $setOnInsert: { by: "second" } }, { upsert: true });
    const soft = await jobsOn(backend, true);
    for (const uuid of ["a", "b", "c"]) await soft.insertOne({ uuid, status: "new" });
    const deleted = [(await soft.deleteOne({ status: "new" })).deletedCount, (await soft.deleteMany({ status: "new" })).deletedCount, (await soft.deleteMany({})).deletedCount];
    const out = { inserted: upserted.upsertedId !== null, matched: again.matchedCount, by: (await jobs.findOne({ status: "only" }))?.by, deleted, kept: (await stored(backend, "cmw_soft")).length, live: await soft.countDocuments() };
    expect(out).toEqual({ inserted: true, matched: 1, by: "first", deleted: [1, 2, 0], kept: 3, live: 0 });
    return out;
  });
});

/** What `write` came to: its answer, or the code of its refusal. */
const outcome = (write: Promise<unknown>) => write.then((answer) => answer, (error: { code?: unknown }) => error.code);

describe("inserts of a document whose uuid is stored", () => {
  const scenario = async (backend: Backend) => {
    const jobs = await jobsOn(backend);
    await jobs.insertOne({ uuid: "a", status: "first", by: "ann" });
    const again = await jobsOn(backend); // another process, which hasn't read it
    const refused = {
      insertOne: await outcome(again.insertOne({ uuid: "a", status: "second" })),
      // In order: what comes before the one that is there is stored, what comes after isn't.
      insertMany: await outcome(again.insertMany([{ uuid: "b", status: "second" }, { uuid: "a", status: "second" }, { uuid: "c", status: "second" }])),
      twice: await outcome(again.insertMany([{ uuid: "d", status: "one" }, { uuid: "d", status: "two" }])),
      // Nothing matches, so each of these inserts.
      updateOne: await outcome(again.updateOne({ uuid: "a", status: "none" }, { $set: { by: "bob" } }, { upsert: true })),
      updateMany: await outcome(again.updateMany({ uuid: "a", status: "none" }, { $set: { by: "bob" } }, { upsert: true })),
      findOneAndUpdate: await outcome(again.findOneAndUpdate({ uuid: "a", status: "none" }, { $set: { by: "bob" } }, { upsert: true })),
      replaceOne: await outcome(again.replaceOne({ status: "none" }, { uuid: "a", status: "third" }, { upsert: true }))
    };
    const read = (await again.findOne({ uuid: "a" }))?.status;
    return { refused, read, stored: await stored(backend), inserted: await outcome(again.insertMany([{ uuid: "x", status: "new" }, { uuid: "y", status: "new" }])) };
  };
  const answer = {
    refused: Object.fromEntries(["insertOne", "insertMany", "twice", "updateOne", "updateMany", "findOneAndUpdate", "replaceOne"].map((name) => [name, "UNIQUE_CONSTRAINT"])),
    read: "first",
    stored: [["a", "first", "ann"], ["b", "second", null], ["d", "one", null]],
    inserted: { acknowledged: true, insertedCount: 2, insertedIds: ["x", "y"] }
  };

  onEveryEngine(engines, "are refused, and leave that one as it is", async (backend) => {
    const got = await scenario(backend);
    expect(got).toEqual(answer);
    return got;
  });

  it("are refused on a backend that has no insert-only writes too", async () => {
    expect(await scenario(multiWriteBackend({ primary: new InMemoryBackend(), secondaries: [new InMemoryBackend()] }))).toEqual(answer);
  });
});

describe("an upsert that inserts", () => {
  onEveryEngine(engines, "applies every operator of the update, as the next one does", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const counters = mongoCollection(orm.define({ name: "cmw_count", properties: { n: integer(), twice: integer(), tags: array<string>(), by: text(), at: date(), gone: text() } }));
    await orm.ready();
    const update = {
      $inc: { n: 2 },
      $mul: { twice: 2 },
      $push: { tags: { $each: ["a", "b"] } },
      $set: { by: "ann" },
      $setOnInsert: { gone: "never", at: new Date(5) },
      $unset: { gone: "" }
    };
    const seen: unknown[] = [];
    const read = async (uuid: string) => {
      const { n, twice, tags, by, at, gone } = (await counters.findOne({ uuid }))!;
      seen.push([n, twice, tags, by, at?.getTime(), gone ?? null]);
    };
    for (let i = 0; i < 2; i++) {
      await counters.updateOne({ uuid: "one" }, update, { upsert: true });
      await read("one");
    }
    await counters.updateMany({ uuid: "many" }, { $inc: { n: 1 }, $addToSet: { tags: "x" } }, { upsert: true });
    await read("many");
    const found = await counters.findOneAndUpdate({ uuid: "found" }, { $inc: { n: -1 } }, { upsert: true });
    seen.push(found?.n);
    expect(seen).toEqual([[2, 0, ["a", "b"], "ann", 5, null], [4, 0, ["a", "b", "a", "b"], "ann", 5, null], [1, undefined, ["x"], undefined, undefined, null], -1]);
    return seen.length;
  });
});

describe("upserts of one document by several callers at once", () => {
  onEveryEngine(engines, "keep what each of them sets", async (backend) => {
    const [first, second, third] = [await jobsOn(backend), await jobsOn(backend), await jobsOn(backend)];
    await Promise.all([
      first.updateOne({ uuid: "one" }, { $set: { status: "new" } }, { upsert: true }),
      second.findOneAndUpdate({ uuid: "one" }, { $set: { by: "bob" } }, { upsert: true }),
      third.updateOne({ uuid: "one" }, { $set: { n: 3 } }, { upsert: true })
    ]);
    const { status, by, n } = (await (await jobsOn(backend)).findOne({ uuid: "one" }))!;
    expect({ status, by, n }).toEqual({ status: "new", by: "bob", n: 3 });
    return { status, by, n };
  });
});
