import type { Backend } from "../core/Backend.ts";
import type { ExpressionNode } from "../core/QueryPlan.ts";
import type { Context, JsonObject, JsonValue, SortKey } from "../core/types.ts";
import type {
  SyncChange,
  SyncCursor,
  SyncPullOptions,
  SyncPullResult,
  SyncPushOptions,
  SyncPushResult,
  SyncTarget,
  SyncChangesListener
} from "../core/SyncTarget.ts";
import { notifyAll } from "./notify.ts";
import { RepositoryManager } from "../repository/RepositoryManager.ts";
import type { Repository } from "../repository/Repository.ts";
import { text, integer, json, nullable } from "../properties/factories.ts";
import { all, and, endsWith, eq, gt, inList, isNotNull, isNull, lt, lte, neq, or } from "../expressions/builders.ts";
import { UniqueConstraintError } from "../backends/memory/InMemoryBackend.ts";
import { Batch } from "../repository/batch.ts";
import { StoreQueue, flushAlone } from "../repository/storeQueue.ts";
import type { Sequence } from "../repository/sequence.ts";
import { isDerivedName } from "../repository/derived.ts";
import { sameValue } from "../repository/patch.ts";
import type { SyncJudge, SyncRejection } from "../core/SyncTarget.ts";
import { FIELD_VERSIONS_FIELD, SYSTEM_CONTEXT, TOMBSTONE_FIELD, VERSION_FIELD } from "../core/types.ts";
import { HybridLogicalClock, hlcInPlace, hlcIsEdit, hlcMadeAt, hlcNode, hlcPast } from "./hlc.ts";
import { fieldOf, isData, isUnaware, LoggedRecord, recordKey, restamped, versionsOf, withTombstone } from "./merge.ts";
import { refusing } from "./refusedPush.ts";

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
  /**
   * The removal between `base` and `theirs`, where there was one: `theirs` is then of a record made anew under the uuid
   * (or of the same one, brought back), not a later state of the one `ours` is an edit of. `null` leaves it to that user.
   */
  removed?: SyncChange;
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
  /**
   * The record to store for a change (after a merge too): the place to set what only the server may set, such as who
   * wrote it, when, or a revision number. The stored record is answered as `merged`, or for a change without a base in
   * `conflicts`, so the client holds it as the log does. For a field-level change `record` is what the change makes of the
   * stored one, and of what comes back only what differs from that is set. A removal isn't stamped.
   */
  stamp?: (input: SyncStampInput) => JsonObject | Promise<JsonObject>;
  /**
   * Called with the changes a push takes, before they are stored. Writes it queues on the same backend
   * go out in the same commit as the log, so a table kept from the log (the current records, one row
   * per push) never disagrees with it. Throwing refuses the whole push, and drops the writes it queued. Where a
   * write of its own violates a unique key of the application's, the push is taken apart instead: the hook is called
   * for parts of it, down to a single change, and those that don't fit are refused (`UNIQUE_CONSTRAINT`). A push that is
   * `atomic` fails with the `UniqueConstraintError`, and a client is answered that all of it is refused.
   * A hook that throws after an `await` drops whatever is queued on the backend by then, as a commit that
   * fails does: on a server that writes through the same backend object elsewhere, check before the first
   * `await` or before the first write, or give the target a backend object of its own.
   */
  beforeCommit?: (accepted: readonly SyncChange[], ctx: Context) => void | Promise<void>;
  /**
   * Splits the log into partitions (a tenant, a project): `of` names a change's partition, stored with
   * it, and a pull reads only the partition `scope` names for its context (`null`: every partition). `of` is given the
   * change with the record as the server has it: merged with what others changed, for a field-level change, and for a
   * removal the record it removes.
   * A partition scope is no access rule: put one in the `SyncTargetAdapter`'s policy as well.
   */
  partition?: { of: (change: SyncChange) => string | null; scope: (ctx: Context) => string | null };
  /**
   * Pushes for which it answers `true` are all or nothing: when one of their changes is refused or
   * beaten, none is stored, and the others come back refused as `NOT_APPLIED` (with the record they
   * would have replaced). For a server's own multi-record writes. A `SyncBackend` it answers `true` for pushes all it has
   * queued at once, whatever it is of, and gets all of it stored or none; what is more than the server takes in one
   * push (`SyncTargetAdapterOptions.maxPush`, `maxBodyBytes`) stays on the device.
   */
  atomic?: (ctx: Context) => boolean;
}

/** What a `stamp` hook is given. */
export interface SyncStampInput {
  /** The pushed change. */
  ours: SyncChange;
  /** The record about to be stored: the pushed one, or the merge. */
  record: JsonObject;
  /** The change the record stood at before (`null`: none). */
  current: SyncChange | null;
  ctx: Context;
}

/**
 * How long a push is tried again when another process took a record's next version first, and how often at
 * least. Each such loss is another push stored, so on a record many write at once any count can be reached
 * by a push that is merely unlucky.
 */
const TRY_MS = 10_000;
const MIN_TRIES = 8;

/** How long (ms) a push whose changes don't all fit a unique key of the application's is gone through again (`applyPushFitting`). */
const FITTING_MS = 2_000;

/** The most numbers below its position a cursor keeps asking for (`gapTimeoutMs`): the highest ones. */
const MAX_GAPS = 1_000;

/** How far below the log's top a number may still be on its way in another process; lower ones are settled (`partition`). */
const UNSETTLED = 10_000;

/** A first pull of a compare-and-set log looks at this many numbers at first where the pull has no limit … */
const SPAN = 1_000;
/** … at more the fewer current changes they hold, up to this many … */
const MAX_SPAN = 64_000;
/** … and at most this many times per pull where it has a limit: over a long history it comes back short. */
const MAX_SPANS = 10;

/** A pull cursor: the highest sequence delivered, and the numbers below it no change held yet (with when first seen). */
interface Cursor {
  seq: number;
  gaps: Array<{ seq: number; since: number }>;
  /** A first pull still under way: changes a later one of the same record replaced are left out. */
  first: boolean;
  /** The log's `forgotten` when this pull began: a client that began since then misses none of those removals. */
  forgotten: number;
}

/**
 * The uuid of the log's own row, which is no change: it says which removals may be gone from the log
 * (`forgetRemovals`), those numbered up to `n` as a `seq` of `-1 - n` and those up to a version as its
 * `version`, and up to which number removals have their partition (`placeRemovals`) as its `record`. The number is
 * below zero, so no pull and no build of before it takes the row for a change.
 */
const FORGOTTEN = "-1";
/** That row, before anything is noted. */
const OWN_ROW = {
  uuid: FORGOTTEN,
  seq: -1,
  srcModel: "",
  srcUuid: "",
  kind: "removed" as const,
  record: null,
  version: "",
  fieldVersions: null
};

/** What `BackendSyncTarget.compact` takes. */
export interface CompactOptions {
  /**
   * How long (ms) a removal is kept; without it, for good. Older ones are dropped from the log with all that is
   * left of their records, and a client that last pulled before them starts over (`SyncPullResult.reset`): it
   * drops its copies of what the server no longer has, but not its unpushed edits. Choose it longer than
   * devices usually stay away: an edit of such a record pushed after its removal was dropped brings the record
   * back, whichever was made later, and a client up to 3.0.0-rc.9, which knows no `reset`, keeps its copy.
   */
  keepRemovalsMs?: number;
}

/** The `fieldVersions` of a whole-record change, as stored: `json()` columns hold JSON text. */
const NO_VERSIONS = "null";

/** How many records one read of the stored latest changes covers (`latestRows`), and rows one of all their changes (`readLogged`). */
const LATEST_BATCH = 500;

/**
 * How many changes a record synced field by field may have in the log when it is written: past that they are put together
 * as one. A push and a pull read all of them, and the one who writes a record would else set how long that takes.
 */
const MAX_LOGGED = 200;

/**
 * How much (characters of JSON) the changes of one push may add to what was sent, of records it has changed before. A merge
 * is told, and stored as, the whole record, `stamp` looks at all of it, and what is hidden from a client is stored with each
 * of its changes, however little that sets: a small push of many changes of one large record would else fill the memory and
 * the log, or keep the server busy for minutes. (A `SyncBackend` pushes one change of each record at a time.)
 */
const MAX_REPEATED = 16 * 1024 * 1024;

/** How long (ms) this goes on without anybody else having a turn (`turns`), give or take one step. */
const TURN_MS = 25;

/** A record of the log, by the version of the change it stands at. */
type Standing = Pick<SyncChange, "model" | "uuid" | "version">;

/** The filter for the partition a pull is scoped to (`null`: the whole log). */
type Scope = ReturnType<typeof eq> | null;

/** A stored changelog row — one per accepted change (append-only). */
interface ChangeRow {
  uuid: string;
  seq: number;
  srcModel: string;
  srcUuid: string;
  kind: "saved" | "removed";
  record: JsonObject | null;
  version: string;
  fieldVersions: Record<string, string> | null;
  /**
   * The version this change replaced, for a change taken by compare and set (`""`: it created the record). For one that was
   * judged, the change it was stored on (`guard`).
   */
  parent?: string | null;
  /** Its partition (`partition`). */
  part?: string | null;
}

