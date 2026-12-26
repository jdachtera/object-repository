/**
 * Three devices under random histories, in every mode: edits, patches, cleared fields, removals, records made
 * again and removals undone, `create()`s, reloads, clocks that are off and get set, reconciles that overlap
 * the edits, answers that get lost, edits the server refuses, and its log compacted meanwhile. Once everyone has synced, the
 * devices, a new one, and the server's log agree, on what the log's changes say by themselves (`expected`) and on
 * what the users did (`WhatUsersDid`): what someone removed doesn't come back by itself, and nothing else goes. And an
 * edit made knowing all of it is what everyone then has.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import type { SyncChange, SyncTarget } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { text } from "../properties/factories.js";
import { derivedFieldNames } from "../repository/derived.js";
import { unset } from "../repository/patch.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { SyncTargetAdapter } from "../transport/SyncTargetAdapter.js";
import { BackendSyncTarget, type SyncMerge } from "./BackendSyncTarget.js";
import { loggedRecords } from "./merge.js";
import { RemoteSyncTarget } from "./RemoteSyncTarget.js";
import { SyncBackend } from "./SyncBackend.js";
import { MODES, type Mode } from "./replicas.testutil.js";
import { WhatUsersDid } from "./whatUsersDid.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const START = Date.UTC(2030, 0, 1);
const UUIDS = ["u0", "u1", "u2"];
const FIELDS = ["title", "body", "tag"] as const;
const PROPERTIES = { title: text(), body: text(), tag: text() };
const INDEXES = [{ name: "words", fields: ["title", "body"], text: true, portable: true }];
const WORDS = derivedFieldNames({ fields: [{ path: "title" }, { path: "body" }], text: true, portable: true });
const plan = (model: string) => ({ model, where: { type: "all" as const }, order: [], paging: { start: 0 } });

const data = (record: JsonObject | null | undefined): JsonObject =>
  Object.fromEntries(FIELDS.flatMap((field) => (record?.[field] == null ? [] : [[field, record[field]!]])));

/** Three-way by field, ours where both changed one. */
const merge: SyncMerge = ({ uuid, base, ours, theirs }) => {
  if (ours.kind === "removed" || theirs.kind === "removed") return null;
  const [b, o, t] = [data(base), data(ours.record), data(theirs.record)];
  const out: JsonObject = { uuid };
  for (const field of FIELDS) {
    const value = o[field] === b[field] ? t[field] : o[field];
    if (value !== undefined) out[field] = value;
  }
  return out;
};

/** What the log's changes say each record is, whatever order they came in. */
function expected(mode: Mode, log: readonly SyncChange[]): Record<string, JsonObject> {
  const out: Record<string, JsonObject> = {};
  for (const uuid of UUIDS) {
    const changes = log.filter((change) => change.uuid === uuid);
    if (mode === "field") {
      const latest = (versions: Array<string | undefined>) => versions.reduce<string>((a, b) => ((b ?? "") > a ? b! : a), "");
      const removed = latest(changes.filter((change) => change.kind === "removed").map((change) => change.version));
      // Made again after a removal: nothing from before that counts.
      const since = latest(changes.map((change) => change.fieldVersions?._deleted));
      const edited = latest(changes.filter((change) => change.kind === "saved").map((change) => change.version));
      const record: JsonObject = {};
      for (const field of FIELDS) {
        const at = latest(changes.map((change) => change.fieldVersions?.[field]));
        const value = changes.find((change) => change.fieldVersions?.[field] === at)?.record?.[field];
        if (at >= since && value != null) record[field] = value;
      }
      if (edited > removed) out[uuid] = record;
    } else {
      const last = changes.reduce<SyncChange | null>((a, b) => (a && a.version >= b.version ? a : b), null);
      if (last?.kind === "saved") out[uuid] = data(last.record);
    }
  }
  return out;
}

