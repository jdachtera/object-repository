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
import { eq, neq, and, all, inList } from "../expressions/builders.ts";
import { parse } from "../expressions/parse.ts";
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
}

/** Models that belong to this replica alone: the outbox, the bases, and the library's migration bookkeeping. */
function isLocalOnly(model: string): boolean {
  return model === OUTBOX_MODEL || model === BASE_MODEL || isReservedModel(model);
}

const keyOf = (model: string, uuid: string): string => `${model}\0${uuid}`;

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
   * resolves it. Queued changes of one record go as one, the latest. Not with `fieldLevel`.
   */
  based?: boolean;
  /** Called for a change the server refused as `STALE_BASE` (based mode): the place to keep theirs. */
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
  /** Session-scoped cache of the last-known per-field versions, keyed `model\0uuid` (field-level mode). */
  private readonly fieldVersions = new Map<string, Record<string, string>>();
  /**
   * The cached field versions of every record saved since the last flush, as they were before its first
   * such save — so a discarded or failed write doesn't leave versions behind for edits that never
   * landed (they would outrank a peer's real edit of those fields).
   */
  private unflushed = new Map<string, Record<string, string> | undefined>();
  /**
   * Field-level saves of records whose versions aren't cached (a record not seen since this session
   * started): stamped at `persist`, once the versions the local store holds for them are read — so a
   * save after a restart bumps only the fields it changed, not every field as an insert would.
   */
  private unstamped: Array<{ model: string; record: JsonObject; dirty: readonly string[] | undefined; version: string; ctx: Context }> = [];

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
    const rows = await this.local.query({ model: OUTBOX_MODEL, where: all().serialize(), order: [], paging: { start: 0 } }, ctx);
    for (const row of rows) {
      const change = structuredClone(row.change) as unknown as SyncChange;
      let touched = false;
      let dropped = false;
      for (const op of shaping) {
        if (op.model !== change.model) continue;
        const record = change.record;
        const versions = change.fieldVersions;
        switch (op.kind) {
          case "dropModel":
            dropped = true;
            break;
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
      }
      if (dropped) this.local.remove(OUTBOX_MODEL, row, ctx);
      else if (touched) this.local.save(OUTBOX_MODEL, { ...row, change } as unknown as JsonObject, ctx);
    }
    await this.local.persist(ctx);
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
    const version = this.hlc.now();

    if (this.fieldLevel) {
      const key = `${model}\0${uuid}`;
      if (!this.fieldVersions.has(key) || this.unstamped.some((entry) => entry.model === model && entry.record.uuid === uuid)) {
        this.unstamped.push({ model, record, dirty, version, ctx });
        return;
      }
      this.stamp(model, record, dirty, version, ctx);
      return;
    }

    const stamped: JsonObject = { ...record, [VERSION_FIELD]: version };
    // `_version` isn't a Repository-declared field, so it never appears in `dirty` — but it changes
    // on every save. Widen the hint so a scoped write downstream still persists the new version.
    this.local.save(model, stamped, ctx, dirty && [...dirty, VERSION_FIELD]);
    this.enqueue({ model, uuid, kind: "saved", record: stamped, version }, ctx);
  }

  /** Stamp a field-level save with its per-field versions (from the cache) and queue it with its outbox entry. */
  private stamp(model: string, record: JsonObject, dirty: readonly string[] | undefined, version: string, ctx: Context): void {
    const uuid = String(record.uuid);
    {
      const key = `${model}\0${uuid}`;
      const prior = this.fieldVersions.get(key);
      if (!this.unflushed.has(key)) this.unflushed.set(key, prior);
      // No prior versions cached → treat as an insert and version every present field. With a prior,
      // bump only the changed fields (`dirty`; undefined = a no-op save = nothing changed), carrying
      // the rest forward — so a stale value never re-clobbers a concurrent edit to another field.
      const fv: Record<string, string> = prior ? { ...prior } : {};
      const changed = prior ? (dirty ?? []) : Object.keys(record).filter((k) => !RESERVED.has(k));
      for (const field of changed) fv[field] = version;
      this.fieldVersions.set(key, fv);
      const maxVersion = maxOf(fv) ?? version;
      const stamped: JsonObject = { ...record, [VERSION_FIELD]: maxVersion, [FIELD_VERSIONS_FIELD]: fv };
      this.local.save(model, stamped, ctx, dirty && [...dirty, VERSION_FIELD, FIELD_VERSIONS_FIELD]);
      this.enqueue({ model, uuid, kind: "saved", record: stamped, version: maxVersion, fieldVersions: fv }, ctx);
    }
  }

  /** Stamp the saves waiting for their records' stored versions (`unstamped`), in the order they were made. */
  private async stampWaiting(): Promise<void> {
    const waiting = this.unstamped;
    this.unstamped = [];
    if (!waiting.length) return;
    const byModel = new Map<string, Set<string>>();
    for (const entry of waiting) {
      const key = `${entry.model}\0${String(entry.record.uuid)}`;
      if (!this.fieldVersions.has(key)) (byModel.get(entry.model) ?? byModel.set(entry.model, new Set()).get(entry.model)!).add(String(entry.record.uuid));
    }
    for (const [model, uuids] of byModel) {
      const rows = await this.local.query({ model, where: inList("uuid", [...uuids]).serialize(), order: [], paging: { start: 0 } }, waiting[0]!.ctx);
      for (const row of rows) {
        const stored = row[FIELD_VERSIONS_FIELD];
        const key = `${model}\0${String(row.uuid)}`;
        // A tombstone, or a record stored without field versions: its next save versions every field.
        if (stored && typeof stored === "object" && !Array.isArray(stored) && row[TOMBSTONE_FIELD] !== true) {
          if (!this.unflushed.has(key)) this.unflushed.set(key, undefined);
          this.fieldVersions.set(key, { ...(stored as Record<string, string>) });
          // This replica's own clock may have restarted behind what it stored: move it past.
          const highest = maxOf(stored as Record<string, string>);
          if (highest) this.hlc.update(highest);
        }
      }
    }
    // Stamped now, past the versions just read: a clock behind them would lose the edit to its own past.
    for (const entry of waiting) this.stamp(entry.model, entry.record, entry.dirty, this.hlc.now(), entry.ctx);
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
    this.local.save(model, tombstone, ctx);
    this.enqueue({ model, uuid, kind: "removed", record: tombstone, version }, ctx);
  }

  /** Append a change to the durable outbox (a record in the local backend), so it survives restart. */
  private enqueue(change: SyncChange, ctx: Context): void {
    this.local.save(OUTBOX_MODEL, { uuid: generateUuid(), change } as unknown as JsonObject, ctx);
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
      return await this.local.persist(ctx);
    } catch (error) {
      this.restoreFieldVersions(unflushed); // the local store dropped the batch
      throw error;
    }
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
    await this.assertSchemaCompatible(ctx);
    await this.pull(ctx);
    await this.push(ctx);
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
    // Based mode tells a record with local changes by its outbox entry: the queued ones count too.
    if (this.based) await this.local.persist(ctx);
    for (;;) {
      const before = this.cursor;
      const more = await this.pullPage(ctx);
      if (!more || this.cursor === before) return;
    }
  }

  private async pullPage(ctx: Context): Promise<boolean> {
    const { changes, cursor, hasMore } = await this.remote.pull(this.cursor, ctx);
    // Load every incoming change's current local record up front — one `uuid IN (…)` per model
    // instead of a query per change. Local writes here only queue (they persist after the loop), so
    // every `applyIncoming` sees the same pre-pull state whether read one-by-one or in a batch.
    const localByKey = await this.loadLocalRecords(changes, ctx);
    if (this.based) {
      await this.pullBased(changes, localByKey, ctx);
      this.cursor = cursor;
      return hasMore === true;
    }
    let applied = 0;
    for (const incoming of changes) {
      if (isLocalOnly(incoming.model)) continue; // a peer's bookkeeping is never ours to adopt
      const local = localByKey.get(`${incoming.model}\0${incoming.uuid}`) ?? null;
      if (await this.applyIncoming(incoming, local, ctx)) applied += 1;
    }
    this.cursor = cursor;
    if (applied > 0) await this.local.persist(ctx);
    return hasMore === true;
  }

  /** Batch-load the current local record for every incoming change, keyed by `model\0uuid`. */
  private async loadLocalRecords(changes: SyncChange[], ctx: Context): Promise<Map<string, JsonObject>> {
    const byModel = new Map<string, Set<Uuid>>();
    for (const change of changes) {
      const set = byModel.get(change.model) ?? new Set<Uuid>();
      set.add(change.uuid);
      byModel.set(change.model, set);
    }
    const records = new Map<string, JsonObject>();
    for (const [model, uuids] of byModel) {
      const rows = await this.local.query(
        { model, where: inList("uuid", [...uuids]).serialize(), order: [], paging: { start: 0 } },
        ctx
      );
      for (const row of rows) records.set(`${model}\0${String(row.uuid)}`, row);
    }
    return records;
  }

  /**
   * Based mode: the server's order is the order. A record with local changes to push, or a held conflict,
   * stays as it is (the push names the base it was made from); every other record takes the change, and
   * its base moves to it.
   */
  private async pullBased(changes: SyncChange[], localByKey: Map<string, JsonObject>, ctx: Context): Promise<void> {
    const ours = changes.filter((change) => !isLocalOnly(change.model));
    if (!ours.length) return;
    const pending = new Set((await this.outbox(ctx)).map((entry) => keyOf(entry.change.model, entry.change.uuid)));
    const bases = await this.bases(ours.map((change) => keyOf(change.model, change.uuid)), ctx);
    for (const incoming of ours) {
      this.hlc.update(incoming.version);
      const key = keyOf(incoming.model, incoming.uuid);
      if (pending.has(key) || bases.get(key)?.held) continue;
      const local = localByKey.get(key);
      if (local?.[VERSION_FIELD] !== incoming.version) {
        if (incoming.record) this.local.save(incoming.model, { ...incoming.record, [VERSION_FIELD]: incoming.version }, ctx);
        else if (incoming.kind === "removed") this.local.remove(incoming.model, { uuid: incoming.uuid }, ctx);
        // Several changes of one record in a page: the next sees this one.
        if (incoming.record) localByKey.set(key, incoming.record);
        else localByKey.delete(key);
      }
      this.setBase(key, incoming.version, false, ctx);
    }
    await this.local.persist(ctx);
  }

  /** The outbox entries, as stored. */
  private async outbox(ctx: Context): Promise<Array<{ uuid: string; change: SyncChange }>> {
    const rows = await this.local.query({ model: OUTBOX_MODEL, where: all().serialize(), order: [], paging: { start: 0 } }, ctx);
    return rows as unknown as Array<{ uuid: string; change: SyncChange }>;
  }

  /** The stored bases of these records, by `model\0uuid`. */
  private async bases(keys: string[], ctx: Context): Promise<Map<string, BaseRow>> {
    const out = new Map<string, BaseRow>();
    const unique = [...new Set(keys)];
    for (let at = 0; at < unique.length; at += 500) {
      const rows = await this.local.query(
        { model: BASE_MODEL, where: inList("uuid", unique.slice(at, at + 500)).serialize(), order: [], paging: { start: 0 } },
        ctx
      );
      for (const row of rows) out.set(String(row.uuid), row as unknown as BaseRow);
    }
    return out;
  }

  private setBase(key: string, version: string | null, held: boolean, ctx: Context): void {
    this.local.save(BASE_MODEL, { uuid: key, version, held } as unknown as JsonObject, ctx);
  }

  /**
   * Based mode: one change per record (its latest), each naming its base. Taken: the base moves to it.
   * Merged or restamped: the server's record replaces the local one. Refused as stale: the local copy
   * stays, held, with the server's version as its base, and `onConflict` hears of it.
   */
  private async pushBased(ctx: Context): Promise<void> {
    await this.local.persist(ctx);
    const entries = await this.outbox(ctx);
    if (!entries.length) return;
    const latest = new Map<string, SyncChange>();
    const entriesOf = new Map<string, string[]>();
    for (const entry of entries) {
      const key = keyOf(entry.change.model, entry.change.uuid);
      const seen = latest.get(key);
      if (!seen || entry.change.version > seen.version) latest.set(key, entry.change);
      (entriesOf.get(key) ?? entriesOf.set(key, []).get(key)!).push(String(entry.uuid));
    }
    const keys = [...latest.keys()];
    for (let i = 0; i < keys.length; i += PUSH_CHUNK) {
      const chunkKeys = keys.slice(i, i + PUSH_CHUNK);
      const bases = await this.bases(chunkKeys, ctx);
      const chunk = chunkKeys.map((key) => ({ ...latest.get(key)!, base: bases.get(key)?.version ?? null }));
      const { acknowledged, conflicts, rejected, merged } = await this.remote.push(chunk, ctx);
      const taken = new Set(acknowledged);
      for (const change of chunk) if (taken.has(change.uuid)) this.setBase(keyOf(change.model, change.uuid), change.version, false, ctx);
      for (const change of merged ?? []) {
        this.hlc.update(change.version);
        if (change.record) this.local.save(change.model, { ...change.record, [VERSION_FIELD]: change.version }, ctx);
        else if (change.kind === "removed") this.local.remove(change.model, { uuid: change.uuid }, ctx);
        this.setBase(keyOf(change.model, change.uuid), change.version, false, ctx);
      }
      // A target that doesn't compare and set answers last-write-wins conflicts: adopt the winner as such.
      for (const conflict of conflicts) {
        if (await this.applyIncoming(conflict, await this.localRecord(conflict.model, conflict.uuid, ctx), ctx)) {
          this.setBase(keyOf(conflict.model, conflict.uuid), conflict.version, false, ctx);
        }
      }
      const stale: SyncConflict[] = [];
      for (const rejection of rejected ?? []) {
        const key = keyOf(rejection.model, rejection.uuid);
        if (rejection.code !== "STALE_BASE") {
          await this.adoptRejected(rejection, ctx);
          if (rejection.current !== undefined) this.setBase(key, rejection.current?.version ?? null, false, ctx);
          continue;
        }
        const theirs = rejection.current ?? null;
        if (theirs) this.hlc.update(theirs.version);
        this.setBase(key, rejection.current === undefined ? (bases.get(key)?.version ?? null) : (theirs?.version ?? null), true, ctx);
        const local = await this.localRecord(rejection.model, rejection.uuid, ctx);
        stale.push({ model: rejection.model, uuid: rejection.uuid, local: local && local[TOMBSTONE_FIELD] !== true ? local : null, theirs });
      }
      for (const key of chunkKeys) for (const uuid of entriesOf.get(key) ?? []) this.local.remove(OUTBOX_MODEL, { uuid }, ctx);
      await this.local.persist(ctx);
      for (const conflict of stale) {
        try {
          await this.onConflict?.(conflict);
        } catch {
          // a notification hook must not stop the sync
        }
      }
    }
  }

  private async push(ctx: Context): Promise<void> {
    if (this.based) return this.pushBased(ctx);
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
   * client may see. Then `onRejected` hears of it.
   */
  private async adoptRejected(rejection: SyncRejection, ctx: Context): Promise<void> {
    if (rejection.code === "VERSION_AHEAD") {
      // This replica's clock ran ahead of the server's. The edit is fine; its stamp isn't. Start the clock
      // from real time again and queue the record as it stands here under a new stamp — refused again
      // only while the device clock is still wrong, and never dropped.
      this.hlc.reset();
      const local = await this.localRecord(rejection.model, rejection.uuid, ctx);
      if (local && local[TOMBSTONE_FIELD] === true) this.remove(rejection.model, { uuid: rejection.uuid }, ctx);
      else if (local) {
        const record: JsonObject = {};
        for (const [key, value] of Object.entries(local)) if (!RESERVED.has(key)) record[key] = value;
        this.fieldVersions.delete(`${rejection.model}\0${rejection.uuid}`);
        this.save(rejection.model, record, ctx);
      }
      try {
        this.onRejected?.(rejection);
      } catch {
        // a notification hook must not stop the sync
      }
      return;
    }
    const current = rejection.current;
    if (current?.record) {
      this.local.save(rejection.model, current.record, ctx);
      if (this.fieldLevel && current.fieldVersions) this.fieldVersions.set(`${rejection.model}\0${rejection.uuid}`, { ...current.fieldVersions });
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

  /** Apply a remote change locally if the conflict policy says it wins. Returns whether it applied.
   *  `localRecord` is the current local state (batch-loaded by the caller), or null if absent. */
  private async applyIncoming(incoming: SyncChange, localRecord: JsonObject | null, ctx: Context): Promise<boolean> {
    this.hlc.update(incoming.version);

    // Field-level merge: when both sides carry per-field versions and neither is a tombstone, keep the
    // higher-versioned value per field, so concurrent edits to different fields both survive. A missing
    // side (new record), a tombstone, or a non-field-level peer falls through to whole-record LWW.
    const localFv = localRecord?.[FIELD_VERSIONS_FIELD] as Record<string, string> | undefined;
    if (this.fieldLevel && incoming.record && incoming.fieldVersions && localRecord && localFv && incoming.kind === "saved" && localRecord[TOMBSTONE_FIELD] !== true) {
      const merged = mergeByField(localRecord, localFv, incoming.record, incoming.fieldVersions);
      if (merged === null) return false; // merge is identical to local → nothing to apply
      this.fieldVersions.set(`${incoming.model}\0${incoming.uuid}`, merged[FIELD_VERSIONS_FIELD] as Record<string, string>);
      this.local.save(incoming.model, merged, ctx);
      return true;
    }

    if (localRecord) {
      const localChange: SyncChange = {
        model: incoming.model,
        uuid: incoming.uuid,
        kind: "saved",
        record: localRecord,
        version: String(localRecord[VERSION_FIELD] ?? "")
      };
      if (this.conflict(localChange, incoming) !== incoming) return false; // local wins
    }

    if (incoming.record) {
      // For both saves and tombstoned removes the record carries the version — store it so future
      // conflicts compare correctly. (A versionless legacy remove falls back to a hard delete.)
      this.local.save(incoming.model, incoming.record, ctx);
      if (this.fieldLevel && incoming.fieldVersions) {
        this.fieldVersions.set(`${incoming.model}\0${incoming.uuid}`, { ...incoming.fieldVersions });
      }
    } else if (incoming.kind === "removed") {
      this.local.remove(incoming.model, { uuid: incoming.uuid }, ctx);
    }
    return true;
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
 * `_fieldVersions`). Returns the merged record, or `null` when it is identical to `local` (nothing to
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
  const fields = new Set([...Object.keys(local), ...Object.keys(incoming)].filter((k) => !RESERVED.has(k)));
  let changedFromLocal = false;
  for (const field of fields) {
    const lv = localFv[field] ?? "";
    const iv = incomingFv[field] ?? "";
    const takeIncoming = iv > lv;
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
