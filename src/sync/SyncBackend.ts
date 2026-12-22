import type {
  Backend,
  ChangeListener,
  FieldSpec,
  IndexSpec,
  PersistResult,
  SchemaAwareBackend,
  Unsubscribe, PendingQueue
} from "../core/Backend.ts";
import { isCounting, isReservedModel, isSchemaAware } from "../core/Backend.ts";
import type { CountingBackend, MigrationTargeting, MigrationObservingBackend } from "../core/Backend.ts";
import type { MigrationOp } from "../migrations/types.ts";
import type { Capabilities, Context, JsonObject, Uuid } from "../core/types.ts";
import type { SchemaAdvertisement, SchemaRefusalCode } from "../core/schema.ts";
import {
  FIELD_VERSIONS_FIELD,
  RESERVED_RECORD_FIELDS as RESERVED,
  TOMBSTONE_FIELD,
  VERSION_FIELD
} from "../core/types.ts";
import type { QueryPlan } from "../core/QueryPlan.ts";
import type { ConflictPolicy, SyncChange, SyncCursor, SyncRejection, SyncTarget } from "../core/SyncTarget.ts";
import { generateUuid } from "../core/uuid.ts";
import { eq, neq, and, all, inList, isNotNull } from "../expressions/builders.ts";
import { parse } from "../expressions/parse.ts";
import { applyDerived, derivedFields, isDerivedName, type DerivedField } from "../repository/derived.ts";
import { sameValue } from "../repository/patch.ts";
import { HybridLogicalClock } from "./hlc.ts";
import { ObjectRepositoryError } from "../core/errors.ts";

/** Reserved model the durable outbox is stored under, in the local backend. */
const OUTBOX_MODEL = "_outbox";
/** Reserved model of the bases in based mode: per record, the server version the local copy was made from. */
const BASE_MODEL = "_sync_base";

/** One record's base (based mode), stored under `model\0uuid`. */
interface BaseRow {
  uuid: string;
  /** The server's version the local copy descends from (`null`: none, the record was made here). */
  version: string | null;
  /** A conflict is open: the local copy differs from the server's and a pull must not replace it. */
  held: boolean;
  /**
   * The record at `version` (`null`: a removal), where the server's log doesn't hold that version: a pushed
   * change it stored merged with another, while this copy was edited on. The next push sends it along
   * (`SyncChange.baseRecord`).
   */
  record?: JsonObject | null;
}

/** Models that belong to this replica alone: the outbox, the bases, and the library's migration bookkeeping. */
function isLocalOnly(model: string): boolean {
  return model === OUTBOX_MODEL || model === BASE_MODEL || isReservedModel(model);
}

const keyOf = (model: string, uuid: string): string => `${model}\0${uuid}`;
const keyOfChange = (change: { model: string; uuid: string }): string => keyOf(change.model, change.uuid);
const byKey = <T extends { model: string; uuid: string }>(list: readonly T[] | undefined): Map<string, T> => new Map((list ?? []).map((item) => [keyOfChange(item), item]));

/** An outbox entry, as stored. */
interface OutboxEntry {
  uuid: string;
  change: SyncChange;
}

/** A field-level save held until `persist` (`SyncBackend.unstamped`). */
interface UnstampedSave {
  model: string;
  record: JsonObject;
  dirty: readonly string[] | undefined;
  ctx: Context;
  /** The record's cached field versions when it was saved: a stored one past them arrived since. */
  seen: Readonly<Record<string, string>> | undefined;
}

/** The outbox entries of each record. */
type Unsent = ReadonlyMap<string, readonly OutboxEntry[]>;

/** Whether `version` is one of a client's own changes still in its outbox. */
const isOwn = (entries: readonly OutboxEntry[] | undefined, version: string | undefined): boolean =>
  version !== undefined && (entries ?? []).some((entry) => entry.change.version === version);

/** Records asked for in one `uuid IN (…)`. */
const READ_CHUNK = 500;

/** A push the server refused because the record moved on since its base, and couldn't merge (based mode). */
export interface SyncConflict {
  model: string;
  uuid: Uuid;
  /** The record as it stays here (`null`: removed here). */
  local: JsonObject | null;
  /** What the server holds now (`null`: nothing this client may see, or a removal). */
  theirs: SyncChange | null;
}

/** Thrown when the server declines to sync with this client's schema version. */
export class SyncSchemaError extends ObjectRepositoryError {
  constructor(
    readonly code: SchemaRefusalCode,
    message: string
  ) {
    super(message, code);
    this.name = "SyncSchemaError";
  }
}

/** Last-write-wins by HLC version — the default conflict policy (ARCHITECTURE.md §9). */
export const lastWriteWins: ConflictPolicy = (local, remote) =>
  remote.version > local.version ? remote : local;

/** Changes per push request: under `SyncTargetAdapter`'s default `maxPush` (1,000). */
const PUSH_CHUNK = 500;

export interface SyncWatchOptions {
  /** Called when a reconcile started by a notice fails (default: logged). The watch goes on. */
  onError?: (error: unknown) => void;
  /** Called if the remote's feed ends on its own (refused, or reconnecting turned off). */
  onEnd?: () => void;
}

export interface SyncBackendOptions {
  local: Backend;
  remote: SyncTarget;
  /** Stable replica id, mixed into HLC timestamps to break ties deterministically. */
  nodeId?: string;
  conflict?: ConflictPolicy;
  /**
   * Called for each change the server refused (`SyncPushResult.rejected`). The change is already
   * dropped from the outbox and the record set to the server's version (or removed, where the server
   * has none this client may see); this is where to tell the user their edit didn't go through.
   */
  onRejected?: (rejection: SyncRejection) => void;
  /**
   * Enable **field-level** sync: concurrent edits to *different* fields of the same record both
   * survive (per-field last-write-wins), instead of the whole higher-versioned record clobbering the
   * other. Opt-in and deployment-wide — every replica AND the server must run field-level, because a
   * field-level change carries a `_fieldVersions` map the server must not reject as a whole-record
   * conflict; a mixed peer degrades safely to whole-record LWW. Default off. Changes carry full
   * records and field versions are cached per session: a cold SyncBackend stamps a pre-existing
   * record's present fields on its first edit, and the durable outbox still replays already-stamped
   * changes, so nothing is lost.
   */
  fieldLevel?: boolean;
  /**
   * The schema versions this client declares, and optionally its fingerprint (`manager.fingerprint()`).
   * They are sent with the handshake and with every pull and push, so a server declaring its own
   * version refuses a client it can no longer serve — including after a redeploy mid-session —
   * instead of the two exchanging records neither can interpret. A client declaring nothing is
   * judged as version 0.
   */
  schema?: SchemaAdvertisement;
  /**
   * **Based mode**: no edit is overwritten by one it never saw. Every pushed change names its base, the
   * server version the local copy was made from (`SyncChange.base`), and a target that compares and sets
   * (`BackendSyncTarget` with `compareAndSet`) takes it only while the record still stands there; it
   * merges the two otherwise, or refuses. A pull never replaces a record with local changes still to
   * push. A refused change stays here as it is, the record is held (pulls leave it alone) and
   * `onConflict` hears of it; the next local save of the record pushes from the server's version, which
   * resolves it. Queued changes of one record go as one, the latest. An edit made while a push or a pull
   * is under way keeps the base it was made from. Reconciles run one after another. Not with `fieldLevel`.
   */
  based?: boolean;
  /**
   * Called for a change the server refused as `STALE_BASE` (based mode): the place to keep theirs. Edits
   * of the record made before this call belong to the conflict (`local` has them); a save after it, or in
   * it, is the answer to it. `reconcile` resolves once every such call has.
   */
  onConflict?: (conflict: SyncConflict) => void | Promise<void>;
}

