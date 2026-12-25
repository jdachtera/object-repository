/**
 * Clients of a server whose pushes are all or nothing (`BackendSyncTargetOptions.atomic`): whatever is refused of
 * what a client has queued, and however much that is, the server stores all of it or none.
 */
import { describe, expect, it } from "vitest";
import type { SyncTarget } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import { MODES, interrupted, open, serve, settle, withClock, type Mode, type Replica } from "./replicas.testutil.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 3));
/** Save these titles in one persist. */
async function put(replica: Replica, titles: Record<string, string>, body?: string): Promise<void> {
  for (const [uuid, title] of Object.entries(titles)) {
    const note = (await replica.notes.get(uuid)) ?? replica.notes.createInstance({ uuid });
    Object.assign(note, { title, ...(body === undefined ? {} : { body }) });
    replica.notes.save(note);
  }
  await replica.notes.persist();
}
const titles = async (replica: Replica) => Object.fromEntries((await replica.rows()).map((row) => [row.uuid, row.title]));
/** What a device that starts now gets from the server. */
async function stored(mode: Mode, remote: SyncTarget) {
  const fresh = open(remote, "fresh", mode);
  await fresh.sync();
  return titles(fresh);
}

describe.each(MODES)("a server that takes a push as a whole or not at all [%s]", (mode) => {
  const atomic = { target: { atomic: () => true } };

  it("stores nothing from inside a refused transaction", async () => {
    const { remote } = serve(mode, atomic);
    const [a, b] = [open(remote, "A", mode), open(remote, "B", mode)];
    await put(a, { from: "100", to: "0" });
    await settle([a, b], 1);
    await put(a, { from: "90", to: "10" });
    await put(a, { from: "80", to: "20" });
    await tick();
    await put(b, { from: "0" });
    await settle([b, a, b]);
    // Merged field by field, both devices' edits of one field count by themselves: nothing is refused.
    const merged = mode === "field" ? { from: "0", to: "20" } : { from: "0", to: "0" };
    expect(await stored(mode, remote)).toEqual(merged);
    expect(await titles(b)).toEqual(merged);
  });

  it("nor where its policy refuses one of the changes", async () => {
    const { remote } = serve(mode, { ...atomic, adapter: { policy: { write: (_model, record) => record.title !== "bad" } } });
    const [a, b] = [open(remote, "A", mode), open(remote, "B", mode)];
    await put(a, { n1: "0", n2: "0", n3: "0" });
    await settle([a, b], 1);
    await put(a, { n1: "1", n3: "1" });
    await put(a, { n1: "bad", n2: "2" });
    await settle([a, b]);
    const before = { n1: "0", n2: "0", n3: "0" };
    expect(await stored(mode, remote)).toEqual(before);
    for (const replica of [a, b]) expect(await titles(replica)).toEqual(before);
    expect(a.heard.sort()).toEqual(["rejected FORBIDDEN n1", "rejected NOT_APPLIED n2", "rejected NOT_APPLIED n3"]);
    expect(await a.outbox()).toEqual([]);
  });

  it("nor the edits of a record before the refused one, which its device undoes with that", async () => {
    for (const isInProcess of [false, true]) for (const made of [false, true]) {
      const { remote } = serve(mode, { ...atomic, adapter: { policy: { write: (_model, record) => record.tag !== "bad" } } });
      const target: SyncTarget = isInProcess ? { pull: (...args) => remote.pull(...args), push: (...args) => remote.push(...args), atomic: () => true } : remote;
      const [a, b] = [open(target, "A", mode), open(remote, "B", mode)];
      await put(made ? a : b, { n1: "0" });
      await settle(made ? [b] : [b, a], 1);
      await a.edit("n1", { title: "1" });
      await a.edit("n1", { tag: "bad" });
      await settle([a, b]);
      const before = made ? [] : [{ uuid: "n1", title: "0" }];
      for (const replica of [a, b]) expect([isInProcess, made, await replica.rows()]).toEqual([isInProcess, made, before]);
      expect([await a.outbox(), a.heard]).toEqual([[], ["rejected FORBIDDEN n1"]]);
      // An edit made since is one of its own.
      if (!made) {
        await a.edit("n1", { title: "2" });
        await settle([a, b]);
        for (const replica of [a, b]) expect(await replica.rows()).toEqual([{ uuid: "n1", title: "2" }]);
      }
    }
  });

  it("nor where they are edited on while the push is under way: that goes with what it was made from", async () => {
    if (mode === "based") return; // one change per record
    const { remote } = serve(mode, { ...atomic, adapter: { policy: { write: (_model, record) => record.tag !== "bad" } } });
    const { meanwhile, target } = interrupted(remote);
    const [a, b] = [open(target, "A", mode), open(remote, "B", mode)];
    await put(b, { n1: "0" });
    await settle([b, a], 1);
    await a.edit("n1", { title: "1" });
    await a.edit("n1", { tag: "bad" });
    meanwhile.push = () => a.edit("n1", { tag: "good" });
    await settle([a, b]);
    for (const replica of [a, b]) expect(await replica.rows()).toEqual([{ uuid: "n1", title: "1", tag: "good" }]);
  });

  it("takes edits with one stamped ahead of its clock together, once that has another stamp", async () => {
    for (const refused of [false, true]) {
      const { remote } = serve(mode, { ...atomic, adapter: { policy: { write: (_model, record) => record.title !== "bad" } } });
      const a = open(remote, "A", mode);
      await put(a, { n1: "0", n2: "0", n3: "0" });
      await a.sync();
      await withClock(3_600_000, () => put(a, { n1: "1" }));
      await put(open(remote, "A", mode, { local: a.local }), { n2: "1", n3: refused ? "bad" : "1" });
      const again = open(remote, "A", mode, { local: a.local });
      await settle([again]);
      expect(await stored(mode, remote)).toEqual(refused ? { n1: "0", n2: "0", n3: "0" } : { n1: "1", n2: "1", n3: "1" });
      expect(await titles(again)).toEqual(await stored(mode, remote));
      expect(await again.outbox()).toEqual([]);
    }
  });

  it("takes a large push as a whole, or refuses it as a whole", async () => {
    for (const beaten of [false, true]) {
      const { remote } = serve(mode, { ...atomic, adapter: { policy: { write: (_model, record) => !(beaten && record.title === "A" && record.uuid === "r3") } } });
      const a = open(remote, "A", mode);
      const body = "x".repeat(200_000);
      await put(a, { r1: "0", r2: "0", r3: "0" }, body);
      await a.sync();
      await put(a, { r1: "A", r2: "A", r3: "A" });
      await a.sync();
      expect(await stored(mode, remote)).toEqual(beaten ? { r1: "0", r2: "0", r3: "0" } : { r1: "A", r2: "A", r3: "A" });
    }
  });

  it("keeps what is too much for one push on its device, and says so", async () => {
    const { remote, target } = serve(mode, { ...atomic, adapter: { maxPush: 2 } });
    const a = open(remote, "A", mode);
    await put(a, { n1: "1", n2: "1" });
    await a.sync();
    await put(a, { n1: "2", n2: "2", n3: "2" });
    for (let i = 0; i < 2; i++) await expect(a.sync()).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE", message: expect.stringMatching(/as a whole.*3 changes/) });
    expect((await target.pull(null, ctx)).changes.every((change) => change.record?.title === "1")).toBe(true);
    expect(await titles(a)).toEqual({ n1: "2", n2: "2", n3: "2" });
    expect(await a.outbox()).toHaveLength(3);
  });

  it("is told of a client's parts by the target itself where there is no wire in between", async () => {
    const { target } = serve(mode, atomic);
    const pushes: number[] = [];
    target.subscribe((changes) => void pushes.push(changes.length), ctx);
    const a = open(target, "A", mode);
    await put(a, { r1: "A", r2: "A", r3: "A" }, "x".repeat(200_000));
    await a.sync();
    expect(pushes).toEqual([3]);
  });

  it("goes on after a push that was stored and not answered", async () => {
    const { remote } = serve(mode, atomic);
    let lost = false;
    const lossy: SyncTarget = {
      pull: (cursor, c, options) => remote.pull(cursor, c, options),
      push: async (changes, c, options) => {
        const answer = await remote.push(changes, c, options);
        if (!lost) throw ((lost = true), new Error("answer lost"));
        return answer;
      }
    };
    const a = open(lossy, "A", mode);
    await put(a, { n1: "1" });
    await expect(a.sync()).rejects.toThrow("answer lost");
    await put(a, { n2: "2" }); // goes with the one the server has
    await settle([a]);
    expect([await titles(a), a.heard, await a.outbox()]).toEqual([{ n1: "1", n2: "2" }, [], []]);
    expect(await stored(mode, remote)).toEqual({ n1: "1", n2: "2" });
  });

  it("takes others' pushes in parts, by the context they come in", async () => {
    const { remote } = serve(mode, { target: { atomic: (c) => c.identity?.id === "server" }, adapter: { maxPush: 2 } });
    const a = open(remote, "A", mode);
    await put(a, { n1: "1", n2: "1", n3: "1" });
    await a.sync();
    expect(await stored(mode, remote)).toEqual({ n1: "1", n2: "1", n3: "1" });
  });
});

describe("an all-or-nothing push of changes some of which were stored before", () => {
  it("answers those as stored", async () => {
    const { target } = serve("based", { target: { atomic: () => true } });
    const v = (n: number) => `${String(n).padStart(15, "0")}:000000:A`;
    const change = (uuid: string, n: number, base: string | null) => ({ model: "Note", uuid, kind: "saved" as const, version: v(n), base, record: { uuid, title: String(n) } });
    await target.push([change("n1", 1, null)], ctx);
    const answer = await target.push([change("n1", 1, null), change("n2", 2, null), change("n3", 3, v(2))], ctx);
    expect([answer.acknowledged, answer.rejected?.map(({ uuid, code }) => [uuid, code])]).toEqual([["n1"], [["n3", "STALE_BASE"], ["n2", "NOT_APPLIED"]]]);
  });
});
