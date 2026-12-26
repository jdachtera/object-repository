import type { Backend, ChangeListener, InsertMode, PendingQueue, PersistResult } from "../core/Backend.ts";
import {
  isAggregating, isChecking, isCounting, isMultiPatching, isPatching, isJoining, isRecursing, isRelatedPushdown, isRewriting,
  isSerialPatching, isTextSearching, isTransactional, isUpserting, isVectorSearching, isWindowing
} from "../core/Backend.ts";
import type {
  IndexSpec, MultiPatchingBackend, PatchOp, RewritingBackend, Rewritten, SerialPatchingBackend, TextSearchOptions
} from "../core/Backend.ts";
import { applyDerived, compactName, derivedFields, derivedTouched, deriveOps, withDerivedDirty, type DerivedField } from "./derived.ts";
import { nearestRows, type NearestOptions } from "./nearest.ts";
import { wordSearchRows, type WordSearch } from "./wordSearch.ts";
import { applyPatch, normalizePatch, patchValueKinds, sameValue, unset, type PatchSpec, type PatchSpecFor, type ValueKind } from "./patch.ts";
import { neededFields, allScalarsSelection, valueNodePaths, type Selection } from "./projection.ts";
import { asSaved, checkTimezones, computedNumber, decodeGroupKey, decodeStored, foldMistypedComparand, foldMistypedExpr, foldMistypedValue, foldNoValue, foldNulComparand, foldSortValue, foldUnorderedComparand, isForeign, keyedComparand, keyType, pushableGroupKey, storedJsonType, unkeyed } from "./storedForm.ts";
import { reduceAggregatePlan } from "../expressions/aggregateReduce.ts";
import { TextKeys } from "../expressions/textKeys.ts";
import { cmp, field, isValueExpr, lit, parseValue, switchExpr, type ValueExpr } from "../expressions/values.ts";
import { and, eq } from "../expressions/builders.ts";
import type { Context, JsonObject, JsonValue, SortKey, Uuid } from "../core/types.ts";
import { RESERVED_RECORD_FIELDS } from "../core/types.ts";
import { copyStored } from "../core/copy.ts";
import type { QueryPlan, AggregatePlan, AggregateResultRow, ValueNode, WindowPlan } from "../core/QueryPlan.ts";
import { generateUuid } from "../core/uuid.ts";
import { REMOVAL_CONDITION, ReferenceRestrictError } from "../core/errors.ts";
import { UniqueConstraintError } from "../backends/util/unique.ts";
import type { OnDelete, RelationToManyProperty, RelationToOneProperty } from "../properties/RelationProperty.ts";
import type { AnyProperty, InferModel, PropertyMap, Snapshot } from "../properties/infer.ts";
import { backOff, PatchContentionError, patchReturning } from "./returning.ts";
import { uuidsNamed } from "../backends/util/scan.ts";
import { unchanged, unchangedInside } from "../backends/util/unchanged.ts";
import { asOne, saidOf, withFields } from "../backends/util/ontoStored.ts";
import { forgetFlush } from "../backends/util/keptFlush.ts";
import { hasNode, namedPaths } from "../expressions/names.ts";
import { ValidationError, isBuiltinSchema } from "../properties/schema.ts";
import { bigintKey, bigintOfKey, isBigintKey } from "../core/bigint.ts";
import { decimalKey, decimalSpec, decimalText, decimalUnits, isDecimalKey } from "../core/decimal.ts";
import type { Expression } from "../expressions/Expression.ts";
import type { ExpressionNode } from "../core/QueryPlan.ts";
import { inList, notInList, contains, or, not, isNull } from "../expressions/builders.ts";
import { parse } from "../expressions/parse.ts";
import { getPath } from "../expressions/path.ts";
import { columnTakes } from "../core/columnTakes.ts";
import { vectorType } from "../core/vector.ts";
import { orderKind, type OrderKind } from "../expressions/order.ts";
import { QueryCache, type Known } from "./QueryCache.ts";
import { QueryCollection, warnIfUnbounded, type GroupedRow, type Queryable, type ReadOptions } from "./QueryCollection.ts";
import { authoritative, storedPath, substitutePlan, substituteAggregate, substituteWindow, substituteNode, substituteValue, type Mirrors } from "./mirror.ts";
import type { WindowState } from "./windowState.ts";
import type { FieldHiding } from "../backends/decorators/passOn.ts";
import type { MigrationOp } from "../migrations/types.ts";
import { note, writes, type Batch, type InstanceHolder, type QueuedWrite, type Removal } from "./batch.ts";
import { PendingWrites } from "./pendingWrites.ts";
import { Reading, setUnloaded, unloadedOf } from "./reading.ts";
import { changesWhileHeld } from "./changesWhileHeld.ts";
import { refuseBeside, refuseLeft, runningInside, txContext, type ActiveTransaction, type SavedEdits } from "./txContext.ts";
import { stands, type HeldRecord, type UnitOfWork } from "./unitOfWork.ts";

/** The repositories with live queries on them that the change feed doesn't hold (`changesWhileHeld`), and perhaps nobody else. */
const LISTENING = new Set<object>();

/**
 * The instances of records that are stored by themselves: read or saved as such. One that isn't among them is the own of the
 * record that embeds it (`embeddedInstance`). That of a command's manager with its repository, which so goes on bringing it up
 * to what others store (`adoptCommitted`) where the instance is all that is held of the manager (`changesWhileHeld`).
 */
const RECORDS = new WeakMap<object, object | undefined>();

/**
 * The instances of records that were read inside another record (`storage: "embed"`), each with the record it
 * was read from. They are that record's own, whatever uuid they carry, and not in the identity map: whoever may write
 * the record around one writes what it says, and would otherwise change what this process has of the record of that uuid.
 */
const EMBEDDED = new WeakMap<object, JsonObject>();

/**
 * Per instance, its relations that don't show what is stored: some of the records they reference weren't found (removed, or not to be read
 * here), or haven't been loaded yet. What each shows, for what is stored: as long as it shows that, it is unchanged.
 */
const UNRESOLVED = new WeakMap<object, Map<string, { shown: JsonValue; stored: JsonValue }>>();
const isNone = (related: unknown): boolean => !related || (Array.isArray(related) && related.length === 0);

/**
 * The instances of a transaction's repositories that have outlived it, each with the record it shows: what differs from that has been
 * changed by the application. (One that a manager's repository goes on to serve is in its identity map, as any other.) `since`: at which
 * change event the record was so (`Known`). `isUnmade`: that was made in a transaction that was taken back. There is none, unless somebody
 * else has made one.
 */
interface Loose {
  readonly shown: JsonObject;
  readonly since: number;
  readonly isUnmade: boolean;
}
const LOOSE = new WeakMap<object, Loose>();

/** `instance` shows this record from now on, and nobody serves it. */
const setLoose = (instance: object, shown: JsonObject, { since = QueryCache.events, isUnmade = false } = {}): void =>
  void LOOSE.set(instance, { shown, since, isUnmade });

/**
 * Whether what is noted of an instance with this `record` still says something of it. Given another uuid since, it is of another record: a
 * copy, of which nothing is stored.
 */
const isOf = (instance: object, record: JsonObject): boolean => String((instance as Record_).uuid) === String(record.uuid);

const looseOf = (instance: object): Loose | undefined => {
  const loose = LOOSE.get(instance);
  return loose && isOf(instance, loose.shown) ? loose : undefined;
};

/** How often a transaction asks the store for records that change while it is asked (`Repository.queried`). */
const QUERIED_ATTEMPTS = 4;

/** How many rows `reloadBaselines` asks the store for at once. */
const RELOAD_CHUNK = 500;

const STRING_KINDS: ReadonlySet<ValueKind> = new Set(["string"]);
const NUMBER_KINDS: ReadonlySet<ValueKind> = new Set(["integer", "number"]);

/** What a field of each stored type holds (dates as epoch ms). */
const STORED_KINDS: Readonly<Record<string, ReadonlySet<ValueKind>>> = {
  integer: new Set(["integer"]),
  float: NUMBER_KINDS,
  text: STRING_KINDS,
  boolean: new Set(["boolean"]),
  date: new Set(["integer"])
};

/**
 * The kinds of computed value each stored type's built-in schema takes, through its codec — the field
 * types a native patch may compute into (see `nativePatchable`). A boolean is not among them: SQLite
 * computes a comparison as 1/0.
 */
/**
 * The largest magnitude a natively computed value may have in each stored type that has a range
 * (`rangeGuard`): `integer()` validates a safe integer, `float()` a finite number, `date()` a valid
 * `Date` (±8.64e15 ms from the epoch).
 */
/** How often a checked patch (`patchChecked`) tries a record that keeps changing under it. */
const CHECKED_ATTEMPTS = 64;
/** How many values the filter of one of its writes may compare: a server's store may be a D1, which binds 100 in a statement. */
const CHECKED_VALUES = 80;

/** How many instances that were made under a uuid of their own and not saved yet are remembered (`createInstance`). */
const MAX_MADE = 10_000;

const COMPUTED_RANGE: Readonly<Record<string, number>> = {
  integer: Number.MAX_SAFE_INTEGER,
  float: Number.MAX_VALUE,
  date: 8.64e15
};

const BUILTIN_ACCEPTS: Readonly<Record<string, readonly ValueKind[]>> = {
  integer: ["integer", "null"],
  float: ["integer", "number", "null"],
  text: ["string", "null"],
  date: ["integer", "null"]
};

/**
 * The uuid that `value` is; `undefined` for what is none, under which there is no record. A uuid is text, and nothing else
 * from a request is one: an object (`{ "$ne": "" }`) would be a condition to Mongo, and `["<uuid>"]` a record's uuid to a
 * store that makes text of it, past an application that has looked for the record and found none. (An instance of a class,
 * which no JSON makes, is taken at its text: a driver's ObjectId.) Nor can it hold U+0000 (NUL): Postgres can't store it, so
 * it is refused on every engine, as a `text()` value holding one is.
 */
function uuidOf(value: unknown): Uuid | undefined {
  const prototype: unknown = typeof value === "object" && value !== null && !Array.isArray(value) ? Object.getPrototypeOf(value) : null;
  const uuid = prototype === null || prototype === Object.prototype ? value : String(value);
  return typeof uuid === "string" && !uuid.includes("\u0000") ? uuid : undefined;
}

/** Refuse to write under what can't be a uuid (`uuidOf`). A record may be saved without one, and is given one then. */
function refuseUuid(uuid: unknown): void {
  if (uuid === undefined || uuid === null || uuidOf(uuid) !== undefined) return;
  const other = Array.isArray(uuid) ? "an array" : `a value of type ${typeof uuid}`;
  const message = typeof uuid === "string" ? "A uuid cannot contain U+0000 (NUL): Postgres can't store it" : `A uuid is a string, not ${other}`;
  throw new ValidationError([{ message, path: ["uuid"] }]);
}

/**
 * Whether a record has a plain object for a prototype. `Object.assign(record, body)` makes one of a key `__proto__` in a
 * request's JSON, and its fields would be the record's, past whoever has gone through those of `body`. (That of a class, or
 * another one the application has made for its records, has a function in it, its `constructor` or a method: no JSON has.)
 */
function hasGivenPrototype(record: Record_): boolean {
  const prototype = Object.getPrototypeOf(record) as object | null;
  if (prototype === null || prototype === Object.prototype) return false;
  return !Object.values(Object.getOwnPropertyDescriptors(prototype)).some(({ value, get }) => get || typeof value === "function");
}

/** A record that is about to be stored has nothing from such a prototype any more. */
function keepOwnFields(record: Record_): void {
  if (hasGivenPrototype(record)) Object.setPrototypeOf(record, Object.prototype);
}

/** Resolves a model name to its repository (the RepositoryManager registry). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RelationResolver = ((model: string) => Repository<any> | undefined) & {
  /** Every repository the resolver knows (to find the relations that reference a model). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  all?: () => Iterable<Repository<any>>;
};

/**
 * Shared transaction mode, flipped by `RepositoryManager.transaction` and read by every repository it
 * owns, so an immediately-persisting write (`patch`/`patchWhere`/`upsert`) can refuse to *silently
 * escape* a transaction: `"batching"` means a non-transactional backend (its persist can't be rolled
 * back), `"interactive"` means a real DB transaction whose atomicity only the tx-scoped repositories
 * join. `"none"` outside any transaction.
 */
export type TransactionMode = "none" | "batching" | "interactive";
export interface TransactionState {
  mode: TransactionMode;
  /**
   * Set while the manager runs `migrate()` or `rollback()`. The runner writes through the same backend
   * queue as the repositories, so a write queued meanwhile could be flushed with a migration page, or
   * discarded with a failed one.
   */
  migrating?: string;
}

/** Instances are plain objects at runtime; this is their internal, untyped view. */
type Record_ = Record<string, unknown>;

/** Stored rows, and the event after which the store was asked for them. */
interface Asked {
  rows: JsonObject[];
  since: number;
}

/** A row as a write-batching transaction sees it. */
interface TransactionRow {
  row: JsonObject;
  /** As it was stored, but for what the transaction has written of it: the fields `own`. Neither where all of it is its own. */
  stored?: JsonObject;
  own?: ReadonlySet<string>;
  /** As it is stored now; none where it isn't. (`stored` is as the transaction's patches first read it.) */
  now?: JsonObject;
}

const NOTHING: ReadonlySet<string> = new Set();

/**
 * What the application has saved in a transaction that is about to go over to a repository, as that had it before it is told of any of it.
 */
interface Arrival {
  /** The write baselines there of these records. */
  before: ReadonlyMap<Uuid, JsonObject | undefined>;
  /** The instances among them that were made there. */
  made: ReadonlySet<object>;
}

/** The records that a save is to queue, with all that hang on it. */
interface Saving {
  /**
   * The instances that have been gone through, each with the fields that are to be saved (all, where that isn't said), and those of its
   * relations that a record on the other side has been put into for this save (`maintainInverse`).
   */
  visited: Map<object, { only?: Set<string>; inverse: Set<string> }>;
  /** What makes the record of each, once all have been gone through, and then queues it. The related ones first. */
  writes: Array<() => () => void>;
  /** What puts everything back as it was, for a save that is refused, and what is still to be done once all is queued. */
  undo: Array<() => void>;
  then: Array<() => void>;
}

/** How a save is made. */
interface HowSaved {
  insert?: InsertMode;
  /** Only these fields: another one that is changed on the instance is for the application to save. */
  only?: ReadonlySet<string>;
  /** When the record is removed softly, with this save. */
  removedAt?: Date;
  /** The relation that the record on the other side has been put into for this save (`maintainInverse`). */
  inverse?: string;
  /** Whether the instance was made of what a call was given (`create`, `upsert`), not changed by the application. */
  isMade?: boolean;
  /** The instance that the application has saved, where that isn't the one these fields are saved from (`Repository.welcome`). */
  guest?: { instance: object; edits: SavedEdits };
}

/** What goes to the store along with removals, or has been written in the same transaction: `null` for a record that is removed. */
interface Saved {
  of(model: string, uuid: Uuid): HeldRecord | null | undefined;
  all(model: string): ReadonlyMap<Uuid, HeldRecord | null>;
}

/** The field names auto-managed by `timestamps: true`. */
export const TIMESTAMP_FIELDS = { createdAt: "createdAt", updatedAt: "updatedAt" } as const;
export type TimestampFields = { createdAt: string; updatedAt: string };

/** Soft-delete configuration (the marker column's name), or `null` when the model hard-deletes. */
export interface SoftDeleteConfig {
  field: string;
}

/**
 * Extract the inferred model type from a repository (the `z.infer` of this ORM):
 * `const users = orm.define({ … }); type User = Model<typeof users>;`.
 */
export type Model<R> = R extends Repository<infer P> ? InferModel<P> : never;

/**
 * A typed repository over a model definition (ARCHITECTURE.md §5–6).
 *
 * Ties the layers together: validates and (de)serializes instances through the property layer,
 * runs queries via `QueryCollection` → `Backend`, eager-loads relations through a shared identity
 * map (which also breaks reference cycles), and keeps a query cache invalidated by the backend's
 * change feed. The instance type is inferred from the property map.
 */
export class Repository<P extends PropertyMap> implements Queryable<InferModel<P>> {
  readonly modelName: string;
  readonly properties: P;

  private readonly backend: Backend;
  private readonly ctx: Context;
  private readonly resolve: RelationResolver;
  private readonly timestamps: TimestampFields | null;
  private readonly generateId: () => string;
  private readonly cache = new QueryCache<InferModel<P>>();
  private readonly unsubscribe: () => void;
  /** What becomes of an event of the change feed. (Kept here for `changesWhileHeld`.) */
  private readonly heard: ChangeListener;
  /** Whether its manager was made for a client's command: the change feed doesn't hold it then. */
  private readonly isOfCommand: boolean;
  /**
   * Live-query listeners notified after a *relevant* committed change to this model. Each carries the
   * query's compiled filter (`matcher`); a change fires a listener only if the changed record matches
   * that filter before or after the write (see `subscribeChanges` / the change-feed handler). A listener
   * with no `matcher` (an unfiltered query) fires on every change.
   */
  private readonly liveListeners = new Set<{ notify: () => void; affects: (previous?: JsonObject, next?: JsonObject) => boolean }>();
  private readonly txState: TransactionState;
  /** Of a transaction scope's repository: that transaction. */
  private readonly active: ActiveTransaction | undefined;
  /**
   * `get()`/`list()` ask the store every time instead of serving the caches: other processes write to
   * it, and the change feed doesn't report their writes (see `RepositoryManagerOptions.readThrough`).
   */
  private readonly readThrough: boolean;
  /** Writes queued through the queue this repository shares with its siblings, not yet flushed. */
  private readonly pending: PendingWrites;
  /** This repository's identity map, as the pending-write tracker keeps it in step. */
  private readonly holder: InstanceHolder;
  /** The last instances made under a uuid they were given, until one is saved or the store tells of that uuid (`createInstance`). */
  private readonly made = new Map<Uuid, Record_>();
  /** The instances that are being stored as new records, each with what is stored of it (`insertNow`). */
  private readonly making = new Map<Uuid, { instance: Record_; record?: JsonObject }>();
  /**
   * Per instance with a save on its way: the stored values it has taken since (`adoptCommitted`). That it holds one and not
   * what was saved is none of the application's doing.
   */
  private readonly adopted = new WeakMap<Record_, Map<string, JsonValue>>();
  /**
   * The records whose instance here isn't known to show what is stored: the next that asks for one is given it as it is read then. A
   * transaction has written them, or somebody else while they were read, or they reference what isn't loaded here.
   */
  private readonly unread = new Set<Uuid>();
  /**
   * The records that a read has found changed before anybody has told of that, each as it was known until then: what goes by whether a
   * change concerns it (a live query, a cached result) goes by that once it is told.
   */
  private readonly overtaken = new Map<Uuid, JsonObject>();
  /**
   * Of a transaction's repository: the records that have been written in it, each as it was stored before that, or somebody else has
   * stored it since; `undefined` where there is none. (Of one inside another: as that one has left it.)
   */
  private readonly stored = new Map<Uuid, JsonObject | undefined>();
  /**
   * Of such a one: the instances the application has of it, or of one inside it that is over, and that it doesn't serve (any more). They
   * show what is taken back with it, too.
   */
  private readonly given = new Map<Record_, Uuid>();
  /** Of such a one: the records that have been removed in the transaction, softly too, and whether there is none of them any more. */
  private readonly removed = new Map<Uuid, boolean>();
  /**
   * Of such a one: what the application has saved with it of instances that are others' (`isGuest`), and of its own. The first counts
   * here as shown by them, and nowhere else before the transaction is done; all of it is a change that isn't saved once that is taken back.
   */
  private readonly saves = new Map<Record_, SavedEdits>();
  private readonly own = new Map<Record_, SavedEdits>();
  /** Of those that were made and saved whole: the ones whose record has been removed since. They aren't its instances any more. */
  private readonly outlived = new Set<object>();
  /** Of such a one: the instances that the manager's repository has handed out. They go on to be the records' there (`handOver`). */
  private readonly handed = new Set<object>();
  /** The repositories of transactions that are being stored, or are about to be done inside this one's: their instances go over to this. */
  private readonly arriving = new Map<Repository<P>, Arrival>();
  private readonly softDelete: SoftDeleteConfig | null;
  /** Names of computed/virtual fields — never stored, so filtering/sorting by one is rejected early. */
  private readonly computedFields: ReadonlySet<string>;
  /**
   * Canonical field → the legacy field holding its value while a rename's compatibility window is
   * open (see `mirror.ts`). Empty in the overwhelmingly common case, and every path that consults it
   * opens with a size check so nothing pays for a window that isn't there.
   */
  private readonly declaredMirrors: Mirrors;
  /** The model's indexes, as the backend is told them. */
  readonly indexes: readonly IndexSpec[];
  /** The stored fields its `portable` indexes keep beside the ones they cover; never on an instance. */
  readonly derived: readonly DerivedField[];
  /** Which declared windows the store has closed; shared with the manager. */
  private readonly windows: WindowState | null;
  private activeMirrors: { version: number; mirrors: Mirrors } | null = null;

  constructor(
    modelName: string,
    properties: P,
    backend: Backend,
    ctx: Context,
    resolve: RelationResolver,
    timestamps: TimestampFields | null = null,
    softDelete: SoftDeleteConfig | null = null,
    generateId: () => string = generateUuid,
    txGuard?: { state: TransactionState; pending?: PendingWrites; active?: ActiveTransaction },
    windows: WindowState | null = null,
    readThrough = false,
    indexes: readonly IndexSpec[] = []
  ) {
    this.indexes = indexes;
    this.derived = derivedFields(indexes);
    this.readThrough = readThrough;
    this.modelName = modelName;
    this.properties = properties;
    this.backend = backend;
    this.ctx = ctx;
    this.txState = txGuard?.state ?? { mode: "none" };
    this.active = txGuard?.active;
    this.pending = txGuard?.pending ?? new PendingWrites(backend);
    this.holder = {
      model: modelName,
      forget: (uuid, write, gaveWay) => this.forget(uuid, write, gaveWay),
      settle: (uuid, write, stored) => this.settleWrite(uuid, write, stored),
      asStored: (uuid, write, record, known) => this.asStored(uuid, write, record, known)
    };
    this.resolve = resolve;
    this.timestamps = timestamps;
    this.softDelete = softDelete;
    this.generateId = generateId;
    this.computedFields = new Set(
      Object.keys(properties).filter((name) => (properties[name] as AnyProperty).kind === "computed")
    );
    const mirrors = new Map<string, string>();
    for (const name of Object.keys(properties)) {
      const property = properties[name] as AnyProperty;
      if (property.kind === "scalar" && property.mirrors) mirrors.set(property.mirrors, name);
    }
    this.declaredMirrors = mirrors;
    this.windows = windows;

    // Reactive cache invalidation from the change feed (§7) — also catches writes flushed by a
    // sibling repository sharing this backend (e.g. cascaded relation saves). The same event
    // refreshes the write baseline used for dirty-field diffing (§12): a confirmed write is the
    // new "last known persisted" state for that uuid.
    this.heard = (event) => {
      if (event.model !== this.modelName) return;
      // The record's stored form before this change (for the relevance test below) — captured before
      // we overwrite the baseline. `next` is the post-change form (absent on a delete).
      const previous = this.cache.getBaseline(event.uuid);
      const told = event.kind === "removed" ? undefined : event.record;
      let next = told && (this.active?.store ?? this.pending.store).told(event.model, event.uuid, told, previous);
      const written = next === told ? saidOf(told)?.written : undefined;
      if (written && previous) next = withFields(previous, told!, written);
      QueryCache.events++;
      if (this.active) {
        const own = this.active.unit?.row(this.modelName, event.uuid);
        if (!this.active.unit) this.noteWritten(event.uuid, told);
        else if (own !== undefined || this.stored.has(event.uuid)) this.stored.set(event.uuid, next);
        if (own === null || (own && !own.dirty)) return this.cache.invalidateResults(); // the transaction's own, as it is
        if (own && next) next = withFields(next, own.record, own.dirty!);
      }
      const isForgotten = this.cache.mayHaveForgotten(event.uuid);
      const overtaken = this.overtaken.get(event.uuid);
      this.overtaken.delete(event.uuid);
      // Only the cached results this write can change: the record matches their filter before or after
      // it, or is one of their records (which also covers a record whose prior state isn't known here).
      this.cache.invalidateResults((matcher, uuids) => {
        if (uuids.has(event.uuid) || !matcher || isForgotten) return true;
        try {
          return [next, previous, overtaken].some((record) => record != null && matcher.match(record));
        } catch {
          return true; // can't tell: drop it
        }
      });
      this.pending.confirm(this.holder, event.uuid, (write) => {
        if (event.kind === "removed") return false; // a save that waits brings it back
        const fields = new Set([...Object.keys(write.record), ...Object.keys(next ?? {})]);
        return !next || [...fields].every((name) => !writes(write, name) || this.sameStored(name, write.record[name], next[name]));
      });
      this.made.delete(event.uuid);
      if (event.kind === "removed") {
        this.evict(event.uuid);
        this.cache.hearRemoval(event.uuid);
      } else if (next) {
        // A write made through another Repository object (a transaction scope, a second manager, sync)
        // moves the baseline below; the cached instance has to move with it, or `get()` serves the old
        // values and the next save of it diffs them as edits against the new baseline — writing them
        // back over the committed ones. The instance's own echo is a no-op here (see `adoptCommitted`).
        this.serveMade(event.uuid, next);
        const cached = this.cache.getInstance(event.uuid) as Record_ | undefined;
        if (cached && previous) this.adoptCommitted(cached, previous, next);
        // An instance never stored before whose values aren't what was stored lost to another write of its
        // uuid. Kept against this baseline, its values would read as edits and a later save would write them
        // over the stored ones. (One a flush under way carries takes the stored values when that is done.)
        if (cached && !previous && !this.pending.carries(this.holder, event.uuid)) {
          const mine = this.serialize(cached);
          if (Object.keys(mine).some((name) => !this.sameStored(name, mine[name], next[name]))) this.cache.deleteInstance(event.uuid);
        }
        this.cache.hearBaseline(event.uuid, next);
        if (saidOf(told)?.isOverlapped && this.cache.getInstance(event.uuid)) this.unread.add(event.uuid); // (it may be an older one)
        // A soft-delete lands as a `saved` with the marker set — evict it from the identity map so the
        // next `get()`/relation load re-queries and the default live filter excludes it.
        if (this.softDelete && next[this.softDelete.field] != null) this.evictSoftly(event.uuid);
      }
      // Wake only the live queries this change can actually affect: a query re-runs iff the changed
      // record matches its filter before or after the write. An unfiltered query (`matcher === null`)
      // always re-runs. This is conservative-correct — a row outside a query's filter both before and
      // after a change cannot alter that query's result set (membership, order, count, or aggregate).
      for (const listener of this.liveListeners) {
        if (isForgotten || listener.affects(previous, next) || (overtaken && listener.affects(overtaken, next))) listener.notify();
      }
    };
    this.isOfCommand = this.pending.command !== undefined;
    this.unsubscribe = this.isOfCommand ? changesWhileHeld(backend, this.heard, ctx) : backend.changes(this.heard, ctx);
  }

  /**
   * The record a change event tells of, as far as that is known better here. That of a save made here has the fields the save
   * didn't write as they were known when it was made: where the baseline has moved since (a `patch()` before the flush), the
   * store holds what that says. (Of no field the event leaves out and the one who hears it doesn't know: it may be hidden.)
   *
   * Which save it is shows in what it has changed, and in the others being as it knew them: what somebody else has stored of
   * the record while this save is on its way is told of as it is.
   */
  private asStored(uuid: Uuid, write: QueuedWrite, record: JsonObject, known: JsonObject = {}): JsonObject | undefined {
    // As a database tells it that writes several saves of the record as one, or each by itself; or with somebody else's, or
    // changed by a layer: then not all of it is as it was sent.
    const isIts = ({ record: saved, dirty = [], baseline }: QueuedWrite, how: "all" | "most" | "some") => {
      const isTold = (name: string) => this.sameStored(name, record[name], saved[name]);
      const others = Object.keys(saved).filter((name) => name in this.properties && !dirty.includes(name));
      const changed = dirty.filter((name) => !this.sameStored(name, saved[name], baseline?.[name]));
      if (!dirty.length || (how !== "some" && !others.every(isTold))) return false;
      return how === "all" || !changed.length ? dirty.every(isTold) : changed.some(isTold);
    };
    const saves = [write, ...(write.saves ?? [])];
    const save = (["all", "most", "some"] as const).flatMap((how) => saves.find((one) => isIts(one, how)) ?? [])[0];
    if (!save) return undefined;
    const baseline = this.cache.getBaseline(uuid);
    if (!baseline || baseline === save.baseline) return record;
    const now = { ...record };
    for (const name of new Set([...Object.keys(record), ...Object.keys(known)])) {
      if (writes(save, name) || !this.sameStored(name, record[name], save.record[name])) continue; // written, or news
      if (baseline[name] === undefined) delete now[name];
      else now[name] = baseline[name];
    }
    return now;
  }

  /**
   * Bring a cached instance up to a write committed elsewhere: a three-way merge of the stored record
   * before the write (`was`, the old baseline), after it (`now`), and the instance as it stands. A field
   * the write changed takes its new value, unless the instance holds something other than `was` there —
   * an edit this process hasn't saved yet, which wins (the rule `adoptMigratedValues` follows too). The
   * repository's own echo changes nothing: whatever it wrote, the instance already holds. (Where a layer
   * below wrote something else, `settleWrite` tells that from an edit.)
   *
   * A relation the write changed is pointed at the targets' cached instances; when one isn't cached, it can't be built without a read: then
   * it goes on to show the old one, which is known to stand for the new one (`UNRESOLVED`), and the next read of the record loads that.
   */
  private adoptCommitted(instance: Record_, was: JsonObject, now: JsonObject): void {
    const uuid = String(instance.uuid);
    const isServed = this.cache.getInstance(uuid) === instance;
    let changed = false;
    let isUnreadable = false;
    for (const name of Object.keys(this.properties)) {
      const property = this.properties[name] as AnyProperty;
      if (property.kind === "computed") continue;
      // A contract drops the old field of a window, which is only known to have closed once it is through: the value has
      // moved, not gone. The instances follow this manager's own migration at its end (`adoptMigratedValues`).
      if (this.txState.migrating && this.mirrors.has(name)) continue;
      // null and absent are the same stored state (a NULL column decodes as absent); so is an absent
      // to-many reference list and an empty one.
      const empty: JsonValue = property.kind === "relationToMany" ? [] : null;
      const before = this.storedValue(was, name) ?? empty;
      const after = this.storedValue(now, name) ?? empty;
      if (this.sameStored(name, after, before)) continue; // not changed by that write
      changed = true; // (An edit that is stored now, too: what is computed from it hasn't been since.)
      if (this.editedSince(instance, was, name, property)) continue; // edited here: the local edit wins
      try {
        if (property.kind !== "scalar") {
          const related = this.relationOf(name, property, after, instance[name], () => isServed && this.unread.add(uuid));
          if (related === undefined) this.standFor(instance, name, property, after);
          else this.relate(instance, name, related);
        } else if (after !== null) this.take(instance, name, property, after);
        else if (property.nullable) instance[name] = null; // a nullable field reads null as null
        else delete instance[name];
        if (!this.active?.unit && this.pending.has(this.holder, uuid)) {
          const adopted = this.adopted.get(instance) ?? new Map<string, JsonValue>();
          this.adopted.set(instance, adopted.set(name, after));
        }
      } catch {
        isUnreadable = true; // not a value of this field: for the next read to report
      }
    }
    if (changed) this.applyComputed(instance);
    if (isUnreadable) this.cache.deleteInstance(uuid);
  }

  /**
   * A save of `uuid` (`write`) is stored. The store may hold something else than was sent: a hook or a server
   * normalized a value. The instance takes that where it still holds what was sent; what has been changed on it
   * since is an edit not saved yet. `stored` is the record as the flush answered it (`null`: removed since).
   */
  private settleWrite(uuid: Uuid, write: QueuedWrite, stored: JsonObject | null | undefined): void {
    for (const { guest } of write.saves ?? [write]) if (guest && !this.active) keepsLoose(guest.instance, guest.edits);
    const baseline = this.cache.getBaseline(uuid);
    let now = baseline;
    if (baseline === write.baseline) {
      // The change feed hasn't told, which it does before the flush is done: go by the answer, or failing
      // that by what was sent.
      if (stored === undefined && write.insert) return this.forget(uuid, write, true); // gave way to the record that is there
      now = stored === undefined ? baseline && write.record : (stored ?? undefined);
      if (now) this.cache.setBaseline(uuid, now);
      else if (stored === null) this.cache.deleteBaseline(uuid);
    }
    // (One that is made is served only once it is known to be stored: `insertNow`.)
    const instance = ((write.insert && write.instance) ?? this.cache.getInstance(uuid)) as Record_ | undefined;
    if (now && instance) this.adoptCommitted(instance, write.record, now);
  }

  /**
   * Whether two stored values of `name` are the same: null and absent are one state (a SQL store reads a NULL
   * column back as absent), at each level of an embedded record, whose fields have no order (a JSON column
   * sorts them).
   */
  private sameStored(name: string, a: JsonValue | undefined, b: JsonValue | undefined): boolean {
    if (sameValue(a ?? null, b ?? null)) return true;
    const property = this.properties[name] as AnyProperty | undefined;
    if ((property?.kind !== "relationToOne" && property?.kind !== "relationToMany") || property.storage !== "embed") return false;
    const target = this.targetFor(property.targetModel, name);
    const same = (x: unknown, y: unknown): boolean =>
      isRecord(x) && isRecord(y) && [...new Set([...Object.keys(x), ...Object.keys(y)])].every((key) => target.sameStored(key, x[key], y[key]));
    return Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((item, i) => same(item, b[i])) : same(a, b);
  }

  /** Whether `instance` holds something other than the stored record `was` in field `name`: an unsaved edit. */
  private editedSince(instance: Record_, was: JsonObject, name: string, property: AnyProperty): boolean {
    const empty: JsonValue = property.kind === "relationToMany" ? [] : null; // an absent list of references is an empty one
    const stored = this.storedValue(was, name) ?? empty;
    if (property.kind === "scalar" && stored !== null && (instance[name] ?? null) === null && isForeign(property, stored)) return false;
    try {
      const current = this.currentStoredValue(instance, name, property) ?? empty;
      if (this.sameStored(name, current, stored)) return false;
      return property.kind !== "scalar" || stored === null || !sameValue(current, asSaved(property, stored));
    } catch {
      return true; // not encodable: an edit in progress
    }
  }

  /** Have `instance` hold what is stored of a scalar field (`decodeStored`). */
  private take(instance: Record_, name: string, property: Extract<AnyProperty, { kind: "scalar" }>, stored: JsonValue): void {
    const value = decodeStored(property, stored, `${this.modelName}.${name}`);
    if (value !== undefined) instance[name] = value;
    else if (property.nullable) instance[name] = null;
    else delete instance[name];
  }

  /** Have `instance` hold a scalar field as the stored record `row` has it, or not at all. */
  private takeFrom(row: JsonObject, instance: Record_, name: string, property: Extract<AnyProperty, { kind: "scalar" }>): void {
    // A nullable field reads absent as null: the SQL stores keep null and absent both as NULL.
    const value = this.storedValue(row, name) ?? (property.nullable ? null : undefined);
    if (value !== undefined) this.take(instance, name, property, value);
    else delete instance[name];
  }

  /** A field of an instance in its stored form, for comparing against stored records. Null for absent. */
  private currentStoredValue(instance: Record_, name: string, property: AnyProperty): JsonValue {
    const value = instance[name];
    if (property.kind === "scalar") return value === undefined || value === null ? null : (property.encode(value) as JsonValue);
    return property.kind === "computed" ? null : this.storedRelation(instance, name, property);
  }

  /** A relation of an instance as it is stored: the records themselves where it embeds them, else their uuids. */
  private storedRelation(instance: Record_, name: string, property: RelationToOneProperty | RelationToManyProperty): JsonValue {
    const shown = this.shownRelation(instance, name, property);
    const gap = UNRESOLVED.get(instance)?.get(name);
    if (gap && sameValue(gap.shown, shown)) return gap.stored;
    return (isNone(instance[name]) && unloadedOf(instance)?.[name]) || shown;
  }

  /** What the instance shows of it, whatever that stands for. */
  private shownRelation(instance: Record_, name: string, property: RelationToOneProperty | RelationToManyProperty): JsonValue {
    const embed = property.storage === "embed" ? this.targetFor(property.targetModel, name) : null;
    const of = (related: Record_): JsonValue => (embed ? embed.serializeEmbedded(related) : (related.uuid as JsonValue));
    const value = instance[name];
    if (property.kind === "relationToMany") return (Array.isArray(value) ? (value as Record_[]) : []).map(of);
    return value ? of(value as Record_) : null;
  }