/**
 * Offline-first sync as a composite backend (ARCHITECTURE.md §9).
 *
 * Implements `Backend` by delegating reads/writes to a `local` backend, while buffering outbound
 * changes for a `remote` `SyncTarget`. It is a stateful decorator: reads are local (offline-first),
 * writes are optimistic-local + queued, and `reconcile()` pulls remote changes (merging via the
 * conflict policy) and pushes the outbox. Records are stamped with an HLC version so concurrent
 * edits order deterministically.
 *
 * Removals are stored as versioned tombstones, so a remove-vs-edit conflict is arbitrated by version
 * like any other.
 */
export class SyncBackend implements Backend, SchemaAwareBackend, CountingBackend, MigrationTargeting, MigrationObservingBackend {
  readonly capabilities: Capabilities;

  private readonly local: Backend;
  private readonly remote: SyncTarget;
  private readonly onRejected: ((rejection: SyncRejection) => void) | undefined;
  private readonly conflict: ConflictPolicy;
  private readonly hlc: HybridLogicalClock;
  private readonly fieldLevel: boolean;
  private readonly schema: SchemaAdvertisement | undefined;
  private readonly based: boolean;
  private readonly onConflict: SyncBackendOptions["onConflict"];
  /**
   * Session-scoped cache of the last-known per-field versions, keyed `model\0uuid` (field-level mode).
   * Without a field's for a record removed (`afterRemoval`) or stored without any: its next save is a new
   * record, every field versioned.
   */
  private readonly fieldVersions = new Map<string, Record<string, string>>();
  /** What each model's portable indexes keep: each replica's own, never sent (`enqueue`, `saveReceived`). */
  private readonly derived = new Map<string, DerivedField[]>();
  /**
   * The cached field versions of every record saved since the last flush, as they were before its first
   * such save — so a discarded or failed write doesn't leave versions behind for edits that never
   * landed (they would outrank a peer's real edit of those fields).
   */
  private unflushed = new Map<string, Record<string, string> | undefined>();
  /**
   * Field-level saves stamped at `persist`, once what the local store holds for their records is read:
   * those of a record whose versions aren't cached (not seen since this session started), so a save after
   * a restart bumps only the fields it changed, not every field as an insert would; and those that don't
   * say what they changed (no `dirty`), which the stored record then tells.
   */
  private unstamped: UnstampedSave[] = [];

  /**
   * Based mode: the version of the latest edit of each record edited since the outbox was last read
   * (`unsent`). Set in the same turn as the save, so a pull or push under way knows of an edit before the
   * store can show it.
   */
  private readonly edited = new Map<string, string>();
  /**
   * Based mode: the last change a pull passed over of each record with a local edit still to push. The
   * push's answer mostly settles it. It is taken after all where the edit was discarded, or where the
   * answer shows that the server has it from before.
   */
  private readonly deferred = new Map<string, SyncChange>();
  /** The flushes of the local store under way. */
  private readonly flushes = new Set<Promise<unknown>>();
  /** Based mode: the last reconcile, which the next one waits for. */
  private reconciling: Promise<unknown> = Promise.resolve();

  private cursor: SyncCursor | null = null;
  /** The handshake is a per-session check, not a per-reconcile one. */
  private schemaChecked = false;

  constructor(options: SyncBackendOptions) {
    this.local = options.local;
    this.remote = options.remote;
    this.conflict = options.conflict ?? lastWriteWins;
    this.onRejected = options.onRejected;
    this.hlc = new HybridLogicalClock(options.nodeId ?? generateUuid().slice(0, 8));
    this.fieldLevel = options.fieldLevel ?? false;
    this.schema = options.schema;
    this.based = options.based ?? false;
    this.onConflict = options.onConflict;
    if (this.based && this.fieldLevel) throw new Error("SyncBackend: based mode and field-level sync don't combine.");
    this.capabilities = this.local.capabilities;
    if (isSchemaAware(this.local)) {
      this.local.registerModel(OUTBOX_MODEL, []);
      if (this.based) this.local.registerModel(BASE_MODEL, []);
    }
  }

  registerModel(model: string, indexes: IndexSpec[], fields?: FieldSpec[]): void | Promise<void> {
    this.derived.set(model, derivedFields(indexes));
    if (isSchemaAware(this.local)) return this.local.registerModel(model, indexes, fields);
  }

  /**
   * Migrations run on the local store directly. Through the sync layer every rewritten record would be
   * restamped as a fresh edit, beating every other replica's concurrent offline edit, and the journal
   * would replicate to peers that have not run the migration. Each replica migrates its own store;
   * the server migrates its own.
   */
  migrationTarget(): Backend {
    return this.local;
  }

  /**
   * A migration ran on the local store (`migrationTarget`): bring the changes still queued in the
   * outbox to the new shape, so they don't push fields the server has renamed or dropped. A renamed
   * field is renamed in the queued record (and its field version), a copy is copied, a dropped field is
   * dropped, and the changes of a dropped model are dropped. Retypes and transforms leave queued changes
   * as they are: the server converts what it receives as it converts any write.
   */
  async migrationApplied(ops: MigrationOp[], ctx: Context): Promise<void> {
    const shaping = ops.filter((op) => op.kind === "renameField" || op.kind === "copyField" || op.kind === "dropField" || op.kind === "dropModel");
    if (!shaping.length) return;
    for (const row of await this.outbox(ctx)) {
      const change = structuredClone(row.change);
      const reshaped = shaping.filter((op) => op.model === change.model).map((op) => reshape(op, change.record, change.fieldVersions));
      if (reshaped.includes("dropped")) this.local.remove(OUTBOX_MODEL, row as unknown as JsonObject, ctx);
      else if (reshaped.includes("changed")) this.local.save(OUTBOX_MODEL, { ...row, change } as unknown as JsonObject, ctx);
    }
    if (this.based) {
      // The records kept to merge from are of the old shape too.
      const kept = await this.local.query({ model: BASE_MODEL, where: isNotNull("record").serialize(), order: [], paging: { start: 0 } }, ctx);
      for (const row of kept) {
        const record = structuredClone(row.record) as JsonObject;
        const model = String(row.uuid).split("\0")[0];
        const reshaped = shaping.filter((op) => op.model === model).map((op) => reshape(op, record, undefined));
        if (reshaped.includes("changed")) this.local.save(BASE_MODEL, { ...row, record }, ctx);
      }
    }
    await this.flush(ctx);
  }

