/**
 * The result cache drops only what a write can change: a cached `list()` whose filter the written
 * record matches neither before nor after the write, and which doesn't hold it, is served again
 * without asking the store. Whatever is kept must still be exactly what the store would answer.
 */
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { and, eq, gt, lt, neq } from "../expressions/builders.js";
import type { Expression } from "../expressions/Expression.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const ctx = SYSTEM_CONTEXT;

/** An in-memory store that counts the queries it answers for `Task`. */
class Counting extends InMemoryBackend {
  reads = 0;
  override async query(...args: Parameters<InMemoryBackend["query"]>) {
    if (args[0].model === "Task") this.reads += 1;
    return super.query(...args);
  }
}

function setup() {
  const backend = new Counting();
  const orm = new RepositoryManager({ backend, readThrough: false });
  const tasks = orm.define({ name: "Task", properties: { status: text(), n: integer() } });
  return { backend, orm, tasks };
}

describe("incremental result-cache invalidation", () => {
  it("keeps the results asked for last, not one for everything anybody ever searched for", async () => {
    const { backend, tasks } = setup();
    await tasks.save(tasks.createInstance({ status: "open", n: 1 })).persist();
    const cache = (tasks as unknown as { cache: { resultCount: number } }).cache;
    const find = (status: string) => tasks.all().filter(eq("status", status)).list();
    for (let i = 0; i < 1_500; i++) {
      await find(`searched for ${i}`);
      if (i % 500 === 0) await find("open"); // asked for all the time
    }
    expect(cache.resultCount).toBeLessThanOrEqual(1_000);
    const before = backend.reads;
    expect(await find("open")).toHaveLength(1);
    await find("searched for 1499");
    expect(backend.reads).toBe(before); // still kept
    await find("searched for 0");
    expect(backend.reads).toBe(before + 1);
    // Nor a megabyte of text for each.
    const kept = cache.resultCount;
    await find("x".repeat(1_000_000));
    expect(cache.resultCount).toBe(kept);
  });

  it("keeps a cached result the write can't affect, and drops the ones it can", async () => {
    const { backend, tasks } = setup();
    await tasks.save(tasks.createInstance({ status: "open", n: 1 })).persist();
    await tasks.save(tasks.createInstance({ status: "closed", n: 2 })).persist();

    const open = () => tasks.all().filter(eq("status", "open")).list();
    const closed = () => tasks.all().filter(eq("status", "closed")).list();
    await open();
    await closed();
    const before = backend.reads;

    // A draft matches neither filter: both results are served from the cache.
    await tasks.save(tasks.createInstance({ status: "draft", n: 3 })).persist();
    expect((await open()).map((t) => t.n)).toEqual([1]);
    expect((await closed()).map((t) => t.n)).toEqual([2]);
    expect(backend.reads).toBe(before);

    // A new open task: only the open result is read again.
    await tasks.save(tasks.createInstance({ status: "open", n: 4 })).persist();
    expect((await open()).map((t) => t.n).sort()).toEqual([1, 4]);
    expect((await closed()).map((t) => t.n)).toEqual([2]);
    expect(backend.reads).toBe(before + 1);

    // Closing an open task moves it between the two: both are read again.
    const [first] = await open();
    first!.status = "closed";
    await tasks.save(first!).persist();
    const reads = backend.reads;
    expect((await open()).map((t) => t.n)).toEqual([4]);
    expect((await closed()).map((t) => t.n).sort()).toEqual([1, 2]);
    expect(backend.reads).toBe(reads + 2);
  });

  it("drops an unfiltered result on every write, and a result that holds a removed record", async () => {
    const { backend, tasks } = setup();
    const a = tasks.createInstance({ status: "open", n: 1 });
    await tasks.save(a).persist();
    await tasks.all().list();
    await tasks.all().filter(eq("status", "open")).list();

    let reads = backend.reads;
    await tasks.save(tasks.createInstance({ status: "draft", n: 2 })).persist();
    expect((await tasks.all().list()).length).toBe(2);
    expect(backend.reads).toBe(reads + 1); // the unfiltered list was read again

    await tasks.all().filter(eq("status", "open")).list();
    reads = backend.reads;
    await tasks.remove(a).persist();
    expect(await tasks.all().filter(eq("status", "open")).list()).toEqual([]);
    expect(backend.reads).toBe(reads + 1);
  });

  it("sees a write made through another manager on the same store (the shared change feed)", async () => {
    const { backend, tasks } = setup();
    await tasks.save(tasks.createInstance({ status: "open", n: 1 })).persist();
    expect(await tasks.all().filter(eq("status", "open")).list()).toHaveLength(1);

    const other = new RepositoryManager({ backend, readThrough: false }).define({ name: "Task", properties: { status: text(), n: integer() } });
    await other.save(other.createInstance({ status: "open", n: 2 })).persist();
    expect((await tasks.all().filter(eq("status", "open")).list()).map((t) => t.n).sort()).toEqual([1, 2]);
  });

  it("never serves a cached result that differs from what the store answers (random writes)", async () => {
    const FILTERS: Array<[string, Expression | null]> = [
      ["all", null],
      ["open", eq("status", "open")],
      ["not open", neq("status", "open")],
      ["n > 2", gt("n", 2)],
      ["open and n < 3", and(eq("status", "open"), lt("n", 3))]
    ];
    const op = fc.oneof(
      fc.record({ kind: fc.constant("insert" as const), status: fc.constantFrom("open", "closed", "draft"), n: fc.integer({ min: 0, max: 5 }) }),
      fc.record({ kind: fc.constant("update" as const), pick: fc.nat(), status: fc.constantFrom("open", "closed", "draft"), n: fc.integer({ min: 0, max: 5 }) }),
      fc.record({ kind: fc.constant("remove" as const), pick: fc.nat() })
    );
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 25 }), async (ops) => {
        const { backend, tasks } = setup();
        const query = (where: Expression | null) => (where ? tasks.all().filter(where) : tasks.all()).sort("n").sort("uuid");
        for (const write of ops) {
          for (const [, where] of FILTERS) await query(where).list(); // cache every filter
          const all = await tasks.all().list();
          if (write.kind === "insert") tasks.save(tasks.createInstance({ status: write.status, n: write.n }));
          else if (all.length && write.kind === "update") {
            const target = all[write.pick % all.length]!;
            target.status = write.status;
            target.n = write.n;
            tasks.save(target);
          } else if (all.length && write.kind === "remove") tasks.remove(all[write.pick % all.length]!);
          await tasks.persist();
          for (const [name, where] of FILTERS) {
            const served = (await query(where).list()).map((t) => `${t.uuid}:${t.status}:${t.n}`);
            const stored = (
              await backend.query({ model: "Task", where: where ? where.serialize() : { type: "all" }, order: [{ property: "n", descending: false }, { property: "uuid", descending: false }], paging: { start: 0 } }, ctx)
            ).map((row) => `${row.uuid}:${row.status}:${row.n}`);
            expect(served, name).toEqual(stored);
          }
        }
      }),
      { numRuns: 60 }
    );
  });
});