  /**
   * A stored relation as an instance holds it, built from the identity maps: the targets' cached instances, or
   * the embedded records' (`held`: what the instance holds there now, see `embeddedInstance`). `undefined` when one it
   * references isn't cached; `isBehind` is told of that, and of an embedded record that references such a one, which goes on to show what
   * it did.
   */
  private relationOf(
    name: string,
    property: RelationToOneProperty | RelationToManyProperty,
    stored: JsonValue,
    held?: unknown,
    isBehind?: () => void
  ): Record_ | Record_[] | null | undefined {
    const target = this.targetFor(property.targetModel, name);
    const kept = relatedIn(held);
    const found: Record_[] = [];
    for (const item of stored === null ? [] : Array.isArray(stored) ? stored : [stored]) {
      const instance =
        property.storage === "embed"
          ? isRecord(item)
            ? target.embeddedOf(item, kept, isBehind)
            : undefined
          : typeof item === "string"
            ? target.instanceOf(item)
            : undefined;
      if (!instance) return void isBehind?.();
      found.push(instance as Record_);
    }
    return property.kind === "relationToOne" ? (found[0] ?? null) : found;
  }

  /** An embedded record as an instance, its own relations too; `undefined` and `isBehind` as for `relationOf`. */
  private embeddedOf(record: JsonObject, held: Record_[], isBehind?: () => void): Record_ | undefined {
    const instance = this.embeddedInstance(record, held);
    for (const [name, property] of this.relations) {
      const related = this.relationOf(name, property, record[name] ?? null, instance[name], isBehind);
      if (related !== undefined) this.relate(instance, name, related);
      else if (!isBehind) return undefined;
    }
    return instance;
  }

  /**
   * The instance of a record that another one embeds, without its relations: that of the same uuid among those `held` there
   * (and taken out of them), brought up to `row`, or a new one. One the application has made for it, and may go on to edit,
   * is such a one as well; a record of its own that was embedded isn't: that shows what is stored under its uuid.
   */
  private embeddedInstance(row: JsonObject, held: Record_[]): Record_ {
    const at = held.findIndex((item) => item.uuid === row.uuid && !RECORDS.has(item));
    const instance = at < 0 ? { uuid: row.uuid } : held.splice(at, 1)[0]!;
    EMBEDDED.set(instance, row);
    if (this.cache.getInstance(instance.uuid as Uuid) === instance) this.cache.deleteInstance(instance.uuid as Uuid); // (`createInstance`)
    for (const name of Object.keys(this.properties)) {
      const property = this.properties[name] as AnyProperty;
      if (property.kind === "scalar") this.takeFrom(row, instance, name, property);
      else if (property.kind !== "computed") {
        const none = property.kind === "relationToMany" ? [] : null;
        if (!(name in instance)) instance[name] = none;
        this.standFor(instance, name, property, row[name] ?? none); // (until that is loaded)
      }
    }
    this.applyComputed(instance);
    return instance;
  }

  /** The stored record behind an instance that another one embeds: of its own, or of its uuid where it is that record's instance. */
  private readFrom(instance: Record_): JsonObject | null {
    const uuid = instance.uuid as Uuid;
    return EMBEDDED.get(instance) ?? (this.cache.getInstance(uuid) === instance ? (this.cache.getBaseline(uuid) ?? null) : null);
  }

  /** Give an instance a relation, read from the reference(s) `stored`: some of those may not have been found. */
  private relate(instance: Record_, name: string, related: Record_ | Record_[] | null, stored?: JsonValue): void {
    instance[name] = related;
    const isWhole = Array.isArray(related) && Array.isArray(stored)
      ? related.length === stored.length && related.every((one, i) => one.uuid === stored[i])
      : isNone(related) ? isNone(stored) : (related as Record_).uuid === stored;
    if (stored !== undefined && !isWhole) {
      return this.standFor(instance, name, this.properties[name] as RelationToOneProperty | RelationToManyProperty, stored);
    }
    const gaps = UNRESOLVED.get(instance);
    if (gaps?.delete(name) && gaps.size === 0) UNRESOLVED.delete(instance);
    const row = isNone(related) ? unloadedOf(instance) : undefined;
    if (row && !isNone(row[name])) setUnloaded(instance, { ...row, [name]: null }); // (that is it, by now)
  }

  /** What `instance` shows of a relation stands for what is `stored` of it (`UNRESOLVED`). */
  private standFor(instance: Record_, name: string, property: RelationToOneProperty | RelationToManyProperty, stored: JsonValue): void {
    const gaps = UNRESOLVED.get(instance);
    const shown = this.shownRelation(instance, name, property);
    if (this.sameStored(name, shown, stored)) return void gaps?.delete(name);
    if (gaps) gaps.set(name, { shown, stored });
    else UNRESOLVED.set(instance, new Map([[name, { shown, stored }]]));
  }

  /** The relations among the properties. */
  private get relations(): Array<[string, RelationToOneProperty | RelationToManyProperty]> {
    return (this.declaredRelations ??= (Object.entries(this.properties) as Array<[string, AnyProperty]>).filter(
      (entry): entry is [string, RelationToOneProperty | RelationToManyProperty] =>
        entry[1].kind === "relationToOne" || entry[1].kind === "relationToMany"
    ));
  }
  private declaredRelations?: Array<[string, RelationToOneProperty | RelationToManyProperty]>;

  /** True if a filter is affected by a change from `previous` → `next` (either state matches it). */
  private changeAffects(matcher: Expression | null, previous?: JsonObject, next?: JsonObject): boolean {
    if (!matcher) return true; // unfiltered query — any change to the model is relevant
    return (next != null && matcher.match(next)) || (previous != null && matcher.match(previous));
  }

  /**
   * Register a listener fired after a *relevant* committed change — the reactive hook
   * `liveQuery`/`QueryCollection.subscribe` re-run on. A change to *this* model fires the listener only
   * when the changed record matches `options.where` before or after the write (omit `where` to fire on
   * every change). If the filter reaches across a **reference relation** (`customer.country`), the
   * listener also fires on any change to the referenced target model — a change to a `customer` re-runs
   * an `orders` query filtered by customer fields. Fires on local writes and on changes over the feed
   * (cascades, remote/sync writes). Returns an unsubscribe that detaches every registration.
   */
  subscribeChanges(listener: () => void, options?: { where?: ExpressionNode; viaRelation?: boolean }): () => void {
    const where = options?.where;
    const relatedModels = new Map<string, ExpressionNode[] | "all">();
    if (where) this.collectRelationTargets(where, relatedModels);

    // Own-model relevance: precise only for a plain filter. A ref-relation path (`customer.country`)
    // can't be evaluated by `match()` on the raw stored record (the relation is a bare uuid there), so
    // fall back to "always relevant" on own-model changes rather than risk wrongly skipping one.
    const precise = where && where.type !== "all" && relatedModels.size === 0;
    // Matched against stored records, so a mirrored field has to be named as the store holds it —
    // otherwise an old build's write to the legacy field would never look relevant.
    // Rebuilt whenever the window state moves on: a filter built while a window was open would keep
    // naming the legacy field after it is dropped, and no later write would look relevant.
    let built: { version: number; matcher: Expression } | null = null;
    const matcher = (): Expression | null => {
      if (!precise) return null;
      const version = this.windows?.version ?? 0;
      if (built?.version !== version) built = { version, matcher: parse(substituteNode(where!, this.mirrors)) };
      return built.matcher;
    };
    // A filter of only relation paths (`address.country`, as the next hop of `customer.address.country`
    // registers it here) depends on a record of this model only through those relations: a write that
    // leaves them as they were can't change what the filter sees.
    // Only for a hop on the way (`viaRelation`): the query's own records are in its result, so any change to
    // one that matches can change what it shows.
    const heads = options?.viaRelation && where && !precise ? this.relationHeads(where) : null;
    const affects = (previous?: JsonObject, next?: JsonObject): boolean => {
      if (heads) return !previous || !next || heads.some((head) => JSON.stringify(previous[head] ?? null) !== JSON.stringify(next[head] ?? null));
      return this.changeAffects(matcher(), previous, next);
    };
    const entry = { notify: listener, affects };
    this.liveListeners.add(entry);
    if (this.isOfCommand) LISTENING.add(this);

    const unsubscribes: Array<() => void> = [
      () => {
        this.liveListeners.delete(entry);
        if (this.liveListeners.size === 0) LISTENING.delete(this);
      }
    ];
    // Cross-model: re-run on a change to a referenced relation target that matches, before or after it,
    // the part of the filter on that target (`customer.country` → `country` on customers), registered on
    // the target the same way — so a path across several relations (`customer.address.country`) is
    // followed hop by hop. A part that can't be matched there (a correlated semi-join) wakes on every
    // change to the target. Self-relations are already covered by the own-model registration above,
    // which is conservative for them.
    for (const [model, filters] of relatedModels) {
      const target = this.resolve(model);
      if (target && target !== (this as unknown as Repository<PropertyMap>)) {
        const targetWhere: ExpressionNode | undefined = filters === "all" ? undefined : filters.length === 1 ? filters[0] : { type: "or", expressions: filters };
        unsubscribes.push(target.subscribeChanges(listener, targetWhere ? { where: targetWhere, viaRelation: true } : undefined));
      }
    }
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }

  /**
   * The reference relations a filter reads, when it reads nothing else: every condition is on a path
   * across one (`address.country`). `null` when any condition reads this record's own fields, an
   * embedded value, or another model through a semi-join.
   */
  private relationHeads(node: ExpressionNode): string[] | null {
    switch (node.type) {
      case "compare":
      case "in":
      case "nin":
      case "contains":
      case "between": {
        const dot = node.property.indexOf(".");
        if (dot < 0) return null;
        const head = node.property.slice(0, dot);
        const relation = this.properties[head] as AnyProperty | undefined;
        return relation && (relation.kind === "relationToOne" || relation.kind === "relationToMany") && relation.storage !== "embed" ? [head] : null;
      }
      case "and":
      case "or": {
        const all: string[] = [];
        for (const child of node.expressions) {
          const heads = this.relationHeads(child);
          if (!heads) return null;
          all.push(...heads);
        }
        return all.length ? [...new Set(all)] : null;
      }
      case "not":
        return this.relationHeads(node.expression);
      default:
        return null;
    }
  }

  /**
   * Collect the target models of every **reference relation** a filter reaches across (the head of a
   * dotted `compare`/`in`/`contains`/`between` path that is a `relationToOne`/`relationToMany`, not an
   * embedded or scalar field) — mirrors `preprocessWhere`'s relation rewrite. Embedded-relation and
   * plain nested paths resolve on the record itself, so they add nothing here.
   */
  private collectRelationTargets(node: ExpressionNode, acc: Map<string, ExpressionNode[] | "all">): void {
    const add = (model: string, filter: ExpressionNode | "all") => {
      const known = acc.get(model);
      if (known === "all") return;
      acc.set(model, filter === "all" ? "all" : [...(known ?? []), filter]);
    };
    switch (node.type) {
      case "compare":
      case "in":
      case "nin":
      case "contains":
      case "between": {
        const dot = node.property.indexOf(".");
        if (dot < 0) return;
        const relation = this.properties[node.property.slice(0, dot)] as AnyProperty | undefined;
        if (
          relation &&
          (relation.kind === "relationToOne" || relation.kind === "relationToMany") &&
          relation.storage !== "embed"
        ) {
          // The rest of the path, on the target: `customer.address.country` → `address.country`.
          add(relation.targetModel, { ...node, property: node.property.slice(dot + 1) } as ExpressionNode);
        }
        return;
      }
      case "and":
      case "or":
        for (const child of node.expressions) this.collectRelationTargets(child, acc);
        return;
      case "not":
        this.collectRelationTargets(node.expression, acc);
        return;
      case "related": {
        // A semi-join depends on the other model's records that its own filter matches (and on whatever that
        // filter reaches, which the target's registration follows); a correlated one, on all of them.
        add(node.model, JSON.stringify(node.where).includes('"type":"outer"') ? "all" : node.where);
        return;
      }
      case "any":
        this.collectRelationTargets(node.predicate, acc);
        return;
      default:
        return;
    }
  }

  // --- unit of work: create / read / save / patch / upsert -----------------------------------

  /**
   * Build a validated, uuid-stamped instance (not yet persisted — call `save` + `persist`, which store it whatever is
   * stored under its uuid; `create` stores it only where nothing is).
   */
  createInstance(data: Partial<InferModel<P>> = {}): InferModel<P> {
    const there = this.there();
    if (there) return this.handOut(there, there.createInstance(data));
    const instance = this.buildInstance(data as Record_);
    const uuid = instance.uuid as Uuid;
    if (uuid !== (data as Record_).uuid) this.cache.setInstance(uuid, instance as InferModel<P>);
    else {
      // Under a uuid it was given there may be a record, which is what a `get()` is for until this one is saved: it may never
      // be, and what others read, and save again, would have its values.
      this.made.set(uuid, instance);
      if (this.made.size > MAX_MADE) this.made.delete(this.made.keys().next().value!);
    }
    return instance as InferModel<P>;
  }

  /**
   * `createInstance` without the identity map: keeps a given non-empty `uuid` (else generates one),
   * validates each given scalar, fills a default for each absent one, and starts relations empty.
   */
  private buildInstance(source: Record_): Record_ {
    if (hasGivenPrototype(source)) source = { ...source };
    const uuid =
      typeof source.uuid === "string" && source.uuid.length > 0 ? source.uuid : this.generateId();
    refuseUuid(uuid);
    const instance: Record_ = { uuid };

    for (const name of Object.keys(this.properties)) {
      const property = this.properties[name] as AnyProperty;
      if (property.kind === "scalar") {
        if (name in source) instance[name] = property.validate(source[name]);
        else if (property.hasDefault) instance[name] = property.makeDefault();
        else if (property.nullable) instance[name] = null;
      } else if (property.kind === "computed") {
        // Derived on read — filled by applyComputed below, never from `source`.
        continue;
      } else if (property.kind === "relationToMany") {
        instance[name] = name in source ? (source[name] ?? []) : [];
      } else {
        instance[name] = name in source ? source[name] : null;
      }
    }

    this.applyComputed(instance);
    return instance;
  }

  all(): QueryCollection<InferModel<P>> {
    return new QueryCollection<InferModel<P>>(this);
  }

  /**
   * The record with `uuid`, or `null`. On a soft-delete model a soft-deleted record reads as missing,
   * as it does in a query; `{ includeDeleted: true }` returns it too (its marker set).
   */
  async get(uuid: Uuid, options?: ReadOptions): Promise<InferModel<P> | null> {
    const there = this.there("reading");
    if (there) return this.handOut(there, await there.getHere(uuid, options, this));
    return this.getHere(uuid, options);
  }

  /** `get()`, in the transaction that this is a repository of, if it is one's. (`from`: see `loadMany`.) */
  private async getHere(uuid: Uuid, options?: ReadOptions, from?: Repository<P>): Promise<InferModel<P> | null> {
    const named = uuidOf(uuid);
    if (named === undefined) return null; // no such record
    uuid = named;
    const refresh = this.readThrough;
    if (refresh || options?.includeDeleted) {
      return ((await this.loadMany([uuid], { refresh, includeDeleted: options?.includeDeleted, from }))[0] ?? null) as InferModel<P> | null;
    }
    const cached = this.served(uuid);
    if (cached && !Reading.isLoading(cached)) {
      // A cached instance may be soft-deleted (materialized via an `includeDeleted` read) — exclude it
      // from a default `get`, consistent with `list()`.
      if (this.softDelete && (cached as Record_)[this.softDelete.field] != null) return null;
      return cached;
    }
    const instance = await this.loadOne(uuid, { from });
    return instance as InferModel<P> | null;
  }

  /** The record's instance, where it is known to show what is stored. */
  private served(uuid: Uuid): InferModel<P> | undefined {
    return this.unread.has(uuid) ? undefined : this.cache.getInstance(uuid);
  }

  /** The records among `uuids` that exist (soft-deleted ones only with `{ includeDeleted: true }`), as `get`. */
  async getMany(uuids: Uuid[], options?: ReadOptions): Promise<InferModel<P>[]> {
    const there = this.there("reading");
    const named = uuids.map(uuidOf).filter((uuid) => uuid !== undefined); // as `get`
    const how = { refresh: this.readThrough, includeDeleted: options?.includeDeleted };
    if (there) return this.handOut(there, (await there.loadMany(named, { ...how, from: this })) as InferModel<P>[]);
    return (await this.loadMany(named, how)) as InferModel<P>[];
  }

  /**
   * Queue an instance (and, via back-references, related instances) for the next `persist`: the fields that
   * changed since its record was last read or stored, so nothing at all for one in which none did.
   */
  save(instance: InferModel<P>): this {
    const there = this.there("save()");
    if (there) this.handOut(there, instance);
    (there ?? this).enqueueSave(instance as Record_);
    return this;
  }

  /**
   * Queue an instance for removal on the next `persist`. On a soft-delete model this stamps the
   * `deletedAt` marker and routes through the normal save path (so the whole record is preserved and
   * every read hides it by default); pass `{ hard: true }` to bypass soft-delete and truly delete it.
   */
  remove(instance: InferModel<P>, options?: { hard?: boolean }): this {
    this.assertNotMigrating("remove()");
    const there = this.there("remove()");
    if (there) {
      there.remove(instance, options);
      return this;
    }
    const record = instance as Record_;
    refuseUuid(record.uuid);
    if (this.softDelete && !options?.hard) this.enqueueSave(record, { removedAt: new Date() });
    else {
      const { backend, pending } = this;
      pending.store.by(pending, () => backend.remove(this.modelName, { uuid: record.uuid as Uuid }, this.ctx));
      pending.noteRemoval(this.holder, record.uuid as Uuid);
    }
    return this;
  }

  /**
   * Restore a soft-deleted record — clears its `deletedAt` marker so default reads see it again.
   * Loads the row including soft-deleted, so pass a uuid (soft-deleted rows aren't returned by default).
   * Returns the restored instance, or `null` if no such record exists. Throws if soft-delete is off.
   */
  async restore(uuid: Uuid): Promise<InferModel<P> | null> {
    if (!this.softDelete) throw new Error(`restore() requires softDelete on "${this.modelName}".`);
    const named = uuidOf(uuid);
    if (named === undefined) return null; // no such record
    const there = this.there("restore()");
    if (there) return this.handOut(there, await there.restore(named));
    uuid = named;
    // As the store has it: it may have been removed by another process since it was read here.
    const [row] = await this.loadMany([uuid], { includeDeleted: true, refresh: true });
    if (!row) return null;
    this.assertNotMigrating("restore()");
    const { field } = this.softDelete;
    (row as Record_)[field] = null;
    await this.inTurn(() => this.saveNow(row as Record_, new Set([field])));
    return row as InferModel<P>;
  }

  /**
   * Insert-only write: `create(data, { onConflict })` never overwrites. `"fail"` (default) throws if
   * the uuid already exists (a `UniqueConstraintError` on every backend); `"ignore"` leaves the existing record alone and resolves
   * `{ inserted: false }` (create-if-absent counters, link-once). Persists immediately; to batch it
   * with other writes use `queueCreate` + `persist()`. In a transaction whose writes wait for its end, what it answers is held to that
   * (`TransactionConflictError`, where somebody else has made the record by then).
   */
  async create(
    data: Partial<InferModel<P>> = {},
    options?: { onConflict?: InsertMode }
  ): Promise<{ inserted: boolean; instance: InferModel<P> }> {
    this.assertImmediateWriteAllowed("create()");
    const there = this.there("create()");
    if (there) {
      const created = await there.create(data, options);
      this.handOut(there, created.instance);
      return created;
    }
    if (this.active?.unit) {
      const given = data && { ...data }; // now: the caller may go on with the object it gave
      return this.inTurn(() => this.createInTransaction(given, options?.onConflict ?? "fail"));
    }
    this.assertInsertOnly();
    const instance = this.buildInstance(data as Record_); // now: the caller may go on with the object it gave
    // Queued only once the flushes before it are done: two creates of one uuid at once each have their own outcome.
    const inserted = await this.inTurn(() => this.insertNow(instance, options?.onConflict ?? "fail"));
    return { inserted, instance: instance as InferModel<P> };
  }

  private assertInsertOnly(): void {
    if (this.backend.capabilities.insertOnly) return;
    throw new Error(`create() needs a backend with insert-only writes; this backend would overwrite on conflict.`);
  }

  /**
   * Store `instance` as a new record, and resolve whether it is. Until then it isn't served: it isn't the record's if it gives way to one
   * that is there, and whoever asks for that is to have that one's values. (One that the application has made of the record, and not saved
   * yet, goes on to be that.) It is served from the moment on in which the store tells of it, or answers with it, so that whoever reads it
   * then has the same instance as the caller (`serveMade`).
   */
  private async insertNow(instance: Record_, insert: InsertMode): Promise<boolean> {
    const { cache, making } = this;
    const uuid = String(instance.uuid);
    const { result } = await this.flushOwn(() => {
      const [before, made] = [cache.getInstance(uuid), this.made.get(uuid)];
      making.set(uuid, { instance });
      this.enqueueSave(instance, { insert, isMade: true });
      if (before) cache.setInstance(uuid, before);
      else cache.deleteInstance(uuid);
      if (made) this.made.set(uuid, made);
    }).finally(() => making.delete(uuid));
    const inserted = result.saved.some((change) => change.model === this.modelName && String(change.record.uuid) === uuid);
    if (!inserted) return false;
    if (cache.getInstance(uuid) !== instance) {
      // One that was read just after it was stored, of what a layer has made of it.
      this.letGo(uuid);
      cache.invalidateResults((_, uuids) => uuids.has(uuid));
      cache.setInstance(uuid, instance as InferModel<P>);
    }
    return true;
  }

  /** `row` is stored, of a record that wasn't known here: where that is what is being stored as a new one, its instance is served. */
  private serveMade(uuid: Uuid, row: JsonObject): void {
    const making = this.making.get(uuid);
    if (!making?.record || this.cache.getBaseline(uuid) || !this.isSame(making.record, row)) return;
    if (this.cache.getInstance(uuid) !== making.instance) this.cache.setInstance(uuid, making.instance as InferModel<P>);
  }

  /**
   * Queue an insert-only write for the next `persist()` (see `create`); returns the new instance. If that gives way to a record that is
   * there, a later save of it stores what has been changed on it since, and nothing else.
   */
  queueCreate(data: Partial<InferModel<P>> = {}, options?: { onConflict?: InsertMode }): InferModel<P> {
    this.assertInsertOnly();
    const there = this.there("queueCreate()");
    if (there) return this.handOut(there, there.queueCreate(data, options));
    const instance = this.createInstance(data);
    this.enqueueSave(instance as Record_, { insert: options?.onConflict ?? "fail" });
    return instance;
  }

  /**
   * Store every write queued so far on this repository's backend — its own, and its siblings' (a save cascades
   * across models) — together: all of them or, if the store refuses one, none (`Capabilities.transactions`). The
   * instances of a refused batch are dropped from the identity maps — a refused insert is never served by
   * `get()`, and a refused update is re-read from the store — though a reference you hold keeps the values you
   * gave it.
   *
   * It answers for what was queued when it was called: a write belongs to the first `persist()` after it. Flushes of
   * one manager take turns, and neither what is queued while one waits nor another call's refusal concerns it. Callers that
   * leave writes queued across an `await` share that first `persist()`, though: give each its own `orm.transaction()`,
   * and its writes stand or fall by themselves.
   * (So do two managers over one backend: a `persist()` of either stores the writes of both, and if it is refused, both
   * are told, each by its own.)
   *
   * Inside a transaction on a write-batching backend (no interactive transactions: in-memory, IndexedDB,
   * SQLite, Mongo), `persist()` on the transaction's own repositories (`tx.repository(…)`) writes
   * nothing yet: the transaction commits everything it queued when it ends, or drops it if it throws.
   */
  persist(): Promise<this> {
    try {
      const there = this.there("persist()");
      if (there) return there.persist().then(() => this);
    } catch (error) {
      return Promise.reject(error);
    }
    const isHooks = this.pending.store.queueing !== undefined;
    const call = this.inTurn(() => this.persistQueued());
    // A hook can't wait for it, and may leave it at that: what refuses the write it runs for mustn't end the process then.
    if (isHooks) call.catch(() => {});
    return call;
  }

  private async persistQueued(): Promise<this> {
    this.assertNotMigrating("persist()");
    const { backend, pending } = this;
    const { queueing } = pending.store;
    if (queueing) {
      // Called by a hook, as something is being queued: what the hook has queued goes with that, once it is whole.
      queueing.isAsked = true;
      await queueing.settled();
      return this;
    }
    const batch = pending.claim(backend);
    const flush = () => {
      if (!batch.outcome) {
        batch.refused ??= pending.takeRefused(); // in its turn: what is refused by now is for the first `persist()` after it
        batch.outcome = this.flushBatch(batch);
      }
      return batch.outcome;
    };
    await pending.exclusive(() => (batch.carried.length ? batch.ready().then(flush) : flush())); // (else begun in this turn)
    return this;
  }

  /**
   * Internal, for the manager: store what is queued together with what `queue` queues on the backend, whatever transaction
   * the caller is in. (So it is for the repositories that are the manager's own.)
   */
  persistWith(queue: () => void): Promise<PersistResult> {
    const { backend, pending } = this;
    let batch = pending.claim(backend);
    return pending.exclusive(async () => {
      if (batch.carried.length) await batch.ready();
      if (batch.isRequeued) batch = pending.claim(backend); // it is on the queue again, with what is to go before it
      return (batch.outcome = this.flushBatch(batch, { queue, keeps: false }));
    });
  }

  /**
   * Queue writes with `queue` and store them by themselves, for a call that does so at once (`create`, `removeWhere`):
   * what it resolves or throws is about those alone. What was queued before (the call, not its turn) goes first, as it
   * always has, in a flush of its own; if that is refused, the `persist()` it was queued for tells of it (`PendingWrites.refuse`). In
   * a transaction, whose writes stand or fall together, it is told here. (`ahead: false`, for a patch: that stays
   * queued, and other flushes aren't waited for, as beside a patch the store computes.)
   */
  private async flushOwn<T>(queue: () => T, { ahead = true } = {}): Promise<{ queued: T; result: PersistResult }> {
    const { backend, pending } = this;
    if (pending.store.queueing) await pending.store.queueing.over();
    const earlier = ahead ? this.claimEarlier() : undefined;
    const flush = async () => {
      await earlier?.();
      await this.windows?.settled();
      // From here on in one turn: nothing another caller queues joins it.
      const own = pending.apart(backend);
      let queued: T;
      try {
        queued = pending.store.within(own, backend, queue);
      } catch (error) {
        pending.store.discard(own, backend, error); // part of it may be queued
        throw error;
      }
      // The caller's to make again when it fails: a store that couldn't begin the flush doesn't keep it for the next one.
      return { queued, result: await (own.outcome = this.flushBatch(own, { keeps: false })) };
    };
    return ahead ? pending.exclusive(flush) : flush();
  }

  /**
   * Store what is queued before a write that is stored at once reads the records it is about: it is to find them as they are
   * saved, and to come after that. So it waits for a flush under way too, which may have taken them along for another caller.
   */
  private async queuedFirst(): Promise<void> {
    if (this.active?.unit) return;
    const { pending } = this;
    if (pending.store.queueing) await pending.store.queueing.over();
    if (!pending.isQueued && !pending.isFlushing(this.modelName)) return;
    await pending.exclusive(this.claimEarlier());
  }

  /**
   * What is queued by now and not asked for yet, for a write that is stored at once to have go ahead of it, in its turn
   * (`exclusive`): then what this returns stores it.
   */
  private claimEarlier(): () => Promise<void> {
    const { backend, pending } = this;
    const { isQueued, requeued } = pending;
    const batch = isQueued || pending.hasFailed ? pending.claim(backend) : undefined; // (else all of it has been told of)
    return async () => {
      if (batch) await this.flushEarlier(batch, isQueued);
      // The store can't be reached, and what is to go first waits for it: made now, this write would come before it.
      if (pending.requeued !== requeued) throw pending.requeued!.reason;
    };
  }

  /** Store what others are still to call `persist()` for (`isQueued`: not only what failed flushes may have left). In its turn. */
  private async flushEarlier(batch: Batch, isQueued = true): Promise<void> {
    const { pending } = this;
    if (batch.carried.length) await batch.ready();
    batch.refused ??= pending.refusal; // to be told by the next `persist()`, which stores nothing of what was queued by then
    const flushing = (batch.outcome ??= this.flushBatch(batch));
    if (pending.inTransaction) await flushing;
    else await flushing.catch((error: unknown) => isQueued && !batch.isRequeued && pending.refuse(error));
  }

  /**
   * Store one batch, and what `queue` adds to it: `backend.persist()`, dropping what it carried from the identity
   * maps if it fails. Where the store couldn't even begin the flush (`keptFlush.ts`), what was queued for a `persist()`
   * waits for the next one, which works out anew what the removals come to (`keeps: false`: it is forgotten).
   */
  private async flushBatch(batch: Batch, { queue, keeps = true }: { queue?: () => void; keeps?: boolean } = {}): Promise<PersistResult> {
    const { backend, pending } = this;
    const { store } = pending;
    const removals: Removal[] = [];
    const isKept = (error: unknown): boolean => {
      batch.removals.unshift(...removals);
      if (keeps && batch.queue === undefined) return false; // the store has it on its queue still, for whoever flushes that next
      if (!forgetFlush(error) || !keeps) return false;
      store.requeue(batch, backend, error);
      return true;
    };
    for (let attempt = 1; ; attempt++) {
      let flushing: Promise<PersistResult>;
      let consequences: Array<() => void> = [];
      let own: PendingQueue | undefined;
      try {
        if (batch.refused) throw batch.refused.reason;
        if (this.windows && !this.windows.known) await this.windows.settled(); // (else the flush begins in this turn)
        if (batch.held.size > 0) store.within(batch, backend, () => batch.release());
        do {
          removals.push(...batch.removals.splice(0));
          if (removals.length) consequences = await this.consequencesOf(removals, pending, batch);
        } while (batch.removals.length > 0);
        own = batch.queue;
        // In one turn: the batch goes back on the backend's queue, and the flush takes it from there.
        flushing = store.within(batch, backend, () => {
          for (const consequence of consequences) consequence();
          queue?.();
          return store.flush(batch, backend, this.ctx);
        });
      } catch (error) {
        // A relation (`restrict`), or a layer below as a consequence was queued, refused it: none of it is stored.
        if (!isKept(error)) store.discard(batch, backend, error);
        throw error;
      }
      try {
        const result = await flushing;
        batch.settle(result);
        return result;
      } catch (error) {
        // A record a removal cascaded to has been changed since it was read: what the removals come to is worked out again.
        const moved = consequences.length > 0 && (error as { code?: unknown } | null)?.code === REMOVAL_CONDITION;
        const again = own !== undefined && !queue && moved && attempt < CHECKED_ATTEMPTS;
        if (!again) {
          if (!isKept(error)) batch.drop(error);
          throw error;
        }
        batch.queue = own;
        batch.isLaunched = false;
        await backOff(attempt);
      }
    }
  }

  /**
   * AND the live filter (`deletedAt IS NULL`) into a plan's `where` when soft-delete is on and the
   * caller didn't ask to include deleted rows — the one place every read excludes soft-deleted rows.
   * `isNull` is null-or-absent, so a legacy/never-touched row (marker absent) reads as live too.
   */
  private liveWhere(where: ExpressionNode, includeDeleted?: boolean): ExpressionNode {
    if (!this.softDelete || includeDeleted) return where;
    const live = isNull(this.softDelete.field).serialize();
    return where.type === "all" ? live : { type: "and", expressions: [where, live] };
  }

  /** Refuse a write while this manager is migrating its store (see `TransactionState.migrating`). */
  private assertNotMigrating(op: string): void {
    if (this.txState.migrating) {
      throw new Error(
        `${op} on "${this.modelName}" while ${this.txState.migrating} is running on the same store: the runner shares this backend's write queue, so the write could be committed with a migration page or discarded with a failed one. Wait for it to finish — or better, migrate before serving writes.`
      );
    }
  }

  /**
   * Refuse an immediately-persisting write (`patch`/`patchWhere`/`upsert`) that would silently escape a
   * transaction — its flush commits at once and can't be rolled back with the surrounding unit of work.
   * On a non-transactional backend it can never be atomic; on a real DB transaction only the tx-scoped
   * repository joins it.
   */
  private assertImmediateWriteAllowed(op: string): void {
    this.assertNotMigrating(op);
    // Where the runtime can tell the transaction's own code from a concurrent caller's, only the code
    // inside the transaction is held to it; elsewhere, everything is while any transaction is open.
    const mode = txContext.available ? (txContext.current(this.txState)?.mode ?? "none") : this.txState.mode;
    // Inside a write-batching transaction the write is read-then-write into its unit (`readInTransaction`).
    if (this.transaction()?.unit) return;
    if (mode === "batching") {
      throw new Error(
        `${op} cannot run inside a transaction on a non-transactional backend in a runtime without AsyncLocalStorage — the transaction's own calls can't be told from a concurrent caller's, so its write would commit immediately. Use save()/remove() inside the transaction, or run on a backend with interactive transactions (Postgres/MySQL).`
      );
    }
    if (mode === "interactive" && !this.active) {
      throw new Error(
        `${op} on the outer repository inside a transaction would commit outside it. Call it on the transaction-scoped repository — tx.repository("${this.modelName}").`
      );
    }
  }

  /**
   * Atomically mutate fields of one record — `patch(uuid, { balance: inc(10), tier: set("gold") })`.
   * Uses the backend's native atomic update ($inc/$mul, SQL arithmetic) when available, else falls
   * back to read-modify-write. Applied immediately (not queued); returns the refreshed instance.
   *
   * Every value written is held to its field's schema: a literal one up front, a computed one (`inc`,
   * `mul`, a value expression) once computed — `inc(0.5)` or `div(…)` into an `integer()` field throws
   * `ValidationError` and writes nothing, on every engine. The native update computes in the store,
   * past that check, so it is used only when the result is sure to pass it: integer arithmetic into an
   * `integer()` or `date()` field, any arithmetic into a `float()`, text into a `text()`, each with its
   * built-in schema (stored values are taken to be valid). Any other computed write — into a field
   * with a schema of its own, a `bigint()`, `decimal()` or boolean, inside an `embedded()` value, or with a
   * result that may be fractional — is computed and checked in JS, on the record as it stands in the flush that
   * writes it: atomic too, at the cost of another round trip.
   *
   * With `{ where }` the patch is conditional: it applies only if the record also matches the guard
   * (`patch(id, { used: inc(n) }, { where: lte("used", cap - n) })`) and resolves `null` — writing
   * nothing — when the record is missing or the guard fails. The guard is part of the write, so
   * concurrent callers can't both pass it (spend caps, revoke).
   *
   * All of that holds on every built-in store. A server (after the `handshake`) and a `PolicyBackend` write what is
   * computed here only while the record still holds what was read, else it is tried again. So does a `SyncBackend`, by itself or
   * under hooks and rules, which makes its patches one after the other. Any other backend without `patchMany`
   * (`HooksBackend`, a remote one before its `handshake`, a custom one), and a server or a policy for a patch
   * of a field the model doesn't declare, take it as read-then-write: correct, but what another writer changes in
   * between can be written over.
   */
  async patch(uuid: Uuid, spec: PatchSpecFor<InferModel<P>>, options?: { where?: Expression; returning?: false }): Promise<InferModel<P> | null>;
  /**
   * With `{ returning: true }`, the record's scalar fields just before and just after *this* write, as
   * detached snapshots — the portable `UPDATE … RETURNING`, for increment-and-return: of two concurrent
   * `patch(id, { n: inc(1) }, { returning: true })`, each gets its own `after.n`. A compare-and-set over
   * the atomic guarded update (`patchReturning`), tried again while another write gets in between;
   * `null` when the record is missing or the guard fails. In a write-batching transaction it reads and
   * queues as the transaction's other writes do, which is then refused if any field of the record has changed by its end.
   */
  async patch(
    uuid: Uuid,
    spec: PatchSpecFor<InferModel<P>>,
    options: { where?: Expression; returning: true }
  ): Promise<{ before: Snapshot<P>; after: Snapshot<P> } | null>;
  async patch(
    uuid: Uuid,
    spec: PatchSpecFor<InferModel<P>>,
    options?: { where?: Expression; returning?: boolean }
  ): Promise<InferModel<P> | { before: Snapshot<P>; after: Snapshot<P> } | null> {
    this.assertImmediateWriteAllowed("patch()");
    const there = this.there("patch()");
    if (there) {
      const patched = await there.patch(uuid, spec, options as { where?: Expression; returning?: false });
      return options?.returning ? patched : this.handOut(there, patched);
    }
    const named = uuidOf(uuid);
    if (named === undefined) return null; // no such record
    const given = spec && { ...spec }; // now: the caller may go on with the object it gave
    return this.inTurn(() => this.patchNow(named, given, options));
  }

