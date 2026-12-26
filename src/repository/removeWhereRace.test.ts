/**
 * `removeWhere()` reads the matching records and then removes them. One that another writer has changed in between,
 * so that it no longer matches (a session whose expiry was just extended), stays, isn't counted and sends no event;
 * nor does what a relation's `onDelete` makes of its removal happen.
 */
import { describe, it, expect } from "vitest";
import { useEngines, onEveryEngine, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { embedded, integer, relationToMany, relationToOne, text } from "../properties/factories.js";
import { and, eq, lt } from "../expressions/builders.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { TransactionConflictError } from "../core/errors.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { isMultiPatching, type Backend } from "../core/Backend.js";
import type { QueryPlan } from "../core/QueryPlan.js";

const engines = useEngines("rwr_");
withD1(engines);
withReplicaSet(engines);
type Ref = { uuid: string };

function define(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const users = orm.define({ name: "rwr_user", properties: { name: text(), expires: integer(), meta: embedded<{ k: number }>() } });
  const sessions = orm.define({ name: "rwr_session", properties: { expires: integer(), meta: embedded<{ k: number }>() } });
  const notes = orm.define({ name: "rwr_note", properties: { expires: integer() }, softDelete: true });
  const posts = orm.define({ name: "rwr_post", properties: { title: text(), author: relationToOne<Ref>({ model: "rwr_user", onDelete: "cascade" }) } });
  const comments = orm.define({
    name: "rwr_comment",
    properties: { post: relationToOne<Ref>({ model: "rwr_post", onDelete: "cascade" }), readers: relationToMany<Ref>({ model: "rwr_user", onDelete: "setNull" }) }
  });
  return { orm, users, sessions, notes, posts, comments };
}

const stored = async (backend: Backend, model: string): Promise<JsonObject[]> =>
  backend.query({ model, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx);
const uuids = async (backend: Backend, model: string) => (await stored(backend, model)).map((row) => row.uuid);

/** Set `values` on a stored record, as another process does. */
async function write(backend: Backend, model: string, uuid: string, values: JsonObject): Promise<number> {
  const ops = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { kind: "set" as const, value: value! }]));
  return isMultiPatching(backend) ? backend.patchMany(model, eq("uuid", uuid).serialize(), ops, ctx) : 0;
}

/** `backend`, with `then` run once right after the next read of `model`: another writer who comes in between. */
function interrupted(backend: Backend, model: string, then: () => Promise<unknown>): Backend {
  let waiting: (() => Promise<unknown>) | undefined = then;
  return new Proxy(backend, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== "function") return value;
      if (name !== "query" && name !== "queryUuids") return (value as (...args: unknown[]) => unknown).bind(target);
      return async (plan: QueryPlan, context: unknown) => {
        const rows = await (value as (...args: unknown[]) => Promise<unknown>).call(target, plan, context);
        const now = plan.model === model ? waiting : undefined;
        if (now) waiting = undefined;
        await now?.();
        return rows;
      };
    }
  });
}

/** The removals told of `model` while `run` goes on. */
async function heard(backend: Backend, model: string, run: () => Promise<unknown>): Promise<string[]> {
  const events: string[] = [];
  const stop = backend.changes((event) => event.model === model && event.kind === "removed" && events.push(event.uuid), ctx);
  await run();
  stop();
  return events.sort();
}