  // Reads are offline-first: always local, with tombstones filtered out by query rewriting.
  query(plan: QueryPlan, ctx: Context): Promise<JsonObject[]> {
    return this.local.query(this.excludeTombstones(plan), ctx);
  }
  queryUuids(plan: QueryPlan, ctx: Context): Promise<Uuid[]> {
    return this.local.queryUuids(this.excludeTombstones(plan), ctx);
  }

  async count(plan: QueryPlan, ctx: Context): Promise<number> {
    const live = this.excludeTombstones(plan);
    if (isCounting(this.local)) return this.local.count(live, ctx);
    return (await this.local.query(live, ctx)).length;
  }

  save(model: string, record: JsonObject, ctx: Context, dirty?: readonly string[]): void {
    if (isLocalOnly(model)) {
      this.local.save(model, record, ctx, dirty); // bookkeeping: never stamped, never replicated
      return;
    }
    if (typeof record.uuid !== "string" || record.uuid.length === 0) {
      record.uuid = generateUuid();
    }
    const uuid = String(record.uuid);

    if (this.fieldLevel) {
      const seen = this.fieldVersions.get(keyOf(model, uuid));
      if (!seen || !dirty || this.isWaiting(model, uuid)) this.unstamped.push({ model, record, dirty, ctx, seen });
      else this.stamp(model, record, dirty, this.hlc.now(), ctx);
      return;
    }

    const version = this.hlc.now();

    const stamped: JsonObject = { ...record, [VERSION_FIELD]: version };
    // `_version` isn't a Repository-declared field, so it never appears in `dirty` — but it changes
    // on every save. Widen the hint so a scoped write downstream still persists the new version.
    this.local.save(model, stamped, ctx, dirty && [...dirty, VERSION_FIELD]);
    if (this.based) this.edited.set(keyOf(model, uuid), version);
    this.enqueue({ model, uuid, kind: "saved", record: stamped, version }, ctx);
  }

  /** Whether a save of the record waits for `persist` to be stamped. */
  private isWaiting(model: string, uuid: string): boolean {
    return this.unstamped.some((entry) => entry.model === model && entry.record.uuid === uuid);
  }

  /** Set a record's cached field versions for a write queued now, undone if that write is dropped (`unflushed`). */
  private cacheVersions(key: string, versions: Record<string, string>): void {
    if (!this.unflushed.has(key)) this.unflushed.set(key, this.fieldVersions.get(key));
    this.fieldVersions.set(key, versions);
  }

  /**
   * Stamp a field-level save with its per-field versions (from the cache) and queue it with its outbox
   * entry. Only the `changed` fields are bumped, the rest carried forward — so a stale value never
   * re-clobbers a concurrent edit to another field. A record without versions is versioned whole.
   */
  private stamp(model: string, record: JsonObject, changed: readonly string[], version: string, ctx: Context, dirty: readonly string[] | undefined = changed): void {
    const key = keyOf(model, String(record.uuid));
    const prior = this.fieldVersions.get(key) ?? {};
    const fresh = Object.keys(prior).every((field) => field === TOMBSTONE_FIELD);
    const versions = { ...prior };
    for (const field of fresh ? Object.keys(record) : changed) if (!RESERVED.has(field) && !isDerivedName(field)) versions[field] = version;
    this.cacheVersions(key, versions);
    // A new record is stored whole: what is there may be a tombstone, which holds none of its fields.
    this.queueStamped(model, record, versions, ctx, fresh ? undefined : dirty);
  }

  /** Queue a record under these field versions, with its outbox entry. */
  private queueStamped(model: string, record: JsonObject, fieldVersions: Record<string, string>, ctx: Context, dirty?: readonly string[]): void {
    const version = maxOf(fieldVersions) ?? this.hlc.now();
    const stamped: JsonObject = { ...record, [VERSION_FIELD]: version, [FIELD_VERSIONS_FIELD]: fieldVersions };
    this.local.save(model, stamped, ctx, dirty && [...dirty, VERSION_FIELD, FIELD_VERSIONS_FIELD]);
    this.enqueue({ model, uuid: String(record.uuid), kind: "saved", record: stamped, version, fieldVersions }, ctx);
  }

  /** Stamp the saves waiting for their stored records (`unstamped`), in the order they were made. */
  private async stampWaiting(): Promise<void> {
    const waiting = this.unstamped;
    this.unstamped = [];
    if (!waiting.length) return;
    const asked = waiting.filter((entry) => !entry.dirty || !this.fieldVersions.has(keyOf(entry.model, String(entry.record.uuid))));
    const storedByKey = await this.loadLocalRecords(asked.map(({ model, record }) => ({ model, uuid: String(record.uuid) })), waiting[0]!.ctx);
    for (const [key, row] of storedByKey) {
      if (this.fieldVersions.has(key)) continue;
      // None for a tombstone, or a record stored without field versions: its next save versions every field.
      this.cacheVersions(key, row[TOMBSTONE_FIELD] === true ? afterRemoval(String(row[VERSION_FIELD] ?? "")) : { ...versionsOf(row) });
      // This replica's own clock may have restarted behind what it stored: move it past.
      if (typeof row[VERSION_FIELD] === "string") this.hlc.update(row[VERSION_FIELD]);
    }
    // Stamped now, past the versions just read: a clock behind them would lose the edit to its own past.
    for (const { model, record, dirty, ctx, seen } of waiting) {
      if (dirty) {
        this.stamp(model, record, dirty, this.hlc.now(), ctx);
        continue;
      }
      const key = keyOf(model, String(record.uuid));
      const told = changesOf(record, storedByKey.get(key), this.fieldVersions.get(key), seen);
      this.stamp(model, told.record, told.changed, this.hlc.now(), ctx, undefined);
    }
  }

  remove(model: string, record: JsonObject, ctx: Context): void {
    if (isLocalOnly(model)) {
      this.local.remove(model, record, ctx);
      return;
    }
    const version = this.hlc.now();
    const uuid = String(record.uuid);
    // Store a tombstone (a versioned soft-delete) rather than hard-deleting, so a later
    // remove-vs-edit conflict can be arbitrated by comparing versions.
    const tombstone: JsonObject = { uuid, [VERSION_FIELD]: version, [TOMBSTONE_FIELD]: true };
    this.saveReceived(model, tombstone, ctx);
    if (this.based) this.edited.set(keyOf(model, uuid), version);
    // Saved again, it is a new record: under the versions it had, that would lose to this removal.
    if (this.fieldLevel) {
      this.cacheVersions(keyOf(model, uuid), afterRemoval(version));
      this.unstamped = this.unstamped.filter((entry) => !(entry.model === model && entry.record.uuid === uuid));
    }
    this.enqueue({ model, uuid, kind: "removed", record: tombstone, version }, ctx);
  }