  private async patchNow(
    uuid: Uuid,
    spec: PatchSpecFor<InferModel<P>>,
    options?: { where?: Expression; returning?: boolean }
  ): Promise<InferModel<P> | { before: Snapshot<P>; after: Snapshot<P> } | null> {
    // Which windows are open decides the fields written — and a model declaring one is registered only
    // once that's known.
    if (this.mirrors.size > 0) await this.windows?.ready;
    const ops = this.patchOps(spec, uuid);
    if (options?.returning) return this.patchReturningOne(uuid, ops, options.where);
    // The cached instance stays the record's one instance: the write brings it up to the patched values
    // (keeping fields edited here and not yet saved), so an object reached through a relation, or held
    // from an earlier read, never holds the old ones. Saved, those would be written back over the patch.
    if (this.active?.unit) {
      const where = options?.where ? and(eq("uuid", uuid), options.where) : eq("uuid", uuid);
      const pre = await this.preprocessWhere(where.serialize());
      const [row] = await this.patchInTransaction(this.active.unit, substituteNode(pre.node, this.mirrors), ops);
      return row ? ((await this.instancesOf([row.shown]))[0] ?? null) : null;
    }
    const seen = this.baselinesOf([uuid]);
    if (!(await this.writePatch(uuid, ops, options?.where))) return null;
    // The result cache can't tell which cached queries the new values move the record into or out of.
    this.cache.invalidateResults();
    await this.catchUp(seen);
    return this.get(uuid);
  }

  /**
   * What `spec` writes, in stored form, to the record `uuid` (to several, without one). The uuid is what names a record:
   * patched, the record would be written over the one of that uuid, or beside itself. A whole record may be given, though,
   * with its own.
   */
  private patchOps(spec: PatchSpecFor<InferModel<P>>, uuid?: Uuid): Record<string, PatchOp> {
    const given = normalizePatch(spec);
    if (given.uuid && !(given.uuid.kind === "set" && given.uuid.value === uuid)) {
      throw new ValidationError([{ message: `"uuid" can't be patched: it says which record is meant.`, path: ["uuid"] }]);
    }
    delete given.uuid;
    const ops = deriveOps(this.derived, this.mirrorOps(this.encodePatchOps(given)));
    this.stampUpdatedAt(ops);
    return ops;
  }

  /** `patch(…, { returning: true })`: see there. */
  private async patchReturningOne(uuid: Uuid, ops: Record<string, PatchOp>, guard: Expression | undefined): Promise<{ before: Snapshot<P>; after: Snapshot<P> } | null> {
    const where = guard ? and(eq("uuid", uuid), guard) : eq("uuid", uuid);
    const pre = await this.preprocessWhere(where.serialize());
    const node = substituteNode(pre.node, this.mirrors);
    let result: { before: JsonObject; after: JsonObject } | null;
    if (this.active?.unit) {
      result = (await this.patchInTransaction(this.active.unit, node, ops, { everything: true }))[0] ?? null;
    } else {
      const seen = this.baselinesOf([uuid]);
      const { backend } = this;
      if (isRewriting(backend)) {
        const flush = (queue: () => void) => this.flushOwn(queue, { ahead: false });
        result = (await this.rewriteRows(backend, node, ops, flush, { only: uuid }))[0] ?? null;
      } else if (isSerialPatching(backend)) result = (await this.patchSerially(backend, node, ops))[0] ?? null;
      else result = await patchReturning(backend, this.ctx, this.modelName, node, (row) => this.patchRow(row, ops));
      this.cache.invalidateResults();
      await this.catchUp(seen);
    }
    return result && { before: this.snapshot(result.before), after: this.snapshot(result.after) };
  }

  /** A stored row's scalar fields, decoded, in a new object (`Snapshot`). */
  private snapshot(row: JsonObject): Snapshot<P> {
    const out: Record_ = { uuid: row.uuid };
    for (const [name, property] of Object.entries(this.properties) as Array<[string, AnyProperty]>) {
      if (property.kind === "scalar") this.takeFrom(row, out, name, property);
    }
    return out as Snapshot<P>;
  }

  /** Whether a write to `uuid` is queued here (by this repository's queue, or its transaction's) and not yet stored. */
  private hasQueuedWrite(uuid: Uuid): boolean {
    return this.pending.has(this.holder, uuid);
  }

  /** The cached instances among `uuids`, each with its write baseline as it stands before a write. */
  private baselinesOf(uuids: Uuid[]): Map<Uuid, JsonObject | undefined> {
    const seen = new Map<Uuid, JsonObject | undefined>();
    for (const uuid of uuids) if (this.cache.getInstance(uuid)) seen.set(uuid, this.cache.getBaseline(uuid));
    return seen;
  }

  /**
   * After a write made here, bring the cached instances in `seen` up to the store. The write's change
   * event has normally done it already: it moved the baseline (see the change-feed handler). A feed that
   * reports later than the write resolves (a remote store's) hasn't, and the instance would keep the old
   * values: those are read back from the store and merged the same way. An instance with no baseline to
   * merge from is dropped from the identity map, so the next read loads it afresh: not one whose save waits, which the
   * store needn't hold yet.
   */
  private async catchUp(seen: Map<Uuid, JsonObject | undefined>): Promise<void> {
    const behind = [...seen].filter(([uuid, was]) => this.cache.getInstance(uuid) && this.cache.getBaseline(uuid) === was).map(([uuid]) => uuid);
    if (!behind.length) return;
    const plan: QueryPlan = { model: this.modelName, where: inList("uuid", behind).serialize(), order: [], paging: { start: 0 } };
    const rows = new Map((await this.backend.query(plan, this.ctx)).map((row) => [String(row.uuid), row]));
    for (const uuid of behind) {
      const instance = this.cache.getInstance(uuid) as Record_ | undefined;
      const was = this.cache.getBaseline(uuid);
      // Moved on meanwhile (a late event arrived), or gone from the cache: nothing to do.
      if (!instance || was !== seen.get(uuid)) continue;
      const row = rows.get(uuid);
      if (!row || !was) {
        if (!this.hasQueuedWrite(uuid)) this.cache.deleteInstance(uuid);
        continue;
      }
      this.adoptCommitted(instance, was, row);
      this.cache.setBaseline(uuid, row);
    }
  }

  /** Write one record's patch (see `patch`); resolves whether a record changed. */
  private async writePatch(uuid: Uuid, ops: Record<string, PatchOp>, where: Expression | undefined): Promise<boolean> {
    if (where) return this.patchGuarded(uuid, ops, where);
    if (Object.keys(ops).length === 0) return (await this.countStored(this.planFor(eq("uuid", uuid)))) > 0; // (as there)
    if (isPatching(this.backend) && this.nativePatchable(ops)) {
      const range = this.rangeGuard(ops);
      if (!range) return (await this.backend.patch(this.modelName, uuid, ops, this.ctx)) !== 0;
      if (isMultiPatching(this.backend) && (await this.backend.patchMany(this.modelName, and(eq("uuid", uuid), parse(range)).serialize(), ops, this.ctx)) > 0) return true;
      // Missing, or its result would leave its field's range: the checked path tells which.
    }
    return (await this.patchChecked(eq("uuid", uuid).serialize(), ops, { only: uuid })) > 0;
  }

  /** Apply `ops` to `uuid` only if `guard` also holds; resolves whether a record changed. */
  private async patchGuarded(uuid: Uuid, ops: Record<string, PatchOp>, guard: Expression): Promise<boolean> {
    // Same preprocessing as `patchWhere`, so policy/relation rewrites apply to the guard too.
    const pre = await this.preprocessWhere(and(eq("uuid", uuid), guard).serialize());
    pre.node = substituteNode(pre.node, this.mirrors); // a guard naming a renamed field reads the live one
    // Nothing to write, which Mongo refuses to be asked: only whether the record is there, and the guard holds.
    if (Object.keys(ops).length === 0) {
      return (await this.countStored({ model: this.modelName, where: pre.node, order: [], paging: { start: 0 } })) > 0;
    }
    if (isMultiPatching(this.backend) && this.nativePatchable(ops)) {
      const range = this.rangeGuard(ops);
      const where: ExpressionNode = range ? { type: "and", expressions: [pre.node, range] } : pre.node;
      if ((await this.backend.patchMany(this.modelName, where, ops, this.ctx)) > 0) return true;
      // No row passed the guard — or one did, but its result would leave its field's range.
      if (!range) return false;
    }
    return (await this.patchChecked(pre.node, ops, { only: uuid })) > 0;
  }

  /**
   * Patch the records matching `where` by computing `ops` here (`patchRow`), each value held to its field's schema:
   * one refused value writes nothing. Resolves how many were written; `seen` takes the cached ones' baselines as they
   * stood before that. `only` is the one record that can match, where that is known.
   *
   * Every store of the library computes them on the record as it stands in the write itself (`rewriteRows`): concurrent
   * writers' `inc`s all count, a guard lets only as many through as it admits, and the records are written
   * together. What can only patch in place (a server, a policy, a backend from before 3.0.0) takes them a few at
   * a time, each only while it still is as it was read (`patchAsRead`). Over a `SyncBackend` they are saved, one patch after the
   * other and as they were read too (`patchSerially`). Any other (and a server or a policy, for a key the model doesn't declare,
   * which only a whole-record write stores as the reference does) has them written back whole.
   */
  private async patchChecked(
    where: ExpressionNode,
    ops: Record<string, PatchOp>,
    { seen, only }: { seen?: Map<Uuid, JsonObject | undefined>; only?: Uuid } = {}
  ): Promise<number> {
    const written = this.patchedFields(ops);
    const kept = derivedTouched(this.derived, Object.keys(ops)).map((field) => field.name);
    const stored = (name: string) => {
      const kind = (this.properties[name] as AnyProperty | undefined)?.kind;
      return kept.includes(name) || (kind !== undefined && kind !== "computed");
    };
    const { backend } = this;
    if (isRewriting(backend)) {
      return (await this.rewriteRows(backend, where, ops, (queue) => this.flushOwn(queue, { ahead: false }), { seen, only })).length;
    }
    if (isMultiPatching(backend) && written.every(stored)) {
      const isAlone = !this.active && isTransactional(backend) && backend.capabilities.transactions;
      if (!isAlone) return this.patchAsRead(backend, where, ops, seen);
      // A backend, or a layer, from before 3.0.0 with transactions: together there too, by the store itself where it is reached.
      const snapshot = { stale: false };
      const together = backend.transaction(async (tx) => {
        const flush = async (queue: () => void) => {
          queue();
          return { result: await tx.persist(this.ctx) };
        };
        if (isRewriting(tx)) return (await this.rewriteRows(tx, where, ops, flush, { seen, only })).length;
        return this.patchAsRead(tx as Backend & MultiPatchingBackend, where, ops, seen, snapshot);
      }, this.ctx);
      // MySQL shows a transaction its records as they were when it began, however often they are read: begin anew without one.
      return together.catch((error: unknown) => {
        if (snapshot.stale) return this.patchAsRead(backend, where, ops, seen);
        throw error;
      });
    }
    if (isSerialPatching(backend)) return (await this.patchSerially(backend, where, ops, seen)).length;
    await this.queuedFirst(); // the flush has it go ahead: read before that, the records would be told of as they were
    const rows = await this.rowsToPatch(backend, where);
    this.noteBaselines(rows.map((row) => String(row.uuid)), seen);
    for (const row of rows) this.patchRow(row, ops);
    if (rows.length > 0) {
      await this.flushOwn(() => {
        for (const row of rows) this.backend.save(this.modelName, row, this.ctx, dirtyHint(written));
      });
    }
    return rows.length;
  }

  /**
   * Patch the records matching `where` on a backend that has patches made one after the other (`SerialPatchingBackend`): read,
   * computed here, and saved, all of them or none, with the fields that `ops` write. No other patch comes in between. Something
   * else may (a pull, a save, another process), so the backend looks at each record once more as it writes. Where one isn't as it
   * was read, in any of its fields (a hook computes from those it likes), all are read again. Resolves them before and after.
   *
   * One that `ops` leave as it is is treated as by a save that changes nothing (`Backend.resave`).
   */
  private async patchSerially(
    backend: Backend & SerialPatchingBackend,
    where: ExpressionNode,
    ops: Record<string, PatchOp>,
    seen?: Map<Uuid, JsonObject | undefined>
  ): Promise<Array<{ before: JsonObject; after: JsonObject }>> {
    await this.queuedFirst();
    const written = this.patchedFields(ops);
    const same = (field: string, a: JsonValue | undefined, b: JsonValue | undefined) => this.sameValueStored(field, a, b);
    return backend.patchInTurn(async () => {
      for (let attempt = 1; ; attempt++) {
        const rows = await this.rowsToPatch(backend, where);
        this.noteBaselines(rows.map((row) => String(row.uuid)), seen);
        const patched = rows.map((before) => ({ before, after: this.patchRow(copyStored(before), ops) }));
        if (patched.length === 0) return patched;
        const moved = new PatchContentionError(this.modelName, attempt);
        const queue = () => {
          for (const { before, after } of patched) {
            const as = { stored: before, fields: NOTHING, allBut: NOTHING, same };
            const check = (now: JsonObject | undefined) => {
              if (!stands(as, now)) throw moved;
            };
            if (isChecking(backend)) backend.queueCheck(this.modelName, String(before.uuid), check, this.ctx);
            if (this.isUnchanged(before, after, written)) backend.resave?.(this.modelName, after, this.ctx);
            else backend.save(this.modelName, after, this.ctx, dirtyHint(written));
          }
        };
        try {
          await this.flushOwn(queue);
          return patched;
        } catch (error) {
          if (error !== moved || attempt === CHECKED_ATTEMPTS) throw error;
          await backOff(attempt);
        }
      }
    });
  }

  /** What `ops` make of a stored record, in place: computed (`applyOps`) and held to its fields' schemas (`checkComputed`). */
  private patchRow(row: JsonObject, ops: Record<string, PatchOp>): JsonObject {
    this.applyOps(row, ops);
    this.checkComputed(row, ops);
    return row;
  }

  /** Add the baselines of the cached instances among `uuids`, as they stand, to `seen`. */
  private noteBaselines(uuids: Uuid[], seen: Map<Uuid, JsonObject | undefined> | undefined): void {
    if (seen) for (const [uuid, baseline] of this.baselinesOf(uuids)) seen.set(uuid, baseline);
  }

  /** The stored records `where` matches, in uuid order. */
  private async rowsToPatch(backend: Backend, where: ExpressionNode): Promise<JsonObject[]> {
    const rows = await backend.query({ model: this.modelName, where, order: [], paging: { start: 0 } }, this.ctx);
    return rows.sort((a, b) => byUuid(String(a.uuid), String(b.uuid)));
  }

  /**
   * Patch the records matching `where` in one flush (on D1, one per `rewritesPerPersist`), which computes each on the
   * record as it stands when it is written (`RewritingBackend`), if it still matches then. So nothing can come in
   * between, not even in a MySQL transaction, whose reads go on showing a record as it was when the transaction
   * began. Resolves the written records before and after. (`persist` flushes what it is given to queue, by itself.)
   */
  private async rewriteRows(
    backend: Backend & RewritingBackend,
    where: ExpressionNode,
    ops: Record<string, PatchOp>,
    persist: (queue: () => void) => Promise<{ result: PersistResult }>,
    { seen, only }: { seen?: Map<Uuid, JsonObject | undefined>; only?: Uuid } = {}
  ): Promise<Array<{ before: JsonObject; after: JsonObject }>> {
    let uuids: Uuid[];
    if (only !== undefined) uuids = [only];
    else if (backend.rewritesPerPersist === undefined) {
      uuids = await backend.queryUuids({ model: this.modelName, where, order: [], paging: { start: 0 } }, this.ctx);
    } else {
      // Written in several flushes: so that a refused value still writes nothing, each is computed beforehand too.
      const rows = await backend.query({ model: this.modelName, where, order: [], paging: { start: 0 } }, this.ctx);
      uuids = rows.map((row) => String(this.patchRow(row, ops).uuid));
    }
    uuids.sort(byUuid); // as every patch writes its records: two over the same ones wait for each other, not both
    this.noteBaselines(uuids, seen);
    const filter = parse(where);
    const dirty = dirtyHint(this.patchedFields(ops));
    const done: Array<{ before: JsonObject; after: JsonObject }> = [];
    const perPersist = backend.rewritesPerPersist ?? uuids.length;
    for (let at = 0; at < uuids.length; at += perPersist) {
      const patched = new Map<Uuid, { before: JsonObject; after: JsonObject }>();
      const queue = () => {
        for (const uuid of uuids.slice(at, at + perPersist)) {
          const patch = (stored: JsonObject): Rewritten => {
            patched.delete(uuid); // (called again where the store has to start over)
            if (!filter.match(stored)) return null;
            const after = this.patchRow(copyStored(stored), ops);
            patched.set(uuid, { before: stored, after });
            return { save: after, dirty };
          };
          backend.queueRewrite(this.modelName, uuid, patch, this.ctx);
        }
      };
      const { result } = await persist(queue).catch((error: unknown) => {
        throw done.length > 0 ? partlyPatched(error, done.length, uuids.length) : error;
      });
      const written = new Set(result.saved.filter((change) => change.model === this.modelName).map((change) => String(change.record.uuid)));
      for (const [uuid, row] of patched) if (written.has(uuid)) done.push(row);
    }
    return done;
  }

  /**
   * Patch the records matching `where` on a backend that can only set values (`patchMany`): read, computed here, and
   * written as a compare-and-set, only while the record still matches `where` and the fields the ops read hold what was
   * read. All are computed and checked before any is written. One that has changed is read and tried again; one that
   * hasn't, and wasn't found all the same, is compared value by value (`unchangedInside`), and given up if that fails too.
   *
   * Several records go in one call where the backend tells which it has written (`patchMany`'s `written`: a server
   * does), each with its own values, told apart by the uuid; elsewhere each is a call. So a call that fails (a
   * unique key, a lost connection) leaves the ones before it patched, and its error says how many (`patched`).
   *
   * In a transaction, whose reads may be of a `snapshot`, it ends at a record that isn't found though it is as it was
   * read, and sets `stale`: that may be what the snapshot shows, not what the record is.
   */
  private async patchAsRead(
    backend: Backend & MultiPatchingBackend,
    where: ExpressionNode,
    ops: Record<string, PatchOp>,
    seen?: Map<Uuid, JsonObject | undefined>,
    snapshot?: { stale: boolean }
  ): Promise<number> {
    const written = this.patchedFields(ops);
    const reads = this.fieldsRead(ops);
    const perCall = Math.max(1, Math.floor((CHECKED_VALUES - valuesIn(where)) / (reads.length + 2)));
    let changed = 0;
    let total = 0;
    /** The records the store didn't find though they are as they were read, and how often in a row. */
    const unfound = new Map<Uuid, number>();
    let rows = await this.rowsToPatch(backend, where);
    this.noteBaselines(rows.map((row) => String(row.uuid)), seen);
    try {
      for (let attempt = 1; rows.length > 0; attempt++) {
        total ||= rows.length;
        const before = copyStored(rows);
        for (const row of rows) this.patchRow(row, ops);
        const moved: Uuid[] = [];
        for (let at = 0; at < rows.length; ) {
          const chunk = rows.slice(at, at + (this.tellsWritten ? perCall : 1));
          const asRead = chunk.map((row, i) => {
            const uuid = String(row.uuid);
            const times = unfound.get(uuid) ?? 0;
            if (times > 4) throw new PatchContentionError(this.modelName, attempt, "patch", true);
            return and(eq("uuid", uuid), (times > 0 ? unchangedInside : unchanged)(before[at + i]!, reads));
          });
          const guard = and(parse(where), inList("uuid", chunk.map((row) => String(row.uuid))), or(...asRead));
          const told: Uuid[] = [];
          const count = await backend.patchMany(this.modelName, guard.serialize(), valuesOf(chunk, written), this.ctx, told);
          changed += count;
          if (count > 0) this.tellsWritten ??= told.length > 0;
          if (count < chunk.length) moved.push(...chunk.map((row) => String(row.uuid)).filter((uuid) => !told.includes(uuid)));
          at += chunk.length;
        }
        if (!moved.length) break;
        if (attempt === CHECKED_ATTEMPTS) throw new PatchContentionError(this.modelName, CHECKED_ATTEMPTS);
        await backOff(attempt);
        const last = new Map(before.map((row) => [String(row.uuid), JSON.stringify(row)]));
        rows = await this.rowsToPatch(backend, and(parse(where), inList("uuid", moved)).serialize());
        for (const row of rows) {
          const uuid = String(row.uuid);
          if (last.get(uuid) !== JSON.stringify(row)) unfound.delete(uuid);
          else unfound.set(uuid, (unfound.get(uuid) ?? 0) + 1);
          if (snapshot && unfound.has(uuid)) {
            snapshot.stale = true;
            throw new PatchContentionError(this.modelName, attempt, "patch", true);
          }
        }
      }
    } catch (error) {
      throw changed > 0 && !snapshot ? partlyPatched(error, changed, total) : error;
    }
    return changed;
  }

  /** Whether the backend tells which records a `patchMany` has written, once one has told (`patchAsRead`). */
  private tellsWritten?: boolean;

  /** The fields whose stored values decide what `ops` write: these have to be as they were read. */
  private fieldsRead(ops: Record<string, PatchOp>): string[] {
    const kept = derivedTouched(this.derived, Object.keys(ops));
    const hidden = kept.length ? (this.backend as Backend & Partial<FieldHiding>).hiddenFields?.(this.modelName, this.ctx) : null;
    const reads = [
      ...Object.entries(ops).flatMap(([name, op]) => {
        const head = this.embeddedHead(name);
        const named = op.kind === "setExpr" ? namedPaths(op.value) : [];
        if (head) return [head, ...named]; // a key into an embedded value is written back as the whole value
        return op.kind === "set" || op.kind === "unset" || op.kind === "setExpr" ? named : [name];
      }),
      // (Not one an access policy hides: it computes what the index keeps of that itself.)
      ...kept.map((field) => field.source).filter((source) => !hidden?.has(source.split(".")[0]!))
    ];
    return [...new Set(reads)];
  }

  /**
   * The declared `embedded()` field a dotted patch key reaches into (`"address.city"` → `"address"`), or
   * undefined for any other key. Such a key patches inside the field's value on every engine.
   */
  private embeddedHead(name: string): string | undefined {
    const dot = name.indexOf(".");
    if (dot <= 0) return undefined;
    const head = name.slice(0, dot);
    const property = this.properties[head] as AnyProperty | undefined;
    return property?.kind === "scalar" && property.type === "embedded" ? head : undefined;
  }

  /**
   * The top-level fields `ops` write: a key into an `embedded()` field counts as that field, which is
   * written back whole. What `stampUpdatedAt` and `mirrorOps` added is among the ops already; what a
   * portable index keeps of a patched field (`checkComputed` recomputes it) is added here.
   */
  private patchedFields(ops: Record<string, PatchOp>): string[] {
    const names = Object.keys(ops);
    return [...new Set([...names.map((name) => this.embeddedHead(name) ?? name), ...derivedTouched(this.derived, names).map((field) => field.name)])];
  }

  /**
   * `applyPatch`, with a dotted key under an `embedded()` field (`embeddedHead`) applied at that path
   * inside a copy of the field's value — `{ "address.city": set("Bonn") }`, `{ "stats.views": inc(1) }` —
   * creating the objects on the way that aren't there. Every op reads the record as it was before any.
   */
  private applyOps(row: JsonObject, ops: Record<string, PatchOp>): void {
    const nested = Object.keys(ops).filter((name) => this.embeddedHead(name));
    if (!nested.length) return applyPatch(row, ops);
    const before = copyStored(row);
    applyPatch(row, Object.fromEntries(Object.entries(ops).filter(([name]) => !nested.includes(name))));
    for (const name of nested) {
      const path = name.split(".");
      const head = path[0]!;
      const value = row[head];
      const root: JsonObject = typeof value === "object" && value !== null && !Array.isArray(value) ? copyStored(value) : {};
      let target = root;
      let source: JsonValue | undefined = before[head];
      // Only what an object holds itself is walked into, nothing it inherits.
      const own = (object: JsonObject, name: string) => (Object.prototype.hasOwnProperty.call(object, name) ? object[name] : undefined);
      for (const segment of path.slice(1, -1)) {
        const next = own(target, segment);
        target = target[segment] = typeof next === "object" && next !== null && !Array.isArray(next) ? next : {};
        source = typeof source === "object" && source !== null && !Array.isArray(source) ? own(source as JsonObject, segment) : undefined;
      }
      const last = path[path.length - 1]!;
      // The op sees the value at its path as it was, as `applyPatch` has every op see the record before.
      const scope: JsonObject = typeof source === "object" && source !== null && !Array.isArray(source) ? { ...(source as JsonObject) } : {};
      const op = ops[name]!;
      // A value expression reads the record, not the object it writes into.
      applyPatch(scope, { [last]: op.kind === "setExpr" ? { kind: "set", value: parseValue(op.value).evaluate(before) } : op });
      if (scope[last] === undefined) delete target[last];
      else target[last] = scope[last]!;
      row[head] = root;
    }
    // The patched value is held to the field's schema, as a whole value written to it would be.
    for (const head of new Set(nested.map((name) => this.embeddedHead(name)!))) {
      const property = this.properties[head] as Extract<AnyProperty, { kind: "scalar" }>;
      row[head] = property.encode(property.validate(property.decode(row[head] as never))) as JsonValue;
    }
  }

  /** Count the stored rows a (preprocessed) plan matches. */
  private async countStored(plan: QueryPlan): Promise<number> {
    return isCounting(this.backend) ? this.backend.count(plan, this.ctx) : (await this.backend.query(plan, this.ctx)).length;
  }

  /**
   * What keeps a patch the store computes natively (`inc`, `mul`, `setExpr`) inside the range its field
   * validates, as `checkComputed` holds the checked path to it: the safe-integer range for an
   * `integer()` (|n| ≤ 2^53 − 1), a finite number for a `float()` (|n| ≤ Number.MAX_VALUE, which leaves
   * out ±Infinity and NaN), and the `Date` range for a `date()` (|ms| ≤ 8.64e15). `null` when no op
   * computes into such a field. The store can't refuse a computed value, so the guard joins the
   * update's `WHERE`: a row whose result would leave the range is left out, and the caller finishes it
   * on the checked path, which refuses it.
   */
  private rangeGuard(ops: Record<string, PatchOp>): ExpressionNode | null {
    const bounds: ExpressionNode[] = [];
    for (const [name, op] of Object.entries(ops)) {
      const property = this.properties[name] as AnyProperty | undefined;
      if (property?.kind !== "scalar") continue;
      const limit = COMPUTED_RANGE[property.type];
      if (limit === undefined) continue;
      const value: ValueNode | null =
        op.kind === "inc" || op.kind === "mul"
          ? { type: "arith", op: op.kind === "inc" ? "+" : "*", operands: [{ type: "field", path: name }, { type: "lit", value: op.by }] }
          : op.kind === "setExpr"
            ? op.value
            : null;
      if (!value) continue;
      bounds.push(
        { type: "expr", left: value, comparator: "<=", right: { type: "lit", value: limit } },
        { type: "expr", left: value, comparator: ">=", right: { type: "lit", value: -limit } }
      );
    }
    return bounds.length ? { type: "and", expressions: bounds } : null;
  }

  /**
   * Remove every record matching `filter` — `removeWhere(lt("expiresAt", now))` — and resolve how many
   * were removed. `filter` is preprocessed as for `patchWhere` (relation filters, renamed fields), the
   * matching records are found, and their removals go out in one `persist`: one transaction on the
   * stores that have them, so either all are removed or none. Each is removed only while it still matches: one
   * another writer has changed in between stays, and isn't counted (`Backend.remove`). Where relations are declared
   * `onDelete` over this model, the records and what hangs on them go together, as they are read; if one of them
   * has changed by then, all are read again. On a soft-delete model this stamps the marker on the matching
   * live records, as `remove()` does; `{ hard: true }` deletes them (soft-deleted ones included). Applied
   * immediately, like `patchWhere`. In a write-batching transaction the commit holds the records to being there, and to what the
   * filter names of them, as for `patchWhere`: of two that remove the last of something, one is refused.
   */
  async removeWhere(filter: Expression, options?: { hard?: boolean }): Promise<number> {
    this.assertImmediateWriteAllowed("removeWhere()");
    const there = this.there("removeWhere()");
    if (there) return there.removeWhere(filter, options);
    return this.inTurn(() => this.removeNow(filter, options));
  }

  private async removeNow(filter: Expression, options?: { hard?: boolean }): Promise<number> {
    await this.queuedFirst();
    if (this.softDelete && !options?.hard) {
      const live = and(filter, isNull(this.softDelete.field));
      return this.patchWhereNow(live, { [this.softDelete.field]: new Date() } as unknown as PatchSpecFor<InferModel<P>>);
    }
    if (this.mirrors.size > 0) await this.windows?.ready;
    const pre = await this.preprocessWhere(filter.serialize());
    pre.node = substituteNode(pre.node, this.mirrors);
    const plan: QueryPlan = { model: this.modelName, where: pre.node, order: [], paging: { start: 0 } };
    const followed = this.isFollowed();
    const unit = this.active?.unit;
    if (unit) {
      // The caller goes by how many there were: as for a patch, the commit holds them to being there, and to match.
      const goneBy = fieldsGoneBy(pre.node, []);
      const uuids = await this.readInTransaction(unit, plan, (rows) => rows.map((found) => {
        const uuid = found.row.uuid as Uuid;
        this.relyOn(unit, found, goneBy);
        if (found.now && !this.stored.has(uuid)) this.stored.set(uuid, found.now);
        return uuid;
      }));
      // What hangs on them goes now, as in a database's transaction: not what is made anew after this call.
      const removals = followed ? uuids.map((uuid) => ({ model: this.modelName, uuid })) : [];
      const consequences = await this.consequencesOf(removals);
      // (Another call of the transaction may have removed one meanwhile, which counts it.)
      if (uuids.some((uuid) => unit.row(this.modelName, uuid) === null)) return this.removeNow(filter, options);
      unit.atOnce(() => {
        for (const uuid of uuids) this.backend.remove(this.modelName, { uuid }, this.ctx, followed ? undefined : pre.node);
        for (const queue of consequences) queue();
      });
      this.cache.invalidateResults();
      return uuids.length;
    }
    if (followed) return this.removeFollowed(plan);
    const uuids = this.active ? await this.uuidsToRemove(plan) : await this.backend.queryUuids(plan, this.ctx);
    if (uuids.length === 0) return 0;
    const { result } = await this.flushOwn(() => {
      for (const uuid of uuids) this.backend.remove(this.modelName, { uuid }, this.ctx, pre.node);
    });
    return this.countRemoved(uuids, result);
  }

  /**
   * In a database's transaction: the records that `plan` matches. Of those that it names, what they are is remembered: one of them may be
   * made again in here, which is taken back with the removal if it fails.
   */
  private async uuidsToRemove(plan: QueryPlan): Promise<Uuid[]> {
    if (!uuidsNamed(plan.where)) return this.backend.queryUuids(plan, this.ctx);
    const rows = await this.backend.query(plan, this.ctx);
    for (const row of rows) if (!this.stored.has(String(row.uuid))) this.stored.set(String(row.uuid), row);
    return rows.map((row) => String(row.uuid));
  }

  /**
   * How many of `uuids` a flush says it removed. Only this call's removals: the flush also carries removes
   * queued earlier and not yet persisted.
   */
  private countRemoved(uuids: readonly Uuid[], result: PersistResult): number {
    this.cache.invalidateResults();
    const ours = new Set(uuids.map(String));
    return new Set(result.removed.filter((change) => change.model === this.modelName).map((change) => String(change.record.uuid)).filter((uuid) => ours.has(uuid))).size;
  }

  /** Whether a removal of this model's records has consequences for others (`settleRemovals`). */
  private isFollowed(): boolean {
    const kinds: OnDelete[] = ["cascade", "restrict", "setNull"];
    return [...(this.resolve.all?.() ?? [])].some((repository) => kinds.some((kind) => repository.referencesTo(this.modelName, kind).length > 0));
  }

