/**
 * A record saved more than once before the store has said what it holds: in one persist, or in several of one transaction.
 * It ends as last saved, a field that went back to its first value included: that one is no longer different from the
 * record as it was read, and yet has to be written, over the save in between.
 */
import { describe, expect } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("svt_");
withD1(engines);
withReplicaSet(engines);

const define = (backend: Backend, timestamps: boolean) => {
  const orm = new RepositoryManager({ backend });
  return { orm, jobs: orm.define({ name: "svt_job", timestamps: timestamps as false, properties: { status: text(), n: integer() } }) };
};
type Jobs = ReturnType<typeof define>["jobs"];
type Job = Awaited<ReturnType<Jobs["create"]>>["instance"];

const run = (jobs: Jobs, job: Job) => void jobs.save(Object.assign(job, { status: "running" }));
const reopen = (jobs: Jobs, job: Job) => void jobs.save(Object.assign(job, { status: "open", n: 2 }));

const ways: Record<string, (orm: RepositoryManager, jobs: Jobs, job: Job) => Promise<unknown>> = {
  "two saves, one persist": async (_orm, jobs, job) => {
    run(jobs, job);
    reopen(jobs, job);
    await jobs.persist();
  },
  "two persists": async (_orm, jobs, job) => {
    run(jobs, job);
    await jobs.persist();
    reopen(jobs, job);
    await jobs.persist();
  },
  "two persists, the first not waited for": async (_orm, jobs, job) => {
    run(jobs, job);
    const first = jobs.persist();
    reopen(jobs, job);
    await Promise.all([first, jobs.persist()]);
  },
  "two persists in a transaction, through the outer repository": (orm, jobs, { uuid }) =>
    orm.transaction(async () => {
      const job = (await jobs.get(uuid))!;
      run(jobs, job);
      await jobs.persist();
      reopen(jobs, job);
      await jobs.persist();
    }),
  "a persist in a transaction, and a save left to its end": (orm, jobs, job) =>
    orm.transaction(async () => {
      run(jobs, job);
      await jobs.persist();
      reopen(jobs, job);
    }),
  "two persists in a transaction, through its own repository": (orm, _jobs, { uuid }) =>
    orm.transaction(async (tx) => {
      const mine = tx.repository<Jobs>("svt_job");
      const job = (await mine.get(uuid))!;
      run(mine, job);
      await mine.persist();
      reopen(mine, job);
      await mine.persist();
    }),
  "the same, read again in between": (orm, _jobs, { uuid }) =>
    orm.transaction(async (tx) => {
      const mine = tx.repository<Jobs>("svt_job");
      run(mine, (await mine.get(uuid))!);
      await mine.persist();
      reopen(mine, (await mine.get(uuid))!);
      await mine.persist();
    }),
  "a save, a transaction with another, and one after it": async (orm, jobs, job) => {
    run(jobs, job);
    await orm.transaction(async () => void jobs.save(Object.assign(job, { status: "paused" })));
    reopen(jobs, job);
    await jobs.persist();
  }
};

describe("a record saved twice before the store has told what it holds", () => {
  for (const timestamps of [false, true]) {
    onEveryEngine(engines, `ends as last saved${timestamps ? ", with timestamps" : ""}`, async (backend) => {
      const { orm, jobs } = define(backend, timestamps);
      await orm.ready();
      const out: Record<string, unknown> = {};
      for (const [title, way] of Object.entries(ways)) {
        const { instance } = await jobs.create({ status: "open", n: 1 });
        await way(orm, jobs, instance);
        const [row] = await backend.query({ model: "svt_job", where: { type: "compare", property: "uuid", comparator: "=", value: instance.uuid }, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
        out[title] = [row!.status, row!.n, instance.status, instance.n];
      }
      expect(out).toEqual(Object.fromEntries(Object.keys(ways).map((title) => [title, ["open", 2, "open", 2]])));
      return out;
    });
  }
});