/** What the log keeps of a change taken by compare and set besides the change. */
interface Taken {
  /** The version it replaced (`ChangeRow.parent`). */
  parent: string;
  /** The version its client pushed it under, where it is stored under another: merged, or restamped (`pushedRow`). */
  pushed?: string;
}

/** What the log has of a record, and the rows it was read from where that took all of them. */
interface Read {
  record: LoggedRecord;
  rows: Array<Pick<ChangeRow, "uuid" | "version">>;
}

/** A row of the log, with the version it was pushed under where that was asked for and is another. */
type Logged = ChangeRow & { pushed?: string };

/**
 * The uuid of the row that says under which version the change numbered `seq` was pushed. It is a row of its own, with a
 * number below zero as the log's own has (`FORGOTTEN`): a build of before it passes over that, and a database whose schema
 * the application keeps needs no other column.
 */
const pushedRow = (seq: number): string => `-${seq}.5`;
/** What such a row has as its record, under the model `""`. */
const pushedKey = ({ model, uuid }: Pick<SyncChange, "model" | "uuid">): string => `${encodeURIComponent(model)}/${uuid}`;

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
 * every client still ends on the higher version (last-write-wins on pull). Not those that are judged
 * (`SyncPushOptions.judge`) or that compare and set: of two on the same state of a record one is stored,
 * and the other looked at again.
 *
 * `compact()` removes the changes later ones of the same record make obsolete, and removals past a given age.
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
  private readonly stamp: BackendSyncTargetOptions["stamp"];
  private readonly beforeCommit: BackendSyncTargetOptions["beforeCommit"];
  private readonly partition: BackendSyncTargetOptions["partition"];
  private readonly allOrNothing: BackendSyncTargetOptions["atomic"];
  private readonly backend: Backend;
  private readonly changelogModel: string;
  private readonly nodeId: string;

  constructor(backend: Backend, options: BackendSyncTargetOptions = {}) {
    this.compareAndSet = options.compareAndSet ?? false;
    this.merge = options.merge;
    this.nodeId = options.nodeId ?? "server";
    this.clock = new HybridLogicalClock(this.nodeId);
    this.stamp = options.stamp;
    this.beforeCommit = options.beforeCommit;
    this.partition = options.partition;
    this.allOrNothing = options.atomic;
    this.backend = backend;
    this.changelogModel = options.changelogModel ?? "__sync_changes__";
    // Another process may append to the same store: its changes are never on this one's feed, so nothing is cached.
    const orm = new RepositoryManager({ backend, readThrough: true });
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
        fieldVersions: json<Record<string, string> | null>(),
        parent: nullable(text()),
        part: nullable(text({ index: true }))
      },
      // Two processes taking a change from the same version of one record: the second commit fails and
      // that push is tried again against what the first stored (compare and set across processes).
      indexes: [{ name: "parent", fields: ["srcModel", "srcUuid", "parent"], unique: true, where: isNotNull("parent") }]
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
        this.sequence = this.orm.sequence(this.sequenceName, { start: Math.max(0, row?.seq ?? 0, (await this.forgotten()).upTo) + 1 });
        if (this.partition && row && row.seq > 0) await this.placeRemovals(row.seq);
      })();
      this.ready.catch(() => (this.ready = null));
    }
    return this.ready;
  }

  /**
   * Up to 3.0.0-rc.9 `partition.of` was given a removal without the record it removes, and had no partition to name, or
   * one that nobody pulls: those who hold the record never heard of it. Each such removal gets the partition its record was
   * last saved in, which is how they got that. (Letting them through to every partition instead would tell each of all the
   * others' removed uuids, and again with every session.) A client hears of them when it next pulls from the beginning.
   *
   * The log's own row says up to which number (at most `top`) they were looked at. From there on only those without a
   * partition are: a server of that build may still run beside this one.
   */
  private async placeRemovals(top: number): Promise<void> {
    const [own] = (await this.changes.all().filter(eq("uuid", FORGOTTEN)).list()) as unknown as ChangeRow[];
    const placed = own?.record?.placed as number | undefined;
    const read = async (where: ReturnType<typeof and>, end?: number): Promise<ChangeRow[]> => {
      const project = ["uuid", "seq", "srcModel", "srcUuid", "part"];
      const paging = { start: 0, ...(end === undefined ? {} : { end }) };
      const order = [{ property: "seq", descending: false }];
      const plan = { model: this.changelogModel, where: where.serialize(), order, paging, project };
      return (await this.backend.query(plan, SYSTEM_CONTEXT)) as unknown as ChangeRow[];
    };
    for (let after = placed ?? 0; ; ) {
      const later = and(eq("kind", "removed"), gt("seq", after));
      const removals = await read(placed === undefined ? later : and(later, isNull("part")), LATEST_BATCH);
      const saves = new Map<string, ChangeRow[]>();
      for (const [model, named] of batches(removals.map(({ srcModel, srcUuid }) => ({ model: srcModel, uuid: srcUuid })), null)) {
        for (const save of await read(and(named, eq("kind", "saved")))) {
          const key = recordKey({ model, uuid: save.srcUuid });
          saves.set(key, [...(saves.get(key) ?? []), save]);
        }
      }
      const byPart = new Map<string, string[]>();
      for (const { uuid, seq, srcModel, srcUuid, part } of removals) {
        const before = saves.get(recordKey({ model: srcModel, uuid: srcUuid }))?.filter((save) => save.seq < seq);
        const was = before?.pop()?.part ?? null;
        if (was !== null && was !== (part ?? null)) byPart.set(was, [...(byPart.get(was) ?? []), uuid]);
      }
      for (const [part, uuids] of byPart) await this.changes.patchWhere(inList("uuid", uuids), { part } as never);
      const done = removals.length < LATEST_BATCH;
      if (removals.length) after = removals[removals.length - 1]!.seq;
      if (done && placed === undefined) after = Math.max(after, top);
      if (after > (placed ?? 0)) await this.noteOwn({ record: { placed: after } });
      if (done) return;
    }
  }

  /** Set fields of the log's own row (`FORGOTTEN`), where `where` holds of it. */
  private async noteOwn(values: Partial<ChangeRow>, where?: ReturnType<typeof lt>): Promise<void> {
    await this.changes.create({ ...OWN_ROW } as never, { onConflict: "ignore" });
    const own = eq("uuid", FORGOTTEN);
    await this.changes.patchWhere(where ? and(own, where) : own, values as never);
  }

  async pull(cursor: SyncCursor | null, ctx: Context, options?: SyncPullOptions): Promise<SyncPullResult> {
    await this.ensureReady();
    const scope = this.partition ? this.partition.scope(ctx) : null;
    const inScope = scope === null ? null : eq("part", scope);
    const limit = options?.limit !== undefined && options.limit > 0 ? options.limit : undefined;
    const { upTo: forgotten } = await this.forgotten();
    // A first pull of a compare-and-set log: each record's current change, not its whole history.
    let at: Cursor = cursor ? readCursor(cursor) : { seq: 0, gaps: [], first: this.compareAndSet, forgotten };
    // How far the client had every removal: by its cursor, or by what it says it holds. (A client that says
    // nothing doesn't know of starting over.)
    const before = cursor ? at : options?.holds === undefined ? null : readCursor(options.holds);
    const reset = before && forgotten > Math.max(before.seq, before.forgotten) ? { reset: true } : {};
    const answered = async (rows: ChangeRow[], hasMore: boolean, next: Cursor): Promise<SyncChange[]> =>
      options?.merged ? this.mergedPage(rows, hasMore ? next.seq : null, inScope) : rows.map(toChange);
    if (!at.first) {
      const { rows, hasMore, next } = await this.page(at, limit, inScope, ctx);
      return { changes: await answered(rows, hasMore, next), cursor: writeCursor(next), ...(hasMore ? { hasMore } : {}), ...reset };
    }
    const current: ChangeRow[] = [];
    let span = limit ?? SPAN;
    for (let spans = 1; ; spans++) {
      const room = limit === undefined ? Infinity : limit - current.length;
      const { rows, hasMore, next } = await this.currentIn(at, span, room, inScope, ctx);
      current.push(...rows);
      at = next;
      if (!hasMore) return { changes: await answered(current, hasMore, at), cursor: writeCursor({ ...at, first: false }), ...reset };
      if (limit !== undefined && (current.length >= limit || spans === MAX_SPANS)) {
        return { changes: await answered(current, hasMore, at), cursor: writeCursor(at), hasMore, ...reset };
      }
      if (rows.length < span / 2) span = Math.min(span * 4, Math.max(span, MAX_SPAN));
    }
  }

  /**
   * The records' current changes among the `span` numbers past a cursor and those it awaits (at most
   * `room`), and the cursor after them. A replaced change is left out: the one that replaced it is in the
   * log, and so on this pull's way.
   */
  private async currentIn(from: Cursor, span: number, room: number, inScope: Scope, ctx: Context): Promise<{ rows: ChangeRow[]; hasMore: boolean; next: Cursor }> {
    const now = Date.now();
    const waiting = from.gaps.filter((gap) => now - gap.since < this.gapTimeoutMs);
    const { top, numbers, settled } = await this.numbersTaken(from.seq, waiting, ctx, span);
    let end = Math.min(from.seq + span, Math.max(top, from.seq));
    const past = and(gt("seq", from.seq), lte("seq", end));
    const wanted = waiting.length ? or(past, inList("seq", waiting.map((gap) => gap.seq))) : past;
    const within = this.changes.all().filter(inScope ? and(wanted, inScope) : wanted);
    // The newest whole-record change of each record here, picked by the store, and each field-level one:
    // clients merge those.
    const newest = (await within
      .filter(eq("fieldVersions", NO_VERSIONS))
      .sort("version", true)
      .topPerGroup(1, { partitionBy: ["srcModel", "srcUuid"] })) as unknown as ChangeRow[];
    const fieldLevel = (await within.filter(neq("fieldVersions", NO_VERSIONS)).list()) as unknown as ChangeRow[];
    const highest = await this.highestVersions(newest.map(toChange), inScope);
    const isCurrent = (row: ChangeRow): boolean => row.version >= (highest.get(`${row.srcModel}\u0000${row.srcUuid}`) ?? "");
    let rows = [...newest.filter(isCurrent), ...fieldLevel].sort((a, b) => a.seq - b.seq);
    let hasMore = end < top;
    const later = new Set<number>();
    if (rows.length > room) {
      for (const row of rows.slice(room)) later.add(row.seq);
      rows = rows.slice(0, room);
      end = Math.max(from.seq, rows[rows.length - 1]!.seq);
      hasMore = true;
    }
    const found = new Set([...numbers, ...[...newest, ...fieldLevel].map((row) => row.seq)].filter((seq) => !later.has(seq)));
    return { rows, hasMore, next: { ...from, seq: end, gaps: gapsAfter(from.seq, end, settled, found, waiting, now) } };
  }

  /** The log's changes past a cursor (at most `limit`), those of the numbers it awaits included, and the cursor after them. */
  private async page(from: Cursor, limit: number | undefined, inScope: Scope, ctx: Context): Promise<{ rows: ChangeRow[]; hasMore: boolean; next: Cursor }> {
    const now = Date.now();
    const waiting = from.gaps.filter((gap) => now - gap.since < this.gapTimeoutMs);
    // In a partition, the numbers the others hold are no gap: read as numbers alone, and before the rows. A
    // change of this partition committed in between is then a row of this page or an awaited number.
    const taken = inScope ? await this.numbersTaken(from.seq, waiting, ctx) : { numbers: [], settled: from.seq };
    const after = gt("seq", from.seq);
    const wanted = waiting.length ? or(after, inList("seq", waiting.map((gap) => gap.seq))) : after;
    const query = this.changes
      .all()
      .filter(inScope ? and(wanted, inScope) : wanted)
      .sort("seq");
    const page = limit === undefined ? { items: await query.list(), hasMore: false } : await query.page({ limit });
    const rows = page.items as unknown as ChangeRow[];
    // Numbers past a page that was cut are the next page's.
    const end = page.hasMore && rows.length ? rows[rows.length - 1]!.seq : Infinity;
    const found = new Set(rows.map((row) => row.seq));
    for (const seq of taken.numbers) if (seq <= end) found.add(seq);
    let seq = from.seq;
    for (const number of found) if (number > seq) seq = number;
    return { rows, hasMore: page.hasMore, next: { ...from, seq, gaps: gapsAfter(from.seq, seq, taken.settled, found, waiting, now) } };
  }

  /**
   * The log's highest number, and as far as changes hold them: the numbers past `from` (the next `span`)
   * that may not be settled yet, and the awaited ones.
   */
  private async numbersTaken(from: number, waiting: Cursor["gaps"], ctx: Context, span = Infinity): Promise<{ top: number; numbers: number[]; settled: number }> {
    const read = (where: { serialize(): ExpressionNode }, order: SortKey[] = [], end?: number): Promise<string[]> =>
      this.backend.queryUuids({ model: this.changelogModel, where: where.serialize(), order, paging: { start: 0, ...(end === undefined ? {} : { end }) } }, ctx);
    // A row's uuid is its number.
    const top = Number((await read(all(), [{ property: "seq", descending: true }], 1))[0] ?? 0);
    const settled = Math.max(from, top - UNSETTLED);
    const numbers: string[] = [];
    if (settled < Math.min(top, from + span)) numbers.push(...(await read(span === Infinity ? gt("seq", settled) : and(gt("seq", settled), lte("seq", from + span)))));
    if (waiting.length) numbers.push(...(await read(inList("seq", waiting.map((gap) => gap.seq)))));
    return { top, numbers: numbers.map(Number), settled };
  }

  /**
   * A page's changes, the last field-level one of each record as the record stands by all the log has of it
   * (`SyncPullOptions.merged`). One that another past the page's end (`end`, where more follows) comes after is left
   * to that one: a first pull would otherwise read a record's whole history again with each page that has some of it.
   */
  private async mergedPage(rows: readonly ChangeRow[], end: number | null, inScope: Scope): Promise<SyncChange[]> {
    const changes = rows.map(toChange);
    const last = new Map<string, SyncChange>();
    for (const change of changes) if (change.fieldVersions) last.set(recordKey(change), change);
    if (last.size && end !== null) {
      const log = this.changes as unknown as Repository<{ srcUuid: ReturnType<typeof text> }>;
      for (const [model, named] of batches([...last.values()], inScope)) {
        const later = await log.all().filter(and(named, gt("seq", end), neq("fieldVersions", NO_VERSIONS))).groupBy("srcUuid", (a) => ({ changes: a.count() }));
        for (const { key } of later) last.delete(recordKey({ model, uuid: String(key) }));
      }
    }
    const logged = await this.readLogged([...last.values()]);
    return changes.flatMap((change) => {
      if (!change.fieldVersions) return [change];
      const standing = last.get(recordKey(change)) === change ? logged.get(recordKey(change))?.record.standing : null;
      return standing ? [standing] : [];
    });
  }

  async standing(records: ReadonlyArray<Pick<SyncChange, "model" | "uuid">>, _ctx: Context): Promise<SyncChange[]> {
    await this.ensureReady();
    return [...(await this.readLogged(records)).values()].flatMap(({ record }) => record.parts());
  }

  /**
   * What the log has of these records, by `recordKey`; `latest`: the stored change with the highest version of each. Of a
   * record saved as a whole that is all there is to know, with the save before it for a removal; only those synced field by
   * field are read as a whole, a page at a time.
   */
  private async readLogged(
    records: ReadonlyArray<Pick<SyncChange, "model" | "uuid">>,
    latest?: ReadonlyMap<string, ChangeRow>
  ): Promise<Map<string, Read>> {
    const out = new Map<string, Read>();
    const top = [...(latest ?? (await this.latestRows(records))).values()].map(toChange);
    const removals = top.filter((change) => change.kind === "removed");
    const saves = removals.length ? await this.latestRows(removals, eq("kind", "saved")) : new Map<string, ChangeRow>();
    const byField: SyncChange[] = [];
    for (const change of top) {
      const row = change.kind === "removed" ? saves.get(recordKey(change)) : undefined;
      const save = row ? toChange(row) : change;
      if (save.fieldVersions) byField.push(save);
      out.set(recordKey(change), { record: new LoggedRecord(save.fieldVersions ? [] : new Set([save, change])), rows: [] });
    }
    const turn = turns();
    const readFrom = async (some: readonly SyncChange[], after: number): Promise<void> => {
      for (const [model, named, of] of batches(some, null)) {
        const page = await this.changes.all().filter(and(named, gt("seq", after))).sort("seq").page({ limit: LATEST_BATCH });
        const rows = page.items as unknown as ChangeRow[];
        for (const row of rows) {
          const read = out.get(recordKey({ model, uuid: row.srcUuid }))!;
          read.record.add(toChange(row));
          read.rows.push({ uuid: row.uuid, version: row.version });
        }
        await turn();
        if (!page.hasMore) continue;
        // Of fewer records at a time from here on: the store sorts all there is of them for each page.
        const half = Math.ceil(of.length / 2);
        for (const part of [of.slice(0, half), of.slice(half)]) await readFrom(part, rows[rows.length - 1]!.seq);
      }
    };
    await readFrom(byField, 0);
    return out;
  }

  async latest(model: string, uuid: string, _ctx: Context): Promise<SyncChange | null> {
    await this.ensureReady();
    const row = (await this.latestRows([{ model, uuid } as SyncChange])).get(`${model}\u0000${uuid}`);
    return row ? toChange(row) : null;
  }

  atomic(ctx: Context): boolean {
    return this.allOrNothing?.(ctx) ?? false;
  }

  async push(changes: SyncChange[], ctx: Context, options?: SyncPushOptions): Promise<SyncPushResult> {
    // Serialize pushes: seq assignment + the read-then-append conflict check must not interleave.
    return this.alone(() => this.applyPushFitting(changes.map(withTombstone), ctx, options?.judge));
  }

  /** (Not where a subclass, or a wrapper, has a `push` of its own: that may not hand the judge on.) */
  get judges(): boolean {
    return this.push === BackendSyncTarget.prototype.push;
  }

  /** Run `fn` while no push of this process, and nothing else that runs here, goes on. */
  private alone<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.pushChain.then(fn);
    // Keep the chain alive even if this one throws, so a later push isn't blocked forever.
    this.pushChain = run.catch(() => undefined);
    return run;
  }

  /**
   * A push whose writes (`beforeCommit`) don't fit a unique key of the application's: what fits is stored, in as many
   * commits as it takes, and a change that doesn't is refused, as one the model or the policy refuses. Failing the
   * whole push instead would leave its client pushing the same changes for good.
   */
  private async applyPushFitting(changes: SyncChange[], ctx: Context, judge?: SyncJudge): Promise<SyncPushResult> {
    const answers: SyncPushResult[] = [];
    let refused: Array<{ change: SyncChange; fields: readonly string[] }> = [];
    const take = async (part: SyncChange[]): Promise<void> => {
      try {
        answers.push(await this.applyPushTrying(part, ctx, judge));
      } catch (error) {
        if (!(error instanceof UniqueConstraintError) || error.model === this.changelogModel) throw error;
        if (this.atomic(ctx)) throw refusing(error, await this.refusedWhole(part, error.fields));
        if (part.length === 1) return void refused.push({ change: part[0]!, fields: error.fields });
        const half = part.length >> 1;
        await take(part.slice(0, half));
        await take(part.slice(half));
      }
    };
    // Again for those refused as long as others go in: one of them may have given up the value another takes. From the
    // other end each time, as a row of records that hand theirs on may come in either order. (In the worst one each time
    // round takes one more record, and all that is pushed here waits: so not without end.)
    const until = Date.now() + FITTING_MS;
    for (let left = changes, round = 1; ; round++) {
      refused = [];
      await take(left);
      if (!refused.length || refused.length === left.length || (round > 1 && Date.now() > until)) break;
      const of = new Map<string, SyncChange[]>(); // those of one record stay in their order
      for (const { change } of refused) of.set(recordKey(change), [...(of.get(recordKey(change)) ?? []), change]);
      left = [...of.values()].reverse().flat();
    }
    if (answers.length === 1 && !refused.length) return answers[0]!;
    const rejected = answers.flatMap((answer) => answer.rejected ?? []);
    for (const { change, fields } of refused) {
      const { model, uuid } = change;
      const message = `Another record has its value of a unique key (${fields.join(", ")}).`;
      rejected.push({ model, uuid, code: "UNIQUE_CONSTRAINT", message, current: await this.latest(model, uuid, ctx) });
    }
    const merged = answers.flatMap((answer) => answer.merged ?? []);
    return {
      acknowledged: answers.flatMap((answer) => answer.acknowledged),
      conflicts: answers.flatMap((answer) => answer.conflicts),
      ...(rejected.length ? { rejected } : {}),
      ...(merged.length ? { merged } : {})
    };
  }

  /** What each change of an all-or-nothing push is refused with, some of which don't fit a unique key: the store doesn't say which. */
  private async refusedWhole(changes: readonly SyncChange[], fields: readonly string[]): Promise<SyncRejection[]> {
    const stored = await this.latestRows(changes);
    const which = changes.length === 1 ? "The change" : `One of this push's ${changes.length} changes`;
    const message = `${which} has another record's value of a unique key (${fields.join(", ")}); none was stored.`;
    return changes.map((change) => {
      const row = stored.get(recordKey(change));
      return { model: change.model, uuid: change.uuid, code: "UNIQUE_CONSTRAINT", message, current: row ? toChange(row) : null };
    });
  }

  /** A push, again from a fresh read when another process stored a change of one of its records first. */
  private async applyPushTrying(changes: SyncChange[], ctx: Context, judge?: SyncJudge): Promise<SyncPushResult> {
    const until = Date.now() + TRY_MS;
    let stood = "";
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.applyPush(changes, ctx, judge);
      } catch (error) {
        // Only the log's own guard: for a unique key of the application's (beforeCommit) see `applyPushFitting`.
        if (!(error instanceof UniqueConstraintError) || error.model !== this.changelogModel) throw error;
        // Where nobody has stored anything of these records since it last failed, it fails for something else, again and
        // again, and all that is pushed here waits for it.
        const before = stood;
        stood = JSON.stringify([...(await this.latestRows(changes, null, "seq"))].map(([key, { seq }]) => [key, seq]));
        if (attempt >= MIN_TRIES && (stood === before || Date.now() > until)) throw error;
        // Not longer with each loss: that would leave the race to the others, who don't wait.
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 15));
      }
    }
  }

  private async applyPush(changes: SyncChange[], ctx: Context, judge?: SyncJudge): Promise<SyncPushResult> {
    await this.ensureReady();
    const acknowledged: string[] = [];
    const conflicts: SyncChange[] = [];
    const rejected: SyncRejection[] = [];
    const merged: SyncChange[] = [];
    const accepted: SyncChange[] = [];
    // Changes of an earlier push of this client whose answer it didn't get.
    const known: SyncChange[] = [];
    // What is noted of each compare-and-set change, by its place in `accepted`.
    const notes = new Map<number, Taken>();

    // The latest version per record so far, including this batch's own accepted changes.
    const latest = new Map<string, string>();
    // The change each record stands at after this batch's accepted changes (compare and set).
    const standing = new Map<string, SyncChange>();
    // A change is to be stored on just what its judge was told: what is last of its record (`guard`) is read before the rest.
    const last = judge ? await this.latestRows(changes, null, "seq") : undefined;
    // The stored latest change of every record named, read in one query per model.
    const stored = await this.latestRows(changes);
    const logged = judge || this.stamp ? await this.readLogged(changes, stored) : undefined;
    // Read after those: a removal another process dropped before they were read is told of here.
    const { version: isGoneBy } = await this.forgotten();
    let forgotten = isGoneBy;
    // Field-level changes made without knowing of a stored removal, which some of them beat.
    const unaware: SyncChange[] = [];
    // Changes without a base that are stored as something else than they were sent.
    const altered: SyncChange[] = [];
    // Records of which a field-level change came again that had been stored.
    const again = new Set<LoggedRecord>();
    // The records of the changes so far, and how much more than was sent those after a record's first came to (`MAX_REPEATED`).
    const named = new Set<string>();
    let repeated = 0;
    const sizeOf = (record: JsonObject | undefined): number => JSON.stringify(record ?? null).length;
    const addsTo = ({ record }: SyncChange, whole: JsonObject | undefined): void => {
      repeated += Math.max(0, sizeOf(whole) - sizeOf(record));
    };
    const refuse = ({ model, uuid }: SyncChange, why: Pick<SyncRejection, "code" | "message">, current?: SyncChange | null): void =>
      void rejected.push({ model, uuid, ...why, ...(current === undefined ? {} : { current }) });
    const turn = turns();
    for (const sent of changes) {
      await turn();
      const key = recordKey(sent);
      const isRepeated = named.has(key);
      named.add(key);
      if (isRepeated && repeated >= MAX_REPEATED) {
        const message = `This push has more changes of ${sent.model} ${JSON.stringify(sent.uuid)} than one may; push the rest separately.`;
        refuse(sent, { code: "TOO_MANY_CHANGES", message });
        continue;
      }
      const record = logged?.get(key)?.record ?? new LoggedRecord();
      if (logged && !logged.has(key)) logged.set(key, { record, rows: [] });
      const unknown = sent.version <= forgotten && !stored.has(key) && !standing.has(key);
      let change = unknown ? this.pastForgotten(sent, forgotten) : sent;
      if (unknown) forgotten = change.version; // another one of this push is past it
      if (judge) {
        const verdict = judge(change, record);
        if (!verdict) {
          conflicts.push(record.standing!); // its removal
          continue;
        }
        if ("code" in verdict) {
          refuse(change, verdict);
          continue;
        }
        change = verdict;
      }
      if (this.compareAndSet && change.base !== undefined && !change.fieldVersions) {
        const row = stored.get(key);
        const current = standing.get(key) ?? (row ? toChange(row) : null);
        const sees = (base: SyncChange): boolean => !judge || !("code" in (judge(base, record, "base") ?? base));
        const outcome = await this.compareAndSetOne(change, current, sees);
        if (isRepeated) addsTo(sent, outcome.kind === "merged" || outcome.kind === "refused" ? current?.record : change.record);
        if (outcome.kind === "refused") {
          refuse(change, { code: "STALE_BASE", message: outcome.message }, current);
          continue;
        }
        if (outcome.kind === "known") {
          // Pushed before, and the answer was lost: answered again as it was taken (and stamped, or merged) then.
          if (this.stamp || outcome.base !== undefined) merged.push({ ...outcome.change, base: outcome.base ?? change.base });
          else acknowledged.push(change.uuid);
          known.push(change);
          continue;
        }
        const { base: _base, baseRecord: _baseRecord, ...taken } = outcome.change;
        const verdict = judge && outcome.kind === "merged" ? judge(taken, record, "merged") : taken;
        if (!verdict || "code" in verdict) {
          refuse(change, verdict ?? { code: "STALE_BASE", message: "It comes to nothing with what the record is now." }, current);
          continue;
        }
        let entry: SyncChange = taken;
        if (this.stamp && entry.kind === "saved" && entry.record) {
          const record = await this.stamp({ ours: change, record: entry.record, current, ctx });
          entry = { ...entry, record: { ...record, uuid: entry.uuid, [VERSION_FIELD]: entry.version } };
        }
        notes.set(accepted.length, { parent: current?.version ?? "", ...(entry.version === sent.version ? {} : { pushed: sent.version }) });
        accepted.push(entry);
        record.add(entry);
        standing.set(key, entry);
        latest.set(key, entry.version);
        if (outcome.kind === "as-is" && entry === taken && entry.version === sent.version) acknowledged.push(change.uuid);
        else merged.push({ ...entry, base: outcome.kind === "merged" ? current!.version : change.base });
        continue;
      }
      // Field-level changes are never a whole-record conflict — a concurrent edit to a *different*
      // field must survive. Append + acknowledge; clients merge per-field on pull (matches the reference).
      const current = change.fieldVersions ? null : stored.get(key);
      const version = latest.get(key) ?? current?.version;
      if (unknown && change.kind === "removed") {
        // Nothing of the record is left to remove. Stored past what the log has forgotten, it would beat every edit until then.
        // (Its device may have the record as another made it anew meanwhile: that was removed by then, too.)
        acknowledged.push(change.uuid);
        known.push(change);
        altered.push(withTombstone({ model: sent.model, uuid: sent.uuid, kind: "removed", version: isGoneBy }));
      } else if (change.fieldVersions && change.kind === "saved" && record.covers(change)) {
        // Nothing of it is new here: it was pushed before, and the answer was lost.
        acknowledged.push(change.uuid);
        known.push(change);
        if (record.standing!.version !== change.version) again.add(record);
      } else if (change.fieldVersions || version === undefined || change.version > version) {
        if (isRepeated) addsTo(sent, this.stamp && change.fieldVersions && change.kind === "saved" ? record.made(change) : change.record);
        const entry = await this.stampedAlone(change, record, standing.get(key) ?? (current ? toChange(current) : null), ctx);
        if (!entry.fieldVersions) latest.set(key, entry.version);
        acknowledged.push(entry.uuid);
        accepted.push(entry);
        record.add(entry);
        if (entry.version !== sent.version) altered.push(entry);
        if (!entry.fieldVersions) standing.set(key, entry);
        else if (stored.get(key)?.kind === "removed" && isUnaware(entry, stored.get(key)!)) unaware.push(entry);
      } else {
        // Beaten by the stored change, or by one earlier in this batch.
        const winner = current && current.version === version ? toChange(current) : [...accepted].reverse().find((a) => `${a.model}\u0000${a.uuid}` === key)!;
        const stamped = this.stamp && winner.version === hlcInPlace(change.version, this.nodeId);
        if (stamped || winner.version === change.version) {
          // The very change, from a push whose answer was lost: nothing beat it, nor the others of an all-or-nothing push.
          acknowledged.push(change.uuid);
          known.push(change);
          if (stamped) altered.push(winner);
        } else conflicts.push(winner);
      }
    }
    if ((rejected.length || conflicts.length) && accepted.length && this.atomic(ctx)) {
      // All or nothing: the changes that would have gone through are refused too, and nothing is stored.
      const refusedKeys = new Set([...rejected, ...conflicts, ...known].map((change) => `${change.model}\u0000${change.uuid}`));
      for (const change of changes) {
        const key = `${change.model}\u0000${change.uuid}`;
        if (refusedKeys.has(key)) continue;
        refusedKeys.add(key);
        const row = stored.get(key);
        rejected.push({ model: change.model, uuid: change.uuid, code: "NOT_APPLIED", message: "Another change of this push was refused; none was stored.", current: row ? toChange(row) : null });
      }
      // Those stored before are answered as they would be alone (`stamp`: as they were stamped).
      const before = new Set(known.map(recordKey));
      const stamped = merged.filter((change) => before.has(recordKey(change)));
      const answered = new Set(stamped.map(recordKey));
      return {
        acknowledged: known.filter((change) => !answered.has(recordKey(change))).map((change) => change.uuid),
        conflicts: [...conflicts, ...altered.filter((change) => !accepted.includes(change))],
        rejected,
        ...(stamped.length ? { merged: stamped } : {})
      };
    }
    if (accepted.length) {
      const put = new Set(accepted.map(recordKey));
      const long = [...(logged ?? [])].filter(([key, { rows }]) => put.has(key) && rows.length > MAX_LOGGED).map(([, read]) => read);
      await this.append(accepted, notes, ctx, last && new Map([...last].map(([key, row]) => [key, guard(toChange(row), row.seq)])), long);
    }
    for (const record of again) altered.push(...record.parts().filter((part) => part.version === record.standing!.version));
    conflicts.push(...altered);
    if (unaware.length) {
      // Told as well: a record its device made anew has to be made past the removal. It is gone for everyone else where that
      // beats it, and mixed with what the one before it held where it doesn't. (Only its device can tell it from an edit.)
      const told = new Map(unaware.map((change) => [recordKey(change), toChange(stored.get(recordKey(change))!)]));
      // Another process may have dropped the removal while they were stored, and not them with it. It says so before
      // it reads what to drop: said by now, they are taken as of a record the log doesn't know; if not, it finds them.
      const { upTo, version } = await this.forgotten();
      const isLate = (change: SyncChange, removal: ChangeRow): boolean => change.version <= removal.version && removal.seq <= upTo;
      const late = unaware.filter((change) => isLate(change, stored.get(recordKey(change))!));
      if (late.length) await this.append(late.map((change) => this.pastForgotten(change, version)), new Map(), ctx);
      for (const change of late) told.delete(recordKey(change));
      for (const removal of told.values()) conflicts.push(removal);
    }
    return { acknowledged, conflicts, ...(rejected.length ? { rejected } : {}), ...(merged.length ? { merged } : {}) };
  }

  /**
   * Log the changes, each with what `notes` has for its place, and tell the listeners. `guards`: what the first of each
   * record is to be stored on, for a push that was judged. The changes of the records `long` has are put together: what
   * their saves come to is logged as one change more, which every replica has already or can take, and those before go.
   */
  private async append(
    accepted: readonly SyncChange[],
    notes: ReadonlyMap<number, Taken>,
    ctx: Context,
    guards?: Map<string, string>,
    long: readonly Read[] = []
  ): Promise<void> {
    const whole = long.flatMap(({ record }) => record.parts().filter(({ kind, fieldVersions }) => kind === "saved" && fieldVersions));
    const logging = [...accepted, ...whole];
    // One block of numbers for the batch, from the store's sequence: no other process gets any of them.
    // Taken before the hook runs, so that nothing is waited for between its last write and the commit.
    const numbers = await this.sequence!.reserve(logging.length);
    const parts = this.partition ? await this.partitionsOf(logging, this.partition.of) : [];
    const rows = logging.flatMap((change, i) => {
      const [seq, taken] = [numbers[i]!, notes.get(i)];
      const parent = guards ? (guards.get(recordKey(change)) ?? "") : (taken?.parent ?? null);
      guards?.set(recordKey(change), guard(change, seq));
      const row = this.toRow(change, seq, parent, parts[i] ?? null);
      return taken?.pushed === undefined ? [row] : [row, this.toPushedRow(change, seq, taken.pushed)];
    });
    await this.commit(accepted, rows, ctx);
    // (Stored is the push by now, whatever becomes of this: the next one does it then.)
    const old = long.flatMap((read) => read.rows.filter(({ version }) => version !== read.record.removed?.version).map(({ uuid }) => uuid));
    if (old.length) await this.removeRows(old).catch(() => undefined);
    notifyAll(this.listeners, accepted);
  }

  /**
   * A change that names no base, as it is stored: with what the server sets (`stamp`). Its device has to take that over what
   * it holds, so it goes under a version just past the change's; the fields set, past any version they have.
   */
  private async stampedAlone(change: SyncChange, logged: LoggedRecord, current: SyncChange | null, ctx: Context): Promise<SyncChange> {
    if (!this.stamp || change.kind !== "saved" || !change.record) return change;
    const { fieldVersions } = change;
    const stands = fieldVersions ? new LoggedRecord(logged.parts()).standing : current;
    const made = fieldVersions ? logged.made(change)! : change.record;
    const record = await this.stamp({ ours: change, record: structuredClone(made), current: stands, ctx });
    const differs = (name: string): boolean => !sameValue(fieldOf(made, name) ?? null, fieldOf(record, name) ?? null);
    const set = [...new Set([...Object.keys(made), ...Object.keys(record)])].filter((name) => isData(name) && differs(name));
    if (!set.length) return change;
    const before = fieldVersions ? Object.values(versionsOf(made)) : [];
    const highest = before.reduce((a, b) => (b > a ? b : a), change.version);
    const version = (highest > change.version && hlcPast(highest, this.nodeId)) || hlcInPlace(highest, this.nodeId);
    if (!fieldVersions) return { ...change, version, record: { ...record, uuid: change.uuid, [VERSION_FIELD]: version } };
    const versions = { ...fieldVersions, ...Object.fromEntries(set.map((name) => [name, version])) };
    const kept = Object.entries(change.record).filter(([name]) => !set.includes(name));
    const own = Object.fromEntries([...kept, ...Object.entries(record).filter(([name]) => set.includes(name))]);
    return { ...change, version, fieldVersions: versions, record: { ...own, [VERSION_FIELD]: version, [FIELD_VERSIONS_FIELD]: versions } };
  }

  /**
   * The partition of each change: that of the record it leaves, or takes away. A change by itself doesn't tell it: a
   * removal has nothing of the record it is of, and a field-level one its device's value of a field others changed.
   */
  private async partitionsOf(
    changes: readonly SyncChange[],
    of: (change: SyncChange) => string | null
  ): Promise<Array<string | null>> {
    const tells = (change: SyncChange): boolean => change.kind === "saved" && !change.fieldVersions;
    const asked = changes.filter((change) => !tells(change));
    const logged = asked.length ? await this.readLogged(asked) : new Map<string, Read>();
    return changes.map((change) => {
      const record = logged.get(recordKey(change))?.record ?? new LoggedRecord();
      logged.set(recordKey(change), { record, rows: [] });
      record.add(change);
      if (tells(change)) return of(change);
      const { uuid, kind } = change;
      return of({ ...change, record: kind === "removed" ? { ...record.saved?.record, ...change.record, uuid } : record.saved!.record });
    });
  }

  /**
   * A change of a record the log doesn't know, from before removals it has forgotten: one of them may have been
   * of this record, and a device that still knows of it would take that for the later word, over this change
   * and any that follows it here. Taken here, it counts everywhere: it is stored under a version just past
   * them, and so are its fields.
   */
  private pastForgotten(change: SyncChange, forgotten: string): SyncChange {
    return restamped(change, hlcPast(forgotten, this.nodeId)!);
  }

  /**
   * Store the changes with the writes `beforeCommit` queues. The log's rows reach the backend's queue only
   * in the turn the flush takes it, so a flush another caller starts can't carry them (its failure would
   * drop them, and this push be answered as stored).
   */
  private async commit(accepted: readonly SyncChange[], rows: readonly JsonObject[], ctx: Context): Promise<void> {
    const { backend } = this;
    const store = StoreQueue.of(backend);
    const own = new Batch();
    if (this.beforeCommit) {
      // What it queues in this turn is kept off the queue as long as it goes on, so that no other caller's flush stores it
      // without the log. What it queues after an `await` can't be told from other callers' writes: then all go together.
      const writers = new Set(store.writers);
      let running: void | Promise<void> = undefined;
      const takeAll = () => store.claim(own, backend, (writer) => writers.has(writer)); // (another's may be the hook's own)
      try {
        running = store.within(own, backend, () => this.beforeCommit!(accepted, ctx));
        if (running !== undefined) await running; // (else the flush begins in this turn: see `Queueing.settled`)
      } catch (error) {
        if (running !== undefined) takeAll();
        store.discard(own, backend, error);
        throw error;
      }
      if (running !== undefined) {
        takeAll();
        await own.ready();
      }
    }
    // (Refused, it is as a whole: its client pushes it again.)
    await flushAlone(backend, () => rows.forEach((row) => backend.save(this.changelogModel, row, SYSTEM_CONTEXT)), SYSTEM_CONTEXT, own);
  }

  /**
   * A change that names its base, against the change the record stands at: taken as it is (its base is
   * the current version, or it creates a record that isn't there), restamped (it is, but its clock is
   * behind the stored version, which would otherwise keep standing), merged with what it missed, refused,
   * or known: the log has it already, from a push whose answer the client didn't get, or a later one of its device.
   * `base`: what a known one was made from there, if it was stored under another version than it was pushed with.
   * `sees`: whether its client may see what a merge starts from.
   */
  private async compareAndSetOne(
    change: SyncChange,
    current: SyncChange | null,
    sees: (base: SyncChange) => boolean
  ): Promise<
    | { kind: "as-is" | "restamped" | "merged"; change: SyncChange }
    | { kind: "known"; change: SyncChange; base?: string | null }
    | { kind: "refused"; message: string }
  > {
    if (current?.version === change.version) return { kind: "known", change: current };
    const gone = !current || current.kind === "removed" || current.record?.[TOMBSTONE_FIELD] === true;
    const follows = (current?.version ?? null) === change.base;
    const logged = follows ? [] : await this.loggedOf(change);
    const stored = logged.find((row) => row.version === change.version || row.pushed === change.version);
    if (stored?.version === change.version) return { kind: "known", change: toChange(stored) };
    if (stored) return { kind: "known", change: toChange(stored), base: await this.madeFrom(stored, change.base ?? null) };
    const node = hlcNode(change.version);
    /** The version its device gave a change it made; `""` for another's. */
    const madeAs = (row: Logged): string => [row.version, row.pushed ?? ""].find((version) => version && hlcNode(version) === node) ?? "";
    // Its device made it from an earlier one of its own, stored in the meantime in place of what that was made from, under a
    // version it hasn't been told.
    const inPlace = logged.find((row) => row.pushed !== undefined && row.parent === change.base);
    const before = inPlace && madeAs(inPlace) && madeAs(inPlace) < change.version ? inPlace : undefined;
    const from = before?.version ?? change.base ?? null;
    // What the same device has stored since: this is then a push it had given up on that arrives only now, and what it
    // changed is in the later one. Merged, it would undo that. (A creation's stamp tells nothing of when it was made.)
    const later = hlcIsEdit(change.version) && logged.find((row) => madeAs(row) > change.version && row.version !== change.base);
    if (later) return { kind: "known", change: toChange(later) };
    // It creates a record of a uuid whose last one was removed. (Not the one that was removed: that is known.)
    if (follows || from === current?.version || (from === null && gone)) {
      if (!current || change.version > current.version) return { kind: "as-is", change };
      return { kind: "restamped", change: this.stamped(change, change.record, current) };
    }
    const missed = `${change.model} ${JSON.stringify(change.uuid)} changed since version ${JSON.stringify(change.base)}`;
    if (!this.merge || !current) return { kind: "refused", message: `${missed}; push again from ${JSON.stringify(current?.version ?? null)}.` };
    let base: JsonObject | null = null;
    let removed: SyncChange | undefined;
    if (from !== null) {
      // (Not one its user can't have had: the record was another's then, or another record.)
      const row = logged.find((candidate) => candidate.version === from && (candidate.kind === "removed" || sees(toChange(candidate))));
      // A version the log doesn't hold: one this client pushed that was merged, and edited on meanwhile.
      const record = row ? (row.kind === "saved" ? row.record : null) : change.baseRecord;
      if (record === undefined) return { kind: "refused", message: `${missed}, and that version is no longer in the log to merge from.` };
      base = record && record[TOMBSTONE_FIELD] !== true ? record : null;
      if (base && !gone) removed = await this.removalSince(change, from);
    }
    const { model, uuid } = change;
    const record = await this.merge({ model, uuid, base, ours: change, theirs: current, ...(removed ? { removed } : {}) });
    if (!record) return { kind: "refused", message: `${missed}, and the two don't merge.` };
    return { kind: "merged", change: this.stamped(change, record, current) };
  }

  /**
   * What the log has of a change that doesn't follow the current one: the change itself, the ones at its base and in place
   * of that, and what its device has stored since.
   */
  private async loggedOf(change: SyncChange): Promise<Logged[]> {
    const { model, uuid, version, base } = change;
    const based = typeof base === "string" ? [eq("version", base), eq("parent", base)] : [];
    const since = based.length && hlcIsEdit(version) ? [and(gt("version", version), endsWith("version", hlcNode(version)))] : [];
    const rows = await this.listRows(and(eq("srcModel", model), eq("srcUuid", uuid), or(eq("version", version), ...based, ...since)));
    const inPlace = rows.filter((row) => row.parent && row.parent === base).map((row) => eq("uuid", pushedRow(row.seq)));
    const pushed = await this.pushedRows(change, or(eq("version", version), ...inPlace, ...since));
    const under = new Map(pushed.map((note) => [-note.seq, note.version]));
    const others = [...under.keys()].filter((seq) => !rows.some((row) => row.seq === seq));
    if (others.length) rows.push(...(await this.listRows(inList("uuid", others.map(String)))));
    return rows.map((row) => (under.has(row.seq) ? { ...row, pushed: under.get(row.seq)! } : row));
  }

  /** The rows that say under which versions changes of a record were pushed (`pushedRow`), those `where` holds of. */
  private pushedRows(change: SyncChange, where: ReturnType<typeof or>): Promise<ChangeRow[]> {
    return this.listRows(and(eq("srcModel", ""), eq("srcUuid", pushedKey(change)), where));
  }

  private async listRows(where: ReturnType<typeof and>): Promise<ChangeRow[]> {
    return (await this.changes.all().filter(where).list()) as unknown as ChangeRow[];
  }

  /** The latest removal of a record since the version `base`, if there was one. */
  private async removalSince(change: SyncChange, base: string): Promise<SyncChange | undefined> {
    const { model, uuid } = change;
    const rows = await this.listRows(and(eq("srcModel", model), eq("srcUuid", uuid), or(eq("kind", "removed"), eq("version", base))));
    // Or a version its device pushed, and the server stored under another.
    const own = rows.find((row) => row.version === base)?.seq;
    const from = own ?? -((await this.pushedRows(change, eq("version", base)))[0]?.seq ?? -Infinity);
    const since = rows.filter((row) => row.kind === "removed" && row.seq > from).sort((a, b) => b.seq - a.seq);
    return since[0] && toChange(since[0]);
  }

  /**
   * What a change stored under another version than it was pushed with was made from: the `base` it named, unless it was
   * merged with the change it replaced. One made in place of a removed record wasn't.
   */
  private async madeFrom({ srcModel, srcUuid, parent }: ChangeRow, base: string | null): Promise<string | null> {
    if (!parent || parent === base) return base;
    if (base !== null) return parent;
    const of = and(eq("srcModel", srcModel), eq("srcUuid", srcUuid), eq("version", parent), eq("kind", "removed"));
    return (await this.changes.all().filter(of).count()) ? null : parent;
  }

  /** `change` with `record` (a removal's tombstone when `undefined`), under a version past it and `current`. */
  private stamped(change: SyncChange, record: JsonObject | undefined, current: SyncChange): SyncChange {
    const version = this.clock.after(current.version > change.version ? current.version : change.version);
    const removed = change.kind === "removed" && record === change.record;
    // (With what its judge noted on it.)
    const notes = removed ? Object.entries(change.record ?? {}).filter(([name]) => isDerivedName(name)) : [];
    const body: JsonObject = removed
      ? { uuid: change.uuid, [VERSION_FIELD]: version, [TOMBSTONE_FIELD]: true, ...Object.fromEntries(notes) }
      : { ...(record ?? {}), uuid: change.uuid, [VERSION_FIELD]: version };
    if (!removed) delete body[TOMBSTONE_FIELD];
    return { model: change.model, uuid: change.uuid, kind: removed ? "removed" : "saved", record: body, version };
  }

  /**
   * The logged changes of one record, newest first (at most `limit`, before the change numbered
   * `before` when given): its history, as far as `compact()` has left it.
   */
  async history(model: string, uuid: string, options: { limit?: number; before?: number } = {}): Promise<Array<SyncChange & { seq: number }>> {
    await this.ensureReady();
    const mine = and(eq("srcModel", model), eq("srcUuid", uuid));
    const query = this.changes.all().filter(options.before === undefined ? mine : and(mine, lt("seq", options.before))).sort("seq", true);
    const rows = (options.limit ? (await query.page({ limit: options.limit })).items : await query.list()) as unknown as ChangeRow[];
    return rows.map((row) => ({ ...toChange(row), seq: row.seq }));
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
   * Remove the changes a client that pulls all the others doesn't need:
   * - one a whole-record change of the same record with a higher sequence and at least its version follows
   *   (a client behind both still gets the later one; one between them already has the earlier). A removal
   *   makes field-level changes obsolete only while it holds: one a later edit beat brings them back, as far
   *   as the record wasn't saved as a whole since.
   * - a field-level one every field of which later field-level changes hold a version at least as high of, and that isn't
   *   itself the latest.
   * - with `keepRemovalsMs`, removals older than that.
   * The latest state of every record is kept, a removal's tombstone included until then. Resolves how many
   * changes it removed. Safe while pushes and pulls go on.
   */
  async compact(options: CompactOptions = {}): Promise<number> {
    await this.ensureReady();
    // Newest first, one page at a time. Per record: the highest version of the whole-record changes seen, and of those
    // that save it, the field versions of the field-level ones kept, their highest version, and whether some are obsolete
    // if it is lower.
    interface Seen {
      whole?: string;
      save?: string;
      fields?: Map<string, string>;
      highest?: string;
      covered?: boolean;
    }
    const seen = new Map<string, Seen>();
    const obsolete: string[] = [];
    let before = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const older = this.changes.all().filter(and(gt("seq", -1), lt("seq", before))).sort("seq", true);
      const page = (await older.page({ limit: 1_000 })).items as unknown as ChangeRow[];
      if (!page.length) break;
      for (const row of page) {
        const key = `${row.srcModel}\u0000${row.srcUuid}`;
        const record = seen.get(key) ?? {};
        seen.set(key, record);
        const superseded = record.whole !== undefined && record.whole >= row.version;
        // Saved as a whole after it, it is something else since, and stays that where a later removal is beaten: what is
        // from before would else come back as the other's.
        const replaced = record.save !== undefined && record.save >= row.version;
        if (!row.fieldVersions) {
          if (superseded) obsolete.push(row.uuid);
          else record.whole = row.version;
          if (row.kind === "saved" && !replaced) record.save = row.version;
          continue;
        }
        if (replaced) {
          obsolete.push(row.uuid);
          continue;
        }
        const followed = row.version <= (record.highest ?? "");
        if (!followed) record.highest = row.version;
        const held = record.fields;
        const has = (field: string): string => held?.get(field) ?? held?.get(TOMBSTONE_FIELD) ?? "";
        if (followed && Object.entries(row.fieldVersions).every(([field, version]) => version <= has(field))) obsolete.push(row.uuid);
        else if (superseded) record.covered = true;
        else {
          const fields = (record.fields = held ?? new Map<string, string>());
          for (const [field, version] of Object.entries(row.fieldVersions)) {
            if (version > (fields.get(field) ?? "")) fields.set(field, version);
          }
        }
      }
      before = page[page.length - 1]!.seq;
    }
    await this.removeRows(obsolete.reverse()); // the oldest first: none is to outlast the one it is obsolete by
    const covered: Standing[] = [];
    for (const [key, { whole, highest, covered: some }] of seen) {
      const [model, uuid] = key.split("\u0000") as [string, string];
      if (some && whole! >= highest!) covered.push({ model, uuid, version: whole! });
    }
    const dropped = obsolete.length + (await this.drop(covered, (row, standing) => row.seq < standing.seq));
    return options.keepRemovalsMs === undefined ? dropped : dropped + (await this.forgetRemovals(Date.now() - options.keepRemovalsMs));
  }

  /**
   * Remove the removals from before `until` that still stand, with all that is left of their records. A change
   * doesn't say when it came in, only when it was made: the log's changes up to the first one made since
   * `until` are taken to be from before it. So a removal an offline device brings in late has its full time.
   */
  private async forgetRemovals(until: number): Promise<number> {
    const now = Date.now();
    const old: Standing[] = [];
    let upTo = 0;
    let version = "";
    for (let after = -1, ended = false; !ended; ) {
      const later = this.changes.all().filter(gt("seq", after)).sort("seq");
      const page = (await later.page({ limit: LATEST_BATCH })).items as unknown as ChangeRow[];
      if (!page.length) break;
      after = page[page.length - 1]!.seq;
      const recent = page.findIndex((row) => {
        const made = hlcMadeAt(row.version) ?? 0;
        return made >= until && made <= now;
      });
      ended = recent >= 0;
      // One without a time of its own can't be told to be old, nor one that says it is still to come: a record made from
      // now on goes past the versions of all these (`pastForgotten`), so none of them may be ahead.
      const past = ended ? page.slice(0, recent) : page;
      const removals = past.filter((row) => row.kind === "removed" && (hlcMadeAt(row.version) ?? until) < until);
      const standing = await this.latestRows(removals.map(toChange));
      for (const removal of removals) {
        if (standing.get(`${removal.srcModel}\u0000${removal.srcUuid}`)?.version !== removal.version) continue; // made again since
        old.push({ model: removal.srcModel, uuid: removal.srcUuid, version: removal.version });
        upTo = Math.max(upTo, removal.seq);
        if (removal.version > version) version = removal.version;
      }
    }
    if (!old.length) return 0;
    // Told first: a client that finds the removal gone must find this, whenever it asks, and so must a push. The
    // version before the number, which says that both are there.
    await this.noteOwn({ version }, lt("version", version));
    await this.noteOwn({ seq: -1 - upTo }, gt("seq", -1 - upTo));
    return this.drop(old, () => true);
  }

  /**
   * Remove those rows `which` names of the records whose change of the given version still stands: the log is
   * read again, since pushes went on when it was first, and none of this process does until they are gone.
   */
  private async drop(records: readonly Standing[], which: (row: ChangeRow, standing: ChangeRow) => boolean): Promise<number> {
    const versions = new Map(records.map(({ model, uuid, version }) => [`${model}\u0000${uuid}`, version]));
    let dropped = 0;
    for (const [model, named] of batches(records, null)) {
      dropped += await this.alone(async () => {
        const rows = (await this.changes.all().filter(named).list()) as unknown as ChangeRow[];
        const standing = new Map<string, ChangeRow>();
        for (const row of rows) if (row.version > (standing.get(row.srcUuid)?.version ?? "")) standing.set(row.srcUuid, row);
        const obsolete = rows.filter((row) => {
          const top = standing.get(row.srcUuid)!;
          return top.version === versions.get(`${model}\u0000${row.srcUuid}`) && which(row, top);
        });
        await this.removeRows(obsolete.map((row) => row.uuid));
        return obsolete.length;
      });
    }
    return dropped;
  }

  /** The number and the version up to which removals may be gone from the log (`forgetRemovals`); 0 and `""` for none. */
  private async forgotten(): Promise<{ upTo: number; version: string }> {
    const [row] = (await this.changes.all().filter(eq("uuid", FORGOTTEN)).list()) as unknown as ChangeRow[];
    return row ? { upTo: -1 - row.seq, version: row.version } : { upTo: 0, version: "" };
  }

  private async removeRows(uuids: readonly string[]): Promise<void> {
    for (let i = 0; i < uuids.length; i += LATEST_BATCH) await this.changes.removeWhere(inList("uuid", uuids.slice(i, i + LATEST_BATCH)));
  }

  /** The log's row for a change, under its sequence number, as its repository stores it. */
  private toRow(change: SyncChange, seq: number, parent: string | null, part: string | null): JsonObject {
    return this.encoded({
      uuid: `${seq}`,
      seq,
      srcModel: change.model,
      srcUuid: change.uuid,
      kind: change.kind,
      // in a compare-and-set log a stored record carries its change's version, also one pushed in-process (a client pushing
      // over the wire has it set by the SyncTargetAdapter)
      record: change.record ? (this.compareAndSet ? { ...change.record, [VERSION_FIELD]: change.version } : change.record) : null,
      version: change.version,
      fieldVersions: change.fieldVersions ?? null,
      parent,
      part
    });
  }

  /** The row that goes with a change stored under another version than it was `pushed` under. */
  private toPushedRow(change: SyncChange, seq: number, pushed: string): JsonObject {
    const own = { uuid: pushedRow(seq), seq: -seq, srcUuid: pushedKey(change), version: pushed };
    return this.encoded({ ...OWN_ROW, ...own, parent: null, part: null });
  }

  private encoded(row: ChangeRow): JsonObject {
    const stored: JsonObject = { uuid: row.uuid };
    for (const [name, property] of Object.entries(this.changes.properties) as Array<[keyof ChangeRow, { encode(value: unknown): JsonValue }]>) stored[name] = property.encode(row[name]);
    return stored;
  }

  /**
   * The stored change with the highest version of each record `changes` name (in a partition), by
   * `model\0uuid`: one read per model and 500 records (the newest row per record, cut in the store where
   * it can). `by`: "seq" for the one stored last.
   */
  private async latestRows(
    changes: ReadonlyArray<Pick<SyncChange, "model" | "uuid">>,
    inScope: Scope = null,
    by: "version" | "seq" = "version"
  ): Promise<Map<string, ChangeRow>> {
    const out = new Map<string, ChangeRow>();
    for (const [model, named] of batches(changes, inScope)) {
      const rows = (await this.changes
        .all()
        .filter(named)
        .sort(by, true)
        .topPerGroup(1, { partitionBy: "srcUuid" })) as unknown as ChangeRow[];
      for (const row of rows) out.set(`${model}\u0000${row.srcUuid}`, row);
    }
    return out;
  }

  /** The highest version among the whole-record changes of each record `changes` name (in a partition), by `model\0uuid`. */
  private async highestVersions(changes: readonly SyncChange[], inScope: Scope): Promise<Map<string, string>> {
    const log = this.changes as unknown as Repository<{ srcUuid: ReturnType<typeof text>; version: ReturnType<typeof text> }>;
    const out = new Map<string, string>();
    for (const [model, named] of batches(changes, inScope)) {
      const groups = await log.all().filter(and(named, eq("fieldVersions", NO_VERSIONS))).groupBy("srcUuid", (a) => ({ version: a.maxText("version") }));
      for (const { key, version } of groups) out.set(`${model}\u0000${key}`, version ?? "");
    }
    return out;
  }
}