  /**
   * `removeWhere` over a model whose removals have consequences: those are worked out for the records as read, so
   * the flush goes through only if all of them still match, and is worked out and tried again if not. It carries
   * nothing of other callers': what they had queued went first, and what they queue meanwhile waits.
   */
  private async removeFollowed(plan: QueryPlan): Promise<number> {
    for (let attempt = 1; ; attempt++) {
      const uuids = await this.backend.queryUuids(plan, this.ctx);
      if (uuids.length === 0) return 0;
      const consequences = await this.consequencesOf(uuids.map((uuid) => ({ model: this.modelName, uuid })));
      try {
        const { result } = await this.flushOwn(() => {
          for (const uuid of uuids) this.backend.remove(this.modelName, { uuid }, this.ctx, plan.where, "fail");
          for (const queue of consequences) queue();
        });
        return this.countRemoved(uuids, result);
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== REMOVAL_CONDITION) throw error;
        if (attempt === CHECKED_ATTEMPTS) throw new PatchContentionError(this.modelName, CHECKED_ATTEMPTS, "removal");
        await backOff(attempt);
      }
    }
  }

  /**
   * Atomically mutate every record matching `filter` — `patchWhere(lt("stock", 1), { status: set("oos") })`.
   * Uses the backend's native set-update (`updateMany` / SQL `UPDATE ... WHERE`) for what the store can
   * compute; anything else is computed here (see `patch`), and all of it written or none. On D1, and through a server
   * or a `PolicyBackend`, that takes several writes: if one fails, those before it stay, and the error says how many
   * records they were (`patched`). Returns the number of records the store actually changed. `filter`
   * is preprocessed so policy/relation rewrites apply exactly as they do for a normal query. Computed values
   * are held to their fields' schemas as in `patch`; when that has to happen in JS, every matched row is
   * computed and checked before any is written, so one refused value writes nothing.
   */
  async patchWhere(filter: Expression, spec: PatchSpecFor<InferModel<P>>): Promise<number> {
    this.assertImmediateWriteAllowed("patchWhere()");
    const there = this.there("patchWhere()");
    if (there) return there.patchWhere(filter, spec);
    const given = spec && { ...spec }; // now: the caller may go on with the object it gave
    return this.inTurn(() => this.patchWhereNow(filter, given));
  }

  private async patchWhereNow(filter: Expression, spec: PatchSpecFor<InferModel<P>>): Promise<number> {
    if (this.mirrors.size > 0) await this.windows?.ready;
    const matching = filter.serialize();
    const named = uuidsNamed(matching);
    const ops = this.patchOps(spec, named?.length === 1 ? named[0] : undefined);
    const pre = await this.preprocessWhere(matching);
    pre.node = substituteNode(pre.node, this.mirrors);
    const plan: QueryPlan = { model: this.modelName, where: pre.node, order: [], paging: { start: 0 } };
    if (this.active?.unit) return (await this.patchInTransaction(this.active.unit, pre.node, ops)).length;
    if (Object.keys(ops).length === 0) return this.countStored(plan); // (as in `patchGuarded`)

    let seen = new Map<Uuid, JsonObject | undefined>();
    let changed = 0;
    // A native update whose computed value would leave its field's range (`rangeGuard`) for some matched row
    // can't refuse it in the store: such a patch takes the checked path, which refuses the whole patch.
    const range = this.rangeGuard(ops);
    const native =
      isMultiPatching(this.backend) &&
      this.nativePatchable(ops) &&
      !(range && (await this.countStored({ ...plan, where: { type: "and", expressions: [pre.node, { type: "not", expression: range }] } })) > 0);
    if (native) {
      // Ids only (cheap) — for precise cache invalidation; the heavy field rewrite stays server-side
      // in `patchMany`. The returned count is the store's own: a concurrent write can change the
      // matching set between the pre-query and the update, so `uuids.length` may be stale (and a row a
      // concurrent write moves out of range is left unpatched by the guard, not overflowed).
      const uuids = await this.backend.queryUuids(plan, this.ctx);
      seen = this.baselinesOf(uuids);
      const where: ExpressionNode = range ? { type: "and", expressions: [pre.node, range] } : pre.node;
      if (uuids.length) changed = await this.backend.patchMany(this.modelName, where, ops, this.ctx);
    } else changed = await this.patchChecked(pre.node, ops, { seen });

    this.cache.invalidateResults();
    // As in `patch`: the cached instances take the patched values, and stay the records' instances.
    await this.catchUp(seen);
    return changed;
  }

  /**
   * Insert-or-update by a key filter — `upsert(eq("email", e), { set: { name } })`. If a record matches
   * `match`, its `set` fields are applied (and `updatedAt` bumped); `setOnInsert` is ignored — the
   * `$setOnInsert` semantics. Otherwise a new record is created, as `createInstance` would create it,
   * from, in rising precedence:
   *
   * - the match's equality fields: each `eq` (or one-value `inList`) on `uuid` or on a declared,
   *   top-level scalar field, alone or under an `and()` — Mongo's rule, so the new record matches
   *   `match` and a repeated upsert updates it instead of inserting again (`eq` on an `array()` field
   *   means "contains", and seeds a one-element array);
   * - `setOnInsert`, which may name the new record's `uuid` (else one is generated) and `createdAt`;
   * - `set`.
   *
   * Property defaults fill the fields none of these names, `createdAt` is stamped when `timestamps` is on and not given, and a `required`
   * field still missing is refused — on insert only, as are invalid `setOnInsert` values. Returns the record's instance, also where `match`
   * finds one that is removed softly, or doesn't match any more after that. It shows what `set` gave it; another edit made on it and not
   * saved yet stays one, and isn't stored.
   *
   * A uuid given for the new record, by `match` too, is a new one: where a record of that uuid is stored which `match`
   * leaves out (`and(eq("uuid", id), eq("owner", me))`, and it is somebody else's), it is a `UniqueConstraintError`.
   *
   * On a backend with an atomic upsert (Mongo; a server, after the `handshake`) this is one store operation, for scalar fields.
   * On the other built-in stores a record that is found takes `set` as it stands when that is written, if it still matches then. One
   * that has all of it already isn't written, or locked, unless there is an `updatedAt` to set.
   * Two at once that find none both insert one, though: match by `uuid`, or make the key a `unique` field so that the
   * store rejects the duplicate. With a relation in `set`, and through a layer that can't have the store compute a write
   * (`SyncBackend`, `HooksBackend`, `PolicyBackend`), it is read-then-write.
   */
  async upsert(
    match: Expression,
    data: { set?: Partial<InferModel<P>>; setOnInsert?: Partial<InferModel<P>> }
  ): Promise<InferModel<P>> {
    this.assertImmediateWriteAllowed("upsert()");
    const there = this.there("upsert()");
    if (there) return this.handOut(there, await there.upsert(match, data));
    const set: Partial<InferModel<P>> = { ...data.set! }; // now: the caller may go on with the objects it gave
    const setOnInsert: Partial<InferModel<P>> = { ...data.setOnInsert! };
    return this.inTurn(() => this.upsertNow(match, set, setOnInsert));
  }

  private async upsertNow(match: Expression, set: Partial<InferModel<P>>, setOnInsert: Partial<InferModel<P>>): Promise<InferModel<P>> {
    await this.queuedFirst();
    const pre = await this.preprocessWhere(match.serialize());
    pre.node = substituteNode(pre.node, this.mirrors);
    const plan: QueryPlan = { model: this.modelName, where: pre.node, order: [], paging: { start: 0, end: 1 } };
    // What a new record is built from, on either path below.
    const insertData = { ...this.upsertSeed(match.serialize()), ...(setOnInsert as Record_), ...(set as Record_) };
    /** What a record that is there takes: not another edit made on its instance and not saved yet. */
    const given = new Set(Object.keys(set));
    const unit = this.active?.unit;
    if (unit) return this.upsertInTransaction(unit, plan, match, set, setOnInsert, insertData);

    // Native atomic upsert when the backend supports it and the data is scalar-only (relations need
    // the read-then-write path to cascade). Otherwise: read-then-write — correct, just not atomic.
    const upserting = isUpserting(this.backend) ? this.backend : null;
    const native = upserting && this.scalarOnly(set) && this.scalarOnly(setOnInsert) ? this.nativeUpsertHalves(set, insertData) : null;
    /** The record that was written, and what it was then: by the time it is read again another writer may have removed it. */
    let written: { uuid?: Uuid; record?: Record_; stored?: JsonObject };
    if (upserting && native) {
      const named = uuidsNamed(pre.node);
      const showSet = this.overEdits(named?.length === 1 ? named[0] : undefined, set);
      written = { uuid: (await upserting.upsert(this.modelName, pre.node, native.set, native.insert, this.ctx)) ?? undefined };
      this.cache.invalidateResults();
      if (written.uuid !== undefined) showSet(written.uuid);
    } else if (isRewriting(this.backend) && this.backend.capabilities.insertOnly && this.scalarOnly(set)) {
      written = await this.upsertAsStored(this.backend, plan, set, insertData);
    } else {
      const [existing] = await this.execute(plan);
      if (!existing) await this.refuseTaken(insertData.uuid, plan, (stored) => this.backend.query(stored, this.ctx));
      const instance = (existing ?? this.createInstance(insertData as Partial<InferModel<P>>)) as Record_;
      if (existing) this.upsertOps(set); // (refused before anything of it is on the instance, which others hold as well)
      const before = { ...instance };
      if (existing) this.applyFields(instance, set);
      const shown = { ...instance };
      await this.saveNow(instance, existing && given).catch((error: unknown) => {
        for (const name of existing ? given : []) if (instance[name] === shown[name]) putField(instance, name, before);
        throw error;
      });
      written = { uuid: instance.uuid as Uuid, record: instance };
    }

    // Return the freshly persisted instance (re-read so relations/decoding are consistent). By its uuid: `set` may have changed
    // what `match` goes by.
    const [result] =
      written.uuid === undefined
        ? await this.runQuery(plan)
        : await this.loadMany([written.uuid], { refresh: this.readThrough, includeDeleted: true });
    return (result ?? written.record ?? (written.stored && this.decodeScalars(written.stored))) as InferModel<P>;
  }

  /**
   * `upsert()` in a write-batching transaction. What it finds, or that there is none, it goes by in the turn in which it is told
   * (`readInTransaction`).
   */
  private async upsertInTransaction(
    unit: UnitOfWork, plan: QueryPlan, match: Expression, set: Partial<InferModel<P>>, setOnInsert: Partial<InferModel<P>>,
    insertData: Record_
  ): Promise<InferModel<P>> {
    const insert = (): InferModel<P> => {
      const instance = this.createInstance(insertData as Partial<InferModel<P>>);
      // Under a uuid it was given, it inserts because there is no such record: nor may there be one by the commit.
      const uuid = insertData.uuid as Uuid;
      const isNew = typeof uuid === "string" && unit.row(this.modelName, uuid) === undefined;
      unit.atOnce(() => this.enqueueSave(instance as Record_, { insert: isNew ? "fail" : undefined, isMade: true }));
      if (isNew) this.stored.set(uuid, undefined);
      if (isNew) unit.rely({ model: this.modelName, uuid, ctx: this.ctx, stored: undefined, fields: [], same: sameValue });
      this.cache.invalidateResults();
      return instance;
    };
    const mayBeTaken = isElsewhere(insertData.uuid, plan.where);
    const found = await this.readInTransaction(unit, plan, ([found]) => {
      if (found) this.relyOn(unit, found, fieldsGoneBy(plan.where, []));
      return found ? { row: found.now ?? found.row } : { made: mayBeTaken ? undefined : insert() };
    });
    if (!found.row) {
      if (found.made) return found.made;
      await this.refuseTaken(insertData.uuid, plan, async (stored) => (await this.askedInTransaction(unit, stored)).rows);
      const made = await this.readInTransaction(unit, plan, ([other]) => (other ? undefined : insert()));
      return made ?? this.upsertNow(match, set, setOnInsert); // (another call of the transaction has made one meanwhile)
    }
    if (!this.scalarOnly(set)) {
      const [instance] = await this.instancesOf([found.row]);
      this.applyFields(instance as Record_, set);
      unit.atOnce(() => this.enqueueSave(instance as Record_, { only: new Set(Object.keys(set)), isMade: true }));
      this.cache.invalidateResults();
      return instance!;
    }
    const uuid = String(found.row.uuid);
    const showSet = this.overEdits(uuid, set);
    const its = and(parse(plan.where), eq("uuid", uuid)).serialize();
    const [patched] = await this.patchInTransaction(unit, its, this.upsertOps(set), { onlyChanges: true });
    showSet();
    // (None: another of its calls has come first.)
    return patched ? (await this.instancesOf([patched.shown]))[0]! : this.upsertNow(match, set, setOnInsert);
  }

  /**
   * For an `upsert()` that is about to write `set` to the record `uuid`, if it is known which: what it returns has the record's instance
   * show that once it is written, also where the application had changed a field of it and not saved that. What is changed there meanwhile
   * stays (as far as that can be told).
   */
  private overEdits(uuid: Uuid | undefined, set: Partial<InferModel<P>>): (written?: Uuid) => void {
    const held = uuid === undefined ? undefined : (this.cache.getInstance(uuid) as Record_ | undefined);
    const before = held && { ...held };
    return (written = uuid) => {
      const instance = this.cache.getInstance(written!) as Record_ | undefined;
      const stored = this.cache.getBaseline(written!);
      if (!instance || !stored || (uuid !== undefined && instance !== held)) return;
      for (const name of Object.keys(set)) {
        const property = this.properties[name] as AnyProperty | undefined;
        if (property?.kind === "scalar" && (!before || instance[name] === before[name])) this.takeFrom(stored, instance, name, property);
      }
      this.applyComputed(instance);
    };
  }

  /**
   * `upsert` where the store computes a record in the write itself (`queueRewrite`): the one that is found takes `set` as it stands by
   * then, if it still matches. So of two that want the same (`and(eq("uuid", id), eq("state", "free"))`) one gets it, and one that has been
   * removed isn't brought back with its old values. Where it doesn't match any more, the next that does is taken, or a new one made.
   *
   * One that is found with all of `set` is answered as it was read, and not written: on Postgres and MySQL a write locks the row, in a
   * transaction until that ends, and those that only make sure of the same records, each in another order, would lock each other out.
   */
  private async upsertAsStored(
    backend: Backend & RewritingBackend, plan: QueryPlan, set: Partial<InferModel<P>>, insertData: Record_
  ): Promise<{ uuid: Uuid; record?: Record_; stored?: JsonObject }> {
    const filter = parse(plan.where);
    const ops = this.upsertOps(set);
    const dirty = this.patchedFields(ops);
    const given = typeof insertData.uuid === "string" && insertData.uuid.length > 0 ? insertData.uuid : undefined;
    /** What the store makes of the record: `undefined` where there is none, `null` where it doesn't match. */
    const take = async (uuid: Uuid): Promise<JsonObject | null | undefined> => {
      let taken: JsonObject | null | undefined;
      const seen = this.baselinesOf([uuid]);
      const showSet = this.overEdits(uuid, set);
      await this.flushOwn(() => backend.queueRewrite(this.modelName, uuid, (stored) => {
        taken = null; // (called again where the store has to start over)
        if (!filter.match(stored)) return null;
        taken = this.patchRow({ ...stored }, ops); // (which replaces fields, whole)
        return this.isUnchanged(stored, taken, dirty) ? null : { save: taken, dirty };
      }, this.ctx), { ahead: false });
      this.cache.invalidateResults();
      if (taken) await this.catchUp(seen);
      if (taken) showSet();
      return taken;
    };
    const passed: Uuid[] = [];
    let isGone = false; // (that of the uuid given)
    for (let attempt = 1; attempt <= CHECKED_ATTEMPTS; attempt++) {
      // (A MySQL transaction goes on being shown a record as it was when that began.)
      const where = passed.length ? and(filter, notInList("uuid", passed)).serialize() : plan.where;
      const since = QueryCache.events;
      const [found] = await this.backend.query({ ...plan, where }, this.ctx);
      if (found) {
        const uuid = String(found.uuid);
        if (this.isUnchanged(found, this.patchRow({ ...found }, ops), dirty)) {
          const showSet = this.overEdits(uuid, set);
          const its: QueryPlan = { ...plan, where: and(filter, eq("uuid", uuid)).serialize(), paging: { start: 0 } };
          const [instance] = await Reading.of((reading) => this.upToDate([found], since, its, { reading }));
          if (!instance) continue; // (it doesn't match any more)
          showSet();
          return { uuid, record: instance as Record_, stored: found };
        }
        const taken = await take(uuid);
        if (taken) return { uuid, stored: taken };
        passed.push(uuid);
        if (uuid === given) isGone = taken === undefined;
        continue;
      }
      if (!isGone) await this.refuseTaken(given, plan, (stored) => this.backend.query(stored, this.ctx));
      const instance = this.createInstance(insertData as Partial<InferModel<P>>) as Record_;
      const uuid = instance.uuid as Uuid;
      if (given === undefined) await this.saveNow(instance);
      if (given === undefined || (await this.insertNow(instance, "ignore"))) return { uuid, record: instance };
      // Another writer has made one of that uuid since.
      const taken = await take(given);
      if (taken) return { uuid: given, stored: taken };
      if (taken === null) throw new UniqueConstraintError(this.modelName, ["uuid"]);
      isGone = true;
    }
    throw new PatchContentionError(this.modelName, CHECKED_ATTEMPTS, "upsert");
  }

  /** What an `upsert`'s `set` writes to a record that is there: these values, and nothing else of the instance that has them. */
  private upsertOps(set: Partial<InferModel<P>>): Record<string, PatchOp> {
    const spec: Record<string, PatchOp> = {};
    for (const [name, value] of Object.entries(set as Record_)) {
      const property = this.properties[name] as AnyProperty | undefined;
      if (property?.kind !== "scalar") continue;
      // (`undefined` is refused, as any value the field doesn't take, unless its own schema takes that for none.)
      const given = property.validate(value) ?? (property.hasDefault ? property.makeDefault() : undefined);
      if (given === undefined && property.required) {
        throw new ValidationError([{ message: `Field "${name}" is required on "${this.modelName}".`, path: [name] }]);
      }
      spec[name] = given === undefined ? unset() : { kind: "set", value: property.encode(given) as JsonValue };
    }
    const ops = deriveOps(this.derived, this.mirrorOps(spec));
    this.stampUpdatedAt(ops);
    return ops;
  }

  /**
   * Refuse to insert under the uuid of a record that is there. An `upsert` that found none may have been given one:
   * `and(eq("uuid", id), eq("owner", me))` leaves out somebody else's, and saved, the new record would take its place.
   */
  private async refuseTaken(uuid: unknown, { where }: QueryPlan, query: (plan: QueryPlan) => Promise<JsonObject[]>): Promise<void> {
    if (!isElsewhere(uuid, where)) return;
    const [taken] = await query({ model: this.modelName, where: eq("uuid", uuid as Uuid).serialize(), order: [], paging: { start: 0, end: 1 } });
    if (taken) throw new UniqueConstraintError(this.modelName, ["uuid"]);
  }

  /**
   * The fields a record inserted by `upsert(match, …)` takes from `match` (see `upsert`), in runtime
   * form. A null, a field matched to two different values, and a value its field's codec can't decode
   * seed nothing. Read from the match as given, so a field renamed under an open window is named as the
   * model declares it.
   */
  private upsertSeed(match: ExpressionNode): Record_ {
    const found = new Map<string, JsonValue | undefined>(); // undefined: matched to two values
    const take = (name: string, value: JsonValue): void => {
      if (value === null) return;
      found.set(name, found.has(name) && !sameValue(found.get(name), value) ? undefined : value);
    };
    const walk = (node: ExpressionNode): void => {
      if (node.type === "compare" && node.comparator === "=") take(node.property, node.value);
      else if (node.type === "in" && node.values.length === 1) take(node.property, node.values[0]!);
      else if (node.type === "and") for (const child of node.expressions) walk(child);
    };
    walk(match);

    const seed: Record_ = {};
    for (const [name, value] of found) {
      if (value === undefined) continue;
      if (name === "uuid") {
        if (typeof value === "string" && value.length > 0) seed.uuid = value;
        continue;
      }
      // Only a declared scalar: a dotted path, a relation or a computed field seeds nothing.
      const property = this.properties[name] as AnyProperty | undefined;
      if (property?.kind !== "scalar") continue;
      const stored = property.type === "array" && !Array.isArray(value) ? [value] : value;
      try {
        seed[name] = property.decode(stored as never);
      } catch {
        // not a stored value of this field
      }
    }
    return seed;
  }

  /**
   * The two halves of a native upsert, in stored form: `set`, and the whole record an insert creates,
   * built as `createInstance` + `save` build one (the given uuid and createdAt kept, defaults filled,
   * relations empty, the legacy half of an open window mirrored) less the fields `set` writes anyway —
   * set wins on insert, and Mongo refuses a field under both `$set` and `$setOnInsert`.
   *
   * `null` when that record would be refused (a required field missing, an invalid `setOnInsert`
   * value): the store can't tell beforehand whether it will insert, and only an insert is refused, so
   * the read-then-write path decides.
   */
  private nativeUpsertHalves(set: Partial<InferModel<P>>, insertData: Record_): { set: JsonObject; insert: JsonObject } | null {
    const encodedSet = this.mirrorEncoded(this.encodeFields(set));
    let insert: JsonObject;
    try {
      const instance = this.buildInstance(insertData);
      this.applyTimestamps(instance);
      if (this.mirrors.size > 0) this.syncMirrors(instance);
      this.enforceScalars(instance);
      insert = this.storedRecord(instance);
    } catch (error) {
      if (error instanceof ValidationError) return null;
      throw error;
    }
    const setOps = Object.fromEntries(Object.entries(encodedSet).map(([name, value]): [string, PatchOp] => [name, { kind: "set", value: value as JsonValue }]));
    const derivedOps = deriveOps(this.derived, setOps);
    for (const field of derivedTouched(this.derived, Object.keys(encodedSet))) {
      const op = derivedOps[field.name];
      if (!op) return null;
      encodedSet[field.name] = op.kind === "set" ? (op.value as JsonValue) : null;
    }
    if (this.timestamps) encodedSet[this.timestamps.updatedAt] = insert[this.timestamps.updatedAt]!;
    for (const key of Object.keys(encodedSet)) delete insert[key];
    return { set: encodedSet, insert };
  }

  private scalarOnly(data: Partial<InferModel<P>>): boolean {
    return Object.keys(data as Record_).every((name) => {
      const property = this.properties[name] as AnyProperty | undefined;
      return !property || property.kind === "scalar";
    });
  }

  /**
   * An op on a relation with the records it names as a save stores them (`storedRelation`): by their uuids, or inside
   * this one where the relation embeds them. Never as they were given: a user set as a post's author would be in the post
   * with all of its fields, for whoever may read that.
   */
  private relationOp(op: PatchOp, name: string, property: RelationToOneProperty | RelationToManyProperty): PatchOp {
    const embed = property.storage === "embed" ? this.targetFor(property.targetModel, name) : null;
    const stored = (value: JsonValue): JsonValue => {
      if (value === null) return null;
      if (isRecord(value) && embed) return embed.serializeEmbedded(value);
      const uuid = uuidOf(isRecord(value) && value.uuid !== undefined ? value.uuid : value);
      if (uuid !== undefined) return uuid;
      throw new ValidationError([{ message: `${name}: a patch of a relation takes the related record, or its uuid`, path: [name] }]);
    };
    if (op.kind === "set") {
      const { value } = op;
      return { kind: "set", value: Array.isArray(value) && property.kind === "relationToMany" ? value.map(stored) : stored(value) };
    }
    return op.kind === "push" || op.kind === "addToSet" || op.kind === "pull" ? { ...op, values: op.values.map(stored) } : op;
  }

  /**
   * Validate + encode the value of each `set` op on a scalar field to its stored form, exactly as
   * `encodeFields` does for `create`/`save`/`upsert` — so `patch({ meta: { a: 1 } })` on a `json()`
   * field stores the string, and a `date()` stores epoch ms. Every other op (`setExpr`, `inc`, array
   * ops, `unset`) and any field that isn't a declared scalar passes through untouched; a computed
   * op's result is checked once it is known (`nativePatchable` / `checkComputed`).
   */
  private encodePatchOps(ops: Record<string, PatchOp>): Record<string, PatchOp> {
    for (const [name, op] of Object.entries(ops)) {
      const property = this.properties[name] as AnyProperty | undefined;
      // By what `Number()` makes of a text that is none, an amount would be NaN for good, and on SQLite back at nothing.
      if ((op.kind === "inc" || op.kind === "mul") && typeof op.by !== "string" && !Number.isFinite(op.by)) {
        throw new ValidationError([{ message: `${op.kind}(${String(op.by)}): expected a finite number`, path: [name] }]);
      }
      if (property?.kind === "scalar" && property.dimensions !== undefined && op.kind !== "set" && op.kind !== "unset" && op.kind !== "setExpr") {
        throw new ValidationError([{ message: `${op.kind} on a vector() field: set it whole`, path: [name] }]);
      }
      // A json() field is one text in the store, and the others hold one value: a list there would be none that they can hold.
      if ((op.kind === "push" || op.kind === "addToSet" || op.kind === "pull") && storedJsonType(this.properties, name) !== undefined) {
        const type = (property as { type: string }).type;
        throw new ValidationError([{ message: `${op.kind} on a ${type} field, which holds no list: set it whole, or declare an array()`, path: [name] }]);
      }
      const head = this.properties[name.split(".")[0]!] as AnyProperty | undefined;
      if (!property && (head?.kind === "relationToOne" || head?.kind === "relationToMany")) {
        throw new ValidationError([{ message: `"${name}" can't be patched: a relation is set whole, or its record is patched by itself.`, path: [name] }]);
      }
      if (property?.kind === "relationToOne" || property?.kind === "relationToMany") {
        ops[name] = this.relationOp(op, name, property);
      } else if (op.kind === "set" && property?.kind === "scalar") {
        ops[name] = { kind: "set", value: property.encode(property.validate(op.value)) as JsonValue };
      } else if (op.kind === "inc" && property?.kind === "scalar" && decimalSpec(property.type) && !isDecimalKey(op.by as unknown)) {
        // An exact amount, at the field's precision and scale: the increment as a stored key.
        const { precision, scale } = decimalSpec(property.type)!;
        const units = decimalUnits(typeof op.by === "string" && isBigintKey(op.by as unknown) ? bigintOfKey(op.by) : op.by, precision, scale);
        if (typeof units === "string") throw new ValidationError([{ message: `inc on a decimal field: ${units}`, path: [name] }]);
        ops[name] = { kind: "inc", by: decimalKey(units, precision, scale) };
      } else if (op.kind === "mul" && property?.kind === "scalar" && decimalSpec(property.type)) {
        // An amount times an integer stays exact at the field's scale; any other factor would round.
        const factor = typeof op.by === "string" && isBigintKey(op.by as unknown) ? bigintOfKey(op.by) : op.by;
        if (typeof factor !== "bigint" && !Number.isInteger(factor)) {
          throw new ValidationError([{ message: `mul(${String(op.by)}) on a decimal field: only an integer factor keeps it exact`, path: [name] }]);
        }
        ops[name] = { kind: "mul", by: bigintKey(BigInt(factor as number | bigint)) };
      } else if ((op.kind === "inc" || op.kind === "mul") && property?.kind === "scalar" && property.type === "bigint" && typeof op.by === "number") {
        // 64-bit arithmetic, even on a record without the field yet: the increment as a stored key.
        if (!Number.isInteger(op.by)) throw new ValidationError([{ message: `${op.kind}(${op.by}) on a bigint() field: expected an integer`, path: [name] }]);
        ops[name] = { kind: op.kind, by: bigintKey(op.by) };
      } else if (op.kind === "setExpr") {
        // A comparison of mistyped values inside it gets the reference's answer.
        ops[name] = { ...op, value: foldMistypedValue(op.value, this.properties) };
      }
    }
    return ops;
  }

  /**
   * Whether the store may compute `ops` itself (a native `patch`/`patchMany`). It computes past the
   * schema check, so each computed op (`setExpr`, `inc`, `mul`) on a declared scalar field must be sure
   * to produce a value that check would pass: the field has its built-in schema, and every kind of value
   * the op can yield (`patchValueKinds`) is one that schema takes. Otherwise the caller reads, computes
   * with `applyPatch`, checks with `checkComputed` and writes — what the engines without a native patch
   * always do, so the outcome is the same everywhere.
   *
   * Not done instead: a check compiled into the update. SQLite and Mongo have no portable way to raise
   * an error from an expression, it could only test the built-in types (not a schema of the app's own),
   * and Mongo's `updateMany` is not atomic across documents — the rows before a refused one would stay
   * written, where the reference writes none.
   */
  private nativePatchable(ops: Record<string, PatchOp>): boolean {
    // A path inside an embedded() value is applied here (`applyOps`), as one write of the whole value.
    if (Object.keys(ops).some((name) => this.embeddedHead(name))) return false;
    // What a portable index keeps has to be computed from the record as patched, unless `ops` says it.
    if (derivedTouched(this.derived, Object.keys(ops)).some((field) => !(field.name in ops))) return false;
    return Object.entries(ops).every(([name, op]) => {
      if (op.kind !== "setExpr" && op.kind !== "inc" && op.kind !== "mul") return true;
      // `fold` has no store operator that computes it alike: computed here and written as a value.
      if (op.kind === "setExpr" && /"fn":"(fold|md5)"/.test(JSON.stringify(op.value))) return false;
      const property = this.properties[name] as AnyProperty | undefined;
      // An undeclared key (a dotted path, say) is the reference's own to write, as a literal top-level
      // property: a native patch would set the nested path, and store a comparison as 1 on SQLite.
      if (!property) return false;
      if (property.kind !== "scalar") return true; // no schema to hold it to, on any path
      const accepted = BUILTIN_ACCEPTS[property.type];
      if (!accepted || !isBuiltinSchema(property.schema)) return false;
      const kinds = patchValueKinds(name, op, (path) => this.storedKinds(path));
      return kinds !== undefined && [...kinds].every((kind) => accepted.includes(kind));
    });
  }

  /**
   * The kinds of value a declared field holds in the store — taking what is stored to be valid. A
   * schema of the app's own may narrow its type (an enum of strings), or, for a number, admit fractions.
   */
  private storedKinds(path: string): ReadonlySet<ValueKind> | undefined {
    if (path === "uuid") return STRING_KINDS;
    const property = this.properties[path] as AnyProperty | undefined;
    if (property?.kind !== "scalar") return undefined;
    if (property.type === "integer" && !isBuiltinSchema(property.schema)) return NUMBER_KINDS;
    return STORED_KINDS[property.type];
  }

  /**
   * Hold each value `applyPatch` computed (`setExpr`, `inc`, `mul`) to its field's schema, as
   * `encodePatchOps` holds a literal `set`: decode, validate, encode back — throwing `ValidationError`
   * for a value refused. A computed null stays: it clears the field, as a stored null reads as absent.
   * Then recompute what a portable index keeps of the patched fields.
   */
  private checkComputed(row: JsonObject, ops: Record<string, PatchOp>): void {
    for (const [name, op] of Object.entries(ops)) {
      if (op.kind !== "setExpr" && op.kind !== "inc" && op.kind !== "mul") continue;
      const property = this.properties[name] as AnyProperty | undefined;
      const value = row[name];
      if (property?.kind !== "scalar" || value === null || value === undefined) continue;
      let decoded: unknown;
      try {
        decoded = property.decode((typeof value === "number" ? computedNumber(value, property.type) : value) as never);
      } catch {
        throw new ValidationError([{ message: `Computed value ${JSON.stringify(value)} can't be stored in "${name}".`, path: [name] }]);
      }
      row[name] = property.encode(property.validate(decoded)) as JsonValue;
    }
    for (const field of derivedTouched(this.derived, Object.keys(ops))) applyDerived(row, field);
  }

  /** Validate + encode the provided scalar fields to their stored JSON form. */
  private encodeFields(data: Partial<InferModel<P>>): JsonObject {
    const source = data as Record_;
    const encoded: JsonObject = {};
    for (const name of Object.keys(source)) {
      const property = this.properties[name] as AnyProperty | undefined;
      if (property?.kind === "scalar") encoded[name] = property.encode(property.validate(source[name])) as JsonValue;
    }
    return encoded;
  }

  /** Validate + assign the provided fields onto an instance (scalars validated; relations assigned). */
  private applyFields(instance: Record_, data: Partial<InferModel<P>>): void {
    const source = data as Record_;
    for (const name of Object.keys(source)) {
      const property = this.properties[name] as AnyProperty | undefined;
      if (!property) continue;
      instance[name] = property.kind === "scalar" ? property.validate(source[name]) : source[name];
    }
  }

  dispose(): void {
    this.unsubscribe();
  }

  // --- Queryable -----------------------------------------------------------------------------

  /**
   * Reject a sort by a computed/virtual field early: it isn't in any stored row on any backend, so
   * ordering by it would be a silent no-op (every row compares equal). A filter by one is likewise a
   * no-op but caught in `preprocessWhere`.
   */
  private guardOrder(order: readonly SortKey[]): void {
    for (const { expr } of order) if (expr) checkTimezones(expr);
    // A computed key (`sort(lower(field("name")))`) is checked by each field it reads.
    const paths = order.flatMap((key) => (key.expr ? valueNodePaths(key.expr) : [key.property]));
    for (const path of paths) this.guardArrayPath(path);
    if (this.computedFields.size === 0) return;
    for (const path of paths) {
      if (this.computedFields.has(path)) {
        throw new Error(
          `Cannot sort "${this.modelName}" by computed field "${path}" — it is not stored. ` +
            `Sort by a stored field, or compute the ordering in memory after the query.`
        );
      }
    }
  }

  async runQuery(plan: QueryPlan, options?: ReadOptions): Promise<InferModel<P>[]> {
    const there = this.there("reading");
    if (there) return this.handOut(there, await there.queryHere(plan, options, this));
    return this.queryHere(plan, options);
  }

  /** `runQuery`, in the transaction that this is a repository of, if it is one's. (`from`: see `loadMany`.) */
  private async queryHere(plan: QueryPlan, options?: ReadOptions, from?: Repository<P>): Promise<InferModel<P>[]> {
    this.guardOrder(plan.order);
    if (plan.order.some((key) => key.expr && hasRelatedAggregate(key.expr))) {
      // Sorted by another model's aggregate: resolved per query, so never result-cached.
      const resolved = { ...plan, where: this.liveWhere(plan.where, options?.includeDeleted), order: await this.resolveOrder(plan.order) };
      const pre = await this.preprocessWhere(resolved.where);
      return this.execute(substitutePlan({ ...resolved, where: pre.node }, this.mirrors));
    }
    plan = { ...plan, where: this.liveWhere(plan.where, options?.includeDeleted) };
    const pushed = await this.pushedPlan(plan, "query");
    if (pushed) return this.execute(pushed); // relational: not result-cached
    const pre = await this.preprocessWhere(plan.where);
    if (pre.rewritten) {
      return this.execute(substitutePlan({ ...plan, where: pre.node }, this.mirrors)); // relational: not result-cached
    }

    /** A record removed here and not yet persisted is still live in the store; it isn't served. */
    const served = (read: InferModel<P>[]) => {
      if (!this.softDelete || options?.includeDeleted) return read;
      return read.filter((instance) => (instance as Record_)[this.softDelete!.field] == null);
    };
    if (this.readThrough) return served(await this.execute(substitutePlan(plan, this.mirrors)));
    const hash = planHash(plan);
    if (hash === null) return this.execute(substitutePlan(plan, this.mirrors));
    const cached = this.cache.getResult(hash);
    if (cached) return cached;
    const unit = this.active?.unit;
    // (What the manager's repository would answer without asking the store, a transaction needn't ask for either.)
    const known = unit && from && !from.active ? from.cache.getResult(hash) : undefined;
    if (known) return (await this.loadMany(known.map((one) => (one as Record_).uuid as Uuid), { ...options, from })) as InferModel<P>[];

    const generation = this.cache.resultGeneration();
    const executed = substitutePlan(plan, this.mirrors);
    const read = await this.execute(executed);
    const typed = unit ? served(read) : read;
    this.cache.setResult(hash, typed, generation, (instance) => String((instance as Record_).uuid), resultMatcher(executed.where));
    return typed;
  }

  async runQueryUuids(plan: QueryPlan, options?: ReadOptions): Promise<Uuid[]> {
    const there = this.there("reading");
    if (there) return there.runQueryUuids(plan, options);
    this.guardOrder(plan.order);
    plan = { ...plan, where: this.liveWhere(plan.where, options?.includeDeleted), order: await this.resolveOrder(plan.order) };
    return this.backend.queryUuids((await this.pushedPlan(plan, "query")) ?? (await this.effectivePlan(plan)), this.ctx);
  }

  async runCount(plan: QueryPlan, options?: ReadOptions): Promise<number> {
    const there = this.there("reading");
    if (there) return there.runCount(plan, options);
    plan = { ...plan, where: this.liveWhere(plan.where, options?.includeDeleted) };
    if (isCounting(this.backend)) {
      const pushed = await this.pushedPlan(plan, "count");
      if (pushed) return this.backend.count(pushed, this.ctx);
    }
    const effective = await this.effectivePlan(plan);
    if (isCounting(this.backend)) return this.backend.count(effective, this.ctx);
    return (await this.backend.query(effective, this.ctx)).length; // fallback: count without hydrating
  }

  /**
   * Run a grouped aggregate (ARCHITECTURE.md §11). The backend computes it natively when it can;
   * otherwise it is reduced here, with the shared reference reducer, over the *stored* rows — the rows
   * a native `GROUP BY`/`$group` reduces, so the numbers agree: a `date()` reduces as its epoch ms (`max`
   * of a date is a number, `cmp(field("due"), "<", ms)` holds), a codec'd field as its stored value.
   * The `where` is preprocessed first so policy/relation rewrites apply exactly as for a query.
   *
   * Either way each key comes back as `decodeGroupKey` gives it — a plain field as an instance holds it,
   * a relation as the related record's uuid, a computed key as the JSON value of its expression's type —
   * whatever form the driver returned it in. A key whose stored value has no fixed type is grouped over
   * the stored rows (see `pushableGroupKey`). A computed (virtual) field is refused: no store holds it.
   */
  async runAggregate(plan: AggregatePlan, options?: ReadOptions): Promise<GroupedRow[]> {
    const there = this.there("reading");
    if (there) return there.runAggregate(plan, options);
    this.guardAggregate(plan);
    // A comparison of mistyped values in a key or a reduced value gets the reference's answer.
    const fold = (node: ValueNode) => foldMistypedValue(node, this.properties);
    plan = {
      ...plan,
      where: this.liveWhere(plan.where, options?.includeDeleted),
      groupBy: plan.groupBy.map(fold),
      aggregates: plan.aggregates.map((stage) => (stage.value ? { ...stage, value: fold(stage.value) } : stage))
    };
    const pre = await this.preprocessWhere(plan.where);
    const effective = substituteAggregate(pre.rewritten ? { ...plan, where: pre.node } : plan, this.mirrors);
    const backend = this.backend;
    let rows =
      isAggregating(backend) && plan.groupBy.every((node) => pushableGroupKey(node, this.properties))
        ? await backend.aggregate(effective, this.ctx)
        : await this.reduceStored(effective);
    // Of no record some stores make no group (Mongo), where a total over none is one still.
    if (rows.length === 0 && plan.groupBy.length === 0) rows = reduceAggregatePlan(effective, []);
    // Keys are decoded by the plan as the model declares it: `effective` may read a field under the
    // name an open compatibility window still stores it as.
    // A sum/min/max over 64-bit integers is a bigint — 0n too, for a group with none to reduce.
    const bigints = new Set(
      plan.aggregates
        .filter((stage) => stage.op === "sum" || stage.op === "min" || stage.op === "max")
        .filter((stage) => stage.value?.type === "field" && (this.properties[stage.value.path] as AnyProperty | undefined)?.kind === "scalar" && (this.properties[stage.value.path] as ScalarLike).type === "bigint")
        .map((stage) => stage.name)
    );
    // And over a decimal() field it is the amount as text at the field's scale — "0.00" for none.
    const decimals = new Map(
      plan.aggregates
        .filter((stage) => stage.op === "sum" || stage.op === "min" || stage.op === "max")
        .flatMap((stage) => {
          const property = stage.value?.type === "field" ? (this.properties[stage.value.path] as AnyProperty | undefined) : undefined;
          const spec = property?.kind === "scalar" ? decimalSpec(property.type) : null;
          return spec ? [[stage.name, spec.scale] as const] : [];
        })
    );
    const decodeValues = (values: AggregateResultRow["values"]): Record<string, AggregateResultRow["values"][string] | bigint> =>
      Object.fromEntries(
        Object.entries(values).map(([name, value]) => {
          if (bigints.has(name)) return [name, BigInt(value as string | number)];
          if (decimals.has(name)) return [name, typeof value === "number" && value === 0 ? decimalText(0n, decimals.get(name)!) : String(value)];
          // `collect`, and the least and greatest text.
          if (Array.isArray(value)) return [name, value.map(unkeyed) as JsonValue[]];
          return [name, typeof value === "string" ? String(unkeyed(value)) : value];
        })
      );
    return rows.map((row) => ({ key: plan.groupBy.map((node, i) => decodeGroupKey(node, row.key[i], this.properties)), values: decodeValues(row.values) }));
  }

  /** Reduce an aggregate over the stored rows its filter matches — what `BackendAdapter` does too. */
  private async reduceStored(plan: AggregatePlan): Promise<AggregateResultRow[]> {
    const rows = await this.backend.query({ model: plan.model, where: plan.where, order: [], paging: { start: 0 } }, this.ctx);
    warnIfUnbounded(this.modelName, rows.length);
    return reduceAggregatePlan(plan, rows);
  }

  /**
   * Refuse to group or reduce by a computed/virtual field: it is in no stored row on any engine, so it
   * would read as absent everywhere — a silent null key or zero, as a filter or sort by one would be.
   */
  private guardAggregate(plan: AggregatePlan): void {
    const nodes = [...plan.groupBy, ...plan.aggregates.flatMap((stage) => (stage.value ? [stage.value] : []))];
    for (const path of nodes.flatMap(valueNodePaths)) this.guardArrayPath(path);
    if (this.computedFields.size === 0) return;
    for (const path of nodes.flatMap(valueNodePaths)) {
      const head = path.split(".")[0]!;
      if (this.computedFields.has(head)) {
        throw new Error(
          `Cannot group or aggregate "${this.modelName}" by computed field "${head}" — it is not stored. ` +
            `Use a stored field, or compute it in memory over list().`
        );
      }
    }
  }

  /**
   * Push a ranking window down to the backend when it can; `null` signals `QueryCollection` to compute
   * it in memory. Backend rows come back in stored form (like a query) with the window columns merged;
   * materialize the scalars to a runtime instance and carry the window columns through untouched.
   */
  async runWindow(plan: WindowPlan, options?: ReadOptions): Promise<InferModel<P>[] | null> {
    const there = this.there("reading");
    if (there) return this.handOut(there, await there.runWindow(plan, options));
    this.guardOrder(plan.order);
    for (const path of plan.partitionBy.flatMap(valueNodePaths)) this.guardArrayPath(path);
    if (!isWindowing(this.backend)) return null;
    plan = {
      ...plan,
      where: this.liveWhere(plan.where, options?.includeDeleted),
      partitionBy: plan.partitionBy.map((node) => foldMistypedValue(node, this.properties))
    };
    const pre = await this.preprocessWhere(plan.where);
    const effective = substituteWindow(pre.rewritten ? { ...plan, where: pre.node } : plan, this.mirrors);
    const rows = await this.backend.window(effective, this.ctx);
    if (!rows) return null;
    return rows.map((row) => {
      const instance = this.decodeScalars(row) as Record_;
      for (const fn of plan.functions) instance[fn.name] = row[fn.name];
      return instance as InferModel<P>;
    });
  }

  foldSortValue(value: ValueNode): ValueNode {
    return foldSortValue(value, this.properties);
  }

  readForm(instance: InferModel<P>): Readonly<JsonObject> | undefined {
    const there = this.there("reading");
    if (there && there.cache.getInstance((instance as Record_).uuid as Uuid) === instance) return there.readForm(instance);
    const baseline = this.cache.getBaseline((instance as Record_).uuid as Uuid);
    return baseline && authoritative(baseline, this.mirrors);
  }

  keyKind(key: SortKey): OrderKind | undefined {
    return keyType(key.expr ?? { type: "field", path: key.property }, this.properties);
  }

  declares(property: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.properties, property);
  }

  isCursorValue(key: SortKey, value: JsonValue): boolean {
    const kind = orderKind(value);
    if (kind !== (this.keyKind(key) ?? kind) || kind === "composite" || value === Infinity || value === -Infinity) return false;
    const property = key.expr ? undefined : (this.properties[key.property] as AnyProperty | undefined);
    if (property?.kind !== "scalar") return true;
    // (What its column doesn't take, an SQL store sorts as null.)
    const type = property.dimensions === undefined ? property.type : vectorType(property.dimensions);
    return !isForeign(property, value) && columnTakes(type, value);
  }

  /** Encode a field's runtime value to its stored, comparable form (uuid/unknown pass through). */
  encodeKey(property: string, value: unknown): JsonValue {
    const property_ = this.properties[property] as AnyProperty | undefined;
    if (property_ && "targetModel" in property_ && property_.storage !== "embed") {
      const uuidOf = (related: unknown) => (isRecord(related) ? String(related.uuid) : related) as JsonValue;
      return Array.isArray(value) ? value.map(uuidOf) : uuidOf(value);
    }
    if (property_?.kind === "scalar") return property_.encode(property_.validate(value)) as JsonValue;
    return value as JsonValue;
  }

  /** Run a (already-preprocessed) plan: fetch, materialize into the identity map, load relations. */
  private async execute(plan: QueryPlan): Promise<InferModel<P>[]> {
    if (this.mirrors.size > 0) await this.windows?.ready; // registered, and decoding the right fields
    return Reading.of(async (reading) => {
      const { rows, since } = await this.queried(plan);
      return this.upToDate(this.asWritten(rows), since, plan, { reading });
    });
  }

  /**
   * `rows`, with which the store has answered `plan`, asked after the event `since`, as instances (`instancesOf`), and none of them older
   * than what is known of its record: a change may have been told of while the store was asked, or a read that has begun later may be over.
   * Where that says something else than the row does, either can be the older one. (An event may be late, and has the fields that a save
   * hasn't written as they were known to who saved it.) So the store is asked for those again, by the same filter: what it answers after it
   * has told of a change isn't from before that. A few times: more often, the record is written without a pause, and is served as it was
   * read last, for the next that asks for it to read it again (`materialize`).
   *
   * What the store has answered is of one moment, and in the places it has given them: a sorted list, a page, which says where the next one
   * begins. A record that is by now to have another place takes none of these by itself, then: once, all of it is asked for again, and
   * after that such a record is served as it was found there. `hits`: of a query that isn't by a plan, and has been asked for again
   * already (`foundIn`): the fields that a record is found and placed `by`, and where to put each one's instance `into`. `known`: others
   * that need no asking.
   */
  private async upToDate(
    rows: JsonObject[], since: number, plan: QueryPlan,
    { reading, from, known = [], hits }: { reading: Reading; from?: Repository<P>; known?: JsonObject[]; hits?: Hits<InferModel<P>> }
  ): Promise<InferModel<P>[]> {
    const { unit } = this.active ?? {};
    const isPage = plan.paging.start > 0 || plan.paging.end !== undefined;
    let last = since;
    let isWhole = hits !== undefined;
    for (let attempt = 1; !unit && attempt < QUERIED_ATTEMPTS && QueryCache.events !== last; attempt++) {
      const behind = rows.filter((row) => this.isBehind(row, last));
      if (!behind.length) break;
      const by = hits ? hits.by : placedBy(plan, isPage);
      /** Whether a record that is so by `now`, or isn't there, is to have another place than `row`. (A list may as well leave one out.) */
      const isMoved = (row: JsonObject, now: JsonObject | undefined) => (now ? this.differs(row, now, by) : isPage);
      const still = behind.filter((row) => !isMoved(row, this.toldSince(String(row.uuid), last)));
      last = QueryCache.events;
      if (isWhole || (still.length === behind.length && behind.length <= RELOAD_CHUNK)) {
        const again = await this.askedAlone(still, plan, last);
        const asked = new Set(again && still);
        if (isWhole || (again && !still.some((row) => isMoved(row, again.get(String(row.uuid)))))) {
          rows = rows.flatMap((row) => {
            const now = asked.has(row) ? again!.get(String(row.uuid)) : row;
            return now && !isMoved(row, now) ? [now] : now || isPage ? [row] : [];
          });
          continue;
        }
        last = QueryCache.events;
      }
      isWhole = true;
      rows = await this.backend.query(plan, this.ctx);
      for (const row of rows) QueryCache.askedFor(row, last);
    }
    // (In this turn: in the next one, something may be told of again.)
    return this.instancesOf([...(unit ? this.toldLast(rows, since, hits) : rows), ...known], from, reading, since, hits?.into);
  }

  /**
   * The store asked, after the event `since`, for the records of these `rows` that `plan` finds, by themselves. `undefined` where it
   * doesn't take that: a filter may have as many values as a statement can, 100 on D1, without the one that names the records.
   */
  private async askedAlone(rows: readonly JsonObject[], plan: QueryPlan, since: number): Promise<Map<string, JsonObject> | undefined> {
    const uuids = [...new Set(rows.map((row) => String(row.uuid)))];
    const found = new Map<string, JsonObject>();
    for (let at = 0; at < uuids.length; at += RELOAD_CHUNK) {
      const those: ExpressionNode = { type: "in", property: "uuid", values: uuids.slice(at, at + RELOAD_CHUNK) };
      const isAll = plan.where.type === "all";
      const where: ExpressionNode = isAll ? those : { type: "and", expressions: [plan.where, those] };
      try {
        for (const row of await this.backend.query({ ...plan, where, order: [], paging: { start: 0 } }, this.ctx)) {
          QueryCache.askedFor(row, since);
          found.set(String(row.uuid), row);
        }
      } catch (error) {
        if (isAll) throw error;
        return undefined;
      }
    }
    return found;
  }

  /**
   * For a write-batching transaction, which has asked the store again already (`queried`): `rows` without those that are removed since, and
   * each as it was told of last. (But for one of `hits` that it wouldn't be then.)
   */
  private toldLast(rows: JsonObject[], since: number, hits?: Hits<InferModel<P>>): JsonObject[] {
    if (QueryCache.events === since) return rows;
    return this.stillThere(rows, (row) => row, since).map((row) => {
      const told = this.toldSince(String(row.uuid), since);
      if (told) this.unread.add(String(row.uuid)); // (told apart by that from one that has been read: `materialize`)
      return told && !(hits && this.differs(row, told, hits.by)) ? told : row;
    });
  }

  /** What is known of the record that is later than the event `since`, if anything is. */
  private toldSince(uuid: Uuid, since: number): JsonObject | undefined {
    const known = this.cache.known(uuid);
    return known && known.since > since ? known.record : undefined;
  }

  /** Whether something else is known of the record than `row`, for which the store was asked after the event `since`, and known later. */
  private isBehind(row: JsonObject, since: number): boolean {
    const uuid = String(row.uuid);
    const told = this.toldSince(uuid, since);
    return told ? !this.isSame(told, row) : this.cache.wasRemovedSince(uuid, since);
  }

  /** Whether two stored records differ in one of these fields (`undefined`: in any). */
  private differs(a: JsonObject, b: JsonObject, by: ReadonlySet<string> | undefined): boolean {
    return by ? [...by].some((name) => !this.sameValueStored(name, a[name], b[name])) : !this.isSame(a, b);
  }

  /** Whether two stored records hold the same in every field of the model. */
  private isSame(a: JsonObject, b: JsonObject): boolean {
    return Object.keys(this.properties).every((name) => {
      const kind = (this.properties[name] as AnyProperty).kind;
      return kind === "computed" || this.sameValueStored(name, this.storedValue(a, name), this.storedValue(b, name));
    });
  }

  /**
   * Whether one of `paths` is being renamed. An older build may still write it, under its old name alone:
   * what an index keeps of the new one, in the engine or in a word list, can't be trusted until the window
   * closes.
   */
  async renaming(paths: readonly string[]): Promise<boolean> {
    if (this.mirrors.size > 0) await this.windows?.ready;
    return paths.some((path) => storedPath(path, this.mirrors) !== path);
  }

  /**
   * A search of the declared `text` index `index` by the engine's own full-text search, under the plan's
   * filter, best first (`TextSearchingBackend`); `null` where the backend has none for it.
   */
  async runTextSearch(plan: QueryPlan, index: string, query: string, options?: ReadOptions, search?: TextSearchOptions): Promise<Array<{ record: InferModel<P>; score: number }> | null> {
    const there = this.there("reading");
    if (there) return this.handOutAll(there, await there.runTextSearch(plan, index, query, options, search));
    if (!isTextSearching(this.backend) || (search?.match === "any" && !this.backend.textMatchesAny)) return null;
    const { backend } = this;
    const effective = await this.effectivePlan({ ...plan, where: this.liveWhere(plan.where, options?.includeDeleted) });
    const searched = this.indexes.find(({ name }) => name === index)?.fields.map(({ path }) => path);
    const by = searched && placedBy(effective, true, searched);
    const hits = await this.foundIn(() => backend.textSearch(effective, index, query, this.ctx, search), by);
    return hits && hits.map(({ record, hit: { score } }) => ({ record, score }));
  }

  /** The portable search of a `portable` text index, among the records of `plan` (`wordSearchRows`). */
  async runWordSearch(plan: QueryPlan, search: WordSearch, options?: ReadOptions): Promise<Array<{ record: InferModel<P>; score: number }>> {
    const there = this.there("reading");
    if (there) return this.handOutAll(there, await there.runWordSearch(plan, search, options));
    this.guardOrder(plan.order);
    const [where, order] = [this.liveWhere(plan.where, options?.includeDeleted), await this.resolveOrder(plan.order)];
    const effective = await this.effectivePlan({ ...plan, where, order });
    const searched = Array.isArray(search.fields) ? (search.fields as readonly string[]) : Object.keys(search.fields);
    const hits = await this.foundIn(() => wordSearchRows(this.backend, this.ctx, effective, search), placedBy(effective, true, searched));
    const found = (hits ?? []).map(({ record, hit: { score } }) => ({ record, score }));
    // As `runQuery` has it: one removed here and not persisted yet is still live in the store.
    if (!(this.readThrough || this.active) || !this.softDelete || options?.includeDeleted) return found;
    return found.filter(({ record }) => (record as Record_)[this.softDelete!.field] == null);
  }

  /**
   * The records `plan` matches whose vector in `property` is nearest to `query` (`QueryCollection.nearest`):
   * by the store's own search (`VectorSearchingBackend`), else by the portable one (`nearestRows`).
   */
  async runNearest(plan: QueryPlan, property: string, query: readonly number[], options: NearestOptions, read?: ReadOptions): Promise<Array<{ record: InferModel<P>; score: number }>> {
    const there = this.there("reading");
    if (there) return this.handOutAll(there, await there.runNearest(plan, property, query, options, read));
    const declared = this.properties[property] as AnyProperty | undefined;
    if (declared?.kind !== "scalar" || declared.dimensions === undefined) throw new Error(`nearest(): "${this.modelName}.${property}" is not a vector() field.`);
    const vector = declared.validate(query) as number[];
    const { limit = 10, exact = false } = options;
    for (const [name, value] of [["limit", limit], ["candidates", options.candidates], ["maxScan", options.maxScan]] as const) {
      if (value !== undefined && !(Number.isInteger(value) && value >= 1)) throw new RangeError(`nearest(): ${name} must be a whole number of 1 or more.`);
    }
    const over = this.indexes.filter((index) => index.vector && index.fields[0]!.path === property);
    const index = options.index !== undefined ? over.find(({ name }) => name === options.index) : over.find((spec) => !options.metric || spec.vector!.metric === options.metric);
    if (options.index !== undefined && !index) throw new Error(`nearest(): "${this.modelName}" declares no vector index "${options.index}" over "${property}".`);
    const metric = options.metric ?? index?.vector!.metric ?? "cosine";
    if (index && index.vector!.metric !== metric) throw new Error(`nearest(): the index "${index.name}" compares by ${index.vector!.metric}, not ${metric}.`);
    if (metric === "cosine" && vector.every((value) => Math.fround(value) === 0)) throw new RangeError("nearest(): an all-zero vector has no direction to compare by cosine.");

    if (this.mirrors.size > 0) await this.windows?.ready;
    const effective = await this.effectivePlan({ ...plan, where: this.liveWhere(plan.where, read?.includeDeleted), order: [], paging: { start: 0 } });
    const field = this.mirrors.get(property) ?? property;
    const { backend } = this;
    const asked = { field, vector, metric, limit, exact, ...(options.candidates ? { candidates: options.candidates } : {}) };
    const search = async () =>
      (isVectorSearching(backend) ? await backend.vectorSearch(effective, asked, this.ctx) : null) ??
      (await nearestRows(backend, this.ctx, this.modelName, effective.where, {
        field,
        // During a rename's window an older build writes only the old field: the copy can't be trusted.
        compact: exact || !index?.vector?.portable || field !== property ? null : compactName(property),
        vector,
        metric,
        limit,
        candidates: options.candidates ?? Math.max(200, limit * 20),
        maxScan: options.maxScan
      }));
    const hits = await this.foundIn(search, placedBy(effective, true, [field]));
    return (hits ?? []).map(({ record, hit: { score } }) => ({ record, score }));
  }

  /**
   * `join` in one query of the store (`JoiningBackend`), or `null` where the backend has none for it or
   * `other` isn't a model of the same backend. Each side is read as its own list would read it.
   */
  async runJoin(
    plan: QueryPlan,
    other: unknown,
    otherPlan: QueryPlan,
    on: { local: string; remote: string },
    left: boolean,
    options?: ReadOptions,
    otherOptions?: ReadOptions
  ): Promise<Array<[InferModel<P>, unknown]> | null> {
    const there = this.there("reading");
    if (there) {
      const others = other instanceof Repository ? (other.there("reading") ?? other) : other;
      const pairs = await there.runJoin(plan, others, otherPlan, on, left, options, otherOptions);
      this.handOut(there, pairs?.map(([record]) => record) ?? null);
      if (other instanceof Repository && others instanceof Repository) other.handOut(others, pairs?.map(([, record]) => record) ?? null);
      return pairs;
    }
    if (!isJoining(this.backend) || !(other instanceof Repository) || other.backend !== this.backend) return null;
    if (this.computedFields.has(on.local.split(".")[0]!) || other.computedFields.has(on.remote.split(".")[0]!)) return null;
    const own = await this.effectivePlan({
      ...plan,
      where: this.liveWhere(plan.where, options?.includeDeleted),
      order: await this.resolveOrder(plan.order)
    });
    const theirs = await other.effectivePlan({
      ...otherPlan,
      where: other.liveWhere(otherPlan.where, otherOptions?.includeDeleted),
      order: await other.resolveOrder(otherPlan.order)
    });
    const { backend } = this;
    const keys = { local: this.mirrors.get(on.local) ?? on.local, remote: other.mirrors.get(on.remote) ?? on.remote };
    const [byMine, byTheirs] = [placedBy(own, true, [keys.local]), placedBy(theirs, true, [keys.remote])];
    const answer = await askedOnceMore(
      () => backend.join(own, theirs, keys, left ? "left" : "inner", this.ctx),
      (hit, since) => this.isToldOtherwise(hit.left, since, byMine) || (!!hit.right && other.isToldOtherwise(hit.right, since, byTheirs))
    );
    if (!answer) return null;
    const { found, since } = answer;
    const mine = await this.hydrate(found.map((hit) => hit.left), since, byMine);
    const others = await other.hydrate(found.flatMap((hit) => (hit.right ? [hit.right] : [])), since, byTheirs);
    const rightOf = (hit: (typeof found)[number]): unknown => hit.right && others.get(String(hit.right.uuid));
    const paired = new Set(found.filter(rightOf).map((hit) => hit.left.uuid));
    return found.flatMap((hit): Array<[InferModel<P>, unknown]> => {
      const [record, right] = [mine.get(String(hit.left.uuid)), rightOf(hit)];
      if (record && right) return [[record, right]];
      if (!record || !left || paired.has(hit.left.uuid)) return [];
      paired.add(hit.left.uuid); // (with `left`, one whose others have all been removed is there once, by itself)
      return [[record, null]];
    });
  }

  /**
   * `recurse` in one query of the store (`RecursingBackend`), or `null` where the backend has none for
   * it. The start is this plan as a list reads it; a step's filter is the model's own, soft-delete
   * included; both keys under their stored names.
   */
  async runRecurse(
    plan: QueryPlan,
    step: { local: string; remote: string; where: ExpressionNode; maxDepth?: number },
    options?: ReadOptions
  ): Promise<Array<{ record: InferModel<P>; depth: number }> | null> {
    const there = this.there("reading");
    if (there) return this.handOutAll(there, await there.runRecurse(plan, step, options));
    if (!isRecursing(this.backend)) return null;
    if (this.computedFields.has(step.local.split(".")[0]!) || this.computedFields.has(step.remote.split(".")[0]!)) return null;
    plan = { ...plan, where: this.liveWhere(plan.where, options?.includeDeleted) };
    const start = await this.effectivePlan(plan);
    const where = (await this.effectivePlan({ ...plan, where: this.liveWhere(step.where, options?.includeDeleted) })).where;
    const { backend } = this;
    const keys = { local: this.mirrors.get(step.local) ?? step.local, remote: this.mirrors.get(step.remote) ?? step.remote };
    const by = placedBy({ ...start, where: { type: "and", expressions: [start.where, where] } }, true, [keys.local, keys.remote]);
    const hits = await this.foundIn(() => backend.recurse(start, { ...keys, where, maxDepth: step.maxDepth }, this.ctx), by);
    return hits && hits.map(({ record, hit: { depth } }) => ({ record, depth }));
  }

  /**
   * What the store has found, without the records that are removed: by this one's write-batching transaction, if it is one's, or by
   * somebody else after the event `since`, when the store was asked.
   */
  private stillThere<Hit>(found: Hit[], rowOf: (hit: Hit) => JsonObject, since: number): Hit[] {
    const unit = this.active?.unit;
    if (!unit && QueryCache.events === since) return found;
    const isGone = (uuid: Uuid) => unit?.row(this.modelName, uuid) === null || this.cache.wasRemovedSince(uuid, since);
    return found.filter((hit) => !isGone(String(rowOf(hit).uuid)));
  }

  /** Whether it was told after the event `since` that the record is another than `row` in one of these fields (`undefined`: in any). */
  private isToldOtherwise(row: JsonObject, since: number, by: ReadonlySet<string> | undefined): boolean {
    const told = this.toldSince(String(row.uuid), since);
    return told !== undefined && this.differs(row, told, by);
  }

  /** What `ask` has the store find, each hit with its record's instance. `by`: the fields that a record is found and placed by. */
  private async foundIn<Hit extends { row: JsonObject }>(
    ask: () => Promise<readonly Hit[] | null>, by: ReadonlySet<string> | undefined
  ): Promise<Array<{ record: InferModel<P>; hit: Hit }> | null> {
    const answer = await askedOnceMore(ask, (hit, since) => this.isToldOtherwise(hit.row, since, by));
    if (!answer) return null;
    const records = await this.hydrate(answer.found.map((hit) => hit.row), answer.since, by);
    return answer.found.flatMap((hit) => {
      const record = records.get(String(hit.row.uuid));
      return record ? [{ record, hit }] : [];
    });
  }

  /**
   * Stored rows as tracked instances, their relations loaded, by uuid: those that are `stillThere`, each as it is by now, or as it was
   * found where it wouldn't be `by` these fields.
   */
  private async hydrate(rows: JsonObject[], since: number, by: ReadonlySet<string> | undefined): Promise<Map<string, InferModel<P>>> {
    const all: QueryPlan = { model: this.modelName, where: { type: "all" }, order: [], paging: { start: 0 } };
    const into = new Map<string, InferModel<P>>();
    const there = this.asWritten(this.stillThere(rows, (row) => row, since), since);
    await Reading.of((reading) => this.upToDate(there, since, all, { reading, hits: { by, into } }));
    return into;
  }

  /**
   * (`reading`: the read that they are part of, if they aren't one by themselves. `since`: the event after which it asked for them. `into`:
   * where to put each of them by its uuid, too.)
   */
  private async instancesOf(
    rows: JsonObject[], from?: Repository<P>, reading?: Reading, since: number = QueryCache.events, into?: Map<string, InferModel<P>>
  ): Promise<InferModel<P>[]> {
    if (!reading) return Reading.of((own) => this.instancesOf(rows, from, own, since, into));
    // Two phases so every result is in the identity map before any relation loading begins —
    // that is what makes the eager cross-repository loading below cycle-safe.
    rows = this.withOwn(rows);
    const instances = rows.map((row) => this.materialize(row, reading, since));
    try {
      await this.loadRelationsForBatch(instances, rows, reading, from);
    } catch (error) {
      for (const { uuid } of rows) this.unread.add(String(uuid)); // the next that asks for one is to have its relations
      throw error;
    }
    const marker = this.softDelete?.field;
    for (const [i, instance] of marker ? instances.entries() : []) {
      const { uuid } = rows[i]!;
      const known = this.cache.getBaseline(String(uuid));
      // (Removed and restored while its relations were loaded, the record has another instance.)
      const isRestored = instance[marker!] != null && this.cache.getInstance(String(uuid)) !== instance && known && known[marker!] == null;
      if (isRestored) instances[i] = (await this.instancesOf([known], from, reading))[0] as Record_;
    }
    for (const [i, { uuid }] of into ? rows.entries() : []) into!.set(String(uuid), instances[i] as InferModel<P>);
    return instances as InferModel<P>[];
  }

  private async effectivePlan(plan: QueryPlan): Promise<QueryPlan> {
    const pre = await this.preprocessWhere(plan.where);
    return substitutePlan(pre.rewritten ? { ...plan, where: pre.node } : plan, this.mirrors);
  }

  // --- projection-driven loading (for select) ------------------------------------------------
  //
  // Builds untracked instances that load ONLY the relations named in the include tree, recursing
  // just as deep as the selection goes. Because the tree is finite there are no cycles, and because
  // the instances aren't put in the identity map there's no partial-load cache pollution.

  async runProject(plan: QueryPlan, selection: Selection, options?: ReadOptions): Promise<unknown[]> {
    const there = this.there("reading");
    if (there) return there.runProject(plan, selection, options);
    const check = (chosen: Selection): void => {
      for (const sel of Object.values(chosen)) {
        if (isValueExpr(sel)) checkTimezones(sel.serialize());
        else if (sel !== true) check(sel);
      }
    };
    check(selection);
    for (const { expr } of plan.order) if (expr) checkTimezones(expr);
    plan = { ...plan, where: this.liveWhere(plan.where, options?.includeDeleted), order: await this.resolveOrder(plan.order) };
    const effective = await this.effectivePlan(plan);
    // The projection is derived from the selection here, *after* `effectivePlan` substituted, so it
    // has to be mapped through the mirror too — otherwise a windowed field would be projected under
    // the name the store doesn't hold it under and come back empty.
    const project = neededFields(selection).map((field) => this.mirrors.get(field) ?? field);
    const rows = this.asWritten((await this.queried({ ...effective, project })).rows);
    return this.loadProjectedBatch(rows, selection);
  }

  /**
   * Build projected instances for a whole page of rows, loading each relation named in the selection
   * **once across the batch** (one `WHERE uuid IN (…)` per relation level) rather than once per row —
   * the projection-path analogue of `loadRelationsForBatch`, so nested `select`s cost O(relations ×
   * depth) queries, not O(rows). Instances are untracked (not in the identity map), so no partial-load
   * cache pollution; the selection tree is finite, so the recursion is cycle-free.
   */
  private async loadProjectedBatch(rows: JsonObject[], selection: Selection): Promise<Record_[]> {
    const instances = rows.map((row) => this.decodeScalars(row)); // uuid + scalars only
    for (const [name, sel] of Object.entries(selection)) {
      if (isValueExpr(sel)) continue; // computed: evaluated later by projectValue
      const property = this.properties[name] as AnyProperty | undefined;
      // scalar (incl. nested json) is already in the row; computed isn't projectable (opaque closure).
      if (!property || property.kind === "scalar" || property.kind === "computed") continue;
      const target = this.targetFor(property.targetModel, name);
      const sub: Selection = sel === true ? allScalarsSelection(target.properties) : sel;

      if (property.kind === "relationToOne") {
        if (property.storage === "embed") {
          const nested = rows.map((row) => (isRecord(row[name]) ? (row[name] as JsonObject) : null));
          const loaded = await target.loadProjectedBatch(nested.filter((n): n is JsonObject => n !== null), sub);
          let i = 0;
          instances.forEach((instance, idx) => (instance[name] = nested[idx] ? loaded[i++]! : null));
        } else {
          const refs = rows.map((row) => (typeof row[name] === "string" && row[name] ? String(row[name]) : null));
          const byId = await target.loadProjectedByUuids([...new Set(refs.filter((r): r is string => r !== null))], sub);
          instances.forEach((instance, idx) => (instance[name] = refs[idx] ? (byId.get(refs[idx]!) ?? null) : null));
        }
      } else if (property.storage === "embed") {
        const childLists = rows.map((row) => (Array.isArray(row[name]) ? (row[name] as JsonObject[]) : []));
        const loaded = await target.loadProjectedBatch(childLists.flat(), sub);
        let i = 0;
        instances.forEach((instance, idx) => (instance[name] = childLists[idx]!.map(() => loaded[i++]!)));
      } else {
        const refLists = rows.map((row) => (Array.isArray(row[name]) ? (row[name] as Uuid[]) : []));
        const byId = await target.loadProjectedByUuids([...new Set(refLists.flat())], sub);
        instances.forEach(
          (instance, idx) =>
            (instance[name] = refLists[idx]!.map((u) => byId.get(u)).filter((x): x is Record_ => x !== undefined))
        );
      }
    }
    return instances;
  }

  /** Load records by uuid and project them, keyed by uuid for distribution back to the parent batch. */
  private async loadProjectedByUuids(uuids: Uuid[], selection: Selection): Promise<Map<string, Record_>> {
    if (uuids.length === 0) return new Map();
    // A projected relation load excludes soft-deleted targets by default (like the eager path).
    const where = this.liveWhere(inList("uuid", uuids).serialize());
    if (this.mirrors.size > 0) await this.windows?.ready;
    const project = neededFields(selection).map((field) => this.mirrors.get(field) ?? field);
    const plan = { model: this.modelName, where, order: [] as SortKey[], paging: { start: 0 }, project };
    const rows = this.asWritten((await this.queried(plan)).rows);
    const loaded = await this.loadProjectedBatch(rows, selection);
    return new Map(loaded.map((instance) => [String(instance.uuid), instance]));
  }

  // --- filter rewriting (cross-relation predicates) ------------------------------------------

  /**
   * Rewrite filters that reach across a *reference* relation (ARCHITECTURE.md §6): a `customer.country`
   * predicate on Order is resolved by sub-querying the Customer repository for matching uuids and
   * rewriting to a local uuid filter (`in`/`contains`). Portable — it runs on every backend; a
   * native JOIN/$lookup would be the per-backend optimization of this same rewrite. Embedded paths
   * and nested scalar paths pass through untouched (the backend handles them). A comparison whose
   * comparand has the wrong JSON type for its field is folded to the reference's answer first
   * (`foldComparand`), so no engine gets to coerce it.
   */
  /**
   * A `null` comparand on a `nullable()` field, as `isNull`: such a field reads absent as null (the SQL
   * stores keep both as NULL), so `eq(f, null)` has to find both on every engine, not only a stored
   * JSON null. `neq` is `isNotNull`; an `inList`/`notInList` holding null adds or removes the null case.
   */
  private nullTest(node: ExpressionNode): ExpressionNode | null {
    if (!("property" in node)) return null;
    const property = this.properties[node.property] as AnyProperty | undefined;
    if (property?.kind !== "scalar" || !property.nullable) return null;
    const isNullNode: ExpressionNode = { type: "isNull", property: node.property, negated: false };
    const notNullNode: ExpressionNode = { type: "isNull", property: node.property, negated: true };
    if (node.type === "compare" && node.value === null) {
      if (node.comparator === "=") return isNullNode;
      if (node.comparator === "!=") return { type: "all" };
    }
    if ((node.type === "in" || node.type === "nin") && node.values.includes(null)) {
      const rest = node.values.filter((value) => value !== null);
      if (node.type === "in") return rest.length ? { type: "or", expressions: [{ ...node, values: rest }, isNullNode] } : isNullNode;
      return rest.length ? { type: "and", expressions: [{ ...node, values: rest }, notNullNode] } : notNullNode;
    }
    return null;
  }

  private async preprocessWhere(
    node: ExpressionNode,
    /** Keep each uncorrelated semi-join as a `related` node over stored fields (`pushedPlan`), not resolved. */
    keepRelated = false
  ): Promise<{ node: ExpressionNode; rewritten: boolean }> {
    // Every read that substitutes window names passes through here: wait until this process knows
    // which windows are still open.
    if (this.mirrors.size > 0) await this.windows?.ready;
    if ("property" in node) this.guardArrayPath(node.property);
    const plain = foldNoValue(node);
    if (plain) return { node: (await this.preprocessWhere(plain)).node, rewritten: true };
    if (node.type === "expr") for (const path of [...valueNodePaths(node.left), ...valueNodePaths(node.right)]) this.guardArrayPath(path);
    const nullable = this.nullTest(node);
    if (nullable) return { node: (await this.preprocessWhere(nullable)).node, rewritten: true };
    switch (node.type) {
      case "nin": {
        const membership = this.arrayMembership(node);
        if (membership) return { node: (await this.preprocessWhere(membership)).node, rewritten: true };
        const folded = this.foldComparand(node);
        if (folded) return { node: folded, rewritten: true };
        // notInList across a reference relation ("owner.name"): the rows whose related record is in the
        // list are excluded; rows with no related record still match, as nin does.
        const dot = node.property.indexOf(".");
        const relation = dot < 0 ? undefined : this.referenceRelation(node.property.slice(0, dot));
        if (!relation) return { node, rewritten: false };
        const related = inList(node.property.slice(dot + 1), node.values);
        return { node: await this.excludeRelated(node.property.slice(0, dot), relation, related), rewritten: true };
      }
      case "compare":
      case "in":
      case "contains":
      case "between": {
        // A computed/virtual field is in no stored row, so a filter on it would silently match
        // nothing on every backend — reject it early with a clear error instead.
        if (this.computedFields.has(node.property.split(".")[0]!)) {
          throw new Error(
            `Cannot filter "${this.modelName}" by computed field "${node.property}" — it is not stored. ` +
              `Filter by a stored field, or filter in memory after the query.`
          );
        }
        const membership = node.type === "in" ? this.arrayMembership(node) : null;
        if (membership) return { node: (await this.preprocessWhere(membership)).node, rewritten: true };
        const folded = node.type === "contains" ? foldNulComparand(node, this.properties) : this.foldComparand(node);
        if (folded) return { node: folded, rewritten: true };
        // Array-element equality: on a declared `array()` field, `eq(field, scalar)` means "the array
        // *contains* scalar" (Mongo's `{ field: scalar }` semantics) — whole-array-vs-scalar equality
        // never matches. Rewrite to `contains` (and `!=` to its negation) so it's correct on every
        // backend; scalar-typed fields are untouched, so their equality still pushes down.
        if (
          node.type === "compare" &&
          (node.comparator === "=" || node.comparator === "!=") &&
          !node.property.includes(".") &&
          node.value !== null &&
          !Array.isArray(node.value)
        ) {
          const prop = this.properties[node.property] as AnyProperty | undefined;
          if (prop?.kind === "scalar" && prop.type === "array") {
            const membership = contains(node.property, node.value);
            const rewritten = node.comparator === "=" ? membership : not(membership);
            return { node: rewritten.serialize(), rewritten: true };
          }
        }
        const dot = node.property.indexOf(".");
        if (dot < 0) return { node, rewritten: false };
        const local = node.property.slice(0, dot);
        const rest = node.property.slice(dot + 1);
        const relation = this.referenceRelation(local);
        if (!relation) return { node, rewritten: false };
        // neq across a relation is the complement of eq, as notInList is of inList: a row with no related
        // record (or, to-many, none equal) matches, as neq on an absent field does.
        if (node.type === "compare" && node.comparator === "!=") {
          const related = parse({ ...node, comparator: "=", property: rest } as ExpressionNode);
          return { node: await this.excludeRelated(local, relation, related), rewritten: true };
        }
        const target = this.targetFor(relation.targetModel, local);
        const subFilter = parse({ ...node, property: rest } as ExpressionNode);
        const uuids = await target.all().filter(subFilter).listUuids();
        const rewritten =
          relation.kind === "relationToOne"
            ? inList(local, uuids).serialize()
            : or(...uuids.map((uuid) => contains(local, uuid))).serialize();
        return { node: rewritten, rewritten: true };
      }
      case "textmatch": {
        const folded = foldNulComparand(node, this.properties);
        return folded ? { node: folded, rewritten: true } : { node, rewritten: false };
      }
      case "expr": {
        if (hasRelatedAggregate(node)) {
          const resolved: ExpressionNode = { ...node, left: await this.resolveValue(node.left), right: await this.resolveValue(node.right) };
          return { node: (await this.preprocessWhere(resolved)).node, rewritten: true };
        }
        // A comparison between value expressions whose sides have different fixed JSON types.
        const folded = foldMistypedExpr(node, this.properties);
        return folded !== node ? { node: folded, rewritten: true } : { node, rewritten: false };
      }
      case "and":
      case "or": {
        const children = await Promise.all(node.expressions.map((child) => this.preprocessWhere(child, keepRelated)));
        if (!children.some((child) => child.rewritten)) return { node, rewritten: false };
        return { node: { type: node.type, expressions: children.map((child) => child.node) }, rewritten: true };
      }
      case "related": {
        if (keepRelated && !readsOuter(node.where)) return { node: await this.storedRelated(node), rewritten: true };
        // A semi-join: this field's value among the other model's (`relatedFilter`).
        return { node: await this.relatedFilter(node, false), rewritten: true };
      }
      case "not": {
        // The anti-join: `nin`, which a record without the field matches (no record names a missing value).
        // Kept, it is `NOT EXISTS`, which a record without the field matches too.
        if (node.expression.type === "related" && !(keepRelated && !readsOuter(node.expression.where))) {
          return { node: await this.relatedFilter(node.expression, true), rewritten: true };
        }
        const inner = await this.preprocessWhere(node.expression, keepRelated);
        return inner.rewritten
          ? { node: { type: "not", expression: inner.node }, rewritten: true }
          : { node, rewritten: false };
      }
      default:
        return { node, rewritten: false };
    }
  }

  /**
   * Refuse a dotted path that goes through a declared `array()` field (`tags.name`, `xs.0`). The engines
   * read it each their own way: Mongo matches it against every element and reads `xs.0` as the first one,
   * where the reference (and SQL's JSON paths, for `tags.name`) finds no such field. `any()` says which
   * is meant, the same on every engine.
   */
  private guardArrayPath(path: string): void {
    const dot = path.indexOf(".");
    if (dot < 0) return;
    const head = path.slice(0, dot);
    const property = this.properties[head] as AnyProperty | undefined;
    if (property?.kind === "scalar" && property.type === "array") {
      const rest = path.slice(dot + 1);
      const advice = /^\d+(\.|$)/.test(rest)
        ? `An element's position isn't addressable: match the elements with any("${head}", …), or compare the whole array.`
        : `Match its elements with any("${head}", …) instead — any("${head}", eq("${rest}", …)) for a field of each element.`;
      throw new Error(`Cannot query "${this.modelName}" by "${path}": "${head}" is an array() field, and a path through an array means something different on each engine. ${advice}`);
    }
  }

  /**
   * An `existsIn` (or, `negated`, a `notExistsIn`) as a filter on this model's own fields. Without
   * `outer(…)` in its filter: an `in`/`nin` over the other model's values (`relatedValues`). With it, the
   * conjuncts that don't read `outer` narrow the other model's rows, and each row puts its values into the
   * ones that do — leaving a comparison over this model's fields — under a match of this record's key:
   * `or` over the rows (`not(or(…))` for the anti-join).
   */
  private async relatedFilter(node: Extract<ExpressionNode, { type: "related" }>, negated: boolean): Promise<ExpressionNode> {
    const conjuncts = node.where.type === "and" ? node.where.expressions : [node.where];
    const correlated = conjuncts.filter(readsOuter);
    if (correlated.length === 0) {
      return { type: negated ? "nin" : "in", property: node.local, values: await this.relatedValues(node) };
    }
    // Refused up front, whether or not the other model has rows to put in.
    for (const conjunct of correlated) correlate(conjunct, {}, node.model);
    const target = this.relatedTarget(node.model, node.local);
    const plain = conjuncts.filter((conjunct) => !readsOuter(conjunct));
    const fields = [node.remote, ...new Set(correlated.flatMap(innerPaths))];
    const rows = await target.storedRows(plain.length ? { type: "and", expressions: plain } : { type: "all" }, fields);
    const branches = new Map<string, ExpressionNode>();
    for (const row of rows) {
      const raw = getPath(row, node.remote);
      const keys = (Array.isArray(raw) ? raw : [raw]).filter((key): key is JsonValue => key !== undefined && key !== null);
      if (keys.length === 0) continue;
      const key: ExpressionNode = keys.length === 1 ? { type: "compare", property: node.local, comparator: "=", value: keys[0]! } : { type: "in", property: node.local, values: keys };
      const branch: ExpressionNode = { type: "and", expressions: [key, ...correlated.map((conjunct) => correlate(conjunct, row, node.model))] };
      branches.set(JSON.stringify(branch), branch);
    }
    const matched: ExpressionNode = branches.size ? { type: "or", expressions: [...branches.values()] } : { type: "in", property: "uuid", values: [] };
    return (await this.preprocessWhere(negated ? { type: "not", expression: matched } : matched)).node;
  }

  /**
   * A semi-join as the store would run it (`RelatedPushdownBackend`): the other model's filter as its
   * repository reads it (its soft-delete filter, renamed fields), and both key fields under their
   * stored names. Only for the same backend; another one gets the two reads.
   */
  private async storedRelated(node: Extract<ExpressionNode, { type: "related" }>): Promise<ExpressionNode> {
    const target = this.relatedTarget(node.model, node.local);
    if (target.backend !== this.backend) return this.relatedFilter(node, false);
    const pre = await target.preprocessWhere(node.where);
    return {
      type: "related",
      model: node.model,
      local: this.mirrors.get(node.local) ?? node.local,
      remote: target.mirrors.get(node.remote) ?? node.remote,
      where: substituteNode(target.liveWhere(pre.node), target.mirrors)
    };
  }

  /**
   * `plan` (a list's or a count's, its soft-delete filter applied) with its semi-joins left for the
   * store to run, when the backend runs the whole of it in one query (`compilesRelated`); otherwise
   * `null`, and the semi-joins are read here as before.
   */
  private async pushedPlan(plan: QueryPlan, kind: "query" | "count"): Promise<QueryPlan | null> {
    if (!isRelatedPushdown(this.backend) || !hasNode(plan.where, "related")) return null;
    const pre = await this.preprocessWhere(plan.where, true);
    if (!hasNode(pre.node, "related")) return null;
    const pushed = substitutePlan({ ...plan, where: pre.node }, this.mirrors);
    return (await this.backend.compilesRelated(pushed, kind)) ? pushed : null;
  }

  /** The repository of `model`, for a join from this model's `local` field. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private relatedTarget(model: string, local: string): Repository<any> {
    if (this.computedFields.has(local.split(".")[0]!)) throw new Error(`Cannot join "${this.modelName}" on computed field "${local}" — it is not stored.`);
    const target = this.resolve(model);
    if (!target) throw new Error(`A join from "${this.modelName}" to "${model}": no model named "${model}" is defined on this manager.`);
    return target;
  }

  /**
   * `node` with every aggregate of another model (`relatedCount`, …) replaced by a `switch` over this
   * model's field: one branch per value that the other model's records reference, its aggregate there,
   * otherwise 0 (count, sum) or null (min, max). The aggregates are reduced as the reference reduces them
   * (`reduceAggregatePlan`), over the other model's live records read through its repository.
   */
  private async resolveValue(node: ValueNode): Promise<ValueNode> {
    if (node.type === "relatedAggregate") {
      const target = this.relatedTarget(node.model, node.local);
      const fields = [node.remote, ...(node.value ? valueNodePaths(node.value) : [])];
      const rows = (await target.storedRows(node.where, fields)).flatMap((row) => {
        const raw = getPath(row, node.remote);
        return Array.isArray(raw) ? raw.map((key) => ({ ...row, [RELATED_KEY]: key })) : [{ ...row, [RELATED_KEY]: raw ?? null }];
      });
      const groups = reduceAggregatePlan(
        { model: node.model, where: { type: "all" }, groupBy: [{ type: "field", path: RELATED_KEY }], aggregates: [{ name: "v", op: node.op, value: node.value }] },
        rows as JsonObject[]
      );
      const none: JsonValue = node.op === "count" || node.op === "sum" ? 0 : null;
      const branches = groups
        .filter((group) => group.key[0] !== null && group.key[0] !== undefined)
        .map((group) => ({
          when: { type: "vcompare" as const, op: "=" as const, left: { type: "field" as const, path: node.local }, right: { type: "lit" as const, value: group.key[0]! } },
          then: { type: "lit" as const, value: (node.op === "min" || node.op === "max") && !groupHasValues(rows, group.key[0]!, node.value) ? null : (group.values.v as JsonValue) }
        }));
      return branches.length ? { type: "switch", branches, otherwise: { type: "lit", value: none } } : { type: "lit", value: none };
    }
    if (!hasRelatedAggregate(node)) return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (Array.isArray(value)) out[key] = await Promise.all(value.map((item) => (isValueNodeLike(item) ? this.resolveValue(item as ValueNode) : resolveBranch(this, item))));
      else out[key] = isValueNodeLike(value) ? await this.resolveValue(value as ValueNode) : value;
    }
    return out as ValueNode;
  }

  /** `order` with every related aggregate in a sort key's expression resolved (`resolveValue`). */
  private async resolveOrder(order: readonly SortKey[]): Promise<SortKey[]> {
    return Promise.all(order.map(async (key) => (key.expr && hasRelatedAggregate(key.expr) ? { ...key, expr: await this.resolveValue(key.expr) } : key)));
  }

  /**
   * The values of `node.remote` over the records of `node.model` that match `node.where`, read through
   * that model's repository (its soft-delete filter, renamed fields and the backend's every layer apply),
   * in stored form, without duplicates — an array's elements each. `local` is held to this model.
   */
  private async relatedValues(node: Extract<ExpressionNode, { type: "related" }>): Promise<JsonValue[]> {
    if (this.computedFields.has(node.local.split(".")[0]!)) throw new Error(`Cannot join "${this.modelName}" on computed field "${node.local}" — it is not stored.`);
    const target = this.resolve(node.model);
    if (!target) throw new Error(`existsIn("${node.model}") on "${this.modelName}": no model named "${node.model}" is defined on this manager.`);
    return target.storedValues(node.where, node.remote);
  }

  /**
   * This model's live records matching `where`, in stored form, with only `fields` (and `uuid`) read —
   * the other side of a join (`relatedFilter`, `resolveValue`).
   */
  private async storedRows(where: ExpressionNode, fields: readonly string[]): Promise<JsonObject[]> {
    for (const field of fields) {
      if (this.computedFields.has(field.split(".")[0]!)) throw new Error(`Cannot join on "${this.modelName}.${field}": a computed field is not stored.`);
    }
    const pre = await this.preprocessWhere(where);
    const project = [...new Set(fields.map((field) => this.mirrors.get(field.split(".")[0]!) ?? field.split(".")[0]!))];
    const plan: QueryPlan = { model: this.modelName, where: substituteNode(this.liveWhere(pre.node), this.mirrors), order: [], paging: { start: 0 }, project };
    const rows = await this.backend.query(plan, this.ctx);
    if (this.mirrors.size === 0) return rows;
    // Read a renamed field under the name the model declares.
    return rows.map((row) => {
      const out: JsonObject = { ...row };
      for (const [canonical, legacy] of this.mirrors) if (legacy in row) out[canonical] = row[legacy]!;
      return out;
    });
  }

  /** The distinct stored values of `field` over this model's live records matching `where` (see `relatedValues`). */
  private async storedValues(where: ExpressionNode, field: string): Promise<JsonValue[]> {
    const rows = await this.storedRows(where, [field]);
    const seen = new Map<string, JsonValue>();
    const keys = new TextKeys();
    for (const row of rows) {
      const value = getPath(row, field);
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item === undefined || item === null) continue;
        seen.set(keys.of(item as JsonValue), item as JsonValue);
      }
    }
    return [...seen.values()];
  }

  /** The reference (not embedded) relation `local` names, if it names one. */
  private referenceRelation(local: string): Extract<AnyProperty, { targetModel: string }> | undefined {
    const relation = this.properties[local] as AnyProperty | undefined;
    if (!relation || relation.kind === "scalar" || relation.kind === "computed" || relation.storage === "embed") return undefined;
    return relation;
  }

  /**
   * The rows none of whose related records (through `local`) match `related`: `nin` over the matching
   * uuids for a to-one, so a row with no related record matches; no `contains` of any of them for a to-many.
   */
  private async excludeRelated(local: string, relation: Extract<AnyProperty, { targetModel: string }>, related: Expression): Promise<ExpressionNode> {
    const uuids = await this.targetFor(relation.targetModel, local).all().filter(related).listUuids();
    if (relation.kind === "relationToOne") return { type: "nin", property: local, values: uuids };
    return uuids.length === 0 ? { type: "all" } : and(...uuids.map((uuid) => not(contains(local, uuid)))).serialize();
  }

  /**
   * `in`/`nin` on a declared `array()` field, spelled as the `eq` each member stands for — so a list
   * means the same as an `or` of `eq`s on every engine: a scalar member is an element of the array (as
   * `eq(field, scalar)` is, see `preprocessWhere`), an array member the whole array, exactly and in order
   * (`eq(field, [...])`), and `nin` is the negation (an absent field matches it). Left alone, Mongo's
   * `$in` reads a scalar member as membership where the reference and SQLite compare it with the whole
   * array. `null` when the node isn't one of these.
   *
   * `nin` is spelled member by member (`!=` an array, not `contains` a scalar), each of which every
   * engine matches on an absent field, rather than as `not(or(…))`, which SQL evaluates to NULL there.
   */
  private arrayMembership(node: Extract<ExpressionNode, { type: "in" | "nin" }>): ExpressionNode | null {
    if (node.values.length === 0 || node.property.includes(".")) return null;
    const property = this.properties[node.property] as AnyProperty | undefined;
    if (property?.kind !== "scalar" || property.type !== "array") return null;
    const negated = node.type === "nin";
    const members: ExpressionNode[] = node.values.map((value): ExpressionNode => {
      if (value === null || Array.isArray(value)) return { type: "compare", property: node.property, comparator: negated ? "!=" : "=", value };
      const contains: ExpressionNode = { type: "contains", property: node.property, value };
      return negated ? { type: "not", expression: contains } : contains;
    });
    return members.length === 1 ? members[0]! : { type: negated ? "and" : "or", expressions: members };
  }

  /**
   * A comparison on a field whose stored values all have one JSON type (the uuid, or a declared scalar
   * of a built-in type), whose comparand has another — `eq("count", "5")`, `gt("title", 9)` — folded to
   * the reference's type-exact answer (`foldMistypedComparand`); `null` when the comparands fit. Done
   * here so every read path and every write guard gets it before any engine coerces the comparand.
   */
  private foldComparand(given: Extract<ExpressionNode, { type: "compare" | "in" | "nin" | "between" }>): ExpressionNode | null {
    // A bigint() field's comparands as its stored keys first (`eq("id", 5)` names the integer 5).
    const keyed = keyedComparand(given, this.properties);
    const node = keyed ?? given;
    const type = storedJsonType(this.properties, node.property);
    const mistyped = (type ? foldMistypedComparand(node, type) : null) ?? foldUnorderedComparand(node) ?? keyed;
    // Then a comparand holding U+0000, which Postgres can't bind (`foldNulComparand`).
    const rest = mistyped ?? node;
    const nul = rest.type === "compare" || rest.type === "in" || rest.type === "nin" || rest.type === "between" ? foldNulComparand(rest, this.properties) : null;
    return nul ?? mistyped;
  }

  // --- relation loading (cross-repository entry points) --------------------------------------

  /** Load one related record by uuid (identity-cache first, then the backend). */
  private async loadOne(uuid: Uuid, options?: ReadOptions & { from?: Repository<P> }): Promise<Record_ | null> {
    const [first] = await this.loadMany([uuid], options);
    return first ?? null;
  }

  /**
   * Load related records by uuid. Cached instances are reused as-is (shared references), so a
   * relation pointing back at an instance already being loaded resolves from the cache instead of
   * recursing forever. On a soft-delete model, deleted rows are excluded by default (both from the
   * backend query and a cached-but-deleted instance) unless `includeDeleted` is set.
   *
   * `refresh` reads the cached ones from the store too, into the same instances (see `materialize`), and
   * drops from the identity map any the store no longer returns. `from`: the repository outside of the transaction that was asked for
   * them, where that serves what it knows: a transaction whose writes wait for its end goes by that as well, and by its own writes.
   */
  private async loadMany(
    uuids: Uuid[], options: ReadOptions & { refresh?: boolean; from?: Repository<P>; reading?: Reading } = {}
  ): Promise<Record_[]> {
    if (uuids.length === 0) return [];
    const { reading, refresh, includeDeleted } = options;
    if (!reading) return Reading.of((own) => this.loadMany(uuids, { ...options, reading: own }));

    const resolved = new Map<Uuid, Record_>();
    const missing: Uuid[] = [];
    const unit = this.active?.unit;
    const from = unit && !refresh ? options.from : undefined;
    const known: JsonObject[] = [];
    const joined: Record_[] = [];
    for (const uuid of uuids) {
      const cached = this.served(uuid) as Record_ | undefined;
      // A read through asks the store, except for an instance with a write queued here and not yet
      // persisted (a save before its persist(), a remove): the store doesn't hold that yet.
      if (cached && refresh && (unit || !this.hasQueuedWrite(uuid))) {
        missing.push(uuid);
      } else if (!cached && from?.served(uuid) && from.cache.getBaseline(uuid)) {
        const { record, since } = from.cache.known(uuid)!;
        QueryCache.askedFor(record, since);
        known.push(record);
      } else if (cached) {
        if (this.softDelete && !includeDeleted && cached[this.softDelete.field] != null) continue; // deleted → excluded
        if (reading.joins(cached)) joined.push(cached);
        resolved.set(uuid, cached);
      } else missing.push(uuid);
    }
    if (joined.length) await this.loadRelationsOf(joined, reading, from);

    if (missing.length > 0 || known.length > 0) {
      if (this.mirrors.size > 0) await this.windows?.ready;
      const where = this.liveWhere(inList("uuid", missing).serialize(), includeDeleted);
      const plan: QueryPlan = { model: this.modelName, where, order: [], paging: { start: 0 } };
      let since = QueryCache.events;
      let read: JsonObject[] = [];
      if (missing.length && unit) ({ rows: read, since } = await this.askedInTransaction(unit, plan));
      else if (missing.length) read = await this.backend.query(plan, this.ctx);
      const created = (await this.upToDate(read, since, plan, { reading, from, known: this.asWritten(known) })) as Record_[];
      for (const instance of created) {
        // Removed here and not yet persisted (a soft delete stamps the marker): not served.
        if (this.softDelete && !includeDeleted && instance[this.softDelete.field] != null) continue;
        resolved.set(String(instance.uuid), instance);
      }
      // One that is read again and the store no longer returns (removed, or soft-deleted, elsewhere) isn't served.
      const found = new Set(created.map((instance) => String(instance.uuid)));
      for (const uuid of missing) {
        if (found.has(uuid) || this.toldSince(uuid, since)) continue; // (or it has been made since)
        if (refresh || (this.unread.has(uuid) && !this.hasQueuedWrite(uuid))) this.evict(uuid);
        this.unread.delete(uuid);
      }
    }

    // Preserve the requested order; drop uuids that no longer exist.
    return uuids.map((uuid) => resolved.get(uuid)).filter((x): x is Record_ => x !== undefined);
  }

  // --- (de)serialization ---------------------------------------------------------------------

  /**
   * Build (or refresh) an instance's scalar fields and cache it, without loading relations.
   *
   * Read again into a cached instance, a field edited here and not yet saved keeps the edit, as for a write
   * committed elsewhere (`adoptCommitted`): it no longer holds what the store held when last read (the
   * baseline). Every other field takes the stored value. `row` may be the write baseline itself, where that is later than what was
   * read (`toldLast`). `reading`: the read that goes on to load the relations. `since`: the event after which it has asked for
   * the row. Where something else has been told of the record after that all the same, the next that asks for it reads it again.
   */
  private materialize(row: JsonObject, reading: Reading, since: number): Record_ {
    const uuid = String(row.uuid);
    if (this.making.size) this.serveMade(uuid, row);
    const known = this.cache.getBaseline(uuid);
    let instance = this.cache.getInstance(uuid) as Record_ | undefined;
    const was = instance && known;
    const isNew = !instance;
    let isOvertaken = false;
    /** Whether it has relations that don't show what is stored, and that nobody has looked for yet. */
    let isBehind = this.unread.has(uuid) && instance !== undefined && !!UNRESOLVED.get(instance)?.size;
    if (!instance) {
      instance = { uuid };
      this.cache.setInstance(uuid, instance as InferModel<P>);
    }
    this.noteRecord(instance);
    // On a database's connection what is read is as the transaction inside that runs there has left it, whoever reads.
    const inner = this.active && !this.active.unit ? runningInside(this.active) : undefined;
    if (inner) noteIn(inner.written, this.modelName, uuid);
    // A freshly-loaded row is confirmed backend truth — record it as the write baseline (§12) even
    // when no change event fired for it (e.g. its first-ever load in this process).
    if (row !== known) {
      let asked = QueryCache.askedSince(row) ?? since;
      if (QueryCache.events !== asked && this.isBehind(row, asked)) this.unread.add(uuid);
      else {
        this.unread.delete(uuid);
        if (known) asked = Math.max(asked, this.cache.knownSince(uuid)); // (told of just that, if later)
      }
      this.cache.setBaseline(uuid, row, asked);
    }

    for (const name of Object.keys(this.properties)) {
      const property = this.properties[name] as AnyProperty;
      if (property.kind === "scalar") {
        // A nullable field reads absent as null: the SQL stores keep null and absent both as NULL.
        const value = this.storedValue(row, name) ?? (property.nullable ? null : undefined);
        // Stored as it was last read: the instance holds that, or an edit of it.
        if (was && sameValue(value ?? null, this.storedValue(was, name) ?? null)) continue;
        isOvertaken ||= was !== undefined;
        // Gone from the store: cleared elsewhere. (A field the instance holds as null stays null: SQL
        // stores null as absent.)
        if (was && value === undefined && instance[name] !== undefined && instance[name] !== null && !this.editedSince(instance, was, name, property)) {
          delete instance[name];
          continue;
        }
        if (was && this.editedSince(instance, was, name, property)) continue;
        if (value !== undefined) this.take(instance, name, property, value);
      } else if (property.kind === "computed") {
        continue; // derived below, after all scalars are decoded
      } else {
        // What it shows now stands for what is stored, until that is loaded: nobody has changed it, whoever saves it before.
        const none: JsonValue = property.kind === "relationToMany" ? [] : null;
        const stored = row[name] ?? none;
        if (isNew) {
          instance[name] = none;
          isBehind ||= !isNone(stored);
        } else if (!was) {
          this.standFor(instance, name, property, stored);
          isBehind = true;
        } else if (!this.sameStored(name, was[name] ?? none, stored)) {
          isOvertaken = isBehind = true;
          if (!this.editedSince(instance, was, name, property)) this.standFor(instance, name, property, stored);
        }
      }
    }
    if (isNew) {
      if (isBehind) reading.loads(instance, row);
    } else if (isBehind || unloadedOf(instance)) reading.loads(instance);
    else reading.reads(instance);
    const isGoneBy = this.liveListeners.size > 0 || this.cache.resultCount > 0;
    if (isOvertaken && isGoneBy && row !== known && !this.overtaken.has(uuid)) this.overtaken.set(uuid, known!);
    this.applyComputed(instance);
    return instance;
  }

  /** `instance` is of a record that is stored by itself (`RECORDS`). */
  private noteRecord(instance: Record_): void {
    if (!RECORDS.has(instance)) RECORDS.set(instance, this.isOfCommand && !this.active ? this : undefined);
  }

  /**
   * Derive every computed/virtual field from the instance's already-decoded scalar fields
   * (ARCHITECTURE.md §5). Runs on every full read (`materialize`) and at `createInstance`; the value
   * is a normal own property but is never serialized (see `serialize`), so it never reaches a backend.
   */
  private applyComputed(instance: Record_): void {
    for (const name of Object.keys(this.properties)) {
      const property = this.properties[name] as AnyProperty;
      if (property.kind === "computed") instance[name] = property.compute(instance);
    }
  }

  /** Decode just the scalar fields of a row into a fresh, untracked object (for projection). */
  private decodeScalars(row: JsonObject): Record_ {
    const instance: Record_ = { uuid: String(row.uuid) };
    for (const name of Object.keys(this.properties)) {
      const property = this.properties[name] as AnyProperty;
      if (property.kind === "scalar") this.takeFrom(row, instance, name, property);
    }
    return instance;
  }

  /**
   * The rename windows still open, by the new field the legacy one that holds its value: every declared one, minus
   * those whose contract the store has run. After that the legacy field is gone, so mirroring into it would
   * resurrect it and substituting reads onto it would find nothing.
   */
  get mirrors(): Mirrors {
    const version = this.windows?.version ?? 0;
    if (this.activeMirrors?.version === version) return this.activeMirrors.mirrors;
    const { mirrors, complete } = this.openMirrors(new Set([this]));
    if (complete) this.activeMirrors = { version, mirrors };
    return mirrors;
  }

  /**
   * This model's open windows and, beneath each embedding path, its embedded models' — skipping any
   * model already on the path (`visiting`), so two models embedding each other don't recurse forever.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private openMirrors(visiting: Set<Repository<any>>): { mirrors: Mirrors; complete: boolean } {
    const open = new Map<string, string>();
    for (const [canonical, legacy] of this.declaredMirrors) {
      if (!this.windows?.isClosed(this.modelName, legacy)) open.set(canonical, legacy);
    }
    // An embedded model's own windows apply beneath its path: `address.town` → `address.city`.
    let complete = true;
    for (const name of Object.keys(this.properties)) {
      const property = this.properties[name] as AnyProperty;
      if (property.kind !== "relationToOne" && property.kind !== "relationToMany") continue;
      if (property.storage !== "embed") continue;
      const target = this.resolve(property.targetModel);
      if (!target) {
        complete = false; // not defined yet: don't cache a map that is missing its windows
        continue;
      }
      if (visiting.has(target)) continue;
      const nested = target.openMirrors(new Set([...visiting, target]));
      if (!nested.complete) complete = false;
      for (const [canonical, legacy] of nested.mirrors) open.set(`${name}.${canonical}`, `${name}.${legacy}`);
    }
    return { mirrors: open, complete };
  }

  /**
   * A migration changed the stored shape of this model behind the repository's back — a lowered DDL
   * statement emits no change events, and another process's migration none this process can see. The
   * write baselines still hold the old shape, and `serialize` carries their undeclared fields forward,
   * so a dropped field would come back with the next save. Bring the baselines up to date.
   */
  storeChanged(op: MigrationOp): void {
    if (!("model" in op) || op.model !== this.modelName) return;
    if (op.kind === "dropField") this.cache.editBaselines((record) => void delete record[op.field]);
    else if (op.kind === "renameField") {
      this.cache.editBaselines((record) => {
        if (!(op.from in record)) return;
        record[op.to] = record[op.from]!;
        delete record[op.from];
      });
    } else if (op.kind === "dropModel") this.cache.editBaselines((record) => {
      for (const key of Object.keys(record)) if (key !== "uuid") delete record[key];
    });
    else return;
    this.cache.invalidateResults();
  }

  /** The cached instances' baselines as they stand — taken before a migration is replayed onto them. */
  snapshotBaselines(): Map<string, JsonObject> {
    const snapshot = new Map<string, JsonObject>();
    for (const [uuid] of this.cache.instanceEntries()) {
      const baseline = this.cache.getBaseline(uuid);
      if (baseline) snapshot.set(uuid, { ...baseline });
    }
    return snapshot;
  }

  /**
   * A migration rewrote this model's stored values (a fill, a copy, a rename, a transform): re-read the
   * baselines, and bring each cached instance's fields up to what is stored now — every field the
   * application hasn't changed since loading it (its value still matches the old baseline). Otherwise
   * the instance's next save writes its stale values back: a fill it never saw reads as cleared, a
   * renamed value as removed, a transformed one as the old.
   */
  async adoptMigratedValues(before: Map<string, JsonObject>): Promise<void> {
    await this.reloadBaselines();
    for (const [uuid, instance] of this.cache.instanceEntries()) {
      const now = this.cache.getBaseline(uuid);
      if (!now) continue;
      const was = before.get(uuid) ?? {};
      const record = instance as Record_;
      const current = this.serialize(record);
      for (const name of Object.keys(this.properties)) {
        const property = this.properties[name] as AnyProperty;
        if (property.kind !== "scalar") continue;
        if (!sameValue(current[name], was[name]) || sameValue(now[name], was[name])) continue; // edited, or unchanged
        const stored = now[name];
        if (stored === undefined || stored === null) delete record[name];
        else this.take(record, name, property, stored);
      }
    }
  }

  /**
   * The stored shape changed in a way this process can't replay (another process's rollback). Re-read
   * every baselined row from the store, so a save carries forward what the store holds now — not
   * fields it may no longer have, and still the undeclared ones it kept. A row that has gone loses its
   * baseline. If the store can't be read, the baselines are dropped: carrying nothing is safe, carrying
   * stale fields is not.
   */
  async reloadBaselines(): Promise<void> {
    const uuids = this.cache.baselineUuids();
    try {
      const found = new Map<string, JsonObject>();
      for (let i = 0; i < uuids.length; i += RELOAD_CHUNK) {
        const where = inList("uuid", uuids.slice(i, i + RELOAD_CHUNK)).serialize();
        const rows = await this.backend.query({ model: this.modelName, where, order: [], paging: { start: 0 } }, this.ctx);
        for (const row of rows) found.set(String(row.uuid), row);
      }
      for (const uuid of uuids) {
        const row = found.get(uuid);
        if (row) this.cache.setBaseline(uuid, row);
        else this.cache.deleteBaseline(uuid);
      }
    } catch {
      this.cache.clearBaselines();
    }
    this.cache.invalidateResults();
  }

  /** The window state changed: results cached under the old one are no longer right. */
  windowsChanged(): void {
    this.cache.invalidateResults();
  }

  /**
   * Keep the legacy half of every open window equal to its canonical half, on the instance itself —
   * before validation, so a `required` legacy field is satisfied by a write through the canonical
   * name, and so clearing the canonical field clears the legacy one rather than leaving its loaded
   * value to be written back. The legacy value is derived from the canonical one alone.
   */
  private syncMirrors(instance: Record_): void {
    for (const [canonical, legacy] of this.mirrors) {
      if (instance[canonical] === undefined) delete instance[legacy];
      else instance[legacy] = instance[canonical];
    }
  }

  /**
   * Mirror patch ops on a canonical field (or a path into it) onto its legacy half, which is the one readers
   * use, and have every value they compute read that half.
   */
  private mirrorOps(ops: Record<string, PatchOp>): Record<string, PatchOp> {
    if (this.mirrors.size === 0) return ops;
    const out: Record<string, PatchOp> = {};
    for (const [name, op] of Object.entries(ops)) out[name] = op.kind === "setExpr" ? { ...op, value: substituteValue(op.value, this.mirrors) } : op;
    for (const name of Object.keys(ops)) {
      const legacy = this.mirrors.get(name) ?? (this.embeddedHead(name) ? storedPath(name, this.mirrors) : name);
      if (!(legacy in out)) out[legacy] = out[name]!;
    }
    return out;
  }

  /** Mirror encoded canonical fields onto their legacy halves (native upsert bypasses `serialize`). */
  private mirrorEncoded(encoded: JsonObject): JsonObject {
    for (const [canonical, legacy] of this.mirrors) {
      if (canonical in encoded) encoded[legacy] = encoded[canonical] as JsonValue;
    }
    return encoded;
  }

  /**
   * The stored value backing a declared field.
   *
   * Normally just `row[name]`. For the canonical half of an open compatibility window it is the
   * legacy field that actually holds the value — reading the canonical key directly would return
   * whatever this build last mirrored there, which an older build's more recent write would not have
   * updated.
   */
  private storedValue(row: JsonObject, name: string): JsonValue | undefined {
    if (this.mirrors.size > 0) {
      // Only the legacy field, even when it is absent: an absent legacy value is one an older build
      // cleared (a NULL column decodes as absent), and falling back to the canonical key would
      // resurrect the stale value it cleared.
      const legacy = this.mirrors.get(name);
      if (legacy !== undefined) return row[legacy];
    }
    return row[name];
  }

  /**
   * Load every relation for a *batch* of sibling instances, one relation at a time — collecting the
   * refs across the whole batch into a single `WHERE uuid IN (…)` load per relation instead of one
   * query per row (no N+1). Reference relations fetch through the target's `loadMany` (which
   * itself batches its own relations, so the whole tree costs O(depth × relations), not O(rows));
   * embedded relations materialize inline and recurse batched. The identity map keeps it cycle-safe.
   */
  private async loadRelationsForBatch(instances: Record_[], rows: JsonObject[], reading: Reading, from?: Repository<P>): Promise<void> {
    if (instances.length === 0) return;
    const late = new Set<Record_>();
    const load = ([name, property]: (typeof this.relations)[number]) =>
      this.loadRelationBatched(name, property, instances, rows, late, reading, from);
    await Promise.all(this.relations.map(load));
    for (const instance of instances) setUnloaded(instance);
    // (Those that reference others by now than when the rows were read: they show the rest of that already.)
    await this.loadRelationsOf([...late], reading, from);
  }

  /** `loadRelationsForBatch` for those of `instances` that are served, by what is known of their records. */
  private async loadRelationsOf(instances: Record_[], reading: Reading, from?: Repository<P>): Promise<void> {
    const known = instances.flatMap((instance) => {
      const now = this.knownOf(instance);
      return now ? [[instance, now] as const] : [];
    });
    await this.loadRelationsForBatch(known.map(([instance]) => instance), known.map(([, now]) => now), reading, from);
  }

  /** The record of an instance that is served, as it is known by now. */
  private knownOf(instance: Record_): JsonObject | undefined {
    const uuid = instance.uuid as Uuid;
    return this.cache.getInstance(uuid) === instance ? this.cache.getBaseline(uuid) : undefined;
  }

  /** Load a single named relation across the batch — one query for reference relations. */
  private async loadRelationBatched(
    name: string, property: RelationToOneProperty | RelationToManyProperty, instances: Record_[], rows: JsonObject[], late: Set<Record_>,
    reading: Reading, from?: Repository<P>
  ): Promise<void> {
    const target = this.targetFor(property.targetModel, name);
    const known = from?.targetFor(target.modelName, name);
    const staysAsIs = (instance: Record_, i: number) => this.staysAsIs(instance, name, property, rows[i]!, late);

    if (property.kind === "relationToOne") {
      if (property.storage === "embed") {
        const children: Record_[] = [];
        const childRows: JsonObject[] = [];
        instances.forEach((instance, i) => {
          if (staysAsIs(instance, i)) return;
          const nested = rows[i]![name];
          if (isRecord(nested)) {
            const child = target.embeddedInstance(nested, relatedIn(instance[name]));
            this.relate(instance, name, child);
            children.push(child);
            childRows.push(nested);
          } else {
            this.relate(instance, name, null);
          }
        });
        await target.loadRelationsForBatch(children, childRows, reading, known);
      } else {
        const refs = rows.map((row) => row[name]);
        const unique = [...new Set(refs.filter((r): r is string => typeof r === "string" && r.length > 0))];
        // A relation declared `includeDeleted` resolves a soft-deleted target too.
        const byId = indexByUuid(await target.loadMany(unique, { includeDeleted: property.includeDeleted, from: known, reading }));
        instances.forEach((instance, i) => {
          if (staysAsIs(instance, i)) return;
          const ref = rows[i]![name];
          this.relate(instance, name, typeof ref === "string" && ref ? (byId.get(ref) ?? null) : null, ref ?? null);
        });
      }
      return;
    }
    if (property.storage === "embed") {
      const children: Record_[] = [];
      const childRows: JsonObject[] = [];
      instances.forEach((instance, i) => {
        if (staysAsIs(instance, i)) return;
        const nested = Array.isArray(rows[i]![name]) ? (rows[i]![name] as JsonObject[]) : [];
        const held = relatedIn(instance[name]);
        const related = nested.map((child) => {
          const built = target.embeddedInstance(child, held);
          children.push(built);
          childRows.push(child);
          return built;
        });
        this.relate(instance, name, related);
      });
      await target.loadRelationsForBatch(children, childRows, reading, known);
    } else {
      const allRefs = new Set<Uuid>();
      const perInstance = rows.map((row) => {
        const refs = Array.isArray(row[name]) ? (row[name] as Uuid[]) : [];
        for (const ref of refs) allRefs.add(ref);
        return refs;
      });
      const byId = indexByUuid(await target.loadMany([...allRefs], { includeDeleted: property.includeDeleted, from: known, reading }));
      instances.forEach((instance, i) => {
        if (staysAsIs(instance, i)) return;
        this.relate(instance, name, perInstance[i]!.map((ref) => byId.get(ref)).filter((x): x is Record_ => x !== undefined), perInstance[i]!);
      });
    }
  }

  /**
   * Whether a relation isn't to be what is read for `row`: it is edited here and not yet saved, as a scalar field may be; or something else
   * is stored by now, which is `late`. (An embedded instance is that of its record as it was read. One that isn't served any more, for its
   * record has been removed meanwhile, goes on to show what it did.)
   */
  private staysAsIs(instance: Record_, name: string, property: AnyProperty, row: JsonObject, late: Set<Record_>): boolean {
    const now = this.knownOf(instance);
    if (!now) return !EMBEDDED.has(instance) && !unloadedOf(instance);
    if (isNone(instance[name]) && now[name] === row[name] && unloadedOf(instance)) return false; // (as nearly all are, read first)
    const none: JsonValue = property.kind === "relationToMany" ? [] : null;
    if (this.editedSince(instance, now, name, property)) return true;
    if (this.sameStored(name, now[name] ?? none, row[name] ?? none)) return false;
    late.add(instance);
    return true;
  }

  /**
   * Encode an instance to its stored form.
   *
   * Fields this model doesn't declare are carried forward verbatim from the write baseline (§12)
   * rather than dropped. Without that, a build with a narrower property map silently *deletes* every
   * field it doesn't know about on each read-modify-write, because the stores replace whole records
   * (`InMemoryBackend.persist`, `IndexedDBBackend.put`). Two builds sharing one store is not an edge
   * case — it's the steady state during a rolling deploy, and the premise of an expand/contract
   * migration window. Under field-level sync the drop is worse still: the vanished key diffs as
   * dirty, its field-version bumps, and the deletion replicates to every peer as though intended.
   *
   * Reserved fields (`RESERVED_RECORD_FIELDS`) are deliberately not carried forward — the sync layer
   * below rewrites them on every write, so re-emitting a stale `_version` or a cleared `_deleted`
   * would fight their owner.
   *
   * The limit: preservation needs a baseline, so it covers exactly the records this repository has
   * *seen* — loaded, persisted, or observed on the change feed. A blind `createInstance()` + `save()`
   * against a uuid it has never seen (a fresh process writing an existing record without reading it)
   * still replaces the stored record wholesale.
   *
   * With `only`, the other fields are as the baseline has them, whatever the instance holds. (That of an embedded record is the
   * one it was read from: `readFrom`.)
   */
  private serialize(
    instance: Record_,
    only?: ReadonlySet<string>,
    baseline: JsonObject | null | undefined = this.cache.getBaseline(instance.uuid as Uuid)
  ): JsonObject {
    const json: JsonObject = { uuid: instance.uuid as JsonValue };
    if (baseline) {
      for (const key of Object.keys(baseline)) {
        if (key === "uuid" || Object.prototype.hasOwnProperty.call(this.properties, key) || RESERVED_RECORD_FIELDS.has(key)) continue;
        if (this.derived.some((field) => field.name === key)) continue; // computed afresh (`storedRecord`)
        json[key] = baseline[key] as JsonValue;
      }
    }
    for (const name of Object.keys(this.properties)) {
      const property = this.properties[name] as AnyProperty;
      if (property.kind === "computed") {
        continue; // virtual — never stored (the hinge that keeps it off every backend + out of _extra)
      } else if (only && baseline && !only.has(name)) {
        const value = this.storedValue(baseline, name);
        if (value !== undefined) json[name] = value;
      } else if (property.kind === "scalar") {
        if (property.mirrors && !this.mirrors.has(property.mirrors)) continue; // retired: its window closed
        const value = instance[name];
        const stored = value === undefined || value === null ? baseline && this.storedValue(baseline, name) : null;
        // (What isn't shown for it can't be edited: kept, as a field the model doesn't declare is.)
        if (stored !== undefined && stored !== null && isForeign(property, stored)) json[name] = stored;
        else if (value !== undefined) json[name] = property.encode(value);
      } else json[name] = this.storedRelation(instance, name, property);
    }
    // Write through to the legacy half of an open compatibility window. It stays authoritative for as
    // long as an older build might still be writing it, so this keeps the two in step from our side —
    // and because the key is genuinely in the record, `changedFields` diffs it without special-casing.
    for (const [canonical, legacy] of this.mirrors) {
      if (canonical in json) json[legacy] = json[canonical] as JsonValue;
    }
    return json;
  }

  /** `serialize` for an instance another record embeds: with the undeclared fields it was read with (`readFrom`). */
  private serializeEmbedded(instance: Record_): JsonObject {
    keepOwnFields(instance);
    return this.serialize(instance, undefined, this.readFrom(instance));
  }

  /** `serialize` as a record of this model is written: with the fields its portable indexes keep. */
  private storedRecord(instance: Record_, only?: ReadonlySet<string>): JsonObject {
    const record = this.serialize(instance, only);
    for (const field of this.derived) applyDerived(record, field);
    return record;
  }

  // --- writes (with inverse maintenance) -----------------------------------------------------

  /**
   * Queue `instance` and the records its declared inverse relations lead to: all of them or, if one can't be stored (a
   * required field that is missing, a value its field can't encode, a hook that refuses it), none.
   */
  private enqueueSave(instance: Record_, how: HowSaved = {}): void {
    const { backend, pending } = this;
    const saving: Saving = { visited: new Map(), writes: [], undo: [], then: [] };
    try {
      this.prepareSave(instance, saving, how);
      const writes = saving.writes.map((prepare) => prepare());
      if (writes.length === 1) writes[0]!();
      else {
        const asked = pending.together(backend, () => writes.forEach((write) => write()));
        if (asked) {
          // A hook called persist() for one of them: they go now that all are queued. If that is refused, it is for the
          // application's `persist()` to tell, too.
          const batch = pending.claim(backend);
          asked.outcome = pending.exclusive(() => this.flushEarlier(batch)).then(() => batch.outcome);
          asked.outcome.catch(() => {});
        }
      }
      for (const run of saving.then) run();
    } catch (error) {
      for (const putBack of saving.undo.reverse()) putBack();
      const uuid = instance.uuid as Uuid;
      if (how.insert && this.cache.getInstance(uuid) === instance) this.cache.deleteInstance(uuid); // there is no such record
      throw error;
    }
  }

  /**
   * Save `instance` as it is now, at once: all of it, or `only` these fields. Refused, it isn't served any more: it has values
   * the store doesn't. (Not known to the flush where a layer refuses it as it is queued.)
   */
  private async saveNow(instance: Record_, only?: ReadonlySet<string>): Promise<void> {
    const ours = { ...instance };
    const queue = () => {
      // What it holds by its turn may be another's: an edit not saved yet, or what a second call that waits is to store.
      const now = { ...instance };
      const names = [...(only ?? new Set([...Object.keys(ours), ...Object.keys(now)]))].filter((name) => now[name] !== ours[name]);
      const put = (from: Record_) => {
        for (const name of names) putField(instance, name, from);
      };
      put(ours);
      try {
        this.enqueueSave(instance, { only });
      } finally {
        put(now);
      }
    };
    await this.flushOwn(queue).catch((error: unknown) => {
      if (this.cache.getInstance(instance.uuid as Uuid) === instance) this.forget(instance.uuid as Uuid);
      throw error;
    });
  }

  /** What `enqueueSave` is to queue, the related records first; keeps declared inverse relations in sync, guarded against cycles. */
  private prepareSave(instance: Record_, saving: Saving, how: HowSaved): void {
    this.assertNotMigrating("save()");
    const { visited, writes, undo } = saving;
    const known = visited.get(instance);
    if (known) {
      if (how.inverse) known.only?.add(how.inverse);
      if (how.inverse) known.inverse.add(how.inverse);
      return;
    }
    keepOwnFields(instance);
    refuseUuid(instance.uuid);
    const uuid = instance.uuid as Uuid;
    if (this.isGuest(instance)) {
      const { own, ...its } = this.welcome(instance, saving);
      if (own !== instance) return this.prepareSave(own, saving, { ...how, ...its });
    }
    const { insert, guest, removedAt, isMade } = how;
    const only = how.only && new Set(how.only);
    const inverse = new Set(how.inverse ? [how.inverse] : []);
    visited.set(instance, { only, inverse });
    const before = { ...instance };
    if (removedAt) {
      instance[this.softDelete!.field] = removedAt;
      only?.add(this.softDelete!.field);
    }

    this.applyTimestamps(instance);
    if (this.timestamps) only?.add(this.timestamps.createdAt).add(this.timestamps.updatedAt);
    if (this.mirrors.size > 0) this.syncMirrors(instance);
    this.enforceScalars(instance, only);
    this.applyComputed(instance);
    this.refer(instance, only);
    /**
     * What the application itself has changed, of the fields `dirty`: not a time that is stamped, or a default that is filled in. (All of a
     * record that is new, whoever makes it.)
     */
    const edited = (dirty?: readonly string[]) => {
      if (dirty && (how.only || isMade)) return [];
      const isScalar = (name: string) => (this.properties[name] as AnyProperty | undefined)?.kind === "scalar";
      const isStamped = (name: string) => isScalar(name) && instance[name] !== before[name];
      return dirty?.filter((name) => !inverse.has(name) && !isStamped(name));
    };
    const served = this.cache.getInstance(uuid);
    if (served !== instance) undo.push(() => (served ? this.cache.setInstance(uuid, served) : this.cache.deleteInstance(uuid)));
    this.made.delete(uuid);
    this.cache.setInstance(uuid, instance as InferModel<P>);
    this.noteRecord(instance);
    this.maintainInverse(instance, saving, only);
    // Until the journal is read, which windows are open isn't known: hold the write for `persist`, and
    // serialize it then — serialized now, it would still write a legacy field whose window has closed.
    if (this.mirrors.size > 0 && this.windows && !this.windows.known) {
      writes.push(() => () => {
        this.pending.add(this.holder, uuid);
        this.pending.hold(instance, () => {
          if (this.mirrors.size > 0) this.syncMirrors(instance);
          this.write(instance, this.storedRecord(instance, only), { insert, only, guest, isMade }, edited);
        });
      });
      return;
    }
    writes.push(() => {
      const record = this.storedRecord(instance, only);
      return () => this.write(instance, record, { insert, only, guest, isMade }, edited);
    });
  }

  /**
   * An instance that is about to be saved references the instances of this repository's, where it was given others of the same records (a
   * transaction's, or one from outside of that): what becomes of these here is to show on what `get()` answers.
   */
  private refer(instance: Record_, only?: ReadonlySet<string>): void {
    for (const [name, property] of this.relations) {
      // (One with an inverse is saved along with this, with what has been changed on it: `maintainInverse`.)
      if (property.storage === "embed" || property.remoteProperty || (only && !only.has(name))) continue;
      const target = this.resolve(property.targetModel);
      for (const related of target ? relatedIn(instance[name]) : []) this.referTo(instance, name, related, target!.ownOf(related));
    }
  }

  private referTo(instance: Record_, name: string, related: Record_, own: Record_): void {
    const held = instance[name];
    if (related === own) return;
    // (Another list: the one it holds is the application's own.)
    instance[name] = Array.isArray(held) ? held.map((one) => (one === related ? own : one)) : own;
  }

  /**
   * Queue the record of an instance, with the fields that changed since the write baseline (§12) — unless none did:
   * then there is nothing to store, and writing what was read would undo what others have written since, or
   * bring back a record they removed. Without a baseline (never loaded nor persisted here) it is written whole.
   */
  private write(
    instance: Record_, record: JsonObject, { insert, only, guest, isMade }: HowSaved,
    edited: (dirty?: readonly string[]) => string[] | undefined
  ): void {
    const { backend, pending, active } = this;
    const uuid = instance.uuid as Uuid;
    const baseline = this.cache.getBaseline(uuid);
    const dirty = baseline && this.changedFields(instance, baseline, record, only);
    if (dirty === null && !insert) {
      if (active && guest) noteEdits(this.saves, guest.instance, guest.edits); // (what it references is to be what is served: `handOver`)
      return pending.store.by(pending, () => backend.resave?.(this.modelName, record, this.ctx));
    }
    // An insert is of the whole record: the one the baseline is of is gone.
    const changed = insert ? undefined : (dirty ?? undefined);
    const queued: QueuedWrite = { record: copyStored(record), dirty: changed, insert, baseline, instance, guest };
    const making = this.making.get(uuid);
    if (making?.instance === instance) making.record = queued.record;
    if (guest) this.outlived.delete(guest.instance);
    const since = isMade && !changed ? [] : undefined;
    if (active && guest) queued.undo = noteEdits(this.saves, guest.instance, guest.edits);
    else if (active) queued.undo = noteEdits(this.own, instance, { record: queued.record, dirty: edited(changed), since });
    pending.store.by(pending, () => backend.save(this.modelName, record, this.ctx, changed, insert));
    for (const name of changed ?? Object.keys(record)) this.adopted.get(instance)?.delete(name); // it is the application's again
    // (Only now: one that a layer refuses isn't queued.) Its instance is dropped from the identity map again if its flush fails. (What a
    // write-batching transaction makes at once isn't in a flush that could.)
    if (!active?.unit?.isMaking) pending.add(this.holder, uuid, queued);
  }

  // --- in a transaction --------------------------------------------------------------------

  /** The transaction of the manager that a call made now is part of, if any. */
  private transaction(): ActiveTransaction | undefined {
    return this.active ? txContext.innermost(this.active) : txContext.current(this.txState);
  }

  /**
   * The repository that a call made here is to go to, where it is made in a transaction that this isn't a repository of: that one's (see
   * `ActiveTransaction`). `what`: the write it makes. Reading, the manager's own repositories go past a database's transaction, to what is
   * committed.
   */
  private there(what?: string): Repository<P> | undefined {
    const isReading = what === "reading";
    if (what !== undefined && !isReading) {
      refuseBeside(this.active, what);
      refuseLeft(this.txState, what);
    }
    const active = this.transaction();
    if (!active || active === this.active || (isReading && !active.unit && !this.active)) return undefined;
    return active.resolve(this.modelName) as Repository<P> | undefined;
  }

  /** Pass on what the transaction's repository `there` answers. If this is the manager's, those instances go on to be here (`handOver`). */
  private handOut<Found extends object | null | ReadonlyArray<object>>(there: Repository<P>, found: Found): Found {
    if (!this.active && found) for (const instance of Array.isArray(found) ? found : [found]) there.handed.add(instance as object);
    return found;
  }

  private handOutAll<Found extends ReadonlyArray<{ record: InferModel<P> }> | null>(there: Repository<P>, found: Found): Found {
    this.handOut(there, found?.map(({ record }) => record as Record_) ?? null);
    return found;
  }

  /** Run a write that is made at once in its turn: see `Turns`. */
  private inTurn<T>(write: () => Promise<T>): Promise<T> {
    return this.active ? this.active.turns.write(write) : write();
  }

  /** The repositories of the model around the transaction that this is one of: from the one it is in to the manager's. */
  private outside(): Array<Repository<P>> {
    const found: Array<Repository<P> | undefined> = [];
    let { active } = this;
    for (; active?.parent; active = active.parent) found.push(active.parent.repositories.get(this.modelName) as Repository<P> | undefined);
    if (active) found.push(active.outside(this.modelName) as Repository<P> | undefined);
    return found.filter((repository) => repository !== undefined);
  }

  /**
   * Whether `instance` is somebody else's than this repository's: one of the manager's that is used in a transaction, or of a transaction
   * around it, which may go on without what is done in here; or one that has outlived the transaction it was read in.
   */
  private isGuest(instance: Record_): boolean {
    const uuid = instance.uuid as Uuid;
    const has = ({ cache, made }: Repository<P>) => cache.getInstance(uuid) === instance || made.get(uuid) === instance;
    if (has(this)) return false;
    const isSaved = (repository: Repository<P>) => repository.savedOf(instance) !== undefined;
    return !!this.looseHere(instance) || isSaved(this) || this.outside().some((outer) => has(outer) || isSaved(outer));
  }

  /**
   * `looseOf`, unless the record has been removed since: the instance makes it again then, with all it has, as one does that the manager's
   * repository served.
   */
  private looseHere(instance: Record_): Loose | undefined {
    const loose = looseOf(instance);
    const isGone = ({ cache }: Repository<P>) => cache.wasRemovedSince(instance.uuid as Uuid, loose!.since);
    return loose && !isGone(this) && !this.outside().some(isGone) ? loose : undefined;
  }

  /** What the application has saved with this repository of an instance that is somebody else's (`saves`). */
  private savedOf(guest: Record_): SavedEdits | undefined {
    const saved = this.saves.get(guest);
    return saved && isOf(guest, saved.record) ? saved : undefined;
  }

  /** The record that a guest shows, but for what the application has changed on it and not saved; and the repository that serves it. */
  private shownBy(guest: Record_): { shown?: JsonObject; home?: Repository<P> } {
    const uuid = guest.uuid as Uuid;
    const outside = this.outside();
    const at = outside.findIndex(({ cache }) => cache.getInstance(uuid) === guest);
    const home = outside[at];
    const loose = home ? undefined : this.looseHere(guest);
    let shown = home ? home.cache.getBaseline(uuid) : loose?.shown;
    if (loose?.isUnmade && ![this, ...outside].some(({ cache }) => cache.getBaseline(uuid))) shown = undefined;
    for (const repository of [this, ...(home ? outside.slice(0, at) : outside)].reverse()) {
      const saved = repository.savedOf(guest);
      if (saved) shown = saved.dirty ? shown && withEdits(shown, saved) : saved.record;
    }
    return { shown, home };
  }

  /**
   * This repository's own instance for the record of `related`, which may be somebody else's (`isGuest`), without anything that is changed
   * on it. That itself, where there is no such record: nobody has stored it yet, or it is removed.
   */
  private ownOf(related: Record_): Record_ {
    if (!this.isGuest(related)) return related;
    const uuid = related.uuid as Uuid;
    const own = this.cache.getInstance(uuid) as Record_ | undefined;
    const shown = own || this.removed.get(uuid) ? undefined : this.shownBy(related).shown;
    if (!shown) return own ?? related;
    return this.active ? this.standIn(uuid, related, shown) : this.takeIn(related, shown);
  }

  /**
   * An instance that has outlived the transaction it was read in is the record's from now on, of which this repository, the manager's, has
   * none yet: as if it had been read here, when it showed `shown`.
   */
  private takeIn(instance: Record_, shown: JsonObject): Record_ {
    const uuid = instance.uuid as Uuid;
    const known = this.cache.getBaseline(uuid);
    if (known) this.adoptCommitted(instance, shown, known);
    else this.cache.setBaseline(uuid, shown);
    this.cache.setInstance(uuid, instance as InferModel<P>);
    this.unread.add(uuid);
    LOOSE.delete(instance);
    return instance;
  }

  /**
   * An instance that isn't this repository's (`isGuest`) is saved with it: what the application has changed on it is put on this one's own
   * instance of the record, and saved from there. Nothing else of what the guest shows, which may be out of date; and nothing is put on the
   * guest: those who hold it elsewhere aren't to see what isn't committed, and it is as it was if that is taken back.
   */
  private welcome(guest: Record_, saving: Saving): { own: Record_; only?: ReadonlySet<string>; guest?: HowSaved["guest"] } {
    const uuid = guest.uuid as Uuid;
    const { cache } = this;
    const { shown, home } = this.shownBy(guest);
    const base = this.removed.get(uuid) ? undefined : shown; // (removed here, it is made again, with all it has)
    const record = this.serialize(guest, undefined, base);
    const names = Object.keys(this.properties).filter((name) => (this.properties[name] as AnyProperty).kind !== "computed");
    // (What is on its way to the store from outside, and has been changed back since, is to be stored so.)
    const isWaiting = home && !this.savedOf(guest);
    const late = isWaiting ? home.onItsWay(uuid, home.cache.getBaseline(uuid) ?? {}, guest) : [];
    const isAs = (name: string, other: JsonObject) => {
      const empty: JsonValue = (this.properties[name] as AnyProperty).kind === "relationToMany" ? [] : null;
      return this.sameStored(name, this.storedValue(other, name) ?? empty, this.storedValue(record, name) ?? empty);
    };
    const isLate = (name: string) => late.some((write) => writes(write, name) && !isAs(name, write.record));
    const changed = names.filter((name) => !base || !isAs(name, base) || isLate(name));
    if (!this.active && base && !cache.getInstance(uuid)) return { own: this.takeIn(guest, base) };
    const own = (cache.getInstance(uuid) as Record_ | undefined) ?? this.standIn(uuid, guest, base);
    const before = { ...own };
    const [baseline, gaps] = [cache.getBaseline(uuid), new Map(UNRESOLVED.get(own))];
    saving.undo.push(() => {
      for (const name of names) putField(own, name, before);
      UNRESOLVED.set(own, gaps);
    });
    for (const name of changed) {
      const property = this.properties[name] as AnyProperty;
      // (A change that is made on that one itself stays one, and isn't saved with this.)
      if (baseline && this.editedSince(own, baseline, name, property)) saving.then.push(() => putField(own, name, before));
      const value = record[name] ?? null;
      if (property.kind === "relationToOne" || property.kind === "relationToMany") {
        // (An embedded record is part of the instance that has it: a copy.)
        const copy = property.storage === "embed" ? this.relationOf(name, property, value) : undefined;
        const related = copy ?? (guest[name] as Record_ | Record_[] | null);
        this.relate(own, name, Array.isArray(related) ? [...related] : related);
      } else if (property.kind === "scalar" && value !== null) this.take(own, name, property, value);
      else putField(own, name, guest);
    }
    const withMirror = (name: string) => (this.mirrors.has(name) ? [name, this.mirrors.get(name)!] : [name]);
    const edits: SavedEdits = { record, dirty: base && changed.flatMap(withMirror) };
    return { own, only: base && new Set(changed), guest: { instance: guest, edits } };
  }

  /**
   * An instance of this transaction's own for the record of a guest, which shows it as `base` (none: it is a new one). What the transaction
   * knows of the record may be old, and its relations are the guest's: whoever asks for it is given it as it is read then (`unread`).
   */
  private standIn(uuid: Uuid, guest: Record_, base: JsonObject | undefined): Record_ {
    const { cache } = this;
    const around = this.outside().map((outer) => outer.cache.getBaseline(uuid)).find((baseline) => baseline !== undefined);
    const known = cache.getBaseline(uuid) ?? (base && (around ?? base));
    const row = known && this.active?.unit?.row(this.modelName, uuid);
    if (row && !this.stored.has(uuid)) this.stored.set(uuid, known);
    const record = known && row ? (row.dirty ? withFields(known, row.record, row.dirty) : row.record) : known;
    const own = this.decodeScalars(record ?? { uuid });
    for (const [name, property] of this.relations) {
      const none = property.kind === "relationToMany" ? [] : null;
      const stored = record?.[name] ?? none;
      const known = this.relationOf(name, property, stored);
      const related = known === undefined ? (guest[name] as Record_ | Record_[] | null) : known;
      this.relate(own, name, (Array.isArray(related) ? [...related] : related) ?? none, record && stored);
    }
    this.applyComputed(own);
    this.noteRecord(own);
    cache.setInstance(uuid, own as InferModel<P>);
    if (!record) return own;
    if (!cache.getBaseline(uuid)) cache.setBaseline(uuid, record);
    this.unread.add(uuid);
    return own;
  }

  /**
   * Of a database's transaction: the record was written in it (as `now`), or removed, as the change feed tells its repositories. What it
   * was before the write has read under its lock, or this has read it. Where neither has, that isn't known, and an instance that shows what
   * is written goes on to, if that is taken back: it can be so with a backend of one's own, which doesn't tell.
   */
  private noteWritten(uuid: Uuid, now: JsonObject | undefined): void {
    noteIn(this.active!.written, this.modelName, uuid);
    const wasRemoved = this.removed.has(uuid);
    if (!now || wasRemoved) this.removed.set(uuid, !now);
    if (this.stored.has(uuid)) return;
    const said = saidOf(now);
    const isWhole = said !== undefined && !said.written; // (as one is saved that is new, for all that is known here)
    const before = said?.before || this.cache.getBaseline(uuid) || (isWhole && !wasRemoved ? null : undefined);
    if (before !== undefined) this.stored.set(uuid, before ?? undefined);
  }

  /**
   * The record has been written in this one's write-batching transaction, or in one inside it that is done: what is held of it here is as
   * that has left it.
   */
  follow(uuid: Uuid): void {
    const { cache } = this;
    const row = this.active!.unit!.row(this.modelName, uuid);
    const baseline = cache.getBaseline(uuid);
    // (One that is written whole, and hasn't been removed here before, is new for all that is known.)
    const isKnown = baseline !== undefined || (!!row && !row.dirty && !this.removed.has(uuid));
    if (isKnown && !this.stored.has(uuid)) this.stored.set(uuid, baseline);
    cache.invalidateResults();
    if (!row) {
      this.evict(uuid);
      this.removed.set(uuid, true);
      cache.deleteBaseline(uuid);
      return;
    }
    if (this.removed.has(uuid)) this.removed.set(uuid, false);
    const stored = this.stored.get(uuid);
    const now = row.dirty ? stored && withFields(stored, row.record, row.dirty) : row.record;
    if (!now) return; // (nothing is known of it here)
    const instance = cache.getInstance(uuid) as Record_ | undefined;
    if (instance && baseline) this.adoptCommitted(instance, baseline, now);
    cache.setBaseline(uuid, now);
    if (this.softDelete && now[this.softDelete.field] != null) this.evictSoftly(uuid);
  }

  /** The record's instance isn't served any more. (That of a transaction's repository is, if that is taken back: `giveBack`.) */
  private evict(uuid: Uuid): void {
    const instance = this.cache.getInstance(uuid) as Record_ | undefined;
    if (this.active || this.arriving.size) this.letGo(uuid);
    if (this.active && instance) this.given.set(instance, uuid);
    this.unread.delete(uuid);
    for (const [guest, { dirty }] of this.saves) if (!dirty && guest.uuid === uuid) this.outlived.add(guest);
    this.cache.deleteInstance(uuid);
  }

  /** `evict` for one that has been removed softly. (Restored in the same transaction, it has another instance, as outside of one.) */
  private evictSoftly(uuid: Uuid): void {
    this.evict(uuid);
    if (this.active && !this.removed.has(uuid)) this.removed.set(uuid, false);
  }

  /**
   * What was queued of the record isn't stored: its instance has values the store doesn't, and isn't served any more. (`gaveWay`: it was to
   * be a new one, and there is one of that uuid.)
   */
  private forget(uuid: Uuid, write?: QueuedWrite, gaveWay = false): void {
    const held = this.cache.getInstance(uuid) as Record_ | undefined;
    const instance = !write?.instance || write.instance === held ? held : undefined; // (another one hasn't those values: `insertNow`)
    if (instance) this.cache.deleteInstance(uuid);
    this.cache.invalidateResults();
    // (The record that is there is somebody else's: what is changed on this one from now on is stored of it, and nothing else that it has.)
    if (gaveWay && write?.instance && !this.active) setLoose(write.instance, write.record);
    if (!this.active) return;
    for (const { undo } of [...(write?.saves ?? (write ? [write] : []))].reverse()) undo?.();
    if (instance && write?.baseline) setLoose(instance, write.baseline); // (what was saved of it is a change that isn't)
    if (!this.active.unit) return;
    this.cache.deleteBaseline(uuid);
    if (this.active.unit.row(this.modelName, uuid) !== null) this.removed.delete(uuid); // (or it was removed before that, too)
  }

  // --- the end of a transaction -------------------------------------------------------------

  /**
   * The transaction that this is a repository of is about to be stored, or done inside `outer`'s, the one around it. Nothing of `outer` is
   * changed for that before it is so (`handOver`), but its instances are known to be on their way, and what the application has saved in it
   * of `outer`'s.
   */
  arrive(outer: Repository<P>): void {
    const saved = [...this.saves].map(([instance, { record }]) => [instance, String(record.uuid)] as const);
    outer.arriving.set(this, {
      before: new Map(saved.map(([, uuid]) => [uuid, outer.cache.getBaseline(uuid)])),
      made: new Set(saved.flatMap(([instance, uuid]) => (outer.made.get(uuid) === instance ? [instance] : [])))
    });
    // (What the records were before this one is what they were before `outer`'s, where that hasn't written them.)
    if (outer.active) for (const [uuid, stored] of this.stored) if (!outer.stored.has(uuid)) outer.stored.set(uuid, stored);
  }

  /**
   * The transaction that this is a repository of is done, and `outer` the repository around it, or the manager's. The instances go over to
   * that, where it has none of the record: all of them in a transaction, those that the manager's repository has handed out to that. Else
   * they are nobody's from now on, and what the application changes on them can still be saved. `written`: the records it has written.
   */
  handOver(outer: Repository<P>, written: Iterable<Uuid>): void {
    const { cache } = outer;
    const arrival = outer.arriving.get(this);
    outer.arriving.delete(this);
    // One that has been removed isn't the record's any more that is there now.
    for (const [uuid, isGone] of this.removed) {
      const instance = cache.getInstance(uuid) as Record_ | undefined;
      const saved = instance && this.savedOf(instance);
      if (isGone ? outer.active : !instance || (saved && !saved.dirty)) continue;
      outer.letGo(uuid);
      outer.evict(uuid);
      if (isGone) cache.deleteBaseline(uuid); // (one that was made here and never stored is told of to nobody)
    }
    for (const [guest, saved] of this.saves) {
      if (!isOf(guest, saved.record)) continue; // (a copy by now)
      const uuid = guest.uuid as Uuid;
      if (this.removed.get(uuid) && !(outer.active && saved.dirty)) continue;
      const isServed = cache.getInstance(uuid) === guest;
      const isIts = !looseOf(guest) && !this.outlived.has(guest);
      const known = cache.getBaseline(uuid);
      if (!saved.dirty && !isServed && isIts && (!outer.active || arrival?.made.has(guest))) {
        // Made there, and stored by this: it is the record's instance, as if it had been saved there.
        outer.letGo(uuid);
        outer.made.delete(uuid);
        cache.setInstance(uuid, guest as InferModel<P>);
        if (known) outer.adoptCommitted(guest, saved.record, known);
        else cache.setBaseline(uuid, saved.record);
      } else if (isServed) {
        // As for a save made there (`settleWrite`): something else may have become of it, in this one or in the store, which may tell
        // later.
        if (known && known !== arrival?.before.get(uuid)) outer.adoptCommitted(guest, withEdits(known, saved), known);
        else cache.setBaseline(uuid, known ? withEdits(known, saved) : saved.record);
      } else if (!outer.active) keepsLoose(guest, saved);
      if (outer.active) noteEdits(cache.getInstance(uuid) === guest ? outer.own : outer.saves, guest, saved);
      if (cache.getInstance(uuid) !== guest) continue;
      outer.applyComputed(guest);
      this.referOver(outer, guest);
    }
    for (const [uuid, instance] of [...this.cache.instanceEntries()] as Array<[Uuid, Record_]>) {
      // (One that somebody else has removed while this was being stored is told of to `outer` alone.)
      const isGone = cache.wasRemovedSince(uuid, this.cache.knownSince(uuid));
      if (!isGone && (outer.active || this.handed.has(instance))) this.moveTo(outer, instance);
      if (cache.getInstance(uuid) === instance) continue;
      this.letGo(uuid);
      this.given.set(instance, uuid);
    }
    // What the manager knows of them now may be what the writer knew, and others may have written them since: they are read again.
    if (!outer.active) for (const uuid of written) if (cache.getInstance(uuid)) outer.unread.add(uuid);
    if (!outer.active) return;
    for (const [instance, saved] of this.own) noteEdits(outer.own, instance, saved);
    for (const [instance, uuid] of this.given) outer.given.set(instance, uuid);
    for (const guest of this.outlived) outer.outlived.add(guest);
    for (const instance of this.handed) outer.handed.add(instance);
    for (const [uuid, isGone] of this.removed) outer.removed.set(uuid, isGone);
  }

  /**
   * The instance of the record that a relation is to show: this repository's own, or one that a transaction which is being stored is about
   * to hand over. Of a transaction that is taken back, what it had not read itself is as those around it have it.
   */
  private instanceOf(uuid: Uuid): Record_ | undefined {
    const own = this.cache.getInstance(uuid) as Record_ | undefined;
    if (own) return own;
    for (const { cache, handed } of this.arriving.keys()) {
      const instance = cache.getInstance(uuid) as Record_ | undefined;
      if (instance && (this.active || handed.has(instance))) return instance;
    }
    if (!this.active?.failed) return undefined;
    return this.outside().map(({ cache }) => cache.getInstance(uuid) as Record_ | undefined).find((instance) => instance !== undefined);
  }

  /** The record's instance, if there is one, isn't in the identity map any more, or not for long: it goes by what it shows from now on. */
  private letGo(uuid: Uuid): void {
    const [instance, known] = [this.cache.getInstance(uuid), this.cache.known(uuid)];
    if (instance && known) setLoose(instance, known.record, { since: known.since });
  }

  /** `handOver` for one instance, with those of the records it references. Returns the one of `outer`'s for its record. */
  private moveTo(outer: Repository<P>, instance: Record_): Record_ {
    const uuid = instance.uuid as Uuid;
    const [theirs, own] = [outer.cache.getInstance(uuid), this.cache.getInstance(uuid)] as Array<Record_ | undefined>;
    if (theirs || !own) return theirs ?? instance;
    // (One that is on its way there is known to be that already (`instanceOf`), and goes before somebody else's of the record.)
    if (own !== instance) return outer.active || this.handed.has(own) ? this.moveTo(outer, own) : instance;
    const [shown, known] = [this.cache.getBaseline(uuid), outer.cache.getBaseline(uuid)];
    outer.cache.setInstance(uuid, instance as InferModel<P>);
    if (outer.isOfCommand && !outer.active) RECORDS.set(instance, outer);
    LOOSE.delete(instance);
    this.referOver(outer, instance);
    // (The later of the two is what the record is by now.)
    if (shown && known && outer.cache.knownSince(uuid) > this.cache.knownSince(uuid)) outer.adoptCommitted(instance, shown, known);
    else if (shown) outer.cache.setBaseline(uuid, shown);
    if (this.unread.has(uuid)) outer.unread.add(uuid);
    return instance;
  }

  /** An instance that `outer` serves from now on, or did before, references the instances that are served there. */
  private referOver(outer: Repository<P>, instance: Record_): void {
    for (const [name, property] of this.relations) {
      if (property.storage === "embed") continue;
      const [target, others] = [this.targetFor(property.targetModel, name), outer.targetFor(property.targetModel, name)];
      for (const related of relatedIn(instance[name])) this.referTo(instance, name, related, others.ownOf(target.moveTo(others, related)));
    }
  }

  /**
   * The transaction that this is a repository of is taken back, and what it has written is nothing any more to `outer`, the repository
   * around it or the manager's: its instances, which the application may hold, show their records as they are there, and what the
   * application itself has changed on them, which isn't saved then.
   */
  giveBack(outer: Repository<P>): void {
    outer.arriving.delete(this);
    const { own } = this;
    const instances = new Map<Record_, Uuid>([...this.cache.instanceEntries()].map(([uuid, instance]) => [instance as Record_, uuid]));
    for (const [instance, uuid] of this.given) instances.set(instance, uuid);
    for (const instance of own.keys()) instances.set(instance, instance.uuid as Uuid);
    const managed = [this.timestamps?.createdAt, this.timestamps?.updatedAt, this.softDelete?.field].filter((name) => name !== undefined);
    for (const [instance, uuid] of instances) {
      const loose = this.cache.getInstance(uuid) === instance ? undefined : looseOf(instance);
      const shown = loose ? loose.shown : this.cache.getInstance(uuid) === instance ? this.cache.getBaseline(uuid) : undefined;
      if (!shown) continue; // one that was made, and stored by nobody
      const around = outer.active?.unit?.row(this.modelName, uuid);
      // (One that isn't written in it is as it was last told of.)
      let stored = this.stored.has(uuid) ? this.stored.get(uuid) : loose?.isUnmade ? undefined : (this.cache.getBaseline(uuid) ?? shown);
      if (around !== undefined) stored = around?.dirty ? stored && withFields(stored, around.record, around.dirty) : around?.record;
      const ofThis = (edits?: SavedEdits) => (edits && String(edits.record.uuid) === String(uuid) ? edits : undefined);
      const all = bothEdits(ofThis(own.get(instance)), ofThis(this.saves.get(instance)));
      // (One that a call has made is that of the record that was there before, where the transaction had removed that.)
      const saved = all?.since && stored ? { record: all.record, dirty: all.since } : all;
      const isMade = saved !== undefined && !saved.dirty;
      const isNew = isMade || !stored;
      const back = isMade ? saved.record : saved ? withEdits(stored ?? shown, saved) : (stored ?? shown);
      this.adoptCommitted(instance, shown, back);
      this.showLoaded(instance);
      // What the library sets as an instance is saved, and nobody was told of: that wasn't sent to the database any more.
      for (const name of saved ? managed : []) {
        const property = this.properties[name] as Extract<AnyProperty, { kind: "scalar" }>;
        if (!saved!.dirty?.includes(name)) this.takeFrom(back, instance, name, property);
      }
      if (isMade) LOOSE.delete(instance); // saved again, it is stored whole, and the record's instance
      else setLoose(instance, isNew ? withFields(shown, {}, saved?.dirty ?? []) : stored!, { isUnmade: isNew });
      if (outer.active && !isMade) outer.given.set(instance, uuid);
    }
  }

  /**
   * Of its relations that don't show what is stored, `instance` shows what is known of that, as where the others aren't there any more: no
   * read will come to load them, for nobody serves it, and what it shows is of the transaction that is taken back.
   */
  private showLoaded(instance: Record_): void {
    for (const [name, property] of this.relations) {
      const stored = property.storage === "embed" ? undefined : UNRESOLVED.get(instance)?.get(name)?.stored;
      if (stored === undefined || !this.sameStored(name, this.storedRelation(instance, name, property), stored)) continue;
      const target = this.targetFor(property.targetModel, name);
      const uuids = (Array.isArray(stored) ? stored : [stored]) as Uuid[];
      const known = uuids.map((uuid) => target.instanceOf(uuid)).filter((one) => one !== undefined);
      this.relate(instance, name, property.kind === "relationToMany" ? known : (known[0] ?? null), stored);
    }
  }

  /**
   * Read these records again, of those that instances are held of here: of a database's transaction, which may have been shown on its
   * connection what one inside it had written that is taken back now.
   */
  async readAgain(uuids: Iterable<Uuid>): Promise<void> {
    const held = [...uuids].filter((uuid) => this.cache.getInstance(uuid));
    for (let at = 0; at < held.length; at += RELOAD_CHUNK) {
      await this.loadMany(held.slice(at, at + RELOAD_CHUNK), { refresh: true, includeDeleted: true });
    }
    this.cache.invalidateResults();
  }

  /** The commit of the transaction that this is a repository of has failed, and what it stored isn't known: see `PendingWrites.failed`. */
  rememberSaves(outer: Repository<P>): void {
    const writes = new Map<Uuid, QueuedWrite>();
    for (const [instance, { record, dirty }] of this.saves) {
      const uuid = String(record.uuid);
      if (outer.cache.getInstance(uuid) !== instance) continue;
      writes.set(uuid, { record, dirty, baseline: outer.cache.getBaseline(uuid), instance });
    }
    if (writes.size) outer.pending.rememberFailed(new Map([[outer.holder, writes]]));
  }

  /** The last that is known here of the record as it is stored. */
  known(uuid: Uuid): Known | undefined {
    return this.cache.known(uuid);
  }

  /** Note a write of a transaction that commits in what its flush carries, as a save of this repository's (`StoreQueue.told`). */
  noteCommitted(flush: Batch, uuid: Uuid, { record, dirty }: HeldRecord): void {
    note(flush.writes, this.holder, uuid, { record, dirty, baseline: this.cache.getBaseline(uuid) });
  }

  /**
   * Apply the relations' `onDelete` to the hard removals queued so far (`OnDelete`), queueing what they
   * imply into the same batch: the records to cascade to are removed (until no new one is found), then a
   * `restrict` relation still referencing a removed record refuses the lot, and a `setNull` one has the
   * reference cleared in the stored records. Runs before every flush; a write-batching transaction runs it
   * before its commit.
   */
  async settleRemovals(): Promise<void> {
    for (const queue of await this.consequencesOf(this.pending.takeRemovals(), this.pending)) queue();
  }

  /**
   * What the relations' `onDelete` makes of these removals (`settleRemovals`): each call queues a write. A record is
   * cascaded to only while it still references one of those removed, on which the whole flush depends (one that
   * has been moved on meanwhile keeps what hangs on it, too); and a reference is cleared in the record as it then
   * stands. The saves that go with the removals (those of `pending`, or of its batch `along`; what a write-batching transaction holds)
   * say what their records reference, whether these are stored yet or not.
   */
  private async consequencesOf(batch: readonly Removal[], pending?: PendingWrites, along?: Batch): Promise<Array<() => void>> {
    if (batch.length === 0 || !this.resolve.all) return [];
    const unit = this.active?.unit;
    const saved: Saved = unit
      ? { of: (model, uuid) => unit.row(model, uuid), all: (model) => unit.rows(model) }
      : { of: (model, uuid) => pending?.saving(model, uuid, along), all: (model) => pending?.saves(model, along) ?? new Map() };
    const queue: Array<() => void> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const repositories = [...this.resolve.all()] as Repository<any>[];
    const removed = new Map<string, Set<Uuid>>();
    const isRemoved = (model: string, uuid: unknown) => removed.get(model)?.has(uuid as Uuid) ?? false;
    const add = (model: string, uuid: Uuid): boolean => {
      const uuids = removed.get(model) ?? new Set<Uuid>();
      removed.set(model, uuids);
      if (uuids.has(uuid)) return false;
      uuids.add(uuid);
      return true;
    };
    batch = batch.filter(({ model, uuid }) => add(model, uuid));
    // Cascade to a fixed point: each round removes what references the previous round's removals.
    while (batch.length > 0) {
      const next: Removal[] = [];
      for (const [model, uuids] of groupUuids(batch)) {
        for (const repository of repositories) {
          for (const [name, relation] of repository.referencesTo(model, "cascade")) {
            const where = referencing(name, relation, uuids);
            for (const uuid of await repository.referrers(name, where, uuids, saved)) {
              if (!add(repository.modelName, uuid)) continue;
              queue.push(() => repository.backend.remove(repository.modelName, { uuid }, repository.ctx, where, "fail"));
              next.push({ model: repository.modelName, uuid });
            }
          }
        }
      }
      batch = next;
    }
    // Then what the final set of removals leaves referencing it.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cleared = new Map<Repository<any>, Map<Uuid, Map<string, { model: string; many: boolean }>>>();
    for (const [model, uuids] of removed) {
      for (const repository of repositories) {
        for (const [name, relation] of repository.referencesTo(model, "restrict")) {
          const found = await repository.referrers(name, referencing(name, relation, [...uuids]), [...uuids], saved);
          const left = found.filter((uuid) => !isRemoved(repository.modelName, uuid));
          if (left.length > 0) throw new ReferenceRestrictError(model, repository.modelName, name, left.length);
        }
        for (const [name, relation] of repository.referencesTo(model, "setNull")) {
          for (const uuid of await repository.referrers(name, referencing(name, relation, [...uuids]), [...uuids], saved)) {
            if (isRemoved(repository.modelName, uuid)) continue;
            const records = cleared.get(repository) ?? new Map();
            cleared.set(repository, records);
            const fields = records.get(uuid) ?? new Map();
            records.set(uuid, fields);
            fields.set(name, { model, many: relation.kind === "relationToMany" });
          }
        }
      }
    }
    for (const [repository, records] of cleared) {
      const { backend } = repository;
      const plan: QueryPlan = { model: repository.modelName, where: { type: "in", property: "uuid", values: [...records.keys()] }, order: [], paging: { start: 0 } };
      const stored = new Map((await backend.query(plan, repository.ctx)).map((record) => [String(record.uuid), record]));
      for (const [uuid, fields] of records) {
        const known = stored.get(uuid);
        const own = saved.of(repository.modelName, uuid) ?? undefined;
        const record = known && own?.dirty ? withFields(known, own.record, own.dirty) : (own?.record ?? known);
        if (!record) continue; // gone since
        const names = [...fields.keys()];
        /** `from` without its references to what is removed; `null` where it has none. */
        const without = (from: JsonObject): JsonObject | null => {
          const next: JsonObject = { ...from };
          for (const [name, { model, many }] of fields) {
            const value = from[name];
            if (many && Array.isArray(value)) next[name] = value.filter((id) => !isRemoved(model, id));
            else if (isRemoved(model, value)) next[name] = many ? [] : null;
          }
          return names.some((name) => !sameValue(next[name], from[name])) ? next : null;
        };
        queue.push(() => {
          // One saved along with the removal is saved once more, without the reference: a rewrite would go ahead of that. Nor
          // may it stay when the flush is refused (`rewritesApart`): there only the fields named are written.
          const dirty = own?.dirty ? [...new Set([...own.dirty, ...names])] : own ? undefined : names;
          if (isRewriting(backend) && !backend.rewritesApart && !own) {
            backend.queueRewrite(repository.modelName, uuid, (stored) => {
              const next = without(stored);
              return next && { save: next, dirty };
            }, repository.ctx);
          } else {
            backend.save(repository.modelName, without(record) ?? { ...record }, repository.ctx, dirty);
          }
          if (unit) return; // (told of it: `follow`)
          // The stored record changed under the identity map: the next read loads it again.
          repository.cache.deleteInstance(uuid);
          repository.cache.invalidateResults();
        });
      }
    }
    return queue;
  }

  /** This model's reference relations to `model` declared with `onDelete: kind`. */
  private referencesTo(model: string, kind: OnDelete): Array<[string, RelationToOneProperty | RelationToManyProperty]> {
    const found: Array<[string, RelationToOneProperty | RelationToManyProperty]> = [];
    for (const [name, property] of Object.entries(this.properties) as Array<[string, AnyProperty]>) {
      if (property.kind !== "relationToOne" && property.kind !== "relationToMany") continue;
      if (property.storage === "reference" && property.targetModel === model && property.onDelete === kind) found.push([name, property]);
    }
    return found;
  }

  /**
   * The uuids of this model's records (soft-deleted ones included) whose `name` references one of `uuids` (`where`): as they are
   * stored, but for those `saved` along with the removal, which may reference it no longer, or only now.
   */
  private async referrers(name: string, where: ExpressionNode, uuids: readonly Uuid[], saved: Saved): Promise<Uuid[]> {
    if (uuids.length === 0) return [];
    const found = await this.backend.queryUuids({ model: this.modelName, where, order: [], paging: { start: 0 } }, this.ctx);
    const removed = new Set<unknown>(uuids);
    /** Whether that is what it says of its record; `undefined` where it says nothing of the field. (One removed references nothing.) */
    const references = (write: HeldRecord | null | undefined): boolean | undefined => {
      if (!write || !writes(write, name)) return write === null ? false : undefined;
      const value = write.record[name];
      return Array.isArray(value) ? value.some((id) => removed.has(id)) : removed.has(value);
    };
    const all = new Set(found.map(String));
    const left = found.filter((uuid) => references(saved.of(this.modelName, uuid)) !== false);
    for (const [uuid, write] of saved.all(this.modelName)) if (!all.has(uuid) && references(write)) left.push(uuid);
    return left;
  }

  /**
   * Have `use` take the stored rows `plan` matches as the write-batching transaction sees them: its held writes over the store's.
   * In the turn in which they are put together, for in the next one another call of the transaction may have written one.
   *
   * `create`, `patch`, `patchWhere`, `upsert` and `removeWhere` go by these in such a transaction, compute the result, and queue it into
   * the transaction, which commits it with the rest or drops it. What another writer changes between the read and the
   * commit is found out there: for what the patches went by of it, the unit keeps (`UnitOfWork.rely`).
   */
  private async readInTransaction<T>(unit: UnitOfWork, plan: QueryPlan, use: (rows: TransactionRow[], since: number) => T): Promise<T> {
    const { rows: found, since } = await this.queried({ ...plan, paging: { start: 0 } });
    const read = new Map<string, JsonObject | undefined>(found.map((row) => [String(row.uuid), row]));
    const uuids = uuidsNamed(plan.where);
    const named = uuids && new Set(uuids);
    const rowsNamed = (names: ReadonlySet<string>) =>
      new Map([...names].flatMap((uuid) => {
        const row = unit.row(this.modelName, uuid);
        return row === undefined ? [] : [[uuid, row] as const];
      }));
    let held: Map<string, HeldRecord | null>;
    for (;;) {
      held = named ? rowsNamed(named) : unit.rows(this.modelName);
      // Of a record it has written some fields of the others are as they are stored, which an instance saved in it needn't show.
      const isUnread = ([uuid, write]: [string, HeldRecord | null]) => write?.dirty && !read.has(uuid);
      const unread = [...held].filter(isUnread).map(([uuid]) => uuid);
      if (!unread.length) break;
      for (const uuid of unread) read.set(uuid, undefined);
      for (let at = 0; at < unread.length; at += RELOAD_CHUNK) {
        const those: ExpressionNode = { type: "in", property: "uuid", values: unread.slice(at, at + RELOAD_CHUNK) };
        const { rows } = await this.queried({ model: this.modelName, where: those, order: [], paging: { start: 0 } });
        for (const row of rows) read.set(String(row.uuid), row);
      }
    }
    const rows: TransactionRow[] = [];
    for (const row of found) if (!held.has(String(row.uuid))) rows.push({ row: copyStored(row), now: row, stored: row, own: NOTHING });
    const where = held.size ? parse(plan.where) : undefined;
    for (const [uuid, write] of held) {
      if (!write) continue;
      const now = read.get(uuid);
      if (write.dirty) this.stored.set(uuid, now);
      const stored = write.dirty && (unit.readAs(this.modelName, uuid) ?? now);
      const row = stored ? withFields(stored, write.record, write.dirty!) : write.record;
      if (where!.match(row)) rows.push({ row: copyStored(row), now, stored, own: stored && new Set(write.dirty) });
    }
    return use(plan.paging.end !== undefined ? rows.slice(0, plan.paging.end) : rows, since);
  }

  /** The stored rows `plan` matches, as the transaction sees them (`readInTransaction`), and as they are now. */
  private askedInTransaction(unit: UnitOfWork, plan: QueryPlan): Promise<Asked> {
    return this.readInTransaction(unit, plan, (rows, since) => ({
      rows: rows.map(({ row, now }) => (now ? this.asWritten([now])[0]! : row)),
      since
    }));
  }

  /**
   * What the store finds. A write-batching transaction goes by that, with its own writes over it: where the store tells of a change to one
   * of the records while it is asked, what it has found may be from before that, and it is asked again. (A few times: more often, the
   * record is written without a pause, and what is found is about as it is.)
   */
  private async queried(plan: QueryPlan): Promise<Asked> {
    for (let attempt = 1; ; attempt++) {
      const since = QueryCache.events;
      const rows = await this.backend.query(plan, this.ctx);
      if (!this.active?.unit || QueryCache.events === since || attempt === QUERIED_ATTEMPTS) return { rows, since };
      const isChanged = (uuid: Uuid) => this.toldSince(uuid, since) !== undefined || this.cache.wasRemovedSince(uuid, since);
      if (!rows.some((row) => isChanged(String(row.uuid)))) return { rows, since };
    }
  }

  /**
   * Stored rows as they are now, with what this one's write-batching transaction, if it is one's, has written of them. `since`: the event
   * after which the store was asked for them, where that was some time ago.
   */
  private asWritten(rows: JsonObject[], since: number = QueryCache.events): JsonObject[] {
    const unit = this.active?.unit;
    for (const row of unit ? rows : []) {
      const uuid = String(row.uuid);
      if (unit!.row(this.modelName, uuid)?.dirty && !this.toldSince(uuid, since)) this.stored.set(uuid, row);
    }
    return this.withOwn(rows);
  }

  /** `asWritten`, for rows that may have some of that already. */
  private withOwn(rows: JsonObject[]): JsonObject[] {
    const unit = this.active?.unit;
    if (!unit) return rows;
    return rows.flatMap((row) => {
      const own = unit.row(this.modelName, String(row.uuid));
      if (!own) return own === null ? [] : [row]; // (removed since the store was asked)
      return [copyStored(own.dirty ? withFields(row, own.record, own.dirty) : own.record)];
    });
  }

  /**
   * Inside a write-batching transaction: patch the rows `where` matches (as it sees them), each computed
   * and checked before any is queued, and queue them into it. Resolves the rows before and after, and as they are to be `shown`: with what
   * others have written of them since the transaction first read them. It goes by the fields that the
   * filter and the ops read, by `everything` where the caller is given the records: the commit holds the stored ones to that.
   * (`onlyChanges`: a record that has all of it already isn't written.)
   */
  private patchInTransaction(
    unit: UnitOfWork, where: ExpressionNode, ops: Record<string, PatchOp>, { everything = false, onlyChanges = false } = {}
  ): Promise<Array<{ before: JsonObject; after: JsonObject; shown: JsonObject }>> {
    const written = this.patchedFields(ops);
    const goneBy = everything ? undefined : fieldsGoneBy(where, this.computedFrom(ops));
    return this.readInTransaction(unit, { model: this.modelName, where, order: [], paging: { start: 0 } }, (rows) => {
      const patched = rows.map(({ row, now }) => ({ before: copyStored(row), after: this.patchRow(row, ops), shown: now ?? row }));
      patched.forEach(({ before, after }, i) => {
        this.relyOn(unit, rows[i]!, goneBy);
        if (!written.length || (onlyChanges && this.isUnchanged(before, after, written))) return; // else the rest would be written back
        if (rows[i]!.now) this.stored.set(String(after.uuid), rows[i]!.now);
        unit.atOnce(() => this.backend.save(this.modelName, after, this.ctx, written));
      });
      this.cache.invalidateResults();
      return patched;
    });
  }

  /**
   * What the transaction does with a row it has read goes by these `fields` of it (all of them where it isn't said), as far as they are the
   * store's.
   */
  private relyOn(unit: UnitOfWork, { row, stored, own }: TransactionRow, fields: ReadonlySet<string> | undefined): void {
    if (!stored || !own) return; // the transaction's own, as it is
    unit.rely({
      model: this.modelName,
      uuid: String(row.uuid),
      ctx: this.ctx,
      stored,
      fields: fields ? [...fields].filter((name) => !own.has(name)) : [],
      allBut: fields ? undefined : own,
      same: (field, a, b) => this.sameValueStored(field, a, b)
    });
  }

  /** Whether two stored records hold the same in these `fields`. */
  private isUnchanged(a: JsonObject, b: JsonObject, fields: readonly string[]): boolean {
    return fields.every((name) => this.sameStored(name, a[name], b[name]));
  }

  /** The top-level fields whose stored values `ops` compute from. (What a portable index keeps is computed from what they write.) */
  private computedFrom(ops: Record<string, PatchOp>): string[] {
    return Object.entries(ops).flatMap(([name, op]) => {
      const head = this.embeddedHead(name);
      const named = op.kind === "setExpr" ? namedPaths(op.value) : op.kind === "set" || op.kind === "unset" ? [] : [name];
      return head ? [head, ...named] : named;
    });
  }

  /**
   * Whether a field holds the same in two stored records, in whatever form: an amount or a date stored before its field was
   * declared may be written anew in the field's own, and the keys of a JSON value in another order.
   */
  private sameValueStored(name: string, a: JsonValue | undefined, b: JsonValue | undefined): boolean {
    if (this.sameStored(name, a, b)) return true;
    const property = this.properties[name] as AnyProperty | undefined;
    if (property?.kind === "relationToMany") return this.sameStored(name, a ?? [], b ?? []);
    const inOrder = (value: JsonValue | undefined): JsonValue => {
      if (value === undefined || value === null) return null;
      const saved = property?.kind === "scalar" ? asSaved(property, value) : value;
      return sorted(property?.kind === "scalar" && property.type === "json" && typeof saved === "string" ? parsed(saved) : saved);
    };
    return sameValue(inOrder(a), inOrder(b));
  }

  /** `create()` inside a write-batching transaction: refused or skipped if the uuid is taken as it sees it. */
  private createInTransaction(
    data: Partial<InferModel<P>>, onConflict: InsertMode
  ): Promise<{ inserted: boolean; instance: InferModel<P> }> {
    const unit = this.active!.unit!;
    const instance = this.buildInstance(data as Record_); // in the identity map once it is queued
    const uuid = instance.uuid as Uuid;
    const plan: QueryPlan = { model: this.modelName, where: eq("uuid", uuid).serialize(), order: [], paging: { start: 0, end: 1 } };
    return this.readInTransaction(unit, plan, ([taken]) => {
      if (taken && onConflict === "ignore") return { inserted: false, instance: instance as InferModel<P> };
      if (taken) throw new UniqueConstraintError(this.modelName, ["uuid"]);
      // Insert-only at commit too, whatever `onConflict` says: a record that a concurrent writer has stored meanwhile makes what is
      // answered here untrue, and so fails the commit.
      if (unit.row(this.modelName, uuid) === undefined) {
        unit.noteInserted(this.modelName, uuid, this.ctx);
        this.stored.set(uuid, undefined);
      }
      unit.atOnce(() => this.enqueueSave(instance, { insert: "fail", isMade: true }));
      return { inserted: true, instance: instance as InferModel<P> };
    });
  }

  /**
   * The top-level fields in which `record`, an instance about to be saved, differs from the write baseline
   * (§12), or from a save of this instance the store may still take (`onItsWay`): going back to the
   * stored value after another save is a change too. `null` when the application has changed nothing. (`only`: see
   * `enqueueSave`; what others have saved of another field stands.)
   */
  private changedFields(instance: Record_, baseline: JsonObject, record: JsonObject, only?: ReadonlySet<string>): string[] | null {
    // (Where a transaction holds its writes, the baseline has them already.)
    const uuid = instance.uuid as Uuid;
    const outstanding = this.active?.unit ? [] : this.onItsWay(uuid, baseline, instance, only);
    const adopted = this.adopted.get(instance);
    const hidden = this.derived.length ? (this.backend as Partial<FieldHiding>).hiddenFields?.(this.modelName, this.ctx) : null;
    const dirty: string[] = [];
    let changed = false;
    for (const key of new Set([baseline, record, ...outstanding.map((write) => write.record)].flatMap(Object.keys))) {
      const same = (other: JsonObject) => this.sameStored(key, other[key], record[key]);
      const isLeft = () => (only ? !only.has(key) : adopted?.has(key) && this.sameStored(key, adopted.get(key), record[key]));
      const isSaved = () => isLeft() || outstanding.every((write) => !writes(write, key) || same(write.record));
      if (key === "uuid" || (same(baseline) && isSaved())) continue;
      dirty.push(key);
      // Written along with a change, but none of the application's: what a layer below keeps for itself; what an
      // index keeps of a field hidden here; a renamed field's copy, whose old field decides while its window is
      // open; and an empty to-many relation where there was none.
      const empty = (baseline[key] ?? null) === null && Array.isArray(record[key]) && !record[key].length && (this.properties[key] as AnyProperty | undefined)?.kind === "relationToMany";
      if (!RESERVED_RECORD_FIELDS.has(key) && !hidden?.has(key) && !this.mirrors.has(key) && !empty) changed = true;
    }
    return changed ? withDerivedDirty(this.derived, dirty) : null;
  }

  /**
   * The saves of `instance` (with `only` some fields: of its record) that the store may still take on top of `baseline`: queued or sent, or
   * made in a transaction that is being stored.
   */
  private onItsWay(
    uuid: Uuid, baseline: JsonObject, instance: Record_, only?: ReadonlySet<string>
  ): Array<Pick<QueuedWrite, "record" | "dirty">> {
    const queued = this.pending.outstanding(this.holder, uuid, baseline, only ? undefined : instance);
    return [...queued, ...[...this.arriving.keys()].flatMap(({ saves }) => saves.get(instance) ?? [])];
  }

  /**
   * On write, fill any absent field that declares a `default`, then reject a still-absent/null
   * `required` field — so validation is enforced even for instances not built via `createInstance`.
   */
  private enforceScalars(instance: Record_, only?: ReadonlySet<string>): void {
    for (const name of Object.keys(this.properties)) {
      const property = this.properties[name] as AnyProperty;
      if (property.kind !== "scalar" || (only && !only.has(name))) continue;
      // A legacy field whose window has closed is retired: nothing mirrors into it any more, so holding
      // it to `required` would refuse every save until the property is deleted from the code.
      if (property.mirrors && !this.mirrors.has(property.mirrors)) continue;
      if (instance[name] === undefined && property.hasDefault) instance[name] = property.makeDefault();
      if ((instance[name] === undefined || instance[name] === null) && property.required) {
        throw new ValidationError([{ message: `Field "${name}" is required on "${this.modelName}".`, path: [name] }]);
      }
    }
  }

  /** Set `createdAt` once (first save) and `updatedAt` on every save (when `timestamps` is on). */
  private applyTimestamps(instance: Record_): void {
    if (!this.timestamps) return;
    const now = new Date();
    if (instance[this.timestamps.createdAt] == null) instance[this.timestamps.createdAt] = now;
    instance[this.timestamps.updatedAt] = now;
  }

  /** Add an `updatedAt` set to a patch (stored epoch ms) unless the caller set it explicitly. */
  private stampUpdatedAt(ops: Record<string, PatchOp>): void {
    if (this.timestamps && !(this.timestamps.updatedAt in ops)) {
      ops[this.timestamps.updatedAt] = { kind: "set", value: new Date().getTime() };
    }
  }

  private maintainInverse(instance: Record_, saving: Saving, only: ReadonlySet<string> | undefined): void {
    for (const name of Object.keys(this.properties)) {
      const property = this.properties[name] as AnyProperty;
      if (property.kind === "scalar" || property.kind === "computed" || (only && !only.has(name))) continue;
      // Embedded children are owned and saved inline with the parent — no inverse, no cascade.
      if (property.storage === "embed" || !property.remoteProperty) continue;

      const target = this.targetFor(property.targetModel, name);
      const remoteName = property.remoteProperty;
      const remote = target.properties[remoteName] as AnyProperty | undefined;
      const related =
        property.kind === "relationToOne"
          ? instance[name]
            ? [instance[name] as Record_]
            : []
          : Array.isArray(instance[name])
            ? (instance[name] as Record_[])
            : [];

      for (const given of related) {
        // A record is saved as it stands: of this one nothing would be left but its uuid.
        if (Object.keys(given).every((key) => key === "uuid") && target.cache.getInstance(given.uuid as Uuid) !== given) {
          const message = `${name}: { uuid } is no ${property.targetModel} to save along with this record: give the record itself, as get() answers it`;
          throw new ValidationError([{ message, path: [name] }]);
        }
        const { own: y, ...how } = target.isGuest(given) ? target.welcome(given, saving) : ({ own: given } as { own: Record_ } & HowSaved);
        if (y !== given) this.referTo(instance, name, given, y);
        let inverse: string | undefined;
        if (remote?.kind === "relationToMany") {
          let arr = y[remoteName] as Record_[] | undefined;
          if (!Array.isArray(arr)) {
            arr = [];
            y[remoteName] = arr;
          }
          if (!arr.some((o) => o.uuid === instance.uuid)) {
            arr.push(instance);
            inverse = remoteName;
          }
        } else if (remote?.kind === "relationToOne") {
          if ((y[remoteName] as Record_ | null | undefined)?.uuid !== instance.uuid) inverse = remoteName;
          y[remoteName] = instance;
        }
        target.prepareSave(y, saving, { ...how, only: how.only && new Set([...how.only, remoteName]), inverse });
      }
    }
  }

  // --- helpers -------------------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private targetFor(model: string, propertyName: string): Repository<any> {
    const target = this.resolve(model);
    if (!target) {
      throw new Error(
        `Relation "${this.modelName}.${propertyName}" targets unknown model "${model}". ` +
          `Define it on the same RepositoryManager.`
      );
    }
    return target;
  }

  private planFor(where: Expression): QueryPlan {
    return { model: this.modelName, where: where.serialize(), order: [], paging: { start: 0 } };
  }
}