  /** Append a change to the durable outbox (a record in the local backend), so it survives restart. */
  private enqueue(change: SyncChange, ctx: Context): void {
    // What a portable index keeps stays here: a merge would pair it with fields it wasn't computed from.
    if (change.record) change = { ...change, record: withoutDerived(change.record) };
    this.local.save(OUTBOX_MODEL, { uuid: generateUuid(), change } as unknown as JsonObject, ctx);
  }

  /** Store a record as sync has it (received, merged, a tombstone), with what this replica's portable indexes keep of it. */
  private saveReceived(model: string, record: JsonObject, ctx: Context): void {
    const derived = this.derived.get(model) ?? [];
    if (derived.length) {
      record = { ...record };
      for (const field of derived) applyDerived(record, field);
    }
    this.local.save(model, record, ctx);
  }

  async persist(ctx: Context): Promise<PersistResult> {
    try {
      await this.stampWaiting();
    } catch (error) {
      this.discardPending();
      throw error;
    }
    const unflushed = this.unflushed;
    this.unflushed = new Map();
    try {
      return await this.flush(ctx);
    } catch (error) {
      this.restoreFieldVersions(unflushed); // the local store dropped the batch
      throw error;
    }
  }

  /** `local.persist()`, known to be under way until it settles (`landed`). */
  private flush(ctx: Context): Promise<PersistResult> {
    const flushing = this.local.persist(ctx);
    this.flushes.add(flushing);
    const settled = (): void => void this.flushes.delete(flushing);
    flushing.then(settled, settled);
    return flushing;
  }

  /**
   * Drop the queued writes — the stamped records and their outbox entries both sit in the local
   * store's queue — so a rolled-back transaction neither lands locally nor replicates.
   */
  discardPending(): void {
    this.unstamped = [];
    this.local.discardPending?.();
    this.restoreFieldVersions(this.unflushed);
    this.unflushed = new Map();
  }

  /** The local queue (stamped records and their outbox entries), as is: nothing is stamped again. */
  takePending(): PendingQueue | undefined {
    const local = this.local.takePending?.();
    if (local === undefined) return undefined;
    const taken = { local, unflushed: this.unflushed, unstamped: this.unstamped };
    this.unflushed = new Map();
    this.unstamped = [];
    return taken as unknown as PendingQueue;
  }

  restorePending(taken: PendingQueue): void {
    const { local, unflushed, unstamped } = taken as unknown as {
      local: PendingQueue;
      unflushed: Map<string, Record<string, string> | undefined>;
      unstamped: SyncBackend["unstamped"];
    };
    this.local.restorePending?.(local);
    this.unstamped = [...unstamped, ...this.unstamped];
    // The versions from before those writes are the earlier ones.
    for (const [key, prior] of this.unflushed) if (!unflushed.has(key)) unflushed.set(key, prior);
    this.unflushed = unflushed;
  }

  private restoreFieldVersions(unflushed: Map<string, Record<string, string> | undefined>): void {
    for (const [key, prior] of unflushed) {
      if (prior) this.fieldVersions.set(key, prior);
      else this.fieldVersions.delete(key);
    }
  }

  changes(listener: ChangeListener, ctx: Context): Unsubscribe {
    // Tombstones are stored as saves; surface them to consumers as removals so caches stay correct.
    return this.local.changes((event) => {
      if (event.kind === "saved" && event.record?.[TOMBSTONE_FIELD] === true) {
        listener({ model: event.model, uuid: event.uuid, kind: "removed" });
      } else {
        listener(event);
      }
    }, ctx);
  }

