/**
 * A patch the store can't compute itself is read, computed here and written back. Another writer may get in
 * between: the write is then a compare-and-set, tried again on the record as it stands, so every `inc`
 * counts and a filter that guards the write (`isNull("owner")`) lets one caller through.
 */
import { describe, expect, it, vi } from "vitest";
import { useEngines, onEveryEngine, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { inc, push, set } from "./patch.js";
import { array, bigint, decimal, embedded, integer, relationToOne, text } from "../properties/factories.js";
import { all, and, concat, eq, field, gte, includesText, isNull, lte, type Expression } from "../expressions/index.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("prc_");
withD1(engines);
withReplicaSet(engines);
/** It can't show a race: it runs transactions side by side, locks nothing for FOR UPDATE and keeps the rows after a ROLLBACK. */
const noRaces = { "Postgres (pg-mem)": "pg-mem neither locks rows nor rolls back" };

type Stats = { views?: number; likes?: number; tags?: string[]; more?: { n: number } };

function define(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const people = orm.define({ name: "prc_people", properties: { name: text() } });
  const jobs = orm.define({
    name: "prc_jobs",
    indexes: [{ name: "words", fields: ["title", "body"], text: true, portable: true }],
    properties: {
      title: text(),
      body: text(),
      hits: integer(),
      total: decimal({ scale: 2 }),
      big: bigint(),
      owner: text(),
      stats: embedded<Stats>(),
      person: relationToOne<{ uuid: string }>({ model: "prc_people" })
    }
  });
  return { orm, people, jobs };
}

/** `backend`, with `write` run once, just after the next read of a record or its uuid: the write that gets in between. */
function interrupted(backend: Backend, write: () => Promise<unknown>): Backend {
  let armed = true;
  return new Proxy(backend, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      if (key !== "query" && key !== "queryUuids") return value.bind(target);
      return async (...args: unknown[]) => {
        const rows = await value.apply(target, args);
        if (armed) {
          armed = false;
          await write();
        }
        return rows;
      };
    }
  });
}

/** `backend` through a layer written for 3.0.0-rc.9: it passes on patches and transactions, and knows of no `queueRewrite`. */
function older(backend: Backend): Backend {
  return new Proxy(backend, {
    get(target, key) {
      if (key === "queueRewrite" || key === "rewritesPerPersist" || key === "rewritesApart") return undefined;
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      if (key === "transaction") return (run: (tx: Backend) => Promise<unknown>, ...rest: unknown[]) => value.call(target, (tx: Backend) => run(older(tx)), ...rest);
      return value.bind(target);
    }
  });
}

type Jobs = ReturnType<typeof define>["jobs"];
const words = concat(field("title"), "!");

/** Each patch, the one that gets in between its read and its write, and what the record holds after both. */
const races: Record<string, { filter?: Expression; spec: object; other: object; want: object; refused?: true }> = {
  "a decimal inc": { spec: { total: inc("1.50" as never) }, other: { total: inc("2.25" as never) }, want: { total: "4.75" } },
  "a bigint inc beside a relation": { spec: { big: inc(1), person: "p" }, other: { big: inc(2) }, want: { big: "4", person: "p" } },
  "an inc beside a computed text": { spec: { hits: inc(1), title: set(words as never) }, other: { hits: inc(10), title: "new" }, want: { hits: 12, title: "new!" } },
  "an inc inside an embedded value": { spec: { "stats.views": inc(1) }, other: { "stats.views": inc(10) }, want: { stats: { views: 12, likes: 1, tags: ["x"], more: { n: 1 } } } },
  "another key of one embedded value": { spec: { "stats.views": inc(1) }, other: { "stats.likes": inc(10) }, want: { stats: { views: 2, likes: 11, tags: ["x"], more: { n: 1 } } } },
  "a new key of one embedded value": { spec: { "stats.more.a": inc(1) }, other: { "stats.more.b": inc(2) }, want: { stats: { views: 1, likes: 1, tags: ["x"], more: { n: 1, b: 2, a: 1 } } } },
  "a claim": { filter: isNull("owner"), spec: { owner: "me", "stats.more.n": inc(1) }, other: { owner: "them" }, want: { owner: "them", stats: { views: 1, likes: 1, tags: ["x"], more: { n: 1 } } }, refused: true },
  "a cap": { filter: lte("hits", 9), spec: { hits: inc(1), "stats.likes": 5 }, other: { hits: 10 }, want: { hits: 10 }, refused: true }
};

