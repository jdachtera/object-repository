/**
 * A connection that dies without saying so: a request that is never answered, or long after, holds up no later
 * reconcile and changes nothing any more. And calls that pile up behind one come down to one.
 */
import { describe, expect, it } from "vitest";
import type { SyncPullOptions, SyncPullResult, SyncPushResult, SyncTarget } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import type { SyncMerge } from "./BackendSyncTarget.js";
import { MODES, open, serve, settle, type Mode, type Replica } from "./replicas.testutil.js";

const LIMIT = 40;
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const titles = async (replica: Replica) => (await replica.rows()).map((row) => row.title);

/** A remote whose next `hang`ing request gets no answer. What is asked goes to the server at once (`answer` lost), or when it is let go. */
function dying(remote: SyncTarget) {
  const how = { hang: null as "handshake" | "pull" | "push" | null, arrives: "at once" as "at once" | "late", letGo: async (): Promise<void> => undefined, asked: [] as string[] };
  const through = async <T>(kind: "handshake" | "pull" | "push", request: () => Promise<T>): Promise<T> => {
    how.asked.push(kind);
    if (how.hang !== kind) return request();
    how.hang = null;
    const early = how.arrives === "at once" ? await request() : undefined;
    return new Promise<T>((resolve) => {
      how.letGo = async () => {
        resolve(early ?? (await request()));
        await later(5);
      };
    });
  };
  const target: SyncTarget = {
    handshake: (client, c) => through("handshake", () => remote.handshake!(client, c)),
    pull: (cursor, c, options) => through("pull", () => remote.pull(cursor, c, options)),
    push: (changes, c, options) => through("push", () => remote.push(changes, c, options))
  };
  return { how, target };
}

/** By field, the pushed change's where both changed one. */
const merge: SyncMerge = ({ uuid, base, ours, theirs }) => {
  const out: JsonObject = { uuid };
  for (const field of ["title", "body", "tag"]) {
    const value = ours.record?.[field] === base?.[field] ? theirs.record?.[field] : ours.record?.[field];
    if (value != null) out[field] = value;
  }
  return out;
};
const serving = (mode: Mode) => serve(mode, mode === "based" ? { target: { merge } } : {});