/**
 * The matcher a cached result is invalidated by: its filter as the store holds the fields (mirrors
 * already substituted), tested against stored records, as a live query's is. `null` (drop it on every
 * write) for an unfiltered query or a filter the reference can't evaluate.
 */
function resultMatcher(where: ExpressionNode): Expression | null {
  if (where.type === "all") return null;
  try {
    return parse(where);
  } catch {
    return null;
  }
}

/** Of a query that isn't by a plan (a search, a join): see `Repository.upToDate`. */
interface Hits<T> {
  readonly by: ReadonlySet<string> | undefined;
  readonly into: Map<string, T>;
}

/**
 * What `ask` has the store find, and the event after which it was asked: once more where one of the hits is told of meanwhile as it
 * wouldn't be found, or would be in another place (`isMoved`).
 */
async function askedOnceMore<Hit>(
  ask: () => Promise<readonly Hit[] | null>, isMoved: (hit: Hit, since: number) => boolean
): Promise<{ found: readonly Hit[]; since: number } | null> {
  let since = QueryCache.events;
  let found = await ask();
  if (found && QueryCache.events !== since && found.some((hit) => isMoved(hit, since))) {
    since = QueryCache.events;
    found = await ask();
  }
  return found && { found, since };
}

/**
 * The top-level fields that give a record its place in what `plan` finds: those of its order and, `isCut`, of its filter, where one that
 * comes or goes moves the others in or out. And these `others`. (`undefined`: see `fieldsGoneBy`.)
 */
