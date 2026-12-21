/**
 * Based mode under random interleavings: several clients add words to shared notes through their
 * repositories while they reconcile, over stores and connections of random delay, two hubs over one log,
 * answers that get lost and clients that restart. Whatever happens, no word that was stored may vanish,
 * no client gets a conflict with its own edit, and once everyone has synced, everyone holds the same notes.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import type { SyncTarget } from "../core/SyncTarget.js";
import { text } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { SyncTargetAdapter } from "../transport/SyncTargetAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { BackendSyncTarget, type SyncMerge } from "./BackendSyncTarget.js";
import { RemoteSyncTarget } from "./RemoteSyncTarget.js";
import { SyncBackend } from "./SyncBackend.js";

const NOTES = ["n0", "n1"];
const words = (value: unknown): Set<string> => new Set(String(value ?? "").split(" ").filter(Boolean));
const join = (list: Iterable<string>): string => [...new Set(list)].sort().join(" ");

/** Theirs, with the words ours added since the base, without those it took out. */
const mergeWords: SyncMerge = ({ base, ours, theirs }) => {
  const [b, o, t] = [words(base?.text), words(ours.record?.text), words(theirs.record?.text)];
  return { uuid: ours.uuid, text: join([...t].filter((w) => o.has(w) || !b.has(w)).concat([...o].filter((w) => !b.has(w)))) };
};