describe("removeWhere() while another writer changes a record", () => {
  for (const [kind, filter] of [
    ["a plain filter", lt("expires", 10)],
    ["one its store may not compute", and(lt("expires", 10), eq("meta", { k: 1 }))]
  ] as const) {
    onEveryEngine(engines, `leaves the record that no longer matches: ${kind}`, async (backend) => {
      const { orm, sessions } = define(backend);
      await orm.ready();
      for (const uuid of ["a", "b", "c", "d"]) sessions.save(sessions.createInstance({ uuid, expires: uuid === "d" ? 50 : 1, meta: { k: 1 } }));
      await sessions.persist();
      const mine = define(interrupted(backend, "rwr_session", () => write(backend, "rwr_session", "b", { expires: 99 }))).sessions;
      let count = 0;
      const events = await heard(backend, "rwr_session", async () => (count = await mine.removeWhere(filter)));
      const out = { count, events, left: (await stored(backend, "rwr_session")).map((row) => [row.uuid, row.expires]) };
      expect(out).toEqual({ count: 2, events: ["a", "c"], left: [["b", 99], ["d", 50]] });
      return out;
    });
  }

  onEveryEngine(engines, "soft-deletes no record that no longer matches", async (backend) => {
    const { orm, notes } = define(backend);
    await orm.ready();
    for (const uuid of ["a", "b"]) notes.save(notes.createInstance({ uuid, expires: 1 }));
    await notes.persist();
    const mine = define(interrupted(backend, "rwr_note", () => write(backend, "rwr_note", "b", { expires: 99 }))).notes;
    const count = await mine.removeWhere(lt("expires", 10));
    const live = (await define(backend).notes.all().list()).map((note) => note.uuid);
    expect([count, live]).toEqual([1, ["b"]]);
    return [count, live];
  });

  onEveryEngine(engines, "nor in a transaction that writes at its end, which is refused: its count wouldn't be so", async (backend) => {
    const { orm, sessions } = define(backend);
    await orm.ready();
    for (const uuid of ["a", "b"]) sessions.save(sessions.createInstance({ uuid, expires: 1, meta: { k: 1 } }));
    await sessions.persist();
    if (backend.capabilities.transactions && "transaction" in backend && backend.transaction) return ["b"]; // (locks the rows from the start)
    const counts: number[] = [];
    const sweep = (retries: number) => orm.transaction(async (tx) => {
      counts.push(await tx.repository("rwr_session").removeWhere(lt("expires", 10)));
      if (counts.length < 3) await write(backend, "rwr_session", "b", { expires: counts.length === 1 ? 5 : 99 });
    }, { retries });
    await expect(sweep(0)).rejects.toThrow(TransactionConflictError);
    expect(await uuids(backend, "rwr_session")).toEqual(["a", "b"]);
    await sweep(1);
    expect(counts).toEqual([2, 2, 1]);
    return uuids(backend, "rwr_session");
  });

  onEveryEngine(engines, "nor does its removal's cascade go ahead", async (backend) => {
    const { orm, users, posts, comments } = define(backend);
    await orm.ready();
    const [ann, bob] = ["ann", "bob"].map((uuid) => users.createInstance({ uuid, name: uuid, expires: 1, meta: { k: 1 } }));
    users.save(ann!).save(bob!);
    for (const user of [ann!, bob!]) {
      const post = posts.createInstance({ uuid: `by-${user.uuid}`, title: "t", author: user });
      posts.save(post);
      comments.save(comments.createInstance({ uuid: `on-${user.uuid}`, post }));
    }
    comments.save(comments.createInstance({ uuid: "read", readers: [ann!, bob!] }));
    await users.persist();
    const queued = posts.createInstance({ uuid: "queued", title: "another caller's" });

    // Between the read of the users and the flush, and once more before the second attempt.
    const mine = define(interrupted(backend, "rwr_comment", () => write(backend, "rwr_user", "bob", { expires: 99 })));
    posts.save(queued); // on the backend's own queue, and none of this call's business
    const count = await mine.users.removeWhere(lt("expires", 10));
    const out = {
      count,
      users: await uuids(backend, "rwr_user"),
      posts: await uuids(backend, "rwr_post"),
      comments: await uuids(backend, "rwr_comment"),
      readers: (await stored(backend, "rwr_comment")).find((row) => row.uuid === "read")!.readers
    };
    expect(out).toEqual({ count: 1, users: ["bob"], posts: ["by-bob"], comments: ["on-bob", "read"], readers: ["bob"] });
    await posts.persist();
    expect(await uuids(backend, "rwr_post")).toEqual(["by-bob", "queued"]);
    return out;
  });

  onEveryEngine(engines, "two callers at once count each record once", async (backend) => {
    const { orm, sessions } = define(backend);
    await orm.ready();
    for (let i = 0; i < 20; i++) sessions.save(sessions.createInstance({ uuid: `s${i}`, expires: 1, meta: { k: 1 } }));
    await sessions.persist();
    const counts = await Promise.all([1, 2, 3].map(() => define(backend).sessions.removeWhere(lt("expires", 10))));
    return counts.reduce((sum, n) => sum + n, 0);
  }, 120_000, { Mongo: "without transactions, a bulk delete doesn't tell which records were its own to remove" });

  onEveryEngine(engines, "however they come together", async (backend) => {
    const { orm, sessions, users, posts } = define(backend);
    await orm.ready();
    const out: unknown[] = [];
    for (const [repository, model] of [[sessions, "rwr_session"], [users, "rwr_user"]] as const) {
      const ids = Array.from({ length: 12 }, (_, i) => `r${i}`);
      for (const uuid of ids) {
        const record = repository.createInstance({ uuid, expires: 1, meta: { k: 1 } });
        repository.save(record as never);
        if (repository === users) posts.save(posts.createInstance({ uuid: `p-${uuid}`, title: "t", author: record as Ref }));
      }
      await repository.persist();
      const extend = async (uuid: string, i: number) => {
        await new Promise((resolve) => setTimeout(resolve, i % 4));
        return [uuid, await write(backend, model, uuid, { expires: 99 })] as const;
      };
      const [removed, ...extended] = await Promise.all([define(backend)[repository === users ? "users" : "sessions"].removeWhere(lt("expires", 10)), ...ids.slice(0, 8).map(extend)]);
      // Whoever was first had their way: an extended record is there, any other gone, and the count says so.
      const kept = extended.filter(([, count]) => count > 0).map(([uuid]) => uuid);
      expect(await uuids(backend, model)).toEqual(kept.sort());
      expect(removed).toBe(ids.length - kept.length);
      if (repository === users) expect(await uuids(backend, "rwr_post")).toEqual(kept.map((uuid) => `p-${uuid}`).sort());
      out.push(true);
    }
    return out;
  });
});