/** For work whose length a client sets: awaited between its parts, it lets others have their turn once it has gone on for some time. */
function turns(): () => Promise<void> {
  let from = Date.now();
  return async () => {
    if (Date.now() - from < TURN_MS) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
    from = Date.now();
  };
}

/** Filters for the logged changes of the records `changes` name: per model, and `LATEST_BATCH` records at a time. */
function* batches<T extends Pick<SyncChange, "model" | "uuid">>(
  changes: readonly T[],
  inScope: Scope
): Generator<[model: string, named: ReturnType<typeof and>, of: T[]]> {
  const byModel = new Map<string, Map<string, T>>();
  for (const change of changes) {
    const records = byModel.get(change.model) ?? new Map<string, T>();
    records.set(change.uuid, change);
    byModel.set(change.model, records);
  }
  for (const [model, records] of byModel) {
    const all = [...records.values()];
    for (let at = 0; at < all.length; at += LATEST_BATCH) {
      const of = all.slice(at, at + LATEST_BATCH);
      const named = and(eq("srcModel", model), inList("srcUuid", of.map(({ uuid }) => uuid)));
      yield [model, inScope ? and(named, inScope) : named, of];
    }
  }
}

/**
 * What the change after this one of a record is stored on (`ChangeRow.parent`). No two can be stored on the same (a unique
 * key), so of two processes that judged a record by what it was, one is told that it is something else now. It is the
 * version, as compare and set has it; for a field-level change its number, as such a one may be stored twice, and for a
 * version that would pass for such a number, or for none (with `maxClockSkewMs: null` a client may send any).
 */