async function run(seed: number, merging: boolean) {
  let state = seed * 2_654_435_761;
  const random = (n: number): number => {
    state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 0x9e3779b9) | 0;
    return ((state ^ (state >>> 13)) >>> 0) % n;
  };
  const lag = async (): Promise<void> => {
    for (let i = random(6); i > 0; i--) await Promise.resolve();
    if (random(4) === 0) await new Promise((resolve) => setImmediate(resolve));
  };
  /** Reads and commits take a while, before and after they happen; `ordered`: commits happen in the order they began. */
  const slow = (inner: InMemoryBackend, ordered: boolean): Backend => {
    let last: Promise<unknown> = Promise.resolve();
    return new Proxy(inner, {
    get(target, name) {
      const method = Reflect.get(target, name) as unknown;
      if (typeof method !== "function") return method;
      if (name === "query") return async (...args: Parameters<Backend["query"]>) => { await lag(); const rows = await target.query(...args); await lag(); return rows; };
      if (name === "persist") return async (...args: Parameters<Backend["persist"]>) => {
        const mine = target.takePending(); // the queue is taken at once, stored later
        const store = async () => {
          await lag();
          const later = target.takePending();
          target.restorePending(mine);
          const storing = target.persist(...args);
          target.restorePending(later);
          return storing;
        };
        const storing = ordered ? last.then(store) : store();
        last = storing.catch(() => undefined);
        const result = await storing;
        await lag();
        return result;
      };
      return method.bind(target);
    }
    });
  };

  let calm = false; // the end: nothing gets lost any more
  const log = new InMemoryBackend();
  const hubs = [0, 1].map((n) => new BackendSyncTarget(slow(log, false), { compareAndSet: true, nodeId: `hub${n}`, ...(merging ? { merge: mergeWords } : {}) }));
  const wires = hubs.map((target) => new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models: null, maxChanges: 3 }))));
  const remote: SyncTarget = {
    pull: async (cursor, c, options) => { await lag(); const answer = await wires[random(2)]!.pull(cursor, c, options); await lag(); return answer; },
    push: async (changes, c) => {
      await lag();
      const answer = await wires[random(2)]!.push(changes, c);
      await lag();
      if (!calm && random(6) === 0) throw new Error("answer lost");
      return answer;
    }
  };

  const stored = new Map(NOTES.map((uuid) => [uuid, new Set<string>()]));
  const ownConflicts: string[] = [];
  let count = 0;
  const client = (name: string) => {
    const disk = new InMemoryBackend();
    const local = slow(disk, true);
    let sync: SyncBackend;
    let notes: ReturnType<typeof define>;
    const define = (orm: RepositoryManager) => orm.define({ name: "Note", properties: { text: text() } });
    const start = (): void => {
      const opened = (sync = new SyncBackend({
        local, remote, nodeId: name, based: true,
        onConflict: async ({ uuid, theirs }) => {
          if (theirs?.version.endsWith(`:${name}`)) ownConflicts.push(uuid);
          // Settled in the call itself: theirs, and all that is here by now.
          const instance = held.get(uuid)!;
          instance.text = join([...words(instance.text), ...words(theirs?.record?.text)]);
          mine.save(instance);
          await mine.persist();
        }
      }));
      const mine = (notes = define(new RepositoryManager({ backend: opened })));
    };
    const held = new Map<string, { uuid: string; text: string }>();
    const open = async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 2)); // a restart takes longer than the clock's tick
      start();
      held.clear();
      for (const uuid of NOTES) held.set(uuid, (await notes.get(uuid))!);
    };
    const first = async (): Promise<void> => {
      start();
      await sync.reconcile(ctx);
    };
    const type = async (): Promise<void> => {
      const uuid = NOTES[random(NOTES.length)]!;
      const word = `${name}${count++}`;
      const instance = held.get(uuid)!;
      instance.text = join([...words(instance.text), word]);
      notes.save(instance);
      if (random(4) === 0) await lag();
      await notes.persist();
      stored.get(uuid)!.add(word);
    };
    const reconcile = (): Promise<void> => sync.reconcile(ctx).catch((error: Error) => { if (error.message !== "answer lost") throw error; });
    const session = async (): Promise<void> => {
      await open();
      const syncing: Array<Promise<void>> = [];
      for (let i = 0; i < 6; i++) {
        if (random(2)) syncing.push(reconcile());
        await lag();
        await type();
        await lag();
      }
      await Promise.all(syncing); // then the app is closed; what wasn't pushed is in its outbox
    };
    return { name, first, session, reconcile, read: async () => new Map((await disk.query({ model: "Note", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx)).map((row) => [String(row.uuid), row.text])) };
  };

  // Everyone starts from the same empty notes.
  await hubs[0]!.push(NOTES.map((uuid) => ({ model: "Note", uuid, kind: "saved", record: { uuid, text: "" }, version: "000000000000001:000000:seed", base: null })), ctx);
  const clients = ["a", "b", "c"].map(client);
  for (const c of clients) await c.first();
  await Promise.all(clients.map(async (c) => { await c.session(); await c.session(); }));
  calm = true;
  for (let round = 0; round < 8; round++) for (const c of clients) await c.reconcile();
  const server = new Map<string, unknown>();
  for (const uuid of NOTES) server.set(uuid, (await hubs[0]!.latest("Note", uuid, ctx))?.record?.text);
  return { stored, server, ownConflicts, clients: await Promise.all(clients.map(async (c) => ({ name: c.name, holds: await c.read() }))) };
}

describe("based sync under random interleavings", () => {
  for (const merging of [true, false]) {
    it(`loses no word and converges, ${merging ? "merging on the server" : "settling conflicts on the client"}`, async () => {
      const seeds = Number(process.env.SYNC_MODEL_SEEDS ?? 60);
      const from = Number(process.env.SYNC_MODEL_FROM ?? 1);
      for (let seed = from; seed < from + seeds; seed++) {
        const { stored, server, clients, ownConflicts } = await run(seed, merging);
        expect({ seed, ownConflicts }).toEqual({ seed, ownConflicts: [] });
        for (const uuid of NOTES) {
          const missing = [...stored.get(uuid)!].filter((word) => !words(server.get(uuid)).has(word));
          expect({ seed, uuid, missing }).toEqual({ seed, uuid, missing: [] });
          for (const { name, holds } of clients) expect({ seed, uuid, name, text: holds.get(uuid) }).toEqual({ seed, uuid, name, text: server.get(uuid) });
        }
      }
    }, 120_000);
  }
});