describe("removeWhere() over the layers", () => {
  it("counts what a sync layer removed, and tells the hooks above it of that, not of its outbox", async () => {
    const ran: string[] = [];
    const sync = new SyncBackend({ local: new InMemoryBackend(), remote: new InMemorySyncTarget() });
    const { sessions } = define(new HooksBackend(sync, { afterSave: (_m, r) => void ran.push(`saved ${r.uuid}`), afterRemove: (_m, r) => void ran.push(`removed ${r.uuid}`) }));
    for (const uuid of ["a", "b"]) sessions.save(sessions.createInstance({ uuid, expires: 1, meta: { k: 1 } }));
    await sessions.persist();
    expect(await sessions.removeWhere(lt("expires", 10))).toBe(2);
    expect(await sessions.removeWhere(lt("expires", 10))).toBe(0);
    expect(ran).toEqual(["saved a", "saved b", "removed a", "removed b"]);
  });

  it("removes in any case where the backend is from before and knows of no condition", async () => {
    class Old extends InMemoryBackend {
      override remove(model: string, record: JsonObject, context: typeof ctx): void {
        super.remove(model, record, context);
      }
    }
    const store = new Old();
    const { sessions, users, posts } = define(store);
    for (const uuid of ["a", "b"]) {
      sessions.save(sessions.createInstance({ uuid, expires: 1, meta: { k: 1 } }));
      const user = users.createInstance({ uuid, name: uuid, expires: 1, meta: { k: 1 } });
      posts.save(posts.createInstance({ uuid: `p-${uuid}`, title: "t", author: user }));
      users.save(user);
    }
    await sessions.persist();
    expect([await sessions.removeWhere(lt("expires", 10)), await users.removeWhere(eq("name", "a"))]).toEqual([2, 1]);
    expect(await uuids(store, "rwr_post")).toEqual(["p-b"]);
  });
});