  /**
   * Reconcile now and whenever the remote reports changes, until the returned function is called. The
   * remote needs `subscribe`: a `RemoteSyncTarget` over a transport with a change feed, or an in-process
   * target. A server sends a notice when the client connects or reconnects, so what changed while it was
   * away is caught up. Notices that arrive while a reconcile runs are folded into one more run.
   */
  watch(ctx: Context, options: SyncWatchOptions = {}): Unsubscribe {
    const subscribe = this.remote.subscribe?.bind(this.remote);
    if (!subscribe) throw new Error("SyncBackend.watch needs a remote target with subscribe().");
    const onError =
      options.onError ?? ((error: unknown) => console.error("[object-repository] sync reconcile failed", error));
    let stopped = false;
    let running = false;
    let again = false;
    const run = async (): Promise<void> => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          try {
            await this.reconcile(ctx);
          } catch (error) {
            onError(error);
          }
        } while (again && !stopped);
      } finally {
        running = false;
      }
    };
    const unsubscribe = subscribe(
      () => {
        if (!stopped) void run();
      },
      ctx,
      () => options.onEnd?.()
    );
    void run();
    return () => {
      stopped = true;
      unsubscribe();
    };
  }

  /** Pull remote changes (merging by conflict policy) then push the local outbox. */
  async reconcile(ctx: Context): Promise<void> {
    if (!this.based) return this.reconcileNow(ctx, []);
    // One at a time: two pushing the same edit would each take the other's for an edit it missed. The hooks
    // are waited for outside of that, so one may reconcile itself.
    const heard: Array<Promise<void>> = [];
    const run = this.reconciling.then(() => this.reconcileNow(ctx, heard));
    this.reconciling = run.catch(() => undefined);
    try {
      await run;
    } finally {
      await Promise.all(heard);
    }
  }

  /** `heard` gets the `onConflict` calls started. */
  private async reconcileNow(ctx: Context, heard: Array<Promise<void>>): Promise<void> {
    await this.assertSchemaCompatible(ctx);
    await this.pull(ctx);
    if (this.based) await this.pushBased(ctx, heard);
    else await this.push(ctx);
  }

  /**
   * Refuse to sync a client the server can no longer serve (ARCHITECTURE.md §13).
   *
   * Checked once per session, before the first exchange, because the alternative is silent: a client
   * months out of date would pull records in a shape it cannot interpret and push records the server
   * no longer understands, and nothing would say so. A target with no `handshake` — or a server too
   * old to answer it — is treated as unchecked, so this can be deployed to either end first.
   */
  private async assertSchemaCompatible(ctx: Context): Promise<void> {
    if (this.schemaChecked || !this.remote.handshake) return;
    const verdict = await this.remote.handshake({ ...(this.schema ?? {}) }, ctx);
    // Only a *pass* is remembered. Caching a refusal would let the very next `reconcile` skip the
    // check and sync anyway — the refusal has to hold for the life of the session.
    if (!verdict.compatible) throw new SyncSchemaError(verdict.code, verdict.message);
    this.schemaChecked = true;
  }

  /** Pull pages until the remote says nothing more follows (a server caps each pull). */
  private async pull(ctx: Context): Promise<void> {
    // Based mode tells a record with local changes by its outbox entry, or as `edited` since this read.
    const unsent: Unsent = this.based ? await this.unsent(ctx) : new Map<string, OutboxEntry[]>();
    for (;;) {
      const before = this.cursor;
      const more = await this.pullPage(ctx, unsent);
      if (!more || this.cursor === before) return;
    }
  }

  private async pullPage(ctx: Context, unsent: Unsent): Promise<boolean> {
    const { changes, cursor, hasMore } = await this.remote.pull(this.cursor, ctx);
    if (this.based) {
      await this.takeTheirs(changes, unsent, ctx);
      this.cursor = cursor;
      return hasMore === true;
    }
    // Load every incoming change's current local record up front — a `uuid IN (…)` per model
    // instead of a query per change. Local writes here only queue (they persist after the loop), so
    // what one change made of a record is kept here for the next change of the same record.
    const localByKey = await this.loadLocalRecords(changes, ctx);
    let applied = 0;
    for (const incoming of changes) {
      if (isLocalOnly(incoming.model)) continue; // a peer's bookkeeping is never ours to adopt
      const key = keyOfChange(incoming);
      const outcome = await this.applyIncoming(incoming, localByKey.get(key) ?? null, ctx);
      if (!outcome) continue;
      if (outcome.record) localByKey.set(key, outcome.record);
      else localByKey.delete(key);
      applied += 1;
    }
    this.cursor = cursor;
    if (applied > 0) await this.local.persist(ctx);
    return hasMore === true;
  }

  /** Batch-load the current local record for every change (or record named), keyed by `model\0uuid`. */
  private async loadLocalRecords(changes: ReadonlyArray<{ model: string; uuid: Uuid }>, ctx: Context): Promise<Map<string, JsonObject>> {
    const byModel = new Map<string, Set<Uuid>>();
    for (const change of changes) {
      const set = byModel.get(change.model) ?? new Set<Uuid>();
      set.add(change.uuid);
      byModel.set(change.model, set);
    }
    const records = new Map<string, JsonObject>();
    for (const [model, set] of byModel) {
      const uuids = [...set];
      for (let at = 0; at < uuids.length; at += READ_CHUNK) {
        const rows = await this.local.query(
          { model, where: inList("uuid", uuids.slice(at, at + READ_CHUNK)).serialize(), order: [], paging: { start: 0 } },
          ctx
        );
        for (const row of rows) records.set(keyOf(model, String(row.uuid)), row);
      }
    }
    return records;
  }

  /**
   * Based mode: the server's order is the order. A record with local changes to push, or a held conflict,
   * stays as it is (the push names the base it was made from); every other record takes the change. Its
   * base moves only once the change is in the store, and not if the record was edited meanwhile: that edit
   * was made from the copy before.
   *
   * One of this client's own queued changes in the log was pushed and its answer lost: what was queued
   * after it was made from it, so the base moves to it.
   */
  private async takeTheirs(changes: readonly SyncChange[], unsent: Unsent, ctx: Context): Promise<void> {
    // Of several changes of one record, the last.
    const arriving = byKey(changes.filter((change) => !isLocalOnly(change.model)));
    if (!arriving.size) return;
    const localByKey = await this.loadLocalRecords([...arriving.values()], ctx);
    const bases = await this.bases([...arriving.keys()], ctx);
    const taken: Array<[key: string, version: string]> = [];
    let applied = false;
    for (const change of changes) {
      const key = keyOfChange(change);
      if (!isOwn(unsent.get(key), change.version)) continue;
      this.setBase(key, { version: change.version, held: false }, ctx);
      applied = true;
    }
    for (const [key, incoming] of arriving) {
      this.hlc.update(incoming.version);
      const base = bases.get(key);
      if (unsent.has(key) || this.edited.has(key)) {
        this.deferred.set(key, incoming);
        continue;
      }
      this.deferred.delete(key);
      if (base?.held) continue;
      // From before what this copy was made from: what a push was answered with is on the log's way here too.
      if (base?.version && incoming.version < base.version) continue;
      if (localByKey.get(key)?.[VERSION_FIELD] !== incoming.version) {
        this.storeTheirs(incoming, ctx);
        applied = true;
      }
      if (base?.version !== incoming.version) taken.push([key, incoming.version]);
    }
    if (applied) await this.flush(ctx);
    const moved = taken.filter(([key]) => !this.edited.has(key));
    for (const [key, version] of moved) this.setBase(key, { version, held: false }, ctx);
    if (moved.length) await this.flush(ctx);
  }

  /** Queue the server's change as the local record. */
  private storeTheirs(change: SyncChange, ctx: Context): void {
    if (change.record) this.saveReceived(change.model, { ...change.record, [VERSION_FIELD]: change.version }, ctx);
    else if (change.kind === "removed") this.local.remove(change.model, { uuid: change.uuid }, ctx);
  }

  /** The outbox entries in the store. */
  private async outbox(ctx: Context): Promise<OutboxEntry[]> {
    const rows = await this.local.query({ model: OUTBOX_MODEL, where: all().serialize(), order: [], paging: { start: 0 } }, ctx);
    return rows as unknown as OutboxEntry[];
  }

  /** Flush the local store, and wait for the flushes others have under way: every edit made before this call is stored, or was dropped. */
  private async landed(ctx: Context): Promise<void> {
    while (this.flushes.size) await Promise.allSettled(this.flushes);
    await this.flush(ctx);
  }

  /** Every local change still to push. From here on, `edited` has those made since. */
  private async unsent(ctx: Context): Promise<Unsent> {
    while (this.flushes.size) await Promise.allSettled(this.flushes);
    // In one turn with the flush taking the queue: each edit is in the outbox read below, or in `edited`.
    this.edited.clear();
    await this.flush(ctx);
    const entriesOf = new Map<string, OutboxEntry[]>();
    for (const entry of await this.outbox(ctx)) {
      const key = keyOfChange(entry.change);
      const entries = entriesOf.get(key);
      if (entries) entries.push(entry);
      else entriesOf.set(key, [entry]);
    }
    return entriesOf;
  }

  /** Whether the record was edited again after `change`, which a push carries. */
  private editedSince(change: SyncChange): boolean {
    const latest = this.edited.get(keyOfChange(change));
    return latest !== undefined && latest !== change.version;
  }

  /** The stored bases of these records, by `model\0uuid`. */
  private async bases(keys: string[], ctx: Context): Promise<Map<string, BaseRow>> {
    const out = new Map<string, BaseRow>();
    for (let at = 0; at < keys.length; at += READ_CHUNK) {
      const rows = await this.local.query(
        { model: BASE_MODEL, where: inList("uuid", keys.slice(at, at + READ_CHUNK)).serialize(), order: [], paging: { start: 0 } },
        ctx
      );
      for (const row of rows) out.set(String(row.uuid), row as unknown as BaseRow);
    }
    return out;
  }

  private setBase(key: string, base: Omit<BaseRow, "uuid">, ctx: Context): void {
    this.local.save(BASE_MODEL, { uuid: key, ...base } as unknown as JsonObject, ctx);
  }

  /** Per record, the latest of its queued changes. */
  private async latestQueued(entriesOf: Unsent, ctx: Context): Promise<Map<string, SyncChange>> {
    // The stored record tells which that is. The stamps may not: a clock set back between two sessions
    // stamps the later edit lower.
    const several = [...entriesOf.values()].filter((entries) => entries.length > 1).map((entries) => entries[0]!.change);
    const localByKey = await this.loadLocalRecords(several, ctx);
    const out = new Map<string, SyncChange>();
    for (const [key, entries] of entriesOf) {
      const changes = entries.map((entry) => entry.change);
      const version = localByKey.get(key)?.[VERSION_FIELD];
      out.set(key, changes.find((change) => change.version === version) ?? changes.reduce((a, b) => (b.version > a.version ? b : a)));
    }
    return out;
  }

  /**
   * Based mode: one change per record (its latest), each naming its base. Taken: the base moves to it.
   * Merged or restamped: the server's record replaces the local one. Refused as stale: the local copy
   * stays, held, with the server's version as its base, and `onConflict` hears of it. A record edited again
   * while the push was under way keeps that edit, to be pushed next from what it was made from.
   */
  private async pushBased(ctx: Context, heard: Array<Promise<void>>): Promise<void> {
    const entriesOf = await this.unsent(ctx);
    const latest = await this.latestQueued(entriesOf, ctx);
    const keys = [...latest.keys()];
    for (let i = 0; i < keys.length; i += PUSH_CHUNK) {
      const chunkKeys = keys.slice(i, i + PUSH_CHUNK);
      const bases = await this.bases(chunkKeys, ctx);
      const chunk = chunkKeys.map((key): SyncChange => {
        const base = bases.get(key);
        return { ...latest.get(key)!, base: base?.version ?? null, ...(base?.record !== undefined ? { baseRecord: base.record } : {}) };
      });
      const answer = await this.remote.push(chunk, ctx);
      const acknowledged = new Set(answer.acknowledged);
      const rejected = byKey(answer.rejected);
      const merged = byKey(answer.merged);
      const conflicts = byKey(answer.conflicts);
      const stale: Array<{ change: SyncChange; rejection: SyncRejection }> = [];
      // What each base moves to once the record it names is in the store (as in `takeTheirs`).
      const moves: Array<() => void> = [];
      for (const change of chunk) {
        const key = keyOfChange(change);
        const rejection = rejected.get(key);
        const merge = merged.get(key);
        const passed = this.deferred.get(key);
        // The server's log had moved on past this change already: it was pushed before, and the answer lost.
        if (!passed || rejection || passed.version <= (merge ?? change).version) this.deferred.delete(key);
        if (rejection?.code === "STALE_BASE") {
          // What it missed may be this client's own, stored by a push it had given up on: then it goes again, from there.
          const current = rejection.current?.version;
          if (current !== undefined && isOwn(entriesOf.get(key), current)) this.setBase(key, { version: current, held: false }, ctx);
          else stale.push({ change, rejection });
          continue;
        }
        const winner = conflicts.get(key);
        if (rejection) {
          await this.adoptRejected(rejection, ctx, () => this.editedSince(change));
          const current = rejection.current;
          // Refused for its stamp alone, the edit is queued again, from the same base.
          if (current !== undefined && rejection.code !== "VERSION_AHEAD") {
            if (current && this.editedSince(change)) this.deferred.set(key, current);
            moves.push(() => this.editedSince(change) || this.setBase(key, { version: current?.version ?? null, held: false }, ctx));
          }
        } else if (merge) {
          this.hlc.update(merge.version);
          if (!this.editedSince(change)) this.storeTheirs(merge, ctx);
          const missed = merge.version !== change.version && merge.base !== change.base;
          moves.push(() => {
            // An edit made since was made from the change as pushed, without what the server merged into it.
            if (missed && this.editedSince(change)) this.setBase(key, { version: change.version, held: false, record: change.kind === "removed" ? null : (change.record ?? null) }, ctx);
            else this.setBase(key, { version: merge.version, held: false }, ctx);
          });
        } else if (winner) {
          // A target that doesn't compare and set answers last-write-wins conflicts: adopt the winner as such.
          const local = await this.localRecord(change.model, change.uuid, ctx);
          if (this.editedSince(change)) this.deferred.set(key, winner);
          else if (await this.applyIncoming(winner, local, ctx)) moves.push(() => this.editedSince(change) || this.setBase(key, { version: winner.version, held: false }, ctx));
        } else if (acknowledged.has(change.uuid)) {
          this.setBase(key, { version: change.version, held: false }, ctx);
        }
        for (const entry of entriesOf.get(key)!) this.local.remove(OUTBOX_MODEL, { uuid: entry.uuid }, ctx);
      }
      await this.flush(ctx);
      for (const move of moves) move();
      for (const { change, rejection } of stale) {
        const key = keyOfChange(change);
        heard.push((await this.openConflict(change, rejection, bases.get(key), entriesOf.get(key)!, ctx)).hook);
      }
      if (moves.length || stale.length) await this.flush(ctx);
    }
    // Passed over for an edit that was discarded since, or still ahead of what the push was answered.
    await this.takeTheirs([...this.deferred.values()], new Map(), ctx);
  }

  /**
   * Hold a record whose push was refused as stale, and call `onConflict` (its call is what this returns).
   * Edits made since the push left didn't know of the conflict either, so they are part of it: all of the
   * record's queued changes go, and only a save after the hook was called pushes from the server's version.
   */
  private async openConflict(change: SyncChange, rejection: SyncRejection, base: BaseRow | undefined, entries: readonly OutboxEntry[], ctx: Context): Promise<{ hook: Promise<void> }> {
    const { model, uuid } = change;
    const key = keyOf(model, uuid);
    const theirs = rejection.current ?? null;
    if (theirs) this.hlc.update(theirs.version);
    let local: JsonObject | null;
    for (;;) {
      const latest = this.edited.get(key);
      if (this.editedSince(change)) {
        await this.landed(ctx);
        entries = (await this.outbox(ctx)).filter((entry) => keyOfChange(entry.change) === key);
      }
      local = await this.localRecord(model, uuid, ctx);
      if (this.edited.get(key) === latest) break;
    }
    // From the check above to the hook's call nothing else runs.
    for (const entry of entries) this.local.remove(OUTBOX_MODEL, { uuid: entry.uuid }, ctx);
    this.edited.delete(key);
    this.setBase(key, rejection.current === undefined ? { version: base?.version ?? null, held: true, ...(base?.record !== undefined ? { record: base.record } : {}) } : { version: theirs?.version ?? null, held: true }, ctx);
    let hook: void | Promise<void> = undefined;
    try {
      hook = this.onConflict?.({ model, uuid, local: local && local[TOMBSTONE_FIELD] !== true ? withoutDerived(local) : null, theirs });
    } catch {
      // a notification hook must not stop the sync
    }
    return { hook: Promise.resolve(hook).catch(() => undefined) };
  }

  private async push(ctx: Context): Promise<void> {
    // Flush any pending local writes (including just-enqueued outbox entries) so the durable
    // outbox is the source of truth, then read it back.
    await this.local.persist(ctx);
    const entries = await this.local.query(
      { model: OUTBOX_MODEL, where: all().serialize(), order: [], paging: { start: 0 } },
      ctx
    );
    if (entries.length === 0) return;

    // In chunks a server takes (it caps one push), each dropped from the outbox once the server has it.
    for (let i = 0; i < entries.length; i += PUSH_CHUNK) {
      const chunk = entries.slice(i, i + PUSH_CHUNK);
      const { conflicts, rejected } = await this.remote.push(chunk.map((entry) => entry.change as unknown as SyncChange), ctx);

      // The remote rejected some in favour of a newer version — adopt it locally. (Conflicts are few,
      // so resolving each one's local record individually is fine.)
      for (const conflict of conflicts) {
        await this.applyIncoming(conflict, await this.localRecord(conflict.model, conflict.uuid, ctx), ctx);
      }
      for (const rejection of rejected ?? []) await this.adoptRejected(rejection, ctx);
      // Drop the pushed entries (acknowledged or superseded — either way resolved).
      for (const entry of chunk) {
        this.local.remove(OUTBOX_MODEL, { uuid: String(entry.uuid) }, ctx);
      }
      await this.local.persist(ctx);
    }
  }

  /**
   * A change the server refused: the server's version replaces the local one whatever the clocks say
   * (the local edit will never be accepted), or the local copy goes where the server has none this
   * client may see. Then `onRejected` hears of it. The local record is left alone where `edited` says it
   * was saved again since (based mode): that edit is still to be pushed.
   */
  private async adoptRejected(rejection: SyncRejection, ctx: Context, edited: () => boolean = () => false): Promise<void> {
    if (rejection.code === "VERSION_AHEAD") {
      // This replica's clock ran ahead of the server's. The edit is fine; its stamp isn't. Start the clock
      // from real time again and queue the record as it stands here under a new stamp — refused again
      // only while the device clock is still wrong, and never dropped.
      const { model, uuid } = rejection;
      let local = await this.localRecord(model, uuid, ctx);
      // An edit saved while the push was under way goes to the store first, to be restamped with the rest.
      while (this.fieldLevel && (this.isWaiting(model, uuid) || this.unflushed.has(keyOf(model, uuid)))) {
        await this.persist(ctx);
        local = await this.localRecord(model, uuid, ctx);
      }
      this.hlc.reset();
      if (edited()) {
        // the newer edit is queued under its own stamp
      } else if (local && local[TOMBSTONE_FIELD] === true) this.remove(rejection.model, { uuid: rejection.uuid }, ctx);
      else if (local) {
        const record: JsonObject = {};
        for (const [key, value] of Object.entries(local)) if (!RESERVED.has(key)) record[key] = value;
        if (this.fieldLevel) this.restamp(model, record, versionsOf(local), ctx);
        else this.save(model, record, ctx);
      }
      try {
        this.onRejected?.(rejection);
      } catch {
        // a notification hook must not stop the sync
      }
      return;
    }
    const current = rejection.current;
    if (edited()) {
      // the newer edit is judged on its own
    } else if (current?.record) {
      this.saveReceived(rejection.model, current.record, ctx);
      if (this.fieldLevel) this.fieldVersions.set(`${rejection.model}\0${rejection.uuid}`, current.kind === "removed" ? afterRemoval(current.version) : { ...current.fieldVersions });
    } else if (current === null && rejection.uuid) {
      // The server has nothing for it this client may see: its copy goes too.
      this.local.remove(rejection.model, { uuid: rejection.uuid }, ctx);
      this.fieldVersions.delete(`${rejection.model}\0${rejection.uuid}`);
    } else if (current) {
      this.fieldVersions.delete(`${rejection.model}\0${rejection.uuid}`);
    }
    try {
      this.onRejected?.(rejection);
    } catch {
      // a notification hook must not stop the sync
    }
  }

  /**
   * Queue a record again whose field versions the server refused as too far ahead: those ahead of the
   * clock as it is now are stamped anew, the others stay (they aren't this edit's).
   */
  private restamp(model: string, record: JsonObject, stored: Readonly<Record<string, string>>, ctx: Context): void {
    const now = this.hlc.now();
    const versions = Object.fromEntries(Object.entries(stored).map(([field, version]) => [field, version > now ? now : version]));
    this.fieldVersions.set(keyOf(model, String(record.uuid)), versions);
    this.queueStamped(model, record, versions, ctx);
  }

  /** Apply a remote change locally if the conflict policy says it wins. Returns the record it leaves
   *  (`null`: none), or `null` where it didn't apply.
   *  `localRecord` is the current local state (batch-loaded by the caller), or null if absent. */
  private async applyIncoming(incoming: SyncChange, localRecord: JsonObject | null, ctx: Context): Promise<{ record: JsonObject | null } | null> {
    this.hlc.update(incoming.version);

    // Field-level merge: when both sides carry per-field versions and neither is a tombstone, keep the
    // higher-versioned value per field, so concurrent edits to different fields both survive. A missing
    // side (new record), a tombstone, or a non-field-level peer falls through to whole-record LWW.
    const localFv = localRecord?.[FIELD_VERSIONS_FIELD] as Record<string, string> | undefined;
    if (this.fieldLevel && incoming.record && incoming.fieldVersions && localRecord && localFv && incoming.kind === "saved" && localRecord[TOMBSTONE_FIELD] !== true) {
      const merged = mergeByField(localRecord, localFv, incoming.record, incoming.fieldVersions);
      if (merged === null) return null; // merge is identical to local → nothing to apply
      this.fieldVersions.set(`${incoming.model}\0${incoming.uuid}`, merged[FIELD_VERSIONS_FIELD] as Record<string, string>);
      this.saveReceived(incoming.model, merged, ctx);
      return { record: merged };
    }

    if (localRecord) {
      const localChange: SyncChange = {
        model: incoming.model,
        uuid: incoming.uuid,
        kind: "saved",
        record: localRecord,
        version: String(localRecord[VERSION_FIELD] ?? "")
      };
      if (this.conflict(localChange, incoming) !== incoming) return null; // local wins
    }

    if (incoming.record) {
      // For both saves and tombstoned removes the record carries the version — store it so future
      // conflicts compare correctly. (A versionless legacy remove falls back to a hard delete.)
      this.saveReceived(incoming.model, incoming.record, ctx);
      if (this.fieldLevel) this.fieldVersions.set(`${incoming.model}\0${incoming.uuid}`, incoming.kind === "removed" ? afterRemoval(incoming.version) : { ...incoming.fieldVersions });
    } else if (incoming.kind === "removed") {
      this.local.remove(incoming.model, { uuid: incoming.uuid }, ctx);
      this.fieldVersions.delete(`${incoming.model}\0${incoming.uuid}`);
    }
    return { record: incoming.record ?? (incoming.kind === "removed" ? null : localRecord) };
  }

  private excludeTombstones(plan: QueryPlan): QueryPlan {
    const live = neq(TOMBSTONE_FIELD, true);
    const where = plan.where.type === "all" ? live : and(parse(plan.where), live);
    return { ...plan, where: where.serialize() };
  }

  private async localRecord(model: string, uuid: Uuid, ctx: Context): Promise<JsonObject | null> {
    const rows = await this.local.query(
      { model, where: eq("uuid", uuid).serialize(), order: [], paging: { start: 0 } },
      ctx
    );
    return rows[0] ?? null;
  }
}