function placedBy({ where, order }: QueryPlan, isCut: boolean, others: readonly string[] = []): ReadonlySet<string> | undefined {
  const computed = order.flatMap(({ expr }) => (expr ? [expr] : []));
  return fieldsGoneBy([isCut ? where : null, computed], [...order.flatMap(({ property, expr }) => (expr ? [] : [property])), ...others]);
}

/**
 * The top-level fields that a write goes by which is made where the filter `where` matches, and computes from the fields `read`. (A path
 * may be the name of a field, too.) `undefined`: that can't be told, and it may be any.
 */
function fieldsGoneBy(where: unknown, read: readonly string[]): ReadonlySet<string> | undefined {
  if (hasNode(where, "related") || hasNode(where, "outer") || hasNode(where, "relatedAggregate")) return undefined;
  return new Set([...namedPaths(where), ...read].flatMap((path) => [path, path.split(".")[0]!]));
}

/** Whether a record of that `uuid` may be there although none matches `where`. */
function isElsewhere(uuid: unknown, where: ExpressionNode): boolean {
  return uuid !== undefined && !(where.type === "compare" && where.property === "uuid" && where.comparator === "=" && where.value === uuid);
}

/** A JSON value with the keys of its objects in one order. */
function sorted(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key]!)]));
}

/** The value that a JSON text says; the text where it is none. */
function parsed(text: string): JsonValue {
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

/** `shown` with what the application has changed on it. */
const withEdits = (shown: JsonObject, { record, dirty }: SavedEdits): JsonObject => (dirty ? withFields(shown, record, dirty) : record);

/** These edits of an instance that is nobody's are stored: it shows them as its record from now on. */
function keepsLoose(instance: object, edits: SavedEdits): void {
  const loose = LOOSE.get(instance);
  if (loose && isOf(edits.record, loose.shown)) setLoose(instance, withEdits(loose.shown, edits));
}

/** What the application has saved `before`, and `then`. */
function bothEdits(before: SavedEdits | undefined, then: SavedEdits | undefined): SavedEdits | undefined {
  if (!before || !then) return then ?? before;
  const since = before.since && then.dirty ? [...before.since, ...then.dirty] : then.since;
  return { ...asOne([before, then]), since };
}

/** Note that the application has saved these `edits` of `instance`, over what it has before. Returns what takes that back. */
function noteEdits(noted: Map<Record_, SavedEdits>, instance: object, edits: SavedEdits): () => void {
  const before = noted.get(instance as Record_);
  noted.set(instance as Record_, bothEdits(before && isOf(before.record, edits.record) ? before : undefined, edits)!);
  return () => void (before ? noted.set(instance as Record_, before) : noted.delete(instance as Record_));
}

function noteIn(written: Map<string, Set<Uuid>>, model: string, uuid: Uuid): void {
  const uuids = written.get(model) ?? new Set<Uuid>();
  written.set(model, uuids.add(uuid));
}

/** Have `instance` hold the field as `from` does, or not at all. */
function putField(instance: Record_, name: string, from: Record_): void {
  if (name in from) instance[name] = from[name];
  else delete instance[name];
}

/** `fields` as `Backend.save`'s `dirty`: none is no hint, as an empty one leaves a scoped UPDATE nothing to set. */
function dirtyHint(fields: string[]): readonly string[] | undefined {
  return fields.length ? fields : undefined;
}

/** The records an instance holds in a relation, one or a list. */
const relatedIn = (held: unknown): Record_[] => (Array.isArray(held) ? (held as unknown[]) : [held]).filter(isRecord) as Record_[];

const byUuid = (a: Uuid, b: Uuid): number => (a < b ? -1 : a > b ? 1 : 0);

/** How many values a filter compares with. */
function valuesIn(node: unknown): number {
  if (Array.isArray(node)) return node.reduce((sum: number, item) => sum + valuesIn(item), 0);
  if (node === null || typeof node !== "object") return 0;
  const count = ([key, item]: [string, unknown]): number => (key === "value" ? 1 : key === "values" ? (item as unknown[]).length : valuesIn(item));
  return Object.entries(node).reduce((sum, entry) => sum + count(entry), 0);
}

/** The `written` fields of `rows` as a patch that gives each record its own: told apart by the uuid, where there are several. */
function valuesOf(rows: readonly JsonObject[], written: readonly string[]): Record<string, PatchOp> {
  const of = (name: string): PatchOp => {
    if (rows.length === 1) return rows[0]![name] === undefined ? { kind: "unset" } : { kind: "set", value: rows[0]![name]! };
    const branches = rows.map((row): [ValueExpr, ValueExpr] => [cmp(field("uuid"), "=", String(row.uuid)), lit(row[name] ?? null)]);
    return { kind: "setExpr", value: switchExpr(branches, null).serialize() };
  };
  return Object.fromEntries(written.map((name) => [name, of(name)]));
}

/** `error`, which ended a patch of `total` records after `patched` of them were written: it says so. */
function partlyPatched(error: unknown, patched: number, total: number): unknown {
  if (!(error instanceof Error)) return error;
  const message = `${error.message} (${patched} of the ${total} records had been patched before that.)`;
  try {
    Object.defineProperty(error, "message", { value: message, configurable: true, writable: true });
    Object.defineProperty(error, "patched", { value: patched, configurable: true, enumerable: true });
  } catch {
    // frozen: as it is
  }
  return error;
}

/**
 * What a plan's result is kept under, or `null` where the text doesn't tell it from another plan's: JSON has null for each
 * number that isn't finite, and what is below Infinity isn't below -Infinity.
 */
function planHash(plan: QueryPlan): string | null {
  let isExact = true;
  const hash = JSON.stringify({ where: plan.where, order: plan.order, paging: plan.paging }, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) isExact = false;
    return value;
  });
  return isExact ? hash : null;
}

