import type { Backend } from "../core/Backend.ts";
import type { Context, JsonObject } from "../core/types.ts";
import type {
  SyncChange,
  SyncCursor,
  SyncPullOptions,
  SyncPullResult,
  SyncPushResult,
  SyncTarget,
  SyncChangesListener
} from "../core/SyncTarget.ts";
import { notifyAll } from "./notify.ts";
import { RepositoryManager } from "../repository/RepositoryManager.ts";
import type { Repository } from "../repository/Repository.ts";
import { text, integer, json } from "../properties/factories.ts";
import { and, eq, gt, inList, lt, or } from "../expressions/builders.ts";
import type { Sequence } from "../repository/sequence.ts";
import type { SyncRejection } from "../core/SyncTarget.ts";
import { TOMBSTONE_FIELD, VERSION_FIELD } from "../core/types.ts";
import { HybridLogicalClock } from "./hlc.ts";

/** What a `merge` hook is given: the record at the change's base, the pushed change, and the stored one it missed. */
export interface SyncMergeInput {
  model: string;
  uuid: string;
  /** The record as it stood at the pushed change's `base` (`null`: the change created it, or the base was a removal). */
  base: JsonObject | null;
  /** The pushed change. */
  ours: SyncChange;
  /** The change the record stands at now, made since `base` by someone else. */
  theirs: SyncChange;
}

/**
 * Merge a pushed change with the one it missed (`compareAndSet`): the merged record to store, or `null`
 * when the two don't merge (the push is then refused as `STALE_BASE`, with the stored change).
 */
export type SyncMerge = (input: SyncMergeInput) => JsonObject | null | Promise<JsonObject | null>;

export interface BackendSyncTargetOptions {
  /** Model/table name for the durable changelog (default `"__sync_changes__"`). */
  changelogModel?: string;
  /**
   * How long a pull keeps asking for a sequence number below its cursor that no change holds yet
   * (default 60 s): one another process took and hasn't committed. Past it, the number is taken to be
   * one a failed push never used.
   */
  gapTimeoutMs?: number;
  /**
   * Compare and set: a pushed change that names its `base` (a client in based mode) is accepted only
   * while the record still stands at that version. One that missed a change is merged with it (`merge`)
   * or refused as `STALE_BASE`, so no client overwrites an edit it never saw. Changes without a base
   * stay last-write-wins. Merging needs the base's record, so `compact()` must not run on such a store.
   */
  compareAndSet?: boolean;
  /** Merges a pushed change with the one it missed (`compareAndSet`); without it such a push is refused. */
  merge?: SyncMerge;
  /** The node id in the versions this target stamps (merged or restamped changes; default `"server"`). */
  nodeId?: string;
}

/** The most numbers below its position a cursor keeps asking for (`gapTimeoutMs`). */
const MAX_GAPS = 1_000;

/** A pull cursor: the highest sequence delivered, and the numbers below it no change held yet (with when first seen). */
interface Cursor {
  seq: number;
  gaps: Array<{ seq: number; since: number }>;
}

/** A stored changelog row — one per accepted change (append-only). */
/** How many records one read of the stored latest changes covers (`latestRows`). */
const LATEST_BATCH = 500;

interface ChangeRow {
  uuid: string;
  seq: number;
  srcModel: string;
  srcUuid: string;
  kind: "saved" | "removed";
  record: JsonObject | null;
  version: string;
  fieldVersions: Record<string, string> | null;
}

/**
 * A **durable** `SyncTarget` server: the same append-only-changelog / last-write-wins protocol as
 * `InMemorySyncTarget`, but persisted in an injected `Backend` — so a real deployment can run the sync
 * hub over SQLite, Postgres, MySQL, or Mongo instead of losing the log on restart. Point a
 * `SyncTargetAdapter` at one to expose it over a transport; clients reach it with a `RemoteSyncTarget`.
 *
 * The changelog lives in its own model (`__sync_changes__` by default) on the given backend, alongside
 * whatever else that store holds. The **pull cursor** is a server-assigned append sequence (`seq`),
 * *not* the HLC `version`: a change pushed with a lagging clock still lands at the end of the log and is
 * delivered to every client, exactly as the in-memory reference does. `version` is used only for LWW
 * conflict arbitration.
 *
 * Several processes can serve one store. Sequence numbers come from a sequence in the store itself
 * (`orm.sequence`), so no two processes hand out the same one. A process may commit a later number before
 * another commits an earlier one; a pull cursor therefore remembers the numbers below it it hasn't seen
 * yet, and the next pulls ask for them again until they turn up (or `gapTimeoutMs` passes). Within a
 * process `push` is serialized; across processes two pushes of one record can both be accepted, and
 * every client still ends on the higher version (last-write-wins on pull).
 *
 * `compact()` removes the changes a later whole-record change of the same record makes obsolete.
 */