/** Bring a queued record (and its field versions) to the shape after `op`, in place. */
function reshape(op: MigrationOp, record: JsonObject | undefined, versions: Record<string, string> | undefined): "changed" | "dropped" | "same" {
  let touched = false;
  switch (op.kind) {
    case "dropModel":
      return "dropped";
    case "renameField":
      if (record && op.from in record) {
        record[op.to] = record[op.from]!;
        delete record[op.from];
        touched = true;
      }
      if (versions && op.from in versions) {
        versions[op.to] = versions[op.from]!;
        delete versions[op.from];
        touched = true;
      }
      break;
    case "copyField":
      if (record && op.from in record && (op.overwrite || !(op.to in record))) {
        record[op.to] = record[op.from]!;
        if (versions && op.from in versions) versions[op.to] = versions[op.from]!;
        touched = true;
      } else if (record && op.exact && !(op.from in record) && op.to in record) {
        delete record[op.to];
        touched = true;
      }
      break;
    case "dropField":
      if (record && op.field in record) {
        delete record[op.field];
        touched = true;
      }
      if (versions && op.field in versions) {
        delete versions[op.field];
        touched = true;
      }
      break;
  }
  return touched ? "changed" : "same";
}

/** `record` without what this replica's portable indexes keep of it. */
function withoutDerived(record: JsonObject): JsonObject {
  if (!Object.keys(record).some(isDerivedName)) return record;
  return Object.fromEntries(Object.entries(record).filter(([key]) => !isDerivedName(key))) as JsonObject;
}