async function run(mode: Mode, seed: number, options: { sqlite: boolean; forget: boolean; refuse: boolean; atomic: boolean }) {
  let state = seed * 2_654_435_761;
  const random = (n: number): number => {
    state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 0x9e3779b9) | 0;
    return ((state ^ (state >>> 13)) >>> 0) % n;
  };
  const chance = (percent: number) => random(100) < percent;
  const pick = <T,>(list: readonly T[]): T => list[random(list.length)]!;
  const lag = async (): Promise<void> => {
    for (let i = random(12); i > 0; i--) await Promise.resolve();
  };
  let time = START + seed * 10_000_000;
  const at = (offset: number) => vi.setSystemTime(time + offset);
  const trace: string[] = [];
  /** Devices that sync after most of what they do, over a connection that breaks: what others do meanwhile comes in between a push and its answer. */
  const eager = seed % 2 === 0;
  const lossy = eager ? 40 : 10; // of a hundred answers to a push

  let calm = false;
  const users = new WhatUsersDid(mode === "based");
  const store = new InMemoryBackend();
  const target = new BackendSyncTarget(store, { compareAndSet: mode === "based", atomic: () => options.atomic && mode !== "based", ...(mode === "based" && seed % 2 ? { merge } : {}) });
  // Under a read rule, here one that lets everything through, a pull answers the records as they stand.
  const wire = new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models: null, maxChanges: 1 + random(6), policy: { ...(seed % 2 ? { read: () => null } : {}), write: (_model, record) => record.tag !== "refused" } })));
  /** Every change the server ever stored. */
  const log: SyncChange[] = [];
  target.subscribe((changes) => {
    log.push(...changes);
    users.accepted(changes);
  }, ctx);
  const remote: SyncTarget = {
    handshake: (client, c) => wire.handshake(client, c),
    pull: async (cursor, c, how) => {
      await lag();
      const answer = await wire.pull(cursor, c, how);
      await lag();
      if (!calm && chance(5)) throw new Error("answer lost");
      return answer;
    },
    push: async (changes, c, how) => {
      await lag();
      const answer = await users.push(changes, () => wire.push(changes, c, how));
      await lag();
      if (!calm && chance(lossy)) {
        users.lost(changes);
        throw new Error("answer lost");
      }
      return answer;
    }
  };

  const device = (nodeId: string) => {
    const local: Backend = users.watch(options.sqlite ? new SQLiteBackend(new DatabaseSync(":memory:")) : new InMemoryBackend());
    const own = { nodeId, local, skew: (random(5) - 2) * 40_000, syncing: [] as Array<Promise<void>>, kept: new Map<string, unknown>() };
    const start = () => {
      const backend: SyncBackend = new SyncBackend({
        local,
        remote,
        nodeId,
        fieldLevel: mode === "field",
        based: mode === "based",
        onConflict: async ({ uuid, local: mine, theirs }) => {
          // Settled in the call: this device's, or the server's.
          const settle = () => {
            if (mine && random(2)) backend.save("Note", { uuid, ...data(mine) }, ctx);
            else if (theirs?.record && theirs.kind === "saved") backend.save("Note", { uuid, ...data(theirs.record) }, ctx);
            else backend.remove("Note", { uuid }, ctx);
            return backend.persist(ctx);
          };
          await users.acts(settle, theirs ? [theirs.version] : []);
        }
      });
      return { backend, notes: new RepositoryManager({ backend }).define({ name: "Note", properties: PROPERTIES, indexes: INDEXES }) };
    };
    return Object.assign(own, start(), { start });
  };
  type Device = ReturnType<typeof device>;
  const devices = ["A", "B", "C"].map(device);
  const on = <T,>(d: Device, fn: () => T): T => {
    at(d.skew);
    return fn();
  };
  const reconcile = (d: Device): Promise<void> =>
    on(d, () => d.backend.reconcile(ctx)).catch((error: Error) => {
      if (error.message !== "answer lost") throw error;
    });
  let word = 0;
  const value = (field?: string) => (options.refuse && field === "tag" && chance(25) ? "refused" : chance(20) ? "same" : `w${word++}`);

  const step = async (d: Device): Promise<void> => {
    const uuid = pick(UUIDS);
    const drawn = random(eager ? 24 : 12);
    const op = drawn > 19 ? 10 : drawn; // records that come and go
    if (op < 2 || op > 11) {
      trace.push(`${d.nodeId} sync`);
      if (random(2)) await reconcile(d);
      else d.syncing.push(reconcile(d));
      return;
    }
    if (op === 2) {
      trace.push(`${d.nodeId} reload`);
      await Promise.all(d.syncing.splice(0));
      if (random(2)) d.skew = (random(5) - 2) * 40_000;
      Object.assign(d, d.start());
      return;
    }
    if (op === 3 && mode !== "based") {
      trace.push("compact");
      at(0);
      const before = [...log];
      await target.compact(options.forget ? { keepRemovalsMs: random(4) * 30_000 } : {});
      // Where a removal stood, what it removed is gone for good: an edit that beats it later brings its own copy.
      for (const uuid of UUIDS) {
        const changes = before.filter((change) => change.uuid === uuid);
        const last = changes.reduce<SyncChange | null>((a, b) => (a && a.version >= b.version ? a : b), null);
        if (last?.kind !== "removed") continue;
        const left = new Set((await target.history("Note", uuid)).map((change) => change.version));
        for (const change of changes) if (change.kind === "saved" && !left.has(change.version)) log.splice(log.indexOf(change), 1);
      }
      return;
    }
    const note = await d.notes.get(uuid);
    if (random(2)) await lag();
    const field = pick(FIELDS);
    await on(d, () => users.acts(async () => {
      if (!note) {
        const values = Object.fromEntries(FIELDS.filter(() => chance(70)).map((name) => [name, value(name)]));
        const kept = d.kept.get(uuid);
        if (kept && chance(30)) {
          trace.push(`${d.nodeId} undo removal of ${uuid}`);
          d.notes.save(kept as never);
          await d.notes.persist();
        } else if (eager || random(2)) {
          trace.push(`${d.nodeId} create ${uuid} ${JSON.stringify(values)}`);
          await d.notes.create({ uuid, ...values }, { onConflict: "ignore" });
        } else {
          trace.push(`${d.nodeId} save new ${uuid} ${JSON.stringify(values)}`);
          d.notes.save(d.notes.createInstance({ uuid, ...values }));
          await d.notes.persist();
        }
      } else if (op < 6) {
        note[field] = value(field);
        trace.push(`${d.nodeId} save ${uuid}.${field}=${note[field]}`);
        d.notes.save(note);
        if (random(3) === 0) await lag();
        await d.notes.persist();
      } else if (op < 8) {
        const next = value(field);
        trace.push(`${d.nodeId} patch ${uuid}.${field}=${next}`);
        await d.notes.patch(uuid, { [field]: next });
      } else if (op === 8) {
        trace.push(`${d.nodeId} clear ${uuid}.${field}`);
        await d.notes.patch(uuid, { [field]: unset() } as never);
      } else if (op === 9) {
        const values = { title: value() };
        trace.push(`${d.nodeId} save blind ${uuid} ${JSON.stringify(values)}`);
        d.backend.save("Note", { uuid, ...values }, ctx);
        await d.backend.persist(ctx);
      } else {
        const edited = random(3) === 0;
        trace.push(`${d.nodeId} ${edited ? "edit and " : ""}remove ${uuid}`);
        d.kept.set(uuid, note);
        if (edited) {
          note.title = value();
          d.notes.save(note);
        }
        d.notes.remove(note);
        await d.notes.persist();
      }
    }));
  };

  const held = async (d: Device) => {
    const rows = await d.backend.query(plan("Note"), ctx);
    for (const row of rows) {
      // A record saved without its words is found all the same; one with another text's isn't.
      const words = WORDS.map((name) => (row[name] as string[] | undefined)?.join(" "));
      const own = [row.title, row.body].map((t) => (t ? ` ${String(t)}` : ""));
      expect(words, `${d.nodeId} ${String(row.uuid)}: its words, ${trace.join("; ")}`).toEqual(own.map((list, i) => (words[i] === undefined ? undefined : list)));
    }
    return Object.fromEntries(rows.map((row) => [String(row.uuid), data(row)] as const).sort(([a], [b]) => (a < b ? -1 : 1)));
  };
  const settle = async () => {
    calm = true;
    for (const d of devices) await Promise.all(d.syncing.splice(0));
    for (let round = 0; round < 6; round++) for (const d of devices) await reconcile(d);
    calm = false;
  };
  const agree = async (what: string) => {
    const fresh = device("fresh");
    calm = true;
    await reconcile(fresh);
    calm = false;
    const states = await Promise.all([...devices, fresh].map(held));
    const where = `${mode} seed ${seed}, ${what}: ${trace.join("; ")}`;
    // A log that forgets removals can't tell what a change from before them, pushed since, comes to.
    const want = options.forget || mode === "based" ? states[3]! : expected(mode, log);
    expect(Object.fromEntries(states.map((s, i) => ["ABCF"[i], s])), where).toEqual({ A: want, B: want, C: want, F: want });
    for (const d of devices) expect(await d.local.query(plan("_outbox"), ctx), where).toEqual([]);
    // What the server takes a record to be, where a policy asks, is what they hold.
    const logged = loggedRecords(await target.standing(UUIDS.map((uuid) => ({ model: "Note", uuid })), ctx));
    const standing = [...logged.values()].map((record) => record.standing!).filter(({ kind }) => kind === "saved");
    expect(Object.fromEntries(standing.map(({ uuid, record }) => [uuid, data(record)])), `the server, ${where}`).toEqual(want);
    // (The row below 0 says up to which removal the log has forgotten.)
    const has = new Set((await store.query(plan("__sync_changes__"), ctx)).filter((row) => Number(row.seq) > 0).map((row) => `${row.srcUuid} ${row.version}`));
    for (const uuid of UUIDS) expect(users.verdict(uuid, want[uuid], (version) => options.forget && !has.has(`${uuid} ${version}`)), where).toBeNull();
    return want;
  };

  for (let phase = 0; phase < 2; phase++) {
    for (let i = 0; i < (eager ? 24 : 12); i++) {
      time += 1 + random(30_000);
      await step(pick(devices));
    }
    time += 1;
    await settle();
    await agree(`phase ${phase}`);
    // An edit made knowing all of it, by a device whose clock may be the slowest, right after a reload.
    const d = pick(devices);
    if (random(2)) Object.assign(d, d.start());
    const last: Record<string, string> = {};
    for (const uuid of UUIDS) {
      if (!(await on(d, () => d.notes.get(uuid)))) continue;
      last[uuid] = `last${word++}`;
      trace.push(`${d.nodeId} last ${uuid}.tag=${last[uuid]}`);
      await on(d, () => users.acts(() => d.notes.patch(uuid, { tag: last[uuid]! })));
    }
    await settle();
    const now = await agree(`the last edits of phase ${phase}`);
    expect(Object.fromEntries(Object.keys(last).map((uuid) => [uuid, now[uuid]?.tag])), `${mode} seed ${seed}: ${trace.join("; ")}`).toEqual(last);
  }
  for (const d of devices) (d.local as Partial<{ close(): void }>).close?.();
}

/**
 * Every so many histories: devices on SQLite, a log that forgets removals, a server that refuses some edits, and one that
 * takes a push whole or not at all then (not in based mode: `unanswered-push-after-restart` in docs/OPEN_BUGS.md).
 */
const variant = (seed: number) => ({ sqlite: seed % 6 === 0, forget: seed % 3 === 0, refuse: seed % 4 === 0, atomic: seed % 8 === 0 });
const SEEDS = Number(process.env.SYNC_CONVERGENCE_SEEDS ?? 150);
const FROM = Number(process.env.SYNC_CONVERGENCE_FROM ?? 1);

describe.each(MODES)("replicas converge [%s]", (mode) => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: START }));
  afterEach(() => void vi.useRealTimers());

  it("under random histories", async () => {
    for (let seed = FROM; seed < FROM + SEEDS; seed++) await run(mode, seed, variant(seed));
  }, 600_000);
});