describe.each(MODES)("a request that gets no answer [%s]", (mode) => {
  for (const kind of ["handshake", "pull", "push"] as const) {
    it(`fails its reconcile in time, and the next one syncs: ${kind}`, async () => {
      const { remote } = serving(mode);
      const { how, target } = dying(remote);
      const a = open(target, "A", mode, { sync: { requestTimeoutMs: LIMIT } });
      const b = open(remote, "B", mode);
      await a.notes.create({ uuid: "n1", title: "offline" });
      how.hang = kind;
      const [first, second] = await Promise.allSettled([a.sync(), later(5).then(() => a.sync())]);
      expect(first).toMatchObject({ status: "rejected", reason: { code: "TIMEOUT", message: expect.stringContaining(kind) } });
      expect(second.status).toBe("fulfilled");
      await b.sync();
      expect(await titles(b)).toEqual(["offline"]);
      expect(await a.outbox()).toEqual([]);
      // The answer comes after all.
      await a.edit("n1", { title: "since" });
      await how.letGo();
      expect(await titles(a)).toEqual(["since"]);
      await settle([a, b]);
      expect([await titles(a), await titles(b)]).toEqual([["since"], ["since"]]);
      expect(a.heard).toEqual([]);
    });
  }

  it("a pull that is answered late doesn't take a replica back", async () => {
    const { remote } = serving(mode);
    const { how, target } = dying(remote);
    const a = open(target, "A", mode, { sync: { requestTimeoutMs: LIMIT } });
    const b = open(remote, "B", mode);
    await b.notes.create({ uuid: "n1", title: "1" });
    await b.sync();
    how.hang = "pull";
    await expect(a.sync()).rejects.toMatchObject({ code: "TIMEOUT" });
    await b.remove("n1");
    await b.notes.create({ uuid: "n2", title: "2" });
    await b.sync();
    await a.sync();
    await how.letGo();
    expect(await titles(a)).toEqual(["2"]);
    await b.edit("n2", { title: "3" });
    await settle([b, a], 1);
    expect(await titles(a)).toEqual(["3"]);
  });

  it("a push that arrives after a later one of its device undoes nothing of that", async () => {
    for (const made of [true, false]) for (const other of [false, true]) {
      const { remote } = serving(mode);
      const { how, target } = dying(remote);
      const a = open(target, "A", mode, { sync: { requestTimeoutMs: LIMIT } });
      const b = open(remote, "B", mode);
      if (!made) {
        await a.notes.create({ uuid: "n1", title: "0", body: "0" });
        await settle([a, b], 1);
        await a.edit("n1", { title: "1" });
      } else await a.notes.create({ uuid: "n1", title: "1", body: "0" });
      Object.assign(how, { hang: "push", arrives: "late" });
      await expect(a.sync()).rejects.toMatchObject({ code: "TIMEOUT" });
      await a.edit("n1", { title: "2" });
      await a.sync();
      if (other) {
        await b.sync();
        await b.edit("n1", { body: "B's" });
        await b.sync();
      }
      await how.letGo(); // the first push reaches the server now
      await settle([a, b]);
      const now = [{ uuid: "n1", title: "2", body: other ? "B's" : "0" }];
      expect([made, other, await a.rows(), await b.rows()]).toEqual([made, other, now, now]);
      expect([...a.heard, ...b.heard]).toEqual([]);
    }
  });

  it("nor does it stand in the way of a later one where it arrives just before that", async () => {
    for (const other of [false, true]) {
      const { remote } = serving(mode);
      const { how, target } = dying(remote);
      /** The push that got no answer reaches the server between the next reconcile's pull and its push. */
      const slow: SyncTarget = {
        ...target,
        push: async (changes, c, options) => {
          if (how.hang === null) await how.letGo();
          return target.push(changes, c, options);
        }
      };
      const a = open(slow, "A", mode, { sync: { requestTimeoutMs: LIMIT } });
      const b = open(remote, "B", mode);
      await a.notes.create({ uuid: "n1", title: "0", body: "0" });
      await settle([a, b], 1);
      await a.edit("n1", { title: "1" });
      if (other) {
        await later(2); // the later edit, by the clock too
        await b.edit("n1", { body: "B's" });
        await b.sync();
      }
      Object.assign(how, { hang: "push", arrives: "late" });
      await expect(a.sync()).rejects.toMatchObject({ code: "TIMEOUT" });
      await a.edit("n1", { title: "0", tag: "taken back" }); // as it was before
      await settle([a, b]);
      const now = [{ uuid: "n1", title: "0", body: other ? "B's" : "0", tag: "taken back" }];
      expect([other, await a.rows(), await b.rows()]).toEqual([other, now, now]);
      expect([...a.heard, ...b.heard]).toEqual([]);
    }
  });

  it("asks for less, and waits longer, where a pull takes too long", async () => {
    const { remote } = serving(mode);
    const b = open(remote, "B", mode);
    for (let i = 0; i < 150; i++) b.notes.save(b.notes.createInstance({ uuid: `n${String(i).padStart(3, "0")}`, title: "t" }));
    await b.notes.persist();
    await b.sync();
    const asked: Array<number | undefined> = [];
    const slow: SyncTarget = {
      push: (changes, c) => remote.push(changes, c),
      // More than 50 changes don't come through.
      pull: async (cursor, c, options?: SyncPullOptions): Promise<SyncPullResult> => {
        asked.push(options?.limit);
        const answer = await remote.pull(cursor, c, options);
        return answer.changes.length > 50 ? new Promise(() => undefined) : answer;
      }
    };
    const a = open(slow, "A", mode, { sync: { requestTimeoutMs: 5 } });
    let failed = 0;
    while (!(await a.sync().then(() => true, () => false))) if (++failed > 6) break;
    expect((await a.rows()).length).toBe(150);
    expect(asked.slice(0, 5)).toEqual([undefined, 100, 10, 20, 40]);
  });

  it("gives a large push the time it takes", async () => {
    const { remote } = serving(mode);
    const slow: SyncTarget = {
      pull: (cursor, c, options) => remote.pull(cursor, c, options),
      push: async (changes, c): Promise<SyncPushResult> => {
        await later(LIMIT * 3);
        return remote.push(changes, c);
      }
    };
    const a = open(slow, "A", mode, { sync: { requestTimeoutMs: LIMIT } });
    await a.notes.create({ uuid: "n1", title: "small" });
    await expect(a.sync()).rejects.toMatchObject({ code: "TIMEOUT" });
    const other = open(slow, "B", mode, { sync: { requestTimeoutMs: LIMIT } });
    await other.notes.create({ uuid: "n2", body: "x".repeat(80_000) });
    await other.sync();
    expect(await other.outbox()).toEqual([]);
  });
});

describe("reconciles called while others wait", () => {
  it("come down to one that has all that was saved before them, for each context", async () => {
    const { remote } = serve("plain");
    const { how, target } = dying(remote);
    const a = open(target, "A", "plain", { sync: { requestTimeoutMs: 200 } });
    await a.sync();
    how.asked.length = 0;
    how.hang = "pull";
    const calls = [a.sync()];
    await later(5);
    for (let i = 0; i < 5; i++) {
      a.notes.save(a.notes.createInstance({ uuid: `n${i}`, title: `t${i}` }));
      calls.push(a.sync());
    }
    calls.push(a.backend.reconcile({ identity: { id: "someone else" } }));
    await how.letGo();
    await Promise.all(calls);
    // The one under way, which pushes what was saved by then, the one the five come down to, and the other context's.
    expect(how.asked).toEqual(["pull", "push", "pull", "pull"]);
    expect(await a.outbox()).toEqual([]);
  });

  it("a save that is refused fails the call it was saved before, and no other", async () => {
    const { remote } = serve("plain");
    const a = open(remote, "A", "plain");
    await a.notes.create({ uuid: "n1", title: "t0" });
    const running = a.sync();
    a.backend.save("Note", { uuid: "n1", title: "again" }, ctx, undefined, "fail");
    const refused = a.sync();
    a.notes.save(a.notes.createInstance({ uuid: "n2", title: "fine" }));
    const fine = a.sync();
    await expect(refused).rejects.toMatchObject({ name: "UniqueConstraintError" });
    await Promise.all([running, fine]);
    expect(await a.outbox()).toEqual([]);
  });
});