/**
 * The field versions of a removed record: the removal's, under a name no field has. A record made again
 * under its uuid carries it on, so a merge knows the fields of the one before as gone (`mergeByField`).
 */
const afterRemoval = (version: string): Record<string, string> => ({ [TOMBSTONE_FIELD]: version });

/** The field versions a record is stored with; none if it has none. */
function versionsOf(record: JsonObject): Record<string, string> {
  const stored = record[FIELD_VERSIONS_FIELD];
  return stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, string>) : {};
}

/**
 * What a save that doesn't say it (no `dirty`) changed, and the record to store: each field that differs
 * from the `stored` record, or that an earlier save of the same batch bumped (`versions`, not stored yet).
 * A field stored under a version past the one the save was made at (`seen`) arrived since, in a pull: it
 * is kept as stored.
 */
function changesOf(
  record: JsonObject,
  stored: JsonObject | undefined,
  versions: Readonly<Record<string, string>> = {},
  seen: Readonly<Record<string, string>> | undefined
): { record: JsonObject; changed: string[] } {
  const live = stored && stored[TOMBSTONE_FIELD] !== true ? stored : {};
  const storedVersions = versionsOf(live);
  const out = { ...record };
  const changed: string[] = [];
  for (const field of new Set([...Object.keys(live), ...Object.keys(record)])) {
    if (field === "uuid" || RESERVED.has(field) || isDerivedName(field)) continue;
    const at = storedVersions[field] ?? "";
    if (seen && at > (seen[field] ?? "")) {
      if (field in live) out[field] = live[field]!;
      else delete out[field];
    } else if ((versions[field] ?? "") !== at || !sameValue(live[field] ?? null, record[field] ?? null)) {
      changed.push(field); // null and absent are one stored state
    }
  }
  return { record: out, changed };
}