/** Index loaded records by uuid, for distributing a batched relation load back to each parent. */
function indexByUuid(records: Record_[]): Map<Uuid, Record_> {
  return new Map(records.map((record) => [String(record.uuid), record]));
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A scalar property's stored type, read without narrowing the property union. */
type ScalarLike = { type: string };

/** The records whose relation `name` references one of `uuids`. */
function referencing(name: string, relation: RelationToOneProperty | RelationToManyProperty, uuids: readonly Uuid[]): ExpressionNode {
  if (relation.kind === "relationToOne") return { type: "in", property: name, values: [...uuids] };
  return { type: "or", expressions: uuids.map((uuid) => ({ type: "contains", property: name, value: uuid })) };
}

/** Removals grouped by model. */
function groupUuids(batch: readonly Removal[]): Map<string, Uuid[]> {
  const groups = new Map<string, Uuid[]>();
  for (const { model, uuid } of batch) {
    const uuids = groups.get(model) ?? [];
    uuids.push(uuid);
    groups.set(model, uuids);
  }
  return groups;
}

/** The key a related aggregate groups the other model's rows by (`resolveValue`). */
const RELATED_KEY = "\u0000related";

/** Whether a node (a value or a comparison of values) holds an aggregate of another model. */
function hasRelatedAggregate(node: ValueNode | ExpressionNode): boolean {
  return hasNode(node, "relatedAggregate");
}

/** Whether a filter reads a field of the outer record (`outer(…)`). */
function readsOuter(node: ExpressionNode): boolean {
  return hasNode(node, "outer");
}

/** The fields of the other model a correlated conjunct reads (`field(…)`, not `outer(…)`). */
function innerPaths(node: ExpressionNode): string[] {
  const paths: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (record.type === "lit") return;
      if (record.type === "field" && typeof record.path === "string") paths.push(record.path);
      else Object.values(record).forEach(walk);
    }
  };
  walk(node);
  return paths;
}