const guard = ({ fieldVersions, version }: SyncChange, seq: number): string =>
  fieldVersions || !version || version.startsWith("#") ? `#${seq}` : version;

function toChange(row: ChangeRow): SyncChange {
  // (A log up to 3.0.0-rc.12 may have removals without one.)
  return withTombstone({
    model: row.srcModel,
    uuid: row.srcUuid,
    kind: row.kind,
    record: row.record ?? undefined,
    version: row.version,
    fieldVersions: row.fieldVersions ?? undefined
  });
}

/**
 * What the next pull asks for again: the numbers past a cursor (from `settled` on) up to its new end that
 * no change holds yet (another process hasn't committed them), and the awaited ones that still don't turn up.
 */
function gapsAfter(from: number, end: number, settled: number, found: ReadonlySet<number>, waiting: Cursor["gaps"], now: number): Cursor["gaps"] {
  const fresh: Cursor["gaps"] = [];
  for (let missing = end; missing > Math.max(from, settled) && fresh.length < MAX_GAPS; missing--) {
    if (!found.has(missing)) fresh.push({ seq: missing, since: now });
  }
  return [...waiting.filter((gap) => !found.has(gap.seq)), ...fresh.reverse()].slice(-MAX_GAPS);
}

/**
 * A cursor as `pull` hands it out: the sequence alone, or `<seq>|<gap>@<since>,…` while numbers below it
 * are awaited; led by a `c` while a first pull is under way. With an `f<number>` among the gaps where removals
 * past the sequence were forgotten before the pull began (a build of before it reads over that).
 */
function readCursor(cursor: SyncCursor): Cursor {
  const first = cursor.startsWith("c");
  const [head, rest] = (first ? cursor.slice(1) : cursor).split("|");
  const seq = Number(head);
  const notes = (rest ?? "").split(",").filter(Boolean);
  const forgotten = Number(notes.find((note) => /^f\d+$/.test(note))?.slice(1) ?? 0);
  const gaps = notes
    .map((entry) => {
      const [gap, since] = entry.split("@");
      return { seq: Number(gap), since: Number(since) };
    })
    .filter((gap) => Number.isSafeInteger(gap.seq) && Number.isFinite(gap.since) && gap.seq <= seq);
  return { seq: Number.isSafeInteger(seq) && seq >= 0 ? seq : 0, gaps: gaps.slice(-MAX_GAPS), first, forgotten };
}

function writeCursor(cursor: Cursor): SyncCursor {
  const head = `${cursor.first ? "c" : ""}${cursor.seq}`;
  const gaps = cursor.gaps.map((gap) => `${gap.seq}@${gap.since}`);
  const notes = cursor.forgotten > cursor.seq ? [`f${cursor.forgotten}`, ...gaps] : gaps;
  return notes.length ? `${head}|${notes.join(",")}` : head;
}