export class BackendSyncTarget implements SyncTarget {
  private readonly changes: Repository<never>;
  private readonly orm: RepositoryManager;
  private readonly sequenceName: string;
  private readonly gapTimeoutMs: number;
  private sequence: Sequence | null = null;
  private ready: Promise<void> | null = null;
  private pushChain: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<SyncChangesListener>();
  private readonly compareAndSet: boolean;
  private readonly merge: SyncMerge | undefined;
  private readonly clock: HybridLogicalClock;

  constructor(backend: Backend, options: BackendSyncTargetOptions = {}) {
    this.compareAndSet = options.compareAndSet ?? false;
    this.merge = options.merge;
    this.clock = new HybridLogicalClock(options.nodeId ?? "server");
    const orm = new RepositoryManager({ backend });
    this.orm = orm;
    this.sequenceName = `${options.changelogModel ?? "__sync_changes__"}.seq`;
    this.gapTimeoutMs = options.gapTimeoutMs ?? 60_000;
    this.changes = orm.define({
      name: options.changelogModel ?? "__sync_changes__",
      properties: {
        seq: integer({ index: true }),
        srcModel: text({ index: true }),
        srcUuid: text({ index: true }),
        kind: text(),
        record: json<JsonObject | null>(),
        version: text(),
        fieldVersions: json<Record<string, string> | null>()
      }
    }) as unknown as Repository<never>;
  }