/** The lexicographically-largest HLC string in a per-field version map, or `undefined` when empty. */
function maxOf(versions: Record<string, string>): string | undefined {
  let max: string | undefined;
  for (const v of Object.values(versions)) if (max === undefined || v > max) max = v;
  return max;
}

/**
 * Merge two versions of a record field-by-field: for every data field on either side, keep the value
 * from whichever side has the higher per-field HLC version (deterministic — HLC strings embed a nodeId,
 * so every replica picks the same winner). Reserved fields are recomputed (`_version` = max, merged
 * `_fieldVersions`). A field from before the other side's last removal of the record (`afterRemoval`) is
 * gone, whichever order the changes arrive in. Returns the merged record, or `null` when it is identical to `local` (nothing to
 * apply — avoids a redundant write and re-sync).
 */
function mergeByField(
  local: JsonObject,
  localFv: Record<string, string>,
  incoming: JsonObject,
  incomingFv: Record<string, string>
): JsonObject | null {
  const merged: JsonObject = {};
  const mergedFv: Record<string, string> = {};
  // A field neither record holds any more counts by its version: older changes must not bring it back.
  const fields = new Set([local, incoming, localFv, incomingFv].flatMap((side) => Object.keys(side)).filter((k) => !RESERVED.has(k) && !isDerivedName(k)));
  const localRemoval = localFv[TOMBSTONE_FIELD] ?? "";
  const incomingRemoval = incomingFv[TOMBSTONE_FIELD] ?? "";
  let changedFromLocal = incomingRemoval > localRemoval;
  if (localRemoval || incomingRemoval) mergedFv[TOMBSTONE_FIELD] = changedFromLocal ? incomingRemoval : localRemoval;
  for (const field of fields) {
    const lv = localFv[field] ?? "";
    const iv = incomingFv[field] ?? "";
    if (iv < localRemoval && lv < incomingRemoval) continue; // gone on both sides
    const takeIncoming = lv < incomingRemoval || (iv > lv && !(iv < localRemoval));
    if (takeIncoming) {
      if (field in incoming) merged[field] = incoming[field]!;
      changedFromLocal = true;
    } else if (field in local) {
      merged[field] = local[field]!;
    }
    const winnerV = takeIncoming ? iv : lv;
    if (winnerV) mergedFv[field] = winnerV;
  }
  if (!changedFromLocal) return null; // local already dominates every field
  merged[FIELD_VERSIONS_FIELD] = mergedFv;
  merged[VERSION_FIELD] = maxOf(mergedFv) ?? String(local[VERSION_FIELD] ?? "");
  return merged;
}