/**
 * A correlated conjunct of an `existsIn` filter with one of the other model's rows put in: its fields
 * become that row's values, and `outer(…)` this model's fields. Only comparisons of value expressions
 * (and `and`/`or`/`not` of them) can read `outer`.
 */
function correlate(node: ExpressionNode, row: JsonObject, model: string): ExpressionNode {
  const value = (v: ValueNode): ValueNode => {
    if (v.type === "field") return { type: "lit", value: getPath(row, v.path) ?? null };
    if (v.type === "outer") return { type: "field", path: v.path };
    if (v.type === "lit") return v;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(v)) {
      if (Array.isArray(item)) out[key] = item.map((x) => (isValueNodeLike(x) ? value(x as ValueNode) : mapBranch(x, value)));
      else out[key] = isValueNodeLike(item) ? value(item as ValueNode) : item;
    }
    return out as ValueNode;
  };
  switch (node.type) {
    case "expr":
      return { ...node, left: value(node.left), right: value(node.right) };
    case "and":
    case "or":
      return { type: node.type, expressions: node.expressions.map((child) => correlate(child, row, model)) };
    case "not":
      return { type: "not", expression: correlate(node.expression, row, model) };
    default:
      throw new Error(
        `existsIn("${model}"): a condition that reads outer(…) can only compare value expressions (compare(field(…), "<", outer(…))); ` +
          `put a condition on "${model}" alone in a separate conjunct of the filter.`
      );
  }
}

/** Whether `value` is a serialized value node (an object with a `type`). */
function isValueNodeLike(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as { type?: unknown }).type === "string";
}

/** A `switch` branch (`{ when, then }`) with `map` applied to its value nodes. */
function mapBranch(item: unknown, map: (v: ValueNode) => ValueNode): unknown {
  if (item === null || typeof item !== "object") return item;
  return Object.fromEntries(Object.entries(item as Record<string, unknown>).map(([key, v]) => [key, isValueNodeLike(v) ? map(v as ValueNode) : v]));
}

/** `resolveValue` over a `switch` branch's value nodes. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function resolveBranch(repository: any, item: unknown): Promise<unknown> {
  if (item === null || typeof item !== "object") return item;
  const entries = await Promise.all(
    Object.entries(item as Record<string, unknown>).map(async ([key, v]) => [key, isValueNodeLike(v) ? await repository.resolveValue(v) : v] as const)
  );
  return Object.fromEntries(entries);
}

/** Whether any row grouped under `key` has a value for a min/max (`resolveValue`: none reads as null). */
function groupHasValues(rows: ReadonlyArray<Record<string, unknown>>, key: JsonValue, value: ValueNode | undefined): boolean {
  if (!value) return true;
  const expr = parseValue(value);
  return rows.some((row) => sameValue(row[RELATED_KEY] as JsonValue, key) && typeof expr.evaluate(row as JsonObject) === "number");
}