  /**
   * The shared sequence, started past the persisted log's highest number — so a log a build before this
   * one wrote (which counted in the process) continues where it ended.
   */
  private ensureReady(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        const top = await this.changes.all().sort("seq", true).page({ limit: 1 });
        const row = top.items[0] as ChangeRow | undefined;
        this.sequence = this.orm.sequence(this.sequenceName, { start: (row ? row.seq : 0) + 1 });
      })();
      this.ready.catch(() => (this.ready = null));
    }
    return this.ready;
  }

  async pull(cursor: SyncCursor | null, _ctx: Context, options?: SyncPullOptions): Promise<SyncPullResult> {
    await this.ensureReady();
    const position = readCursor(cursor);
    const from = position.seq;
    const now = Date.now();
    const waiting = position.gaps.filter((gap) => now - gap.since < this.gapTimeoutMs);
    const limit = options?.limit;
    const after = gt("seq", from);
    const query = this.changes
      .all()
      .filter(waiting.length ? or(after, inList("seq", waiting.map((gap) => gap.seq))) : after)
      .sort("seq");
    let rows: ChangeRow[];
    let hasMore = false;
    if (limit !== undefined && limit > 0) {
      const page = await query.page({ limit });
      rows = page.items as unknown as ChangeRow[];
      hasMore = page.hasMore;
    } else {
      rows = (await query.list()) as unknown as ChangeRow[];
    }
    // The numbers past the cursor no change holds yet (another process hasn't committed them), and the
    // waiting ones that still don't turn up, are asked for again by the next pull.
    const found = new Set(rows.map((row) => row.seq));
    let next = from;
    const gaps = waiting.filter((gap) => !found.has(gap.seq));
    for (const row of rows) {
      if (row.seq <= from) continue;
      for (let missing = next + 1; missing < row.seq && gaps.length < MAX_GAPS; missing++) gaps.push({ seq: missing, since: now });
      next = row.seq;
    }
    return { changes: rows.map(toChange), cursor: writeCursor({ seq: next, gaps }), ...(hasMore ? { hasMore: true } : {}) };
  }

  async latest(model: string, uuid: string, _ctx: Context): Promise<SyncChange | null> {
    await this.ensureReady();
    const row = (await this.latestRows([{ model, uuid } as SyncChange])).get(`${model}\u0000${uuid}`);
    return row ? toChange(row) : null;
  }

  async push(changes: SyncChange[], _ctx: Context): Promise<SyncPushResult> {
    // Serialize pushes: seq assignment + the read-then-append conflict check must not interleave.
    const run = this.pushChain.then(() => this.applyPush(changes));
    // Keep the chain alive even if this batch throws, so a later push isn't blocked forever.
    this.pushChain = run.catch(() => undefined);
    return run;
  }

  private async applyPush(changes: SyncChange[]): Promise<SyncPushResult> {
    await this.ensureReady();
    const acknowledged: string[] = [];
    const conflicts: SyncChange[] = [];
    const rejected: SyncRejection[] = [];
    const merged: SyncChange[] = [];
    const accepted: SyncChange[] = [];

    // The latest version per record so far, including this batch's own accepted changes.
    const latest = new Map<string, string>();
    // The change each record stands at after this batch's accepted changes (compare and set).
    const standing = new Map<string, SyncChange>();
    // The stored latest change of every record a whole-record change names, read in one query per model.
    const stored = await this.latestRows(changes.filter((change) => !change.fieldVersions));
    for (const change of changes) {
      const key = `${change.model}\u0000${change.uuid}`;
      if (this.compareAndSet && change.base !== undefined && !change.fieldVersions) {
        const row = stored.get(key);
        const current = standing.get(key) ?? (row ? toChange(row) : null);
        const outcome = await this.compareAndSetOne(change, current);
        if (outcome.kind === "refused") {
          rejected.push({ model: change.model, uuid: change.uuid, code: "STALE_BASE", message: outcome.message, current });
          continue;
        }
        const { base: _base, ...entry } = outcome.change;
        accepted.push(entry);
        standing.set(key, entry);
        latest.set(key, entry.version);
        if (outcome.kind === "as-is") acknowledged.push(change.uuid);
        else merged.push(entry);
        continue;
      }
      // Field-level changes are never a whole-record conflict — a concurrent edit to a *different*
      // field must survive. Append + acknowledge; clients merge per-field on pull (matches the reference).
      const current = change.fieldVersions ? null : stored.get(key);
      const version = latest.get(key) ?? current?.version;
      if (change.fieldVersions || version === undefined || change.version > version) {
        if (!change.fieldVersions) latest.set(key, change.version);
        acknowledged.push(change.uuid);
        accepted.push(change);
        if (!change.fieldVersions) standing.set(key, change);
      } else {
        // Beaten by the stored change, or by one earlier in this batch.
        const winner = current && current.version === version ? toChange(current) : [...accepted].reverse().find((a) => `${a.model}\u0000${a.uuid}` === key)!;
        conflicts.push(winner);
      }
    }
    // One block of numbers for the batch, from the store's sequence: no other process gets any of them.
    const numbers = accepted.length ? await this.sequence!.reserve(accepted.length) : [];
    accepted.forEach((change, i) => this.append(change, numbers[i]!));
    await this.changes.persist();
    if (accepted.length) notifyAll(this.listeners, accepted);
    return { acknowledged, conflicts, ...(rejected.length ? { rejected } : {}), ...(merged.length ? { merged } : {}) };
  }

  /**
   * A change that names its base, against the change the record stands at: taken as it is (its base is
   * the current version, or it creates a record that isn't there), restamped (it is, but its clock is
   * behind the stored version, which would otherwise keep standing), merged with what it missed, or
   * refused.
   */
  private async compareAndSetOne(
    change: SyncChange,
    current: SyncChange | null
  ): Promise<{ kind: "as-is" | "restamped" | "merged"; change: SyncChange } | { kind: "refused"; message: string }> {
    const gone = !current || current.kind === "removed" || current.record?.[TOMBSTONE_FIELD] === true;
    if ((current?.version ?? null) === change.base || (change.base === null && gone)) {
      if (!current || change.version > current.version) return { kind: "as-is", change };
      return { kind: "restamped", change: this.stamped(change, change.record, current) };
    }
    const missed = `${change.model} ${JSON.stringify(change.uuid)} changed since version ${JSON.stringify(change.base)}`;
    if (!this.merge || !current) return { kind: "refused", message: `${missed}; push again from ${JSON.stringify(current?.version ?? null)}.` };
    let base: JsonObject | null = null;
    if (change.base !== null) {
      const rows = (await this.changes
        .all()
        .filter(and(eq("srcModel", change.model), eq("srcUuid", change.uuid), eq("version", change.base as string)))
        .list()) as unknown as ChangeRow[];
      const row = rows[0];
      if (!row) return { kind: "refused", message: `${missed}, and that version is no longer in the log to merge from.` };
      base = row.kind === "saved" && row.record && row.record[TOMBSTONE_FIELD] !== true ? row.record : null;
    }
    const record = await this.merge({ model: change.model, uuid: change.uuid, base, ours: change, theirs: current });
    if (!record) return { kind: "refused", message: `${missed}, and the two don't merge.` };
    return { kind: "merged", change: this.stamped(change, record, current) };
  }

  /** `change` with `record` (a removal's tombstone when `undefined`), under a version past it and `current`. */
  private stamped(change: SyncChange, record: JsonObject | undefined, current: SyncChange): SyncChange {
    this.clock.update(current.version);
    this.clock.update(change.version);
    const version = this.clock.now();
    const removed = change.kind === "removed" && record === change.record;
    const body: JsonObject = removed
      ? { uuid: change.uuid, [VERSION_FIELD]: version, [TOMBSTONE_FIELD]: true }
      : { ...(record ?? {}), uuid: change.uuid, [VERSION_FIELD]: version };
    if (!removed) delete body[TOMBSTONE_FIELD];
    return { model: change.model, uuid: change.uuid, kind: removed ? "removed" : "saved", record: body, version };
  }

  /**
   * Hear about pushes accepted through this instance. Another process appending to the same store is
   * not seen: there, call `SyncTargetAdapter.notify()` from whatever learns of the write.
   */
  subscribe(listener: SyncChangesListener, _ctx: Context): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Remove the changes a later change of the same record makes obsolete: an earlier change is dropped
   * once a whole-record change with a higher sequence and at least its version follows it (a client
   * behind both still gets the later one; one between them already has the earlier). Field-level
   * changes, and the latest change of every record — a removal's tombstone included — are kept.
   * Resolves how many changes it removed. Safe while pushes and pulls go on.
   */
  async compact(): Promise<number> {
    await this.ensureReady();
    // Newest first, one page at a time: per record, the version of the latest whole-record change seen.
    const superseding = new Map<string, string>();
    const obsolete: string[] = [];
    let before = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const page = (await this.changes.all().filter(gt("seq", -1)).filter(lt("seq", before)).sort("seq", true).page({ limit: 1_000 })).items as unknown as ChangeRow[];
      if (!page.length) break;
      for (const row of page) {
        const key = `${row.srcModel}\u0000${row.srcUuid}`;
        const later = superseding.get(key);
        if (later !== undefined && later >= row.version) obsolete.push(row.uuid);
        else if (!row.fieldVersions) superseding.set(key, row.version);
      }
      before = page[page.length - 1]!.seq;
    }
    for (let i = 0; i < obsolete.length; i += 500) await this.changes.removeWhere(inList("uuid", obsolete.slice(i, i + 500)));
    return obsolete.length;
  }

  /** Queue an appended changelog row with its sequence number (persisted by the caller). */
  private append(change: SyncChange, seq: number): void {
    const row: ChangeRow = {
      uuid: `${seq}`,
      seq,
      srcModel: change.model,
      srcUuid: change.uuid,
      kind: change.kind,
      record: change.record ?? null,
      version: change.version,
      fieldVersions: change.fieldVersions ?? null
    };
    this.changes.save(this.changes.createInstance(row as never));
  }

  /** The most recent logged change for a record (highest HLC version), if any. */
  /**
   * The stored change with the highest version of each record `changes` name, by `model\0uuid`: one
   * read per model and 500 records (the newest row per record, cut in the store where it can).
   */
  private async latestRows(changes: readonly SyncChange[]): Promise<Map<string, ChangeRow>> {
    const byModel = new Map<string, Set<string>>();
    for (const change of changes) {
      const uuids = byModel.get(change.model) ?? new Set<string>();
      uuids.add(change.uuid);
      byModel.set(change.model, uuids);
    }
    const out = new Map<string, ChangeRow>();
    for (const [model, set] of byModel) {
      const uuids = [...set];
      for (let at = 0; at < uuids.length; at += LATEST_BATCH) {
        const rows = (await this.changes
          .all()
          .filter(and(eq("srcModel", model), inList("srcUuid", uuids.slice(at, at + LATEST_BATCH))))
          .sort("version", true)
          .topPerGroup(1, { partitionBy: "srcUuid" })) as unknown as ChangeRow[];
        for (const row of rows) out.set(`${model}\u0000${row.srcUuid}`, row);
      }
    }
    return out;
  }
}