const stored = async (backend: Backend) => {
  const { jobs } = define(backend);
  return (await jobs.all().sort("uuid").list()).map((job) => ({ ...job, big: String(job.big), person: job.person?.uuid ?? null }));
};

async function seed(backend: Backend): Promise<Jobs> {
  const { people, jobs } = define(backend);
  await people.create({ uuid: "p", name: "Ann" });
  for (const uuid of ["a", "b"]) {
    await jobs.create({ uuid, title: "old", body: "kept", hits: 1, total: "1.00", big: 1n, stats: { views: 1, likes: 1, tags: ["x"], more: { n: 1 } } } as never);
  }
  return jobs;
}

describe("a write between a patch's read and its write", () => {
  for (const [name, { filter, spec, other, want, refused }] of Object.entries(races)) {
    onEveryEngine(engines, name, async (backend) => {
      const them = await seed(backend);
      const mine = define(interrupted(backend, () => them.patch("a", other as never))).jobs;
      const changed = await mine.patchWhere(filter ?? all(), spec as never);
      // One record alone is computed in the write itself: nothing comes between, only before.
      const alone = define(backend).jobs;
      await alone.get("b");
      await them.patch("b", other as never);
      const one = await alone.patch("b", spec as never, filter ? { where: filter } : undefined);
      const rows = await stored(backend);
      expect({ changed, one: one !== null }).toEqual({ changed: refused ? 1 : 2, one: !refused });
      expect(rows).toMatchObject([{ uuid: "a", ...want }, { uuid: "b" }]);
      expect(rows[0]!.stats).toEqual((want as { stats?: Stats }).stats ?? rows[0]!.stats);
      return { rows, found: (await them.all().search("new", { fields: ["title", "body"], index: "words" })).length > 0 };
    }, undefined, noRaces);
  }

  for (const [name, { filter, spec, other, want, refused }] of Object.entries(races)) {
    it(`${name}, patched by a client of a server`, async () => {
      const store = new InMemoryBackend();
      const them = await seed(store);
      const server = define(store);
      const remote = new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend: store, models: server.orm })), store.capabilities);
      const mine = define(interrupted(remote, () => them.patch("a", other as never)));
      await remote.handshake(mine.orm.fingerprint(), SYSTEM_CONTEXT);
      expect(await mine.jobs.patchWhere(filter ?? all(), spec as never)).toBe(refused ? 1 : 2);
      expect((await stored(store))[0]).toMatchObject(want);
    });
  }

  onEveryEngine(engines, "many at once: every inc counts, one claim wins", async (backend) => {
    await seed(backend);
    const callers = [0, 1, 2].map(() => define(backend).jobs);
    const runs = callers.flatMap((jobs, k) => [0, 1, 2].map((i) => jobs.patchWhere(all(), { total: inc("1.00" as never), [`stats.more.${"abc"[k]}`]: inc(1), hits: i } as never)));
    const claims = callers.map((jobs, k) => jobs.patchWhere(isNull("owner"), { owner: `me${k}`, "stats.likes": inc(1) } as never));
    await Promise.all(runs);
    const won = (await Promise.all(claims)).reduce((sum, n) => sum + n, 0);
    const rows = await stored(backend);
    return { won, rows: rows.map(({ total, stats }) => ({ total, likes: stats.likes, more: Object.entries(stats.more!).sort() })) };
  }, undefined, noRaces);

  onEveryEngine(engines, "many at once: every inc counts, through a layer from before 3.0.0 too", async (backend) => {
    await seed(backend);
    const callers = [0, 1, 2].map(() => define(older(backend)).jobs);
    await Promise.all(callers.flatMap((jobs) => [0, 1, 2].map(() => jobs.patch("a", { total: inc("1.00"), "stats.views": inc(1) } as never))));
    await Promise.all(callers.map((jobs) => jobs.patchWhere(all(), { total: inc("0.50") } as never)));
    return (await stored(backend)).map((row) => [row.total, row.stats.views]);
  }, undefined, noRaces);

  onEveryEngine(engines, "many at once: of one record, each told what its own write made of it", async (backend) => {
    const jobs = await seed(backend);
    const told = await Promise.all(Array.from({ length: 20 }, () => jobs.patch("a", { total: inc("0.50"), "stats.views": inc(1) } as never, { returning: true })));
    const views = told.map((row) => row!.after.stats!.views!).sort((a, b) => a - b);
    expect(views).toEqual(Array.from({ length: 20 }, (_, i) => i + 2));
    expect(told.every((row) => row!.after.stats!.views === row!.before.stats!.views! + 1)).toBe(true);
    const [row] = await stored(backend);
    return [row!.total, row!.stats.views];
  }, undefined, noRaces);

  onEveryEngine(engines, "many at once: a claim holds beside a condition the store can't compute", async (backend) => {
    await seed(backend);
    const free = and(isNull("owner"), includesText("title", "OLD", { fold: true }));
    const claims = [0, 1, 2, 3, 4].map((k) => define(backend).jobs.patchWhere(free, { owner: `me${k}` }));
    return (await Promise.all(claims)).reduce((sum, n) => sum + n, 0);
  }, undefined, noRaces);

  for (const name of ["Postgres", "MySQL"]) {
    it(`writes several records together, or none: a unique conflict among them [${name}]`, async (context) => {
      await engines.exclusive(name, async () => {
        const backend = await engines.list.find((engine) => engine.name === name)!.open();
        if (!backend) return context.skip();
        const codes = new RepositoryManager({ backend }).define({ name: "prc_codes", properties: { code: text({ unique: true }), total: decimal({ scale: 2 }) } });
        for (let i = 0; i < 450; i++) codes.save(codes.createInstance({ uuid: `c${i}`, code: `c${i}`, total: "1.00" }));
        await codes.persist();
        const flushed = vi.spyOn(backend, "persist");
        expect(await codes.patchWhere(all(), { total: inc("0.50") } as never)).toBe(450);
        expect(flushed).toHaveBeenCalledTimes(1); // (one transaction)
        await expect(codes.patchWhere(all(), { total: inc("1.00"), code: "same" } as never)).rejects.toBeInstanceOf(UniqueConstraintError);
        expect(new Set((await codes.all().list()).map((row) => row.total))).toEqual(new Set(["1.50"]));
      });
    });
  }

  onEveryEngine(engines, "it leaves what is queued to the persist() it is queued for", async (backend) => {
    const jobs = await seed(backend);
    jobs.save(jobs.createInstance({ uuid: "q", title: "queued" }));
    await jobs.patch("a", { total: inc("1.00") } as never);
    await jobs.patchWhere(all(), { "stats.views": inc(1) } as never);
    await jobs.patch("b", { big: inc(1) } as never, { returning: true });
    const before = (await stored(backend)).map((row) => row.uuid);
    await jobs.persist();
    const out = { before, after: (await stored(backend)).map((row) => [row.uuid, row.total, row.big, row.stats?.views ?? null]) };
    expect(out).toEqual({ before: ["a", "b"], after: [["a", "2.00", "1", 2], ["b", "1.00", "2", 2], ["q", undefined, "undefined", null]] });
    return out;
  });

  onEveryEngine(engines, "it says that it has written nothing, though the record is there by the time it is read back", async (backend) => {
    const jobs = await seed(backend);
    /** `backend`, with a record made right after a patch that has looked for it. */
    const late = new Proxy(backend, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== "function") return value;
        if (key !== "patch" && key !== "patchMany") return value.bind(target);
        return async (...args: unknown[]) => {
          const told = await (value as (...args: unknown[]) => unknown).apply(target, args);
          await jobs.create({ uuid: "late", title: "theirs", hits: 1 }, { onConflict: "ignore" });
          return told;
        };
      }
    });
    const { jobs: mine } = define(late);
    const out = [await mine.patch("late", { title: "mine" }), await mine.patch("gone", { title: "mine" }), (await jobs.get("late"))?.title];
    expect(out).toEqual([null, null, "theirs"]);
    expect((await mine.patch("late", { title: "mine" }))?.title).toBe("mine");
    return out;
  });

  onEveryEngine(engines, "and of one that somebody else has removed since the transaction began", async (backend) => {
    const jobs = await seed(backend);
    const { orm, jobs: mine } = define(backend);
    await orm.ready();
    const told: unknown[] = [];
    await orm.transaction(async (tx) => {
      const own = tx.repository<typeof mine>("prc_jobs");
      told.push((await own.patch("a", { hits: 5 }))?.hits);
      await jobs.removeWhere(eq("uuid", "b"));
      told.push(await own.patch("b", { hits: inc(1) }), await own.patch("b", { "stats.views": inc(1) } as never));
      // (On MySQL a transaction goes on being shown it.) So another of that uuid can be made.
      told.push((await own.create({ uuid: "b", title: "again" })).inserted);
    });
    told.push((await jobs.getMany(["a", "b"])).map(({ hits, title }) => [hits ?? null, title]));
    expect(told).toEqual([5, null, null, true, [[5, "old"], [null, "again"]]]);
    return told;
  }, undefined, noRaces);

  onEveryEngine(engines, "of more fields, and with a guard over more, than a statement takes values on D1", async (backend) => {
    const [counted, guarded] = [40, 45];
    const names = Array.from({ length: counted + guarded }, (_, i) => `f${i}`);
    const orm = new RepositoryManager({ backend });
    const properties = { ...Object.fromEntries(names.map((name) => [name, integer()])), tags: array<string>() };
    const wide = orm.define({ name: "prc_wide", properties });
    await wide.create({ uuid: "a", ...Object.fromEntries(names.map((name) => [name, 0])), tags: [] } as never);
    const spec = { ...Object.fromEntries(names.slice(0, counted).map((name) => [name, inc(1)])), tags: push("x") } as never;
    const where = and(...names.slice(counted).map((name) => gte(name, 0)));
    const patches = () => Array.from({ length: 5 }, () => wide.patch("a", spec, { where }));
    const last = `f${counted + guarded - 1}`;
    const count = (told: unknown[]) => told.filter((one) => one !== null).length;
    const all5 = count(await Promise.all(patches()));
    // Again, and somebody who ends it: what is counted is what each has been told.
    const more = count((await Promise.all([...patches(), wide.patch("a", { [last]: -1 } as never)])).slice(0, 5));
    const row = (await wide.get("a")) as unknown as Record<string, unknown>;
    expect([all5, row.f0, row[`f${counted - 1}`], (row.tags as string[]).length, row[last]]).toEqual([5, 5 + more, 5 + more, 5 + more, -1]);
    expect(await wide.patch("a", spec, { where })).toBe(null);
    return true;
  }, undefined, noRaces);

  it("writes nothing when one of the records would hold a value its field refuses", async () => {
    const backend = new InMemoryBackend();
    const jobs = await seed(backend);
    await jobs.patch("b", { hits: Number.MAX_SAFE_INTEGER });
    await expect(jobs.patchWhere(all(), { hits: inc(1), "stats.views": inc(1) } as never)).rejects.toThrow();
    expect((await stored(backend)).map((row) => row.stats.views)).toEqual([1, 1]);
  });
});