function toChange(row: ChangeRow): SyncChange {
  return {
    model: row.srcModel,
    uuid: row.srcUuid,
    kind: row.kind,
    record: row.record ?? undefined,
    version: row.version,
    fieldVersions: row.fieldVersions ?? undefined
  };
}

/** A cursor as `pull` hands it out: the sequence alone, or `<seq>|<gap>@<since>,…` while numbers below it are awaited. */
function readCursor(cursor: SyncCursor | null): Cursor {
  if (!cursor) return { seq: 0, gaps: [] };
  const [head, rest] = String(cursor).split("|");
  const seq = Number(head);
  const gaps = (rest ?? "")
    .split(",")
    .filter(Boolean)
    .map((entry) => {
      const [gap, since] = entry.split("@");
      return { seq: Number(gap), since: Number(since) };
    })
    .filter((gap) => Number.isSafeInteger(gap.seq) && Number.isFinite(gap.since) && gap.seq < seq);
  return { seq: Number.isSafeInteger(seq) && seq >= 0 ? seq : 0, gaps: gaps.slice(0, MAX_GAPS) };
}

function writeCursor(cursor: Cursor): SyncCursor {
  return cursor.gaps.length ? `${cursor.seq}|${cursor.gaps.map((gap) => `${gap.seq}@${gap.since}`).join(",")}` : String(cursor.seq);
}
