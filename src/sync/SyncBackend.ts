import type {
  AggregatingBackend,
  Backend,
  ChangeEvent,
  ChangeListener,
  CheckingBackend,
  CountingBackend,
  FieldSpec,
  IndexSpec,
  InsertMode,
  MigrationObservingBackend,
  MigrationTargeting,
  PendingQueue,
  PersistResult,
  SchemaAwareBackend,
  SerialPatchingBackend,
  TextSearchingBackend,
  UnmetRemoval,
  Unsubscribe,
  VectorSearchingBackend,
  WindowingBackend
} from "../core/Backend.ts";
import { isAggregating, isChecking, isCounting, isReservedModel, isSchemaAware, isTextSearching, isVectorSearching, isWindowing } from "../core/Backend.ts";
import type { MigrationOp, StoredType } from "../migrations/types.ts";
import { coerce } from "../migrations/coerce.ts";
import type { Capabilities, Context, JsonObject, JsonValue, Uuid } from "../core/types.ts";
import type { SchemaAdvertisement, SchemaRefusalCode } from "../core/schema.ts";
import {
  FIELD_VERSIONS_FIELD,
  RESERVED_RECORD_FIELDS as RESERVED,
  TOMBSTONE_FIELD,
  VERSION_FIELD
} from "../core/types.ts";
import type { ExpressionNode, QueryPlan } from "../core/QueryPlan.ts";
import { SYNC_FEATURES } from "../core/SyncTarget.ts";
import type { ConflictPolicy, SyncChange, SyncCursor, SyncIgnored, SyncPullResult, SyncPushResult, SyncRejection } from "../core/SyncTarget.ts";
import type { SyncTarget } from "../core/SyncTarget.ts";
import { generateUuid } from "../core/uuid.ts";
import { notify } from "../core/notify.ts";
import { eq, not, and, or, all, exists, inList, isNotNull } from "../expressions/builders.ts";
import { parse } from "../expressions/parse.ts";
import { applyDerived, derivedFields, withDerivedDirty, withoutDerived, type DerivedField } from "../repository/derived.ts";
import { sameValue } from "../repository/patch.ts";
import { Batch } from "../repository/batch.ts";
import { StoreQueue, flushQueued, keepsQueue, passOn as passFlushOn } from "../repository/storeQueue.ts";
import { passOn, type FieldHiding } from "../backends/decorators/passOn.ts";
import { forgetFlush, isKeptFor, keepingFlush } from "../backends/util/keptFlush.ts";
import { withFields } from "../backends/util/ontoStored.ts";
import { unmet } from "../backends/util/removals.ts";
import { UniqueConstraintError, uniqueKeySpecs, type UniqueKeySpec } from "../backends/util/unique.ts";
import { messageOf, storeFitting, type Blocker, type LocalWrite } from "./fit.ts";
import { HybridLogicalClock, hlcInPlace, hlcIsUnfit } from "./hlc.ts";
import { applyChange, changeOf, fieldOf, hasField, isData, isLive, isTombstone, isUnaware } from "./merge.ts";
import { lastWriteWins, putField, received, revives, tombstone, versionOf, versionsOf, withTombstone } from "./merge.ts";
import { answerRefused } from "./refusedPush.ts";
import { ObjectRepositoryError, RemoteError } from "../core/errors.ts";

/** Reserved model the durable outbox is stored under, in the local backend. */
const OUTBOX_MODEL = "_outbox";
/** Reserved model of the bases in based mode: per record, the server version the local copy was made from. */
const BASE_MODEL = "_sync_base";
/** Reserved model of what this replica remembers of its syncing between sessions (`PULLED` and the names after that). */
const STATE_MODEL = "_sync_state";

/** The state row holding the cursor of the last pull that went to its end (`SyncPullOptions.holds`). */
const PULLED = "pulled";
/**
 * Leads the state row of a record only this replica may have: the server refused it without saying what it holds
 * instead, or it was here before this build (`COUNTED`) and the server's log says nothing of it.
 */
const KEPT = "kept:";
/**
 * Leads the state row of a model whose records here are told apart: what is synced of it, and has no `KEPT` row, the
 * server has had. A store kept by 3.0.0-rc.9 or before doesn't know of records it was refused.
 */
const COUNTED = "model:";
/**
 * Leads the state row of a model without one of those yet, of which a pull has named records: the server serves it. The pull
 * may never have come to its end, and the next one, in a later session, find nothing of the model left in the log.
 */
const NAMED = "named:";
/** Leads the state row of a change that waits, as a unique index here refuses it (`Aside`). */
const ASIDE = "aside:";
/** Leads the state row naming records made here that a push carried, stored before it goes: the server may have them. */
const SENT = "sent:";
/** The state row that tells whether the local store takes a write, for a moment (`isRefusal`). */
const TRIED = "tried";

/**
 * What the server has of a record and this replica can't store: another record here holds its value of a unique
 * index, or it has a value the store can't take. The local copy, if there is one, stays as it is until this fits. Later
 * changes of the record are taken into it, and each reconcile tries it again (one the store can't take, only when there is
 * something newer of it, and in the next session).
 */
interface Aside {
  change: SyncChange;
  /** The version of a local edit the server refused: the change replaces that, though it is older. */
  over?: string;
  /** What kept it out when it was last tried. */
  by: Blocker;
  /** The application was told so (`onUniqueConflict`). */
  told?: boolean;
}

/** A write `write` was given; `theirs`: the change of the server's that it stores, which waits where it doesn't fit. */
interface Queued extends LocalWrite {
  ctx: Context;
  theirs?: SyncChange;
  /** As `Aside.over`; it then stands for all that waited so far. */
  over?: string;
  /** Called once it is in the store. */
  stored?: () => void;
  /** Left out where the store refuses the flush: the others come to the same without it. */
  isOptional?: boolean;
}

/** One record's base (based mode), stored under its `keyOf`. */
interface BaseRow {
  uuid: string;
  /** The server's version the local copy descends from (`null`: none, the record was made here). */
  version: string | null;
  /** A conflict is open: the local copy differs from the server's and a pull must not replace it. */
  held: boolean;
  /**
   * The server has more in the record at `version` than was pushed (`stamp`), which isn't stored here: the record was being edited when
   * the answer came. The log has it, as long as nothing else of the record is pushed.
   */
  isPart?: boolean;
  /** The fields that queued edits had changed which were dropped for a later one that has them all (`OutboxEntry.fields`). */
  fields?: readonly string[];
  /**
   * The record at `version` (`null`: a removal), where the server's log doesn't hold that version: a pushed
   * change it stored merged with another, while this copy was edited on. The next push sends it along
   * (`SyncChange.baseRecord`).
   */
  record?: JsonObject | null;
}

/**
 * Models that belong to this replica alone: the outbox, the bases, and the library's migration bookkeeping. In any
 * case: to SQLite, `_OUTBOX` is the same table, and a server may name what it likes.
 */
function isLocalOnly(model: string): boolean {
  const name = model.toLowerCase();
  return name === OUTBOX_MODEL || name === BASE_MODEL || name === STATE_MODEL || isReservedModel(name);
}

/** A record's key, in memory and stored. No NUL in it: SQLite cuts a text there and Postgres refuses it. */
const keyOf = (model: string, uuid: string): string => `${encodeURIComponent(model)}/${uuid}`;
const modelOfKey = (key: string): string => decodeURIComponent(key.slice(0, key.indexOf("/")));
const keyOfChange = (change: { model: string; uuid: string }): string => keyOf(change.model, change.uuid);
const byKey = <T extends { model: string; uuid: string }>(list: readonly T[] | undefined): Map<string, T> => new Map((list ?? []).map((item) => [keyOfChange(item), item]));

/** An outbox entry, as stored. */
interface OutboxEntry {
  uuid: string;
  change: SyncChange;
  /** Set for a `create()` of a record that wasn't here (or for what stands in its place now, that being refused). */
  insert?: InsertMode;
  /** The fields it changed, where that is known: its record is whole. */
  fields?: readonly string[];
}

/** A change the server took without some fields, `names`, for they are hidden from this client. */
interface LeftOut {
  change: SyncChange;
  record: JsonObject;
  names: readonly string[];
  /** Those of them that the user had changed. */
  changed: readonly string[];
  /** Whether they are gone from here, or there was nothing to go. */
  isDone: boolean;
}

/** A record made here, to be stored again past the removal of another one of its uuid (`makeAgain`). */
interface Again {
  /** The change of it, as it was. */
  change: SyncChange;
  /** Its entry, where that was made so too and never pushed: this one takes its place, under its version if that will do. */
  entry?: OutboxEntry;
  /** Set where the server has refused it, and nothing of the record got there. */
  insert?: InsertMode;
}

/** A write as `save` or `remove` was given it. It waits here until `persist`, which reads what the store holds. */
interface Write {
  kind: "save" | "remove";
  model: string;
  record: JsonObject;
  ctx: Context;
  dirty?: readonly string[];
  insert?: InsertMode;
  /** A save that changes nothing (`resave`). */
  unchanged?: true;
  /** What a removal is conditional on (`Backend.remove`), judged on the record as it is here. */
  where?: ExpressionNode;
  unmet?: UnmetRemoval;
  /** Field-level, for a save that doesn't say what it changed: the fields a pull has changed since it was made. */
  received?: Set<string>;
}

/** A look at the record as it is when the writes beside it are stored (`CheckingBackend`). */
interface Look {
  kind: "check";
  model: string;
  record: JsonObject;
  ctx: Context;
  check: (stored: JsonObject | undefined) => void;
}

const isLook = (waiting: Write | Look): waiting is Look => waiting.kind === "check";

/** The outbox entries of each record. */
type Unsent = Map<string, readonly OutboxEntry[]>;

/** Local records by key, kept in step with what is queued. */
type Rows = Map<string, JsonObject>;

/** A record of the local store as a reader is shown it: one that is removed isn't there. */
const shown = (row: JsonObject | undefined): JsonObject | undefined => (isTombstone(row) ? undefined : row);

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

/** A change the server refused, as `onRejected` hears of it. */
export interface SyncRejectedChange extends SyncRejection {
  /**
   * The record as it was pushed (`null`: a removal), with the earlier edits the server hadn't got yet. This is where
   * it is last seen: what the server has takes its place, except where a newer edit is still to be pushed.
   */
  local: JsonObject | null;
}

/** What the server left out of an edit it took, as `onIgnored` hears of it. */
export interface SyncIgnoredFields extends SyncIgnored {
  /**
   * The record as it was pushed. This is where the values of these fields are last seen: they go from the copy here, as
   * they do from any record that is pulled.
   */
  local: JsonObject;
}

/** A change of the server's a unique index of this replica refuses: another record here holds the value. */
export interface SyncUniqueConflict {
  model: string;
  /** The record that waits: it isn't here, or as it was before. */
  uuid: Uuid;
  /** The fields of the unique index. */
  fields: string[];
  /** The record here that holds the value; `null` where the store refused it by an index that wasn't declared here. */
  holder: Uuid | null;
  /** What the server has. */
  theirs: SyncChange;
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

/** Changes per push request: under `SyncTargetAdapter`'s default `maxPush` (1,000). */
const PUSH_CHUNK = 500;
/** Characters of JSON per push request, about: well under the HTTP servers' default `maxBodyBytes` (1 MiB). */
const PUSH_SIZE = 512 * 1024;
/** … and at least, where it isn't the server that says a push is too large but the connection that keeps failing. */
const MIN_PUSH_SIZE = 64 * 1024;

/** What a server answers a part of a push it takes as a whole or not at all (`SyncPushOptions.part`). */
const isAtomic = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "ATOMIC_PUSH";

/** What a server, or a proxy before it, answers a push that is too large for it. */
const TOO_LARGE = new Set(["PAYLOAD_TOO_LARGE", "HTTP_413", "FRAME_TOO_LARGE", "TOO_MANY_CHANGES"]);
const isTooLarge = (error: unknown): boolean => TOO_LARGE.has(String((error as { code?: unknown } | null)?.code));

/** How long (ms) a request to the server may take (`SyncBackendOptions.requestTimeoutMs`) … */
const REQUEST_TIMEOUT = 60_000;
/** … a push longer by its size, at so many characters of JSON per ms … */
const PUSH_SPEED = 8;
/** … and at most this many times as long, after requests in a row that weren't answered. */
const MAX_PATIENCE = 16;
/** The longest a timer can be set for. */
const MAX_TIMER = 2 ** 31 - 1;
/** Changes a pull asks for after one that wasn't answered in time: a tenth of this, and of that after the next. */
const PULL_LIMIT = 1_000;
/** Whether the server itself answered, if only with an error: not a connection that broke, nor a proxy that got no answer. */
const isAnswer = (error: unknown): boolean =>
  error instanceof ObjectRepositoryError && !isTimeout(error) && !/^HTTP_5/.test(String((error as { code?: unknown }).code));
const isTimeout = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "TIMEOUT";

/** How often one pull starts over before it gives up on a server that keeps asking for it. */
const MAX_STARTS = 5;
/** Of how many changes of one record in a row that got no answer the server is asked before the latest is pushed (based mode). */
const MAX_ASKS = 5;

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
   * has none this client may see); this is where to tell the user their edit didn't go through, and to
   * keep it for them (`local`).
   */
  onRejected?: (rejection: SyncRejectedChange) => void;
  /**
   * Called where an edit went through but for fields the user had changed, which the server's access policy hides from them by
   * now: there they are as they were. A field the device just had, from before it was hidden, is dropped here without a word.
   *
   * A new record sets all it has, a `default` of the model too. So does a save that doesn't say what it changed (`save` of a
   * whole record on this backend), and an edit queued before 3.0.0-rc.14. Without `fieldLevel` it isn't called for a field that
   * the user has cleared, for the edit just lacks it; nor, but for based mode, where the answer to the push got lost. And where the
   * field was hidden only after such an answer, the server may have stored the change all the same.
   */
  onIgnored?: (ignored: SyncIgnoredFields) => void;
  /**
   * Enable **field-level** sync: concurrent edits to *different* fields of the same record both
   * survive (per-field last-write-wins), instead of the whole higher-versioned record clobbering the
   * other. Opt-in and deployment-wide — every replica AND the server must run field-level, because a
   * field-level change carries a `_fieldVersions` map the server must not reject as a whole-record
   * conflict; a mixed peer degrades safely to whole-record LWW. Default off. Changes carry full
   * records; a record's field versions are stored with it. A removal counts for the whole record: an edit
   * of any field that is later brings the record back, with all the fields it had.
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
  /**
   * Called for a change of the server's that a unique index of this replica refuses, in every mode: two devices gave
   * one value to different records, and the server took both. The change waits, everything else is synced, and each
   * reconcile tries it again: it is stored once the record that holds the value here has another one or is gone, or
   * once the server has something newer that fits. Called at the end of a reconcile, once for each record that waits
   * and each holder it waits for, also across sessions. An edit made in the hook is pushed by the next reconcile,
   * which the hook may call; `reconcile` resolves once every such call has.
   */
  onUniqueConflict?: (conflict: SyncUniqueConflict) => void | Promise<void>;
  /**
   * How long (ms) the server has to answer a request (default a minute; `Infinity`: no limit). Reconciles run one
   * after another, so one request that is never answered, over a connection that died without saying so, would hold up
   * all the later ones. Past the limit, `reconcile` rejects with a `RemoteError` `TIMEOUT` and the next one asks anew;
   * whatever is answered later is passed over, and a push that did arrive is recognized. A large push has longer (a
   * second per 8 kB), and so has the request after one that timed out, which also asks for less: a slow connection gets
   * there. A transport's own limit (`HttpTransportOptions.timeoutMs`) counts as well, and also ends the request.
   */
  requestTimeoutMs?: number;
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
 * Writes are held here until `persist`, which reads the records they are of, lays each write over what is stored
 * and stamps it past that. Reading and storing is one step for everything that changes the local store (`exclusive`):
 * a persist, a page of a pull, a push's answer.
 *
 * Removals are stored as versioned tombstones, so a remove-vs-edit conflict is arbitrated by version
 * like any other.
 */
export class SyncBackend
  implements Backend, SchemaAwareBackend, CountingBackend, MigrationTargeting, MigrationObservingBackend, SerialPatchingBackend
{
  readonly capabilities: Capabilities;
  /** The local store's own aggregates, windows and searches, over the records that aren't removed; set where it has them. */
  readonly aggregate?: AggregatingBackend["aggregate"];
  readonly window?: WindowingBackend["window"];
  readonly textSearch?: TextSearchingBackend["textSearch"];
  readonly textScoresSpanTable?: boolean;
  readonly textMatchesAny?: boolean;
  readonly vectorSearch?: VectorSearchingBackend["vectorSearch"];
  /** Of an access policy the local store is under. */
  readonly hiddenFields?: FieldHiding["hiddenFields"];
  /** Set where the local store has it: a record is looked at here in the step that stores the writes, and once more by that store. */
  readonly queueCheck?: CheckingBackend["queueCheck"];
  private readonly local: Backend;
  private readonly remote: SyncTarget;
  private readonly onRejected: SyncBackendOptions["onRejected"];
  private readonly onIgnored: SyncBackendOptions["onIgnored"];
  private readonly conflict: ConflictPolicy;
  private readonly nodeId: string;
  private readonly hlc: HybridLogicalClock;
  private readonly fieldLevel: boolean;
  private readonly schema: SchemaAdvertisement | undefined;
  private readonly based: boolean;
  private readonly onConflict: SyncBackendOptions["onConflict"];
  private readonly onUniqueConflict: SyncBackendOptions["onUniqueConflict"];
  /** What each model's portable indexes keep: each replica's own, never sent nor taken (`queueChange`, `withDerived`). */
  private readonly derived = new Map<string, DerivedField[]>();
  /** What each model's unique indexes keep apart. */
  private readonly unique = new Map<string, readonly UniqueKeySpec[]>();
  /** The models records of which may be here. */
  private readonly models = new Set<string>();

  /** The writes since the last `persist`, and what is to be looked at with them. */
  private waiting: Array<Write | Look> = [];
  /**
   * The writes not in the store yet, by record: those waiting, and those of a `persist` under way. A pull or
   * a push's answer so knows of an edit before the store can show it.
   */
  private readonly unsettled = new Map<string, Set<Write>>();
  /** The last step that reads and changes the local store, which the next one waits for (`exclusive`). */
  private turn: Promise<unknown> = Promise.resolve();
  /** The last patch, which the next one waits for (`patchInTurn`). What it reads and stores takes its `turn` among the steps above. */
  private patching: Promise<unknown> = Promise.resolve();

  /** The record each outbox entry is of, and its version, as far as they were read here (`readUnknown`). */
  private readonly entryOf = new Map<string, { key: string; version: string }>();
  /** The version of the latest edit of each record stored since the outbox was last read (`unsent`). */
  private readonly edited = new Map<string, string>();
  /**
   * Based mode: the last change a pull passed over of each record with a local edit still to push. The
   * push's answer mostly settles it. It is taken after all where the edit was discarded, or where the
   * answer shows that the server has it from before.
   */
  private readonly deferred = new Map<string, SyncChange>();
  /**
   * Based mode: the records that took the server's version while they were being edited. An edit made then may be made from
   * the copy before, so the base isn't that version. It is where none of those `writes` comes to a change (a default that
   * gives way, a transaction rolled back), which the next read of the outbox can tell (`unsent`).
   */
  private readonly moving = new Map<string, { version: string | null; writes: readonly Write[] }>();
  /** The changes that wait for a value to be free, by record; read with the first reconcile's `PULLED` row. */
  private readonly aside = new Map<string, Aside>();
  /** Those whose row isn't stored yet, or not gone yet: the next `write` sees to it. */
  private readonly asideChanged = new Set<string>();
  /** The outbox entries that have been given what others wrote (`bringAlong`), since the last answer to a push began to be stored. */
  private readonly brought = new Set<string>();
  /** While those that wait are tried again. */
  private retrying = false;
  /** The records here that count for nothing in what is being received, which takes their place (`receiveAll`). */
  private readonly passedOver = new Map<string, JsonObject>();
  /** Those of them the store refused in this session for another reason than a unique index. */
  private readonly refused = new Set<string>();
  /** The models of the server's this store has no place for, whose name it can't take, say. */
  private readonly strange = new Set<string>();
  /** What of the server's isn't stored here for that, and `reconcile` has yet to tell. */
  private readonly untold: string[] = [];
  /**
   * The versions of records made here that a push carried, each with its row (`SENT`). One still in the outbox got no
   * answer: the server may have it, and what others have done to that record since.
   */
  private readonly sent = new Map<string, string>();
  /** Those among them whose first push is being answered: what the answer doesn't take, the server hasn't got. */
  private answered: ReadonlySet<string> = new Set();
  /**
   * The versions a push of this session carried without an answer, and, but for based mode, those that one of a session
   * before may have: all that was queued when the outbox was first read. The log may show that the server has them. In based
   * mode it may get that push only now, so what was edited since names a base the record may be past by the time it is
   * pushed. (`sent` outlives the session, and costs a write.)
   */
  private readonly unanswered = new Set<string>();
  /** Whether those of the sessions before are among them. */
  private knowsUnanswered = false;
  /** Who listens to this store's changes, … */
  private readonly listeners = new Set<(event: ChangeEvent) => void>();
  /** … the page of a pull under way, with what it found here that they may not know of (`takePage`), … */
  private page: { first: boolean; found: Map<string, ChangeEvent> } | null = null;
  /** … and the state of each record as last stored from here, which they do (`stampOf`), until a pull names it. */
  private readonly heardOf = new Map<string, string>();
  /** What the `write` under way is to store. */
  private queue: Queued[] = [];
  /**
   * But for field-level mode: the records of which it stores what the server has in place of a refused edit, each with the fields in
   * which that differs from the edit. Its instance goes on showing the edit until then, so a save that `onRejected` makes of it at once
   * can't say of those that they are changed: it is of them as well (`save`).
   */
  private readonly refusedIn = new Map<string, readonly string[]>();
  /** Whether the bases are known to be under the keys used now (`readyBases`). */
  private basesReady = false;
  /** The last reconcile, which the next one waits for. */
  private reconciling: Promise<unknown> = Promise.resolve();
  /** One that hasn't begun yet: calls for the same context come down to it. */
  private next: { ctx: Context; persists: Array<Promise<unknown>>; done: Promise<void>; heard: Array<Promise<void>> } | null = null;
  private readonly requestTimeoutMs: number;
  /** How many times as long as that the next request may take: twice as long after each that wasn't answered. */
  private patience = 1;
  /** How many changes the next pull asks for, where one wasn't answered in time. */
  private pullLimit: number | undefined;

  private cursor: SyncCursor | null = null;
  /** What the `PULLED` row says; `undefined` until it is read. */
  private pulledTo: SyncCursor | undefined;
  /** Pull from the beginning next: what is here of some record isn't all the log has of it (field-level). */
  private startOver = false;
  /**
   * While a pull starts over because the server asked for it (`SyncPullResult.reset`): the records its
   * changes have named so far. What is here and isn't among them at the end is gone from the server.
   */
  private named: Set<string> | null = null;
  /** The models with a `COUNTED` row, also those not defined in this session yet. */
  private readonly counted = new Set<string>();
  /** … and those with a `NAMED` one. */
  private readonly served = new Set<string>();
  /** The records of other models the pull under way has named; `all`: it began at the log's beginning. */
  private uncounted: { all: boolean; named: Set<string> } | null = null;
  /** The records with a `KEPT` row. */
  private readonly kept = new Set<string>();
  /** How much one push carries: less from the first one a server found too large. */
  private pushChunk = PUSH_CHUNK;
  private pushSize = PUSH_SIZE;
  /** The handshake is a per-session check, not a per-reconcile one. */
  private schemaChecked = false;

  constructor(options: SyncBackendOptions) {
    const { local } = options;
    keepsQueue(this, local, { isInOrder: true });
    this.local = local;
    this.remote = options.remote;
    this.conflict = options.conflict ?? lastWriteWins;
    this.onRejected = options.onRejected;
    this.onIgnored = options.onIgnored;
    this.nodeId = options.nodeId ?? generateUuid().slice(0, 8);
    this.hlc = new HybridLogicalClock(this.nodeId);
    this.fieldLevel = options.fieldLevel ?? false;
    this.schema = options.schema;
    this.based = options.based ?? false;
    this.onConflict = options.onConflict;
    this.onUniqueConflict = options.onUniqueConflict;
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT;
    if (this.based && this.fieldLevel) throw new Error("SyncBackend: based mode and field-level sync don't combine.");
    this.capabilities = local.capabilities;
    if (isAggregating(local)) this.aggregate = (plan, ctx) => local.aggregate(this.excludeTombstones(plan), ctx);
    if (isWindowing(local)) this.window = (plan, ctx) => local.window(this.excludeTombstones(plan), ctx);
    if (isTextSearching(local)) {
      this.textSearch = (plan, index, query, ctx, search) => local.textSearch(this.excludeTombstones(plan), index, query, ctx, search);
      this.textScoresSpanTable = local.textScoresSpanTable;
      this.textMatchesAny = local.textMatchesAny;
    }
    passOn(this, local, ["hiddenFields"]);
    if (isChecking(local)) this.queueCheck = (model, uuid, check, ctx) => void this.waiting.push({ kind: "check", model, record: { uuid }, ctx, check });
    if (isVectorSearching(local)) this.vectorSearch = (plan, search, ctx) => local.vectorSearch(this.excludeTombstones(plan), search, ctx);
    const own = [OUTBOX_MODEL, STATE_MODEL, ...(this.based ? [BASE_MODEL] : [])];
    if (isSchemaAware(local)) for (const model of own) local.registerModel(model, []);
  }

  registerModel(model: string, indexes: IndexSpec[], fields?: FieldSpec[]): void | Promise<void> {
    this.derived.set(model, derivedFields(indexes));
    this.unique.set(model, uniqueKeySpecs(indexes));
    if (!isLocalOnly(model)) this.models.add(model);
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
   * outbox to the new shape. A server of the new schema refuses a record of the old one, and the edit
   * would be dropped for that. What each op does to a stored record is done to the queued one (and to its
   * field versions). A transform's result is taken from the store, whose record the latest change is.
   */
  async migrationApplied(ops: MigrationOp[], ctx: Context): Promise<void> {
    const shaping = ops.filter((op): op is Exclude<MigrationOp, { kind: "rawSql" }> => SHAPING.has(op.kind));
    if (!shaping.length) return;
    /** The fields transforms write, by model. */
    const transformed = new Map<string, readonly string[]>();
    for (const op of shaping) if (op.kind === "transform") transformed.set(op.model, [...(transformed.get(op.model) ?? []), ...op.fields]);
    await this.exclusive(async () => {
      const queued = await this.outbox(ctx);
      // The records kept to merge from are of the old shape too.
      if (this.based) await this.readyBases(ctx);
      const kept = this.based ? await this.readLocal(BASE_MODEL, or(isNotNull("record"), isNotNull("fields")), ctx) : [];
      const waiting = await this.readLocal(STATE_MODEL, isNotNull("change"), ctx);
      const entriesOf = grouped(queued.filter(({ change }) => transformed.has(change.model)));
      const waits = waiting.map(({ change }) => change as unknown as SyncChange).filter(({ model }) => transformed.has(model));
      const rows = await this.localRecords([...waits, ...[...entriesOf.values()].map((entries) => entries[0]!.change)], ctx);
      const latest = new Set(await this.latestQueued(entriesOf, ctx));
      await this.write(() => {
        this.readAside(waiting);
        for (const row of queued) {
          const change = structuredClone(row.change);
          const reshaped = shaping.filter((op) => op.model === change.model).map((op) => reshape(op, change.record, change.fieldVersions));
          const fields = transformed.get(change.model);
          if (fields) reshaped.push(this.asStored(change, rows.get(keyOfChange(change)), latest.has(row.change), fields));
          if (reshaped.includes("dropped")) this.drop(OUTBOX_MODEL, row.uuid, ctx);
          else if (reshaped.includes("changed")) {
            const known = row.fields && { fields: renamed(row.fields, shaping.filter((op) => op.model === change.model)) };
            this.put(OUTBOX_MODEL, { ...row, change, ...known } as unknown as JsonObject, ctx);
          }
        }
        for (const row of kept) {
          const own = shaping.filter((op) => op.model === modelOfKey(String(row.uuid)));
          const record = structuredClone(row.record ?? undefined) as JsonObject | undefined;
          const reshaped = own.map((op) => reshape(op, record, undefined));
          if (row.fields && own.length) row.fields = renamed(row.fields as string[], own);
          else if (!reshaped.includes("changed")) continue;
          this.put(BASE_MODEL, { ...row, ...(record ? { record } : {}) }, ctx);
        }
        for (const [key, aside] of this.aside) {
          const change = structuredClone(aside.change);
          const reshaped = shaping.filter((op) => op.model === change.model).map((op) => reshape(op, change.record, change.fieldVersions));
          // One that the server has made of the edit here, under its version: what a transform has computed from that goes with it.
          const row = rows.get(key);
          const isOfThis = !this.fieldLevel && change.record !== undefined && isLive(row) && versionOf(row) === change.version;
          for (const field of isOfThis ? (transformed.get(change.model) ?? []) : []) {
            putField(change.record!, field, fieldOf(row!, field));
            reshaped.push("changed");
          }
          if (reshaped.includes("dropped")) this.setAside(key, null);
          else if (reshaped.includes("changed")) this.setAside(key, { ...aside, change });
        }
        for (const op of shaping) {
          if (op.kind !== "dropModel") continue;
          this.counted.delete(op.model);
          this.served.delete(op.model);
          for (const row of [COUNTED, NAMED]) this.drop(STATE_MODEL, row + op.model, ctx);
        }
      }, ctx);
    });
  }

  /** Give a queued change what a transform made of its record in the store, if it is the `latest`; `fields`: those it writes. */
  private asStored(change: SyncChange, row: JsonObject | undefined, latest: boolean, fields: readonly string[]): Reshaped {
    if (change.kind === "removed") return "same";
    // One the transform removed. (One that waits for a unique value isn't in the store either.)
    if (!row) return this.aside.has(keyOfChange(change)) ? "same" : "dropped";
    // Of whole records, only the one this change left; field by field, a value received since is newer wherever it goes.
    if (!latest || isTombstone(row) || (!this.fieldLevel && versionOf(row) !== change.version)) return "same";
    const kept = Object.fromEntries(Object.entries(change.record!).filter(([name]) => !isData(name)));
    change.record = { ...kept, ...Object.fromEntries(Object.entries(row).filter(([name]) => isData(name))) };
    // A field that only the transform knows is of this edit, as what it was computed from is.
    const versions = change.fieldVersions;
    for (const field of versions ? fields : []) {
      if (isData(field) && hasField(row, field) && !hasField(versions!, field)) versions![field] = change.version;
    }
    return "changed";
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

  save(model: string, record: JsonObject, ctx: Context, dirty?: readonly string[], insert?: InsertMode): void {
    if (typeof record.uuid !== "string" || record.uuid.length === 0) record.uuid = generateUuid();
    const shown = dirty && !insert ? this.refusedIn.get(keyOf(model, record.uuid)) : undefined;
    this.hold({ kind: "save", model, record, ctx, dirty: shown ? [...new Set([...dirty!, ...shown])] : dirty, insert });
  }

  /**
   * A save that changes nothing is to be pushed all the same where the server hasn't got the record as it is
   * here: one that has never been synced (it was in the store before the sync was), and in based mode one held
   * in a conflict, which is so settled in its favour. Any other is dropped by `persist`.
   */
  resave(model: string, record: JsonObject, ctx: Context): void {
    this.hold({ kind: "save", model, record, ctx, unchanged: true });
  }

  remove(model: string, record: JsonObject, ctx: Context, where?: ExpressionNode, unmet?: UnmetRemoval): void {
    this.hold({ kind: "remove", model, record, ctx, where, unmet });
  }

  private hold(write: Write): void {
    this.waiting.push(write);
    this.unsettle(write);
  }

  /** This write is neither in the store nor dropped yet. */
  private unsettle(write: Write): void {
    const key = keyOf(write.model, String(write.record.uuid));
    const others = this.unsettled.get(key);
    if (others) others.add(write);
    else this.unsettled.set(key, new Set([write]));
  }

  /** These writes are in the store, or dropped. */
  private settle(writes: ReadonlyArray<Write | Look>): void {
    for (const write of writes) {
      if (isLook(write)) continue;
      const key = keyOf(write.model, String(write.record.uuid));
      const others = this.unsettled.get(key);
      others?.delete(write);
      if (others?.size === 0) this.unsettled.delete(key);
    }
  }

  /**
   * A patch is read, computed and saved by the repository: only a save is stamped and queued with the fields it changed, by the hooks
   * and rules of the layers above it too. Of two at once, both would go by the same record.
   */
  patchInTurn<T>(step: () => Promise<T>): Promise<T> {
    const run = this.patching.then(step);
    this.patching = run.catch(() => undefined);
    return run;
  }

  persist(ctx: Context): Promise<PersistResult> {
    const writes = this.waiting;
    this.waiting = [];
    const { alone } = StoreQueue.of(this);
    const isKept = isKeptFor(this);
    return this.exclusive(() => this.commit(writes, ctx, alone, isKept));
  }

  /** Drop the writes not persisted: none of them has reached the local store, so none replicates. */
  discardPending(): void {
    this.settle(this.waiting);
    this.waiting = [];
  }

  /** The writes not persisted, as they were made: they are stamped only by the `persist` that stores them. (Still to be settled.) */
  takePending(): PendingQueue {
    const taken = this.waiting;
    this.waiting = [];
    return taken as unknown as PendingQueue;
  }

  restorePending(taken: PendingQueue): void {
    const writes = taken as unknown as Array<Write | Look>;
    this.waiting = [...writes, ...this.waiting];
    for (const write of writes) if (!isLook(write)) this.unsettle(write); // (settled, where the local store couldn't begin a flush of it)
  }

  /** Run `step` once every step before it is done: nothing else changes the local store between its reads and its writes. */
  private exclusive<T>(step: () => Promise<T>): Promise<T> {
    const run = this.turn.then(step);
    this.turn = run.catch(() => undefined);
    return run;
  }

  /**
   * Store what `queue` puts and drops (`put`, `drop`) in one flush, begun in the same turn, so that no flush but this
   * carries any of it. If `queue` throws, or the flush fails, none of it is stored. The exception is what came from
   * the server and doesn't fit a unique index here: that is put aside, and the rest stored without it. (`alone`, `looks`: see `flush`.)
   */
  private async write(queue: () => void, ctx: Context, alone: Batch | null = new Batch(), looks: readonly Look[] = []): Promise<PersistResult> {
    this.queue = [];
    queue();
    const queued = this.queue;
    // Of several changes of the server's of one record, the last is what they come to.
    const last = new Map(queued.filter((write) => write.theirs).map((write) => [keyOf(write.model, String(write.record.uuid)), write]));
    const writes = queued.filter((write) => !write.theirs || last.get(keyOf(write.model, String(write.record.uuid))) === write);
    try {
      const result = await this.flush([...writes, ...this.asideRows()], ctx, alone, looks);
      this.asideChanged.clear();
      for (const write of queued) write.stored?.();
      return result;
    } catch (error) {
      if (!queued.some((write) => write.theirs || write.isOptional) || !(await this.isRefusal(error, ctx, writes))) throw error;
      return await this.writeFitting(queued.filter((write) => !write.isOptional), ctx);
    } finally {
      this.refusedIn.clear();
    }
  }

  /**
   * Whether a flush failed for what it was to store: not where the store is full, busy or gone, and doesn't take as much of
   * another kind either. (One with room for a few bytes takes a small row. Were that the test, each record that doesn't
   * fit would be put aside for the session, all the log pulled for it, and none of them stored once there is room.)
   */
  private async isRefusal(error: unknown, ctx: Context, writes: readonly Queued[] = []): Promise<boolean> {
    if (error instanceof UniqueConstraintError) return true;
    const row = { uuid: TRIED, text: JSON.stringify(writes.map(({ record }) => record)) };
    const isTaken = await this.flush([{ kind: "save", model: STATE_MODEL, record: row }], ctx).then(() => true, () => false);
    if (isTaken) await this.flush([{ kind: "remove", model: STATE_MODEL, record: { uuid: TRIED } }], ctx).catch(() => undefined);
    return isTaken;
  }

  /** `write` where the store refused what the server has: that goes first, as far as it fits, then the rest, knowing what doesn't. */
  private async writeFitting(queued: readonly Queued[], ctx: Context): Promise<PersistResult> {
    const last = new Map(queued.map((write) => [keyOf(write.model, String(write.record.uuid)), write]));
    // Removals first: they only make room.
    const arriving = [...last.values()].filter((write) => write.theirs).sort((a, b) => Number(isTombstone(b.record)) - Number(isTombstone(a.record)));
    const store = {
      flush: (writes: readonly LocalWrite[]) => this.flush(writes, ctx),
      query: (plan: QueryPlan) => this.local.query(plan, ctx),
      uniqueKeys: (model: string) => this.unique.get(model) ?? []
    };
    const blocked = await storeFitting(store, arriving);
    const rest = queued.filter((write) => !write.theirs);
    for (const write of queued) {
      if (!write.theirs) continue;
      const key = keyOf(write.model, String(write.record.uuid));
      const by = last.get(key);
      if (by?.theirs && blocked.has(by)) {
        this.putAside(key, write, blocked.get(by)!);
        // Removed, and made again since: the one from before is gone in any case.
        if (isTombstone(write.record)) rest.push(write);
      } else write.stored?.();
    }
    const result = await this.flush([...rest, ...this.asideRows()], ctx);
    this.asideChanged.clear();
    for (const write of rest) if (!write.theirs) write.stored?.();
    return result;
  }

  /** Read again what waits: another tab may have put something aside, or stored it since. */
  private async readWaiting(ctx: Context): Promise<void> {
    this.readAside(await this.readLocal(STATE_MODEL, isNotNull("change"), ctx));
  }

  /** What waits is what these rows of `STATE_MODEL` say, and what has none: what the store can't take, or the next `write` is to store. */
  private readAside(rows: readonly JsonObject[]): void {
    const isKnownHere = (key: string): boolean => this.asideChanged.has(key) || this.aside.get(key)?.by.why !== undefined;
    for (const key of [...this.aside.keys()]) if (!isKnownHere(key)) this.aside.delete(key);
    for (const { uuid, change, over, by, told } of rows as unknown as Array<Aside & { uuid: string }>) {
      const key = uuid.slice(ASIDE.length);
      if (!uuid.startsWith(ASIDE) || isKnownHere(key)) continue;
      this.aside.set(key, { change, by, ...(over == null ? {} : { over }), ...(told ? { told } : {}) });
    }
  }

  /** What waits of a record; `null`: nothing any more. The next `write` stores it. */
  private setAside(key: string, aside: Aside | null): void {
    if (aside?.change !== this.aside.get(key)?.change) this.refused.delete(key); // this one the store may take
    if (aside) this.aside.set(key, aside);
    else if (!this.aside.delete(key)) return;
    this.asideChanged.add(key);
  }

  private asideRows(): LocalWrite[] {
    return [...this.asideChanged].map((key): LocalWrite => {
      const aside = this.aside.get(key);
      const record = { uuid: ASIDE + key, ...aside } as unknown as JsonObject;
      // (What the store can't take, it may not take as a part of this row either. The next session's first pull has it again.)
      return { kind: aside && aside.by.why === undefined ? "save" : "remove", model: STATE_MODEL, record };
    });
  }

  /** What the server has of a record doesn't fit: it waits, with what waited of it before. */
  private putAside(key: string, { theirs, over }: Queued, by: Blocker): void {
    const before = this.aside.get(key);
    const change = before && over === undefined && !this.based ? this.asOne(before.change, theirs!) : theirs!;
    const told = before?.told && before.by.holder === by.holder && sameValue(before.by.fields, by.fields);
    this.setAside(key, { change, by, ...((over ?? before?.over) === undefined ? {} : { over: over ?? before!.over! }), ...(told ? { told } : {}) });
    if (by.why !== undefined) this.refused.add(key);
  }

  /** Whether something of the record waits already: what the server has since is taken into that, to be tried with it. */
  private takenAside(incoming: SyncChange): boolean {
    const key = keyOfChange(incoming);
    const aside = this.aside.get(key);
    if (!aside || this.retrying) return false;
    const change = this.asOne(aside.change, incoming);
    if (change !== aside.change) this.setAside(key, { ...aside, change });
    return true;
  }

  /** Two changes of the server's of one record as one. */
  private asOne(before: SyncChange, change: SyncChange): SyncChange {
    const record = before.record && received(before);
    const next = applyChange(record, change, this.fieldLevel, this.conflict);
    if (!next) return next === null ? change : before;
    this.startOver ||= this.fieldLevel && revives(record, next);
    return changeOf(change, next);
  }

  /**
   * Try what waits once more, and tell the application of what still does and it hasn't heard of. Not of a record
   * that only waits for another one's change: that is settled with the other.
   */
  private async retryAside(ctx: Context, heard: Array<Promise<void>>): Promise<void> {
    if (!this.aside.size && !this.asideChanged.size) return;
    const unsent: Unsent = this.based ? await this.unsent(ctx) : new Map();
    await this.exclusive(async () => {
      await this.readWaiting(ctx);
      const changes = [...this.aside].filter(([key]) => !this.refused.has(key)).map(([, aside]) => aside.change);
      this.retrying = true;
      try {
        await (this.based ? this.takeTheirs(changes, unsent, ctx) : this.receiveAll(changes, ctx));
      } finally {
        this.retrying = false;
      }
      const untold = [...this.aside].filter(([, { by, told }]) => !told && by.why !== undefined);
      this.untold.push(...untold.map(([, { change, by }]) => `${change.model} ${JSON.stringify(change.uuid)} (${by.why})`));
      const isNews = ({ change, by, told }: Aside): boolean =>
        !told && by.why === undefined && !(by.holder !== null && this.aside.has(keyOf(change.model, by.holder)));
      const news = [...this.aside].filter(([, aside]) => this.onUniqueConflict && isNews(aside));
      for (const [key, aside] of [...untold, ...news]) this.setAside(key, { ...aside, told: true });
      if (!this.asideChanged.size) return;
      const stored = this.write(() => undefined, ctx);
      for (const [, { change, by }] of news) {
        let hook: void | Promise<void> = undefined;
        try {
          hook = this.onUniqueConflict!({ model: change.model, uuid: change.uuid, ...by, theirs: change });
        } catch {
          // a notification hook must not stop the sync
        }
        heard.push(Promise.resolve(hook).catch(() => undefined));
      }
      await stored;
    });
  }

  /**
   * Store these in the local store, begun in this turn: by themselves, where they are the sync's own. What the application
   * persists takes along what it has queued there itself (`alone` is null then: see `passOn` in storeQueue.ts).
   * (Where that can't be opened, what it keeps for its next flush would be of a step that has failed here, and is done
   * again as a whole, from what the store then holds: it is taken off.) `looks` are taken by that store as it writes.
   */
  private flush(writes: readonly LocalWrite[], ctx: Context, alone: Batch | null = new Batch(), looks: readonly Look[] = []): Promise<PersistResult> {
    const { local } = this;
    const queue = () => {
      if (isChecking(local)) for (const { model, record, check, ctx } of looks) local.queueCheck(model, String(record.uuid), (now) => check(shown(now)), ctx);
      for (const { kind, model, record, dirty, insert, where, unmet, ...own } of writes as ReadonlyArray<LocalWrite & { ctx?: Context }>) {
        if (kind === "remove") this.local.remove(model, record, own.ctx ?? ctx, where, unmet);
        else this.local.save(model, record, own.ctx ?? ctx, dirty, insert);
      }
    };
    return passFlushOn(this.local, alone, queue, ctx);
  }

  /** In a `write`: save `record`. */
  private put(model: string, record: JsonObject, ctx: Context, dirty?: readonly string[], insert?: InsertMode): void {
    this.queue.push({ kind: "save", model, record, ctx, dirty, insert });
  }

  /** In a `write`: remove a record for good. */
  private drop(model: string, uuid: Uuid, ctx: Context): void {
    this.queue.push({ kind: "remove", model, record: { uuid }, ctx });
  }

  /** Store these writes, each stamped past what the store holds of its record, with their outbox entries. */
  private async commit(waiting: ReadonlyArray<Write | Look>, ctx: Context, alone: Batch | null, isKept: boolean): Promise<PersistResult> {
    let written = false;
    let kept = false;
    const looks = waiting.filter(isLook);
    const given = waiting.filter((write): write is Write => !isLook(write));
    try {
      const synced = waiting.filter((write) => !isLocalOnly(write.model)).map(({ model, record }) => ({ model, uuid: String(record.uuid) }));
      // One that is written whole needs only the stamp; one of some fields is laid over the record (`apply`), and a
      // removal's condition judged on it, as is a look at it.
      const isOver = ({ where, unchanged, dirty, insert }: Write): boolean => Boolean(where || unchanged || (dirty && !insert));
      const whole = this.fieldLevel || looks.length > 0 || given.some(isOver);
      const rows = await this.localRecords(synced, ctx, whole ? undefined : [VERSION_FIELD, TOMBSTONE_FIELD]);
      // Before the writes are stamped, for a check may bring a record queued beside it up to date (`CheckingBackend`).
      for (const { model, record, check } of looks) if (!isLocalOnly(model)) check(shown(rows.get(keyOf(model, String(record.uuid)))));
      const writes = given.some((write) => write.unchanged) ? await this.withoutUnchanged(given, rows, ctx) : given;
      const made: Array<{ write: Write; change: SyncChange; entry: string }> = [];
      const result = await this.write(() => {
        for (const write of writes) {
          const queued = this.apply(write, rows);
          if (queued) made.push({ write, ...queued });
        }
      }, ctx, alone, looks);
      written = true;
      // An insert left out because another connection to the store took the uuid since it was read: that record
      // stands, and nothing is to be pushed.
      const inserts = made.filter(({ write }) => write.insert === "ignore");
      const saved = new Set(inserts.length ? result.saved.map(({ model, record }) => keyOf(model, String(record.uuid))) : []);
      const beaten = inserts.filter(({ change }) => !saved.has(keyOfChange(change)));
      if (beaten.length) await this.write(() => beaten.forEach(({ entry }) => this.drop(OUTBOX_MODEL, entry, ctx)), ctx);
      for (const queued of made) {
        if (beaten.includes(queued)) continue;
        const key = keyOfChange(queued.change);
        this.edited.set(key, queued.change.version);
        if (this.moving.get(key)?.writes.includes(queued.write)) this.moving.delete(key);
        this.stored(key, queued.change.record!);
      }
      // As the caller made them: a removal is stored as a tombstone, and the outbox is this layer's own.
      const stored = result.saved.filter(({ model }) => model !== OUTBOX_MODEL);
      return {
        saved: stored.filter(({ record }) => !isTombstone(record)),
        removed: [...stored.filter(({ record }) => isTombstone(record)).map(({ model, record }) => ({ model, record: { uuid: record.uuid! } })), ...result.removed]
      };
    } catch (error) {
      if (written || !forgetFlush(error)) throw error;
      // The local store couldn't be opened. The next persist writes them, as it would without a sync in between.
      kept = true;
      if (!isKept) this.waiting = [...waiting, ...this.waiting];
      const batch = new Set(waiting);
      throw keepingFlush(error, () => {
        this.waiting = this.waiting.filter((write) => !batch.has(write));
        this.settle(given);
      });
    } finally {
      if (!kept) this.settle(given);
    }
  }

  /** These writes but the saves that change nothing and say nothing to the server either (`resave`). */
  private async withoutUnchanged(writes: readonly Write[], rows: Rows, ctx: Context): Promise<Write[]> {
    const keyOfWrite = ({ model, record }: Write) => keyOf(model, String(record.uuid));
    if (this.based) await this.readyBases(ctx);
    const bases = this.based ? await this.bases(writes.filter((write) => write.unchanged).map(keyOfWrite), ctx) : new Map<string, BaseRow>();
    return writes.filter((write) => {
      if (!write.unchanged) return true;
      const stored = rows.get(keyOfWrite(write));
      return isLive(stored) && (versionOf(stored) === undefined || bases.get(keyOfWrite(write))?.held);
    });
  }

  /**
   * Queue one write on the local store, stamped, with its outbox entry, given what the store holds (`rows`).
   * An insert of a record that is there is refused or left out; a removed one isn't there. `again`: the record was made here
   * before, and is made again past the removal stored now. It is put aside like one of the server's where it doesn't fit
   * any more, and keeps the stamps that are later than the removal: the server may have it under them already, and what
   * others have done to it since, a removal too, is to count for more.
   */
  private apply(write: Write, rows: Rows, again?: Again): { change: SyncChange; entry: string } | null {
    const { kind, model, record, ctx, insert } = write;
    if (isLocalOnly(model)) {
      const { dirty, where, unmet } = write;
      this.queue.push({ kind, model, record, ctx, dirty, insert, where, unmet }); // bookkeeping: never stamped, never replicated
      return null;
    }
    const uuid = String(record.uuid);
    const stored = rows.get(keyOf(model, uuid));
    const live = isTombstone(stored) ? undefined : stored;
    if (insert && live) {
      if (insert === "fail") throw new UniqueConstraintError(model, ["uuid"]);
      return null;
    }
    if (write.where && !(live && parse(write.where).match(live)) && !unmet({ model, record, unmet: write.unmet })) return null;
    this.models.add(model);
    const at = versionOf(stored);
    // (Made again before, and seen by nobody, it keeps the version it has from that. A suffix more for each removal the
    // log has of its uuid would come to a version no server takes.)
    const inPlace = again && (again.entry ? again.change.version : hlcInPlace(again.change.version, this.nodeId));
    const isLater = again !== undefined && again.change.version > (at ?? "");
    const version = insert && !stored ? this.hlc.created() : isLater ? inPlace! : this.hlc.after(at);
    if (kind === "remove") return this.queueChange(removal(model, uuid, version), rows, ctx);
    // A record that isn't there goes in as an insert: what another connection stores meanwhile is never overwritten.
    const how = { insert: again?.insert ?? insert, insertOnly: stored ? undefined : insert, again };
    // A save that says what it changed has the other fields as its caller knew them. A pull may have brought them since, or
    // another writer changed them: they stay as they are stored.
    const named = live && (write.unchanged ? [] : write.dirty?.filter(isData));
    const derived = this.derived.get(model) ?? [];
    const over = (fields: readonly string[]): JsonObject => withFields(live!, record, withDerivedDirty(derived, fields));
    // What it changed on what the server may have: one from before the store was synced is new there, all of it.
    const known = (fields: readonly string[] | undefined): { fields?: readonly string[] } => (at === undefined ? {} : { fields });
    if (!this.fieldLevel) {
      // (Field versions that a device in field-level mode has put on the record are of its state then, and not of this change.)
      const { [FIELD_VERSIONS_FIELD]: _versions, ...whole } = named ? over(named) : record;
      return this.queueChange(stamped(model, whole, version), rows, ctx, { ...how, ...known(named) });
    }

    // Only the fields it changed are stamped. A record that is new here, or has no field versions yet, is stamped whole; one
    // made again after its removal carries that along, so a merge knows the fields of the one before as gone.
    const prior = live ? versionsOf(live) : stored ? { [TOMBSTONE_FIELD]: at ?? "" } : {};
    const whole = Object.keys(prior).every((field) => field === TOMBSTONE_FIELD);
    const others = live && !named && !whole ? [...new Set([...Object.keys(live), ...Object.keys(record)])] : [];
    // (null and absent are one stored state)
    const differs = (field: string): boolean => isData(field) && !write.received?.has(field) && !sameField(live!, record, field);
    const fields = named ?? others.filter(differs);
    const next = live && (named || !whole) ? over(fields) : { ...record };
    const changed = whole ? [...new Set([...Object.keys(next).filter(isData), ...fields])] : fields;
    const written = withDerivedDirty(derived, changed);
    const madeAt = (field: string): string => fieldOf(again?.change.fieldVersions ?? {}, field) ?? "";
    const stamps = changed.map((field) => [field, madeAt(field) > (at ?? "") ? madeAt(field) : version]);
    const fieldVersions = { ...prior, ...Object.fromEntries(stamps) };
    return this.queueChange(stamped(model, next, whole || changed.length ? version : (at ?? ""), fieldVersions), rows, ctx, {
      ...how,
      ...known(live && fields),
      dirty: whole ? undefined : [...written, VERSION_FIELD, FIELD_VERSIONS_FIELD]
    });
  }

  /** Queue a change made here: the record on the local store, and its entry in the durable outbox, so it survives a restart. */
  private queueChange(
    change: SyncChange,
    rows: Rows,
    ctx: Context,
    how: { dirty?: readonly string[]; insert?: InsertMode; insertOnly?: InsertMode; again?: Again; fields?: readonly string[] } = {}
  ): { change: SyncChange; entry: string } {
    const record = change.record!;
    rows.set(keyOfChange(change), record);
    const row = change.kind === "removed" ? this.withDerived(change.model, record) : record;
    const stored = () => this.setAside(keyOfChange(change), null);
    if (how.again) this.queue.push({ kind: "save", model: change.model, record: row, ctx, theirs: change, stored });
    else this.put(change.model, row, ctx, how.dirty, how.insertOnly);
    const before = how.again?.entry;
    const entry = before?.change.version === change.version ? before.uuid : generateUuid();
    if (before && before.uuid !== entry) this.drop(OUTBOX_MODEL, before.uuid, ctx);
    // What a portable index keeps stays here: a merge would pair it with fields it wasn't computed from.
    const sent = { ...change, record: withoutDerived(record) };
    const known = { ...(how.insert ? { insert: how.insert } : {}), ...(how.fields ? { fields: how.fields } : {}) };
    this.put(OUTBOX_MODEL, { uuid: entry, change: sent, ...known } as unknown as JsonObject, ctx);
    return { change: sent, entry };
  }

  /** `record` as sync has it (received, merged, a tombstone), with what this replica's portable indexes keep of it, and only that. */
  private withDerived(model: string, record: JsonObject): JsonObject {
    const own = { ...withoutDerived(record) };
    for (const field of this.derived.get(model) ?? []) applyDerived(own, field);
    return own;
  }

  changes(listener: ChangeListener, ctx: Context): Unsubscribe {
    // Tombstones are stored as saves; surface them to consumers as removals so caches stay correct.
    const hear = (event: ChangeEvent): void => {
      if (event.kind === "saved" && event.record?.[TOMBSTONE_FIELD] === true) {
        listener({ model: event.model, uuid: event.uuid, kind: "removed" });
      } else {
        listener(event);
      }
    };
    this.listeners.add(hear);
    const stop = this.local.changes(hear, ctx);
    return () => {
      this.listeners.delete(hear);
      stop();
    };
  }

  /**
   * Store a page of a pull, and tell the listeners of the records it names that were here already, as the server has
   * them or newer: another tab over this store may have put them there, whose writes the local store tells nobody of
   * here. Not on a first pull, which names every record.
   */
  private async takePage(changes: readonly SyncChange[], unsent: Unsent, first: boolean, ctx: Context): Promise<void> {
    const found = new Map<string, ChangeEvent>();
    const isNoted = (model: string): boolean => isLocalOnly(model) || this.counted.has(model) || this.served.has(model);
    const named = [...new Set(changes.map(({ model }) => model))].filter((model) => !isNoted(model));
    if (named.length) await this.write(() => named.forEach((model) => this.put(STATE_MODEL, { uuid: NAMED + model }, ctx)), ctx);
    for (const model of named) this.served.add(model);
    // Another tab may know that what is here of a record was refused, and that what the server has of it doesn't fit.
    if (changes.some(({ model }) => this.unique.get(model)?.length)) await this.readWaiting(ctx);
    this.page = { first, found };
    try {
      await (this.based ? this.takeTheirs(changes, unsent, ctx) : this.receiveAll(changes, ctx));
    } finally {
      this.page = null;
    }
    for (const event of found.values()) for (const hear of [...this.listeners]) hear(event);
  }

  /** A pull names a record that is `here` already. */
  private foundHere(key: string, incoming: SyncChange, here: JsonObject | undefined): void {
    if (!this.page || this.page.first || !here) return;
    if (this.heardOf.get(key) !== this.stampOf(here)) {
      this.page.found.set(key, { model: incoming.model, uuid: incoming.uuid, kind: "saved", record: here });
    } else if (versionOf(here) === incoming.version) this.heardOf.delete(key); // nothing older follows
  }

  /** `record` was stored from here, so the listeners have heard of it. (Of what a first pull brings, nothing is kept.) */
  private stored(key: string, record: JsonObject | null): void {
    if (this.page?.first) return;
    if (record) this.heardOf.set(key, this.stampOf(record));
    else this.heardOf.delete(key);
  }

  /** What tells one state of a stored record from another: field by field, its latest version alone doesn't. */
  private stampOf(record: JsonObject): string {
    return `${versionOf(record) ?? ""}${this.fieldLevel ? ` ${JSON.stringify(versionsOf(record))}` : ""}`;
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

  /**
   * Pull remote changes (merging by conflict policy) then push the local outbox. One at a time: two would
   * share a cursor, and push the same edits. Calls made while one waits for its turn come down to that one. Writes
   * saved and not persisted when it is called are persisted first; those made later wait for a persist.
   */
  async reconcile(ctx: Context): Promise<void> {
    const persisted = this.waiting.length ? flushQueued(this, ctx) : undefined;
    persisted?.catch(() => undefined); // reported below, once the reconciles before this are done
    const run = this.next && sameValue(this.next.ctx as unknown as JsonValue, ctx as unknown as JsonValue) ? this.next : this.queueReconcile(ctx);
    if (persisted) run.persists.push(persisted);
    try {
      await run.done;
    } finally {
      await persisted;
      await Promise.all(run.heard);
    }
  }

  private queueReconcile(ctx: Context): NonNullable<SyncBackend["next"]> {
    // The calls of `onConflict` and `onUniqueConflict` are waited for outside of the queue, so one may reconcile itself.
    const heard: Array<Promise<void>> = [];
    const persists: Array<Promise<unknown>> = [];
    const done = this.reconciling.then(async () => {
      if (this.next === run) this.next = null;
      await Promise.allSettled(persists); // one that failed is told to who called for it
      await this.assertSchemaCompatible(ctx);
      try {
        await this.pull(ctx);
        await (this.based ? this.pushBased(ctx, heard) : this.push(ctx));
      } finally {
        await this.retryAside(ctx, heard); // the server's answers may have made room, and so may an edit made here offline
      }
      const [first, ...more] = this.untold.splice(0);
      if (first !== undefined) {
        const what = `${first}${more.length ? ` and ${more.length} more` : ""}`;
        throw new ObjectRepositoryError(`This device's store refuses what the server has: ${what}. All else is synced.`, "NOT_STORED");
      }
    });
    const run = { ctx, persists, done, heard };
    this.next = run;
    this.reconciling = done.catch(() => undefined);
    return run;
  }

  /** Ask the server, and give up on it where no answer comes in time (`SyncBackendOptions.requestTimeoutMs`). */
  private async ask<T>(what: string, request: () => Promise<T>, size = 0): Promise<T> {
    const ms = Math.round((this.requestTimeoutMs + size / PUSH_SPEED) * this.patience);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await (ms > MAX_TIMER
        ? request()
        : Promise.race([
            request(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new RemoteError("TIMEOUT", `TIMEOUT: no answer to ${what} within ${ms}ms`)), ms);
            })
          ]));
      this.patience = 1;
      return answer;
    } catch (error) {
      if (isTimeout(error)) this.patience = Math.min(this.patience * 2, MAX_PATIENCE);
      throw error;
    } finally {
      clearTimeout(timer);
    }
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
    const verdict = await this.ask("handshake", () => this.remote.handshake!({ ...(this.schema ?? {}), features: SYNC_FEATURES }, ctx));
    // Only a *pass* is remembered. Caching a refusal would let the very next `reconcile` skip the
    // check and sync anyway — the refusal has to hold for the life of the session.
    if (!verdict.compatible) throw new SyncSchemaError(verdict.code, verdict.message);
    this.schemaChecked = true;
  }

  /** Pull pages until the remote says nothing more follows (a server caps each pull). */
  private async pull(ctx: Context): Promise<void> {
    // Based mode tells a record with local changes by its outbox entry, or as edited since this read.
    const unsent: Unsent = this.based ? await this.unsent(ctx) : new Map();
    if (this.pulledTo === undefined) {
      const state = await this.readLocal(STATE_MODEL, all(), ctx);
      this.readAside(state);
      this.takeSent(state);
      for (const { uuid } of state) {
        const row = String(uuid);
        if (row.startsWith(KEPT)) this.kept.add(row.slice(KEPT.length));
        else if (row.startsWith(COUNTED)) this.counted.add(row.slice(COUNTED.length));
        else if (row.startsWith(NAMED)) this.served.add(row.slice(NAMED.length));
      }
      this.pulledTo = String(state.find(({ uuid }) => uuid === PULLED)?.cursor ?? "");
    }
    if (this.startOver) this.cursor = null;
    for (let starts = 0; ; ) {
      const from = this.cursor;
      const { changes: page, cursor, hasMore, reset } = await this.askChanges(from, ctx);
      if (reset && !(from === null && this.startOver && this.named)) {
        this.named = new Set();
        if (this.fieldLevel) await this.exclusive(() => this.bringAll(ctx));
        if (from !== null) {
          if (++starts > MAX_STARTS) throw new Error("SyncBackend: the server keeps asking to start the pull over.");
          this.cursor = null;
          continue;
        }
      }
      if (from === null) this.startOver = false; // from here on, all of it comes
      // (With what a pull that starts over had named already: the server has had that, whatever its log says now.)
      if (from === null || !this.uncounted) this.uncounted = { all: from === null, named: new Set(this.uncounted?.named) };
      await this.exclusive(async () => this.takePage(await this.placed(page, ctx), unsent, from === null, ctx));
      this.cursor = cursor;
      if (hasMore && cursor !== from) continue;
      if (!this.startOver || ++starts > MAX_STARTS) break;
      this.cursor = null;
    }
    const uncounted = [...this.models].some((model) => !this.counted.has(model));
    if (this.named || this.cursor !== this.pulledTo || uncounted) await this.exclusive(() => this.pulled(ctx));
    this.uncounted = null;
  }

  /** The changes of a page but those of a model this store has no place for: one of them would keep all the others from it. */
  private async placed(changes: readonly SyncChange[], ctx: Context): Promise<readonly SyncChange[]> {
    for (const model of new Set(changes.map((change) => change.model))) {
      if (this.models.has(model) || this.strange.has(model) || isLocalOnly(model)) continue;
      const alike = [...this.derived.keys()].find((declared) => declared.toLowerCase() === model.toLowerCase());
      try {
        if (alike !== undefined) throw new Error(`to SQLite, "${alike}" is the same table`);
        keyOf(model, "");
        await this.localRecords([{ model, uuid: "" }], ctx);
      } catch (error) {
        if (!(await this.isRefusal(error, ctx))) throw error;
        this.strange.add(model);
        this.untold.push(`the records of ${JSON.stringify(model)} (${messageOf(error)})`);
      }
    }
    return this.strange.size ? changes.filter(({ model }) => !this.strange.has(model)) : changes;
  }

  /** One pull; of fewer changes after one that wasn't answered in time, and of more again with each that is. */
  private async askChanges(from: SyncCursor | null, ctx: Context): Promise<SyncPullResult> {
    const limit = this.pullLimit;
    const options = { ...(from === null ? { holds: this.pulledTo } : {}), ...(limit === undefined ? {} : { limit }) };
    try {
      const answer = await this.ask("pull", () => this.remote.pull(from, ctx, Object.keys(options).length ? options : undefined));
      if (limit !== undefined) this.pullLimit = limit * 2 < PULL_LIMIT ? limit * 2 : undefined;
      return answer;
    } catch (error) {
      if (isTimeout(error)) this.pullLimit = Math.max(1, Math.floor((limit ?? PULL_LIMIT) / 10));
      throw error;
    }
  }

  /**
   * A pull went to its end: remember how far. One that started over for the server also leaves here what the server no
   * longer has, which it must have had: so not what this replica has yet to push (a record held in a conflict is one),
   * nor what never got there, a record without a version or one the server refused (`KEPT`). A record hidden from this
   * client since goes too: nothing tells it from a removed one.
   */
  private async pulled(ctx: Context): Promise<void> {
    const uncounted = [...this.models].filter((model) => !this.counted.has(model));
    const gone: Array<{ key: string; model: string; uuid: string }> = [];
    const orphaned: string[] = [];
    const kept: string[] = [];
    const counted: string[] = [];
    /** The versions of what is still to be pushed. */
    const unsent = new Set<string>();
    if (this.named || uncounted.length) {
      const ours = new Set<string>();
      if (this.entryOf.size) await this.readUnknown(ctx);
      else await this.outbox(ctx);
      for (const { key, version } of this.entryOf.values()) {
        ours.add(key);
        unsent.add(version);
      }
      for (const { uuid } of await this.readLocal(STATE_MODEL, all(), ctx)) {
        if (String(uuid).startsWith(KEPT)) ours.add(String(uuid).slice(KEPT.length));
      }
      /** The synced records of a model here that `named` lacks, and that aren't known to be this replica's alone. */
      const missing = async (model: string, named: ReadonlySet<string>) =>
        (await this.readLocal(model, exists(VERSION_FIELD), ctx, [VERSION_FIELD]))
          .map((row) => ({ key: keyOf(model, String(row.uuid)), model, uuid: String(row.uuid) }))
          .filter(({ key }) => !named.has(key) && !ours.has(key));
      for (const model of uncounted) {
        const left = await missing(model, this.uncounted!.named);
        if (left.length && !this.uncounted!.all) {
          this.startOver = true; // defined since the log was read, with records from before: only all of it tells
          continue;
        }
        counted.push(model);
        // Unknown records of a model the server serves, it has removed, where its log has forgotten removals.
        if (!(this.named && this.served.has(model))) for (const { key } of left) kept.push(key);
      }
      const own = new Set(kept);
      if (this.named) {
        const lost: Array<{ key: string; model: string; uuid: string }> = [];
        for (const model of new Set([...this.counted, ...counted])) {
          for (const record of await missing(model, this.named)) if (!own.has(record.key)) lost.push(record);
        }
        const bases = this.based ? await this.bases(lost.map(({ key }) => key), ctx) : new Map<string, BaseRow>();
        for (const record of lost) (bases.get(record.key)?.held ? orphaned.push(record.key) : gone.push(record));
      }
    }
    const cursor = this.cursor;
    await this.write(() => {
      for (const { key, model, uuid } of gone) {
        this.drop(model, uuid, ctx);
        this.moving.delete(key);
        // (One that is being edited goes too, for that may come to nothing. If it doesn't, it makes the record again, from what it was.)
        if (this.based && this.unsettled.has(key)) this.moveBase(key, null, ctx);
        else if (this.based) this.drop(BASE_MODEL, key, ctx);
      }
      for (const key of orphaned) this.setBase(key, { version: null, held: true }, ctx);
      for (const [key, { change }] of this.named ? this.aside : []) {
        if (!this.named!.has(key) && !unsent.has(change.version)) this.setAside(key, null);
      }
      for (const key of kept) this.put(STATE_MODEL, { uuid: KEPT + key }, ctx);
      for (const model of counted) {
        this.put(STATE_MODEL, { uuid: COUNTED + model }, ctx);
        this.drop(STATE_MODEL, NAMED + model, ctx);
      }
      if (cursor !== null) this.put(STATE_MODEL, { uuid: PULLED, cursor }, ctx);
    }, ctx);
    for (const key of kept) this.kept.add(key);
    for (const model of counted) {
      this.counted.add(model);
      this.served.delete(model);
    }
    this.pulledTo = cursor ?? "";
    this.named = null;
  }

  /** The server names this record, or took it: what it says of it from now on counts here. */
  private isTheirs({ model, uuid }: Pick<SyncChange, "model" | "uuid">, ctx: Context): void {
    const key = keyOf(model, uuid);
    if (!this.retrying && !this.counted.has(model)) this.uncounted?.named.add(key);
    if (this.kept.delete(key)) this.drop(STATE_MODEL, KEPT + key, ctx);
  }

  /** Plain and field-level mode: merge a page of changes into the local records. */
  private async receiveAll(changes: readonly SyncChange[], ctx: Context): Promise<void> {
    if (!changes.length) return;
    const rows = await this.localRecords(changes, ctx);
    const isHere = (key: string): boolean => isLive(rows.get(key)) || this.aside.has(key);
    const removes = changes.some((change) => change.kind === "removed" && isHere(keyOfChange(change)));
    // One pushed from here whose answer was lost, in this session or one before, may be among them.
    const entries = this.knowsUnanswered ? undefined : await this.outbox(ctx);
    const isAnswered = changes.some(({ version }) => this.unanswered.has(version));
    const queued = this.named || this.retrying || isAnswered || removes ? grouped(entries ?? (await this.outbox(ctx))) : null;
    // Whether the server may have had what is removed: another tab may have pushed it (`unknownThere`).
    const isMade = (change: SyncChange) => change.kind === "removed" && queued?.get(keyOfChange(change))?.some((entry) => entry.insert);
    if (changes.some(isMade)) await this.readSent(ctx);
    this.passedOver.clear();
    const passOver = (key: string): void => {
      const row = rows.get(key);
      if (rows.delete(key)) this.passedOver.set(key, row!);
    };
    if (this.retrying) {
      for (const [key, { over }] of this.aside) if (over !== undefined && versionOf(rows.get(key)) === over) passOver(key);
    } else if (this.named) {
      // Starting over: what the server has of a record is what its log now says, not that merged with what
      // was here of it, unless there is an edit of this replica's in it.
      for (const change of changes) {
        const key = keyOfChange(change);
        if (this.named.has(key)) continue;
        this.named.add(key);
        if (queued!.has(key)) continue;
        const waits = this.aside.get(key);
        if (waits) this.setAside(key, { ...waits, change, over: versionOf(rows.get(key)) ?? "" });
        passOver(key);
      }
    }
    await this.write(() => {
      for (const change of changes) {
        const key = keyOfChange(change);
        const entries = queued?.get(key) ?? [];
        // (What waited is no news of the log: an edit made here may be what waits.)
        if (!this.retrying && isOwn(entries, change.version)) {
          // Pushed from here, and the answer lost: the server has it, with those it was made from. What is done to the record
          // from here on in the log was done to it too, and pushing it again would undo that where the log forgets it. (One
          // with a lower stamp may still not have been there: another tab's, stored after the push had read what there was.)
          // (It may lack a field of what is queued here: one hidden from this client, or that a migration has made since. Which it is,
          // it doesn't say. The answer to the next edit names a hidden one.)
          const isPushed = (entry: OutboxEntry): boolean => {
            const { version } = entry.change;
            return version === change.version ? this.isWhole(change, entry) : version < change.version && isIn(change, entry.change);
          };
          this.dropEntries(entries.filter(isPushed), ctx);
          queued!.set(key, entries.filter((entry) => !isPushed(entry)));
        }
        const isTaken = this.receive(change, rows, queued, ctx);
        if (!this.retrying || this.putOver(change, queued!.get(key), rows, ctx) || isTaken) continue;
        this.setAside(key, null); // what is here has overtaken it
        // An edit here beats a removal that waited, and with it what the record was before: only the log has that.
        this.startOver ||= this.fieldLevel && change.kind === "removed";
      }
      this.passedOver.clear();
    }, ctx);
  }

  /**
   * What is queued of a record (`entries`) counts over what `waited` of it, too. The copy here has it already, unless that was
   * a refused edit's and has gone with it. False where there is nothing to add.
   */
  private putOver(waited: SyncChange, entries: readonly OutboxEntry[] = [], rows: Rows, ctx: Context): boolean {
    if (!entries.length) return false;
    const local = rows.get(keyOfChange(waited));
    const next = applyChange(local, together(latestOf(entries), entries), this.fieldLevel, this.conflict);
    if (!next) return false;
    this.replace(waited.model, waited.uuid, next, rows, ctx, waited);
    this.startOver ||= this.fieldLevel && revives(local, next);
    return true;
  }

  /** Whether the server has all of a queued change by what it logged of it: not what that was given since (`bringAlong`, `bringAll`). */
  private isWhole(logged: SyncChange, { uuid, change }: OutboxEntry): boolean {
    const versions = logged.fieldVersions ?? {};
    return !this.brought.has(uuid) && Object.entries(change.fieldVersions ?? {}).every(([field, at]) => at <= (fieldOf(versions, field) ?? ""));
  }

  /** `local.query` of a model of this layer's, or of records by a filter of its own. */
  private readLocal(model: string, where: { serialize(): QueryPlan["where"] }, ctx: Context, project?: string[]): Promise<JsonObject[]> {
    return this.local.query({ model, where: where.serialize(), order: [], paging: { start: 0 }, ...(project ? { project } : {}) }, ctx);
  }

  /** The local records these name, by key: a `uuid IN (…)` per model rather than a query each. */
  private async localRecords(named: ReadonlyArray<{ model: string; uuid: Uuid }>, ctx: Context, project?: string[]): Promise<Rows> {
    const byModel = new Map<string, Set<Uuid>>();
    for (const { model, uuid } of named) {
      const set = byModel.get(model);
      if (set) set.add(uuid);
      else byModel.set(model, new Set([uuid]));
    }
    const rows: Rows = new Map();
    for (const [model, set] of byModel) {
      if (isLocalOnly(model)) continue;
      const uuids = [...set];
      for (let at = 0; at < uuids.length; at += READ_CHUNK) {
        const chunk = await this.readLocal(model, inList("uuid", uuids.slice(at, at + READ_CHUNK)), ctx, project);
        for (const row of chunk) rows.set(keyOf(model, String(row.uuid)), row);
      }
    }
    return rows;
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
    const rows = await this.localRecords([...arriving.values()], ctx);
    const bases = await this.bases([...arriving.keys()], ctx);
    // What is here is neither what the server had nor what it has now: another tab's edit, perhaps.
    const strange = [...arriving].filter(([key, incoming]) => {
      const version = versionOf(rows.get(key));
      if (version === undefined || unsent.has(key) || this.isEdited(key)) return false;
      return version !== bases.get(key)?.version && version !== incoming.version;
    });
    if (strange.length) await this.noticeOthers(strange.map(([key]) => key), unsent, ctx);
    const isUnbased = (key: string) => (bases.get(key)?.version ?? null) === null;
    if ([...arriving].some(([key, incoming]) => incoming.kind === "removed" && unsent.has(key) && isUnbased(key))) await this.readSent(ctx);
    const taken: Array<[key: string, version: string]> = [];
    await this.write(() => {
      for (const change of changes) {
        const key = keyOfChange(change);
        if (isOwn(unsent.get(key), change.version)) this.setBase(key, { version: change.version, held: false, ...fieldsOf(bases.get(key)) }, ctx);
      }
      for (const [key, incoming] of arriving) {
        if (!this.retrying) this.named?.add(key);
        this.models.add(incoming.model);
        this.isTheirs(incoming, ctx);
        this.hlc.update(incoming.version);
        const base = bases.get(key);
        const aside = this.aside.get(key);
        // The server may have set more on one that was pushed from here, under its own version (`stamp`).
        // And what waits for a unique value may be of the version of the edit here that it didn't fit in place of.
        const isInPart = base?.isPart || this.retrying || isOwn(unsent.get(key), incoming.version);
        if (this.yields(unsent.get(key), incoming)) {
          this.dropEntries(unsent.get(key)!, ctx);
          unsent.delete(key);
        } else if (unsent.has(key) || this.isEdited(key)) {
          if (!this.retrying) this.deferred.set(key, incoming); // what waits goes on waiting for the push's answer
          // A record made here in place of one that was removed: from here on, made after that removal. Were it pushed
          // as one there has never been, a later removal of its own would look like this one.
          const unbased = isUnbased(key) && !base?.held;
          const carried = unsent.get(key)?.some(({ change }) => this.sent.has(change.version));
          if (incoming.kind === "removed" && unbased && !carried) this.setBase(key, { version: incoming.version, held: false }, ctx);
          continue;
        }
        this.deferred.delete(key);
        if (aside && !this.retrying) {
          if (incoming.version > aside.change.version) this.setAside(key, { ...aside, change: incoming });
          continue;
        }
        // From before what this copy was made from: what a push was answered with is on the log's way here too.
        const passed = base?.held || (base?.version && incoming.version < base.version);
        // By the version alone, but for those: where what is here of it differs, a migration of this store has reshaped the record since,
        // and the log has it as it was.
        const isHere = versionOf(rows.get(key)) === incoming.version && (!isInPart || hasAll(rows.get(key)!, incoming.record));
        if (passed || isHere) {
          this.setAside(key, null);
          if (!base?.held) this.foundHere(key, incoming, rows.get(key));
        } else this.storeTheirs(incoming, ctx);
        if (!passed && (base?.version !== incoming.version || base.isPart)) taken.push([key, incoming.version]);
      }
    }, ctx);
    const moved = taken.filter(([key]) => !this.aside.has(key));
    if (moved.length) await this.write(() => moved.forEach(([key, version]) => this.moveBase(key, version, ctx)), ctx);
  }

  /**
   * Look for edits of these records that another `SyncBackend` over the same store made since the outbox was read here
   * (a second tab of the application): from here on they count as edits made here. Resolves what is `stored` now, and the
   * records none of whose `known` entries is left, which the other has `settled` with the server.
   */
  private async noticeOthers(keys: readonly string[], known: Unsent, ctx: Context): Promise<{ stored: Unsent; settled: Set<string> }> {
    const asked = new Set(keys);
    const entries = await this.readUnknown(ctx, asked);
    const stored = grouped(entries.filter(({ change }) => asked.has(keyOfChange(change))));
    const settled = new Set<string>();
    for (const key of keys) {
      const before = new Set(known.get(key)?.map((entry) => entry.uuid));
      const now = stored.get(key) ?? [];
      const made = now.filter((entry) => !before.has(entry.uuid));
      if (made.length) this.edited.set(key, latestOf(made).version);
      else this.edited.delete(key); // one made here since, the other has settled, too
      if (now.length === made.length) settled.add(key);
    }
    return { stored, settled };
  }

  /** Whether a record was edited since the outbox was read (`unsent`), or is being edited. */
  private isEdited(key: string): boolean {
    return this.edited.has(key) || this.unsettled.has(key);
  }

  /** Whether the record was edited again after `change`, which a push carries, or is being edited. */
  private editedSince(change: SyncChange): boolean {
    return this.unsettled.has(keyOfChange(change)) || this.storedSince(change);
  }

  /**
   * Whether such an edit is stored. One that waits to be may come to nothing (it changes nothing, doesn't fit, is
   * discarded, or the application ends first), and nobody would put right then what was left as it is for it. It is laid
   * over what the server has once it is its turn (`apply`).
   */
  private storedSince(change: SyncChange): boolean {
    const latest = this.edited.get(keyOfChange(change));
    return latest !== undefined && latest !== change.version;
  }

  /**
   * Whether what is queued of a record is just a `create()` that gives way to one that is there
   * (`onConflict: "ignore"`), and there is one: the defaults a new device seeds aren't an edit to ask about.
   */
  private yields(entries: readonly OutboxEntry[] | undefined, theirs: SyncChange | null | undefined): boolean {
    if (entries?.length !== 1 || entries[0]!.insert !== "ignore" || !theirs || theirs.kind === "removed") return false;
    return !this.editedSince(entries[0]!.change);
  }

  /** Queue the server's change as the local record. */
  private storeTheirs(change: SyncChange, ctx: Context): void {
    const { model, uuid } = change;
    if (isLocalOnly(model)) return; // what a push is answered with may name another model than was pushed
    if (change.record) {
      const record = received(change);
      const stored = () => {
        this.setAside(keyOf(model, uuid), null);
        this.stored(keyOf(model, uuid), record);
      };
      this.queue.push({ kind: "save", model, record: this.withDerived(model, record), ctx, theirs: change, stored });
    } else if (change.kind === "removed") this.drop(model, uuid, ctx);
  }

  /** The outbox entries in the store. */
  private async outbox(ctx: Context): Promise<OutboxEntry[]> {
    const entries = (await this.readLocal(OUTBOX_MODEL, all(), ctx)) as unknown as OutboxEntry[];
    this.entryOf.clear();
    this.knowEntries(entries);
    if (!this.based && !this.knowsUnanswered) for (const { change } of entries) this.unanswered.add(change.version);
    this.knowsUnanswered = true;
    return entries;
  }

  private knowEntries(entries: readonly OutboxEntry[]): void {
    for (const { uuid, change } of entries) this.entryOf.set(uuid, { key: keyOfChange(change), version: change.version });
  }

  /**
   * Of the outbox, which may be long, the entries that weren't read here yet and those of the records `asked` for. `entryOf` then has
   * what is in the store, and only that.
   */
  private async readUnknown(ctx: Context, asked: ReadonlySet<string> = new Set()): Promise<OutboxEntry[]> {
    const plan: QueryPlan = { model: OUTBOX_MODEL, where: all().serialize(), order: [], paging: { start: 0 } };
    const uuids = new Set(await this.local.queryUuids(plan, ctx));
    for (const uuid of [...this.entryOf.keys()]) if (!uuids.has(uuid)) this.entryOf.delete(uuid);
    const wanted = [...uuids].filter((uuid) => !this.entryOf.has(uuid) || asked.has(this.entryOf.get(uuid)!.key));
    const entries: OutboxEntry[] = [];
    for (let at = 0; at < wanted.length; at += READ_CHUNK) {
      const rows = await this.readLocal(OUTBOX_MODEL, inList("uuid", wanted.slice(at, at + READ_CHUNK)), ctx);
      entries.push(...(rows as unknown as OutboxEntry[]));
    }
    this.knowEntries(entries);
    return entries;
  }

  private dropEntries(entries: readonly OutboxEntry[], ctx: Context): void {
    for (const { uuid } of entries) this.drop(OUTBOX_MODEL, uuid, ctx);
  }

  /** Every local change still to push. From here on, `edited` has those stored since. */
  private unsent(ctx: Context): Promise<Unsent> {
    return this.exclusive(async () => {
      if (this.based) await this.readyBases(ctx);
      this.edited.clear();
      const moved = [...this.moving].filter(([key, { writes }]) => !writes.some((write) => this.unsettled.get(key)?.has(write)));
      const move = (): void => moved.forEach(([key, { version }]) => this.setBase(key, { version, held: false }, ctx));
      if (moved.length) await this.write(move, ctx);
      await flushQueued(this.local, ctx);
      return grouped(await this.outbox(ctx));
    });
  }

  /** The stored bases of these records, by key. */
  private async bases(keys: readonly string[], ctx: Context): Promise<Map<string, BaseRow>> {
    const out = new Map<string, BaseRow>();
    for (let at = 0; at < keys.length; at += READ_CHUNK) {
      const rows = await this.readLocal(BASE_MODEL, inList("uuid", keys.slice(at, at + READ_CHUNK)), ctx);
      for (const row of rows) out.set(String(row.uuid), row as unknown as BaseRow);
    }
    return out;
  }

  /**
   * Bring the bases a build up to 3.0.0-rc.9 stored (under `model\0uuid`) to the keys used now, once a session: one
   * may have opened the store since the last (a release rolled back, a tab still open), and what it knew then, a
   * conflict it opened say, is newer than what is here under our keys. A SQLite store cut its keys at the NUL, so all of a
   * model's records share one row there: nothing can be told from it, and a pull gives the records their bases again.
   */
  private async readyBases(ctx: Context): Promise<void> {
    if (this.basesReady) return;
    const old = (await this.readLocal(BASE_MODEL, all(), ctx)).filter(({ uuid }) => String(uuid).includes("\0") || !String(uuid).includes("/"));
    if (old.length) {
      await this.write(() => {
        for (const row of old) {
          const [model, uuid] = String(row.uuid).split("\0");
          this.drop(BASE_MODEL, String(row.uuid), ctx);
          if (uuid !== undefined) this.put(BASE_MODEL, { ...row, uuid: keyOf(model!, uuid) }, ctx);
        }
      }, ctx);
    }
    this.basesReady = true;
  }

  private setBase(key: string, base: Omit<BaseRow, "uuid">, ctx: Context): void {
    this.moving.delete(key);
    this.put(BASE_MODEL, { uuid: key, ...base } as unknown as JsonObject, ctx);
  }

  /** The server's `version` of a record is stored here, so its base moves there; not yet where it is being edited (`moving`). */
  private moveBase(key: string, version: string | null, ctx: Context): void {
    const writes = this.unsettled.get(key);
    if (writes) this.moving.set(key, { version, writes: [...writes] });
    else this.setBase(key, { version, held: false }, ctx);
  }

  /** Per record, the latest of its queued changes. Each holds the whole record, with what the ones before changed. */
  private async latestQueued(entriesOf: Unsent, ctx: Context): Promise<SyncChange[]> {
    // The stored record tells which that is. The stamps may not, on edits a build up to 3.0.0-rc.9 queued: a
    // clock set back between two sessions stamped the later edit lower. Nor do they where two tabs with one `nodeId` have made
    // two edits in one millisecond: the record then has the field versions of the last.
    const several = [...entriesOf.values()].filter((entries) => entries.length > 1).map((entries) => entries[0]!.change);
    const rows = await this.localRecords(several, ctx, [VERSION_FIELD, FIELD_VERSIONS_FIELD]);
    return [...entriesOf].map(([key, entries]) => {
      const row = rows.get(key);
      const changes = entries.map((entry) => entry.change).filter((change) => change.version === versionOf(row));
      const isIts = (change: SyncChange): boolean => sameValue(change.fieldVersions ?? {}, versionsOf(row!));
      return (changes.length > 1 ? changes.find(isIts) : undefined) ?? changes[0] ?? latestOf(entries);
    });
  }

  /**
   * Push these changes in chunks a server takes, `settled` storing each answer before the next goes. One the
   * server finds too large is cut in half and goes again, and so do the later ones. A record too large by
   * itself is passed over and stays in the outbox: resolves the error to report once the others are through. A
   * server that takes a push as a whole or not at all gets everything in one. `isNew`: whether the record was made here
   * and the server isn't known to have it. `part`: these aren't all there is.
   */
  private async send(
    changes: readonly SyncChange[],
    ctx: Context,
    isNew: (change: SyncChange) => boolean,
    settled: (chunk: readonly SyncChange[], answer: SyncPushResult) => Promise<void>,
    part = false
  ): Promise<Error | null> {
    const tooLarge: SyncChange[] = [];
    let refusal: Error | null = null;
    let whole = this.remote.atomic?.(ctx) ?? false;
    for (let at = 0; at < changes.length; ) {
      const chunk: SyncChange[] = [];
      let size = 0;
      while (at + chunk.length < changes.length && (whole || chunk.length < this.pushChunk)) {
        const change = changes[at + chunk.length]!;
        const more = JSON.stringify(change).length;
        if (chunk.length && size + more > this.pushSize && !whole) break;
        chunk.push(change);
        size += more;
      }
      const noted = await this.noteSent(chunk.filter(isNew), ctx);
      let answer: SyncPushResult;
      try {
        const inPart = part || chunk.length < changes.length;
        const push = () => (inPart ? this.remote.push(chunk, ctx, { part: true }) : this.remote.push(chunk, ctx));
        answer = await this.ask("push", () => push().catch(answerRefused), size);
      } catch (error) {
        if (noted.size && (isAtomic(error) || isTooLarge(error))) await this.dropSent(noted, ctx); // answered: it has none of them
        if (isAtomic(error) && !part && !whole) {
          whole = true;
          continue;
        }
        if (isTooLarge(error) && whole) {
          const why = `The server takes a push as a whole or not at all, and these ${changes.length} changes are too much for one`;
          throw new RemoteError("PAYLOAD_TOO_LARGE", `${why}: ${(error as Error).message} None was pushed; all are kept to push.`);
        }
        if (!isTooLarge(error)) {
          if (!isAtomic(error)) for (const { version } of chunk) this.unanswered.add(version);
          // A connection cut or timed out may be what a large push comes to: the next one carries less.
          const broke = !(error instanceof ObjectRepositoryError) || error.code === "TIMEOUT";
          if (broke && chunk.length > 1) this.pushSize = Math.max(MIN_PUSH_SIZE, Math.floor(size / 2));
          throw error;
        }
        if (chunk.length > 1) {
          if ((error as { code?: unknown }).code === "TOO_MANY_CHANGES") this.pushChunk = Math.floor(chunk.length / 2);
          else this.pushSize = Math.floor(size / 2);
          continue;
        }
        tooLarge.push(chunk[0]!);
        refusal = error as Error;
        at += 1;
        continue;
      }
      this.answered = noted;
      for (const { version } of chunk) this.unanswered.delete(version);
      try {
        await settled(chunk, answer);
      } finally {
        this.answered = new Set();
      }
      at += chunk.length;
    }
    if (!refusal) return null;
    const [{ model, uuid }] = tooLarge as [SyncChange];
    const kept = `${model} ${JSON.stringify(uuid)}${tooLarge.length > 1 ? ` and ${tooLarge.length - 1} more` : ""}`;
    return new RemoteError("PAYLOAD_TOO_LARGE", `${refusal.message} Not pushed, and kept to push: ${kept}.`);
  }

  /**
   * Note these as sent (`SENT`), before they are: neither a lost answer nor the end of the process leaves a record
   * the server may have to pass for one it can't. Those not noted before are returned.
   */
  private async noteSent(changes: readonly SyncChange[], ctx: Context): Promise<Set<string>> {
    const first = new Set(changes.map((change) => change.version).filter((version) => !this.sent.has(version)));
    if (!first.size) return first;
    const row = SENT + generateUuid();
    await this.exclusive(() => this.write(() => this.put(STATE_MODEL, { uuid: row, versions: [...first] }, ctx), ctx));
    for (const version of first) this.sent.set(version, row);
    return first;
  }

  /** Read again what is noted as sent (`SENT`): another tab notes what it pushes as well. */
  private async readSent(ctx: Context): Promise<void> {
    this.takeSent(await this.readLocal(STATE_MODEL, all(), ctx));
  }

  private takeSent(rows: readonly JsonObject[]): void {
    for (const { uuid, versions } of rows) {
      if (String(uuid).startsWith(SENT)) for (const version of versions as string[]) this.sent.set(version, String(uuid));
    }
  }

  /** Forget what was noted of changes that aren't in the outbox any more: they were answered. */
  private async forgetSent(unsent: Unsent, ctx: Context): Promise<void> {
    if (!this.sent.size && !this.unanswered.size) return;
    const queued = new Set([...unsent.values()].flat().map((entry) => entry.change.version));
    for (const version of this.unanswered) if (!queued.has(version)) this.unanswered.delete(version);
    await this.dropSent([...this.sent.keys()].filter((version) => !queued.has(version)), ctx);
  }

  private async dropSent(versions: Iterable<string>, ctx: Context): Promise<void> {
    const rows = new Set<string>();
    for (const version of versions) {
      rows.add(this.sent.get(version)!);
      this.sent.delete(version);
    }
    for (const row of this.sent.values()) rows.delete(row);
    if (rows.size) await this.exclusive(() => this.write(() => rows.forEach((row) => this.drop(STATE_MODEL, row, ctx)), ctx));
  }

  /** Whether the server may have this change, or one the record's later ones were made from: a push of it wasn't answered. */
  private inDoubt = (change: SyncChange): boolean => this.sent.has(change.version) && !this.answered.has(change.version);

  /**
   * The latest change of a record that was made here (`create()`) and that whoever made this `removal` didn't know of: no
   * push has carried it to the server, or only under a later stamp than the removal has. That is of an earlier record of
   * its uuid then, and says nothing about this one. (Without a `removal`: no push has carried it.)
   */
  private unknownThere(entries: readonly OutboxEntry[] | undefined, removal?: SyncChange): SyncChange | undefined {
    const since = sinceMade(entries).map((entry) => entry.change);
    const latest = since[since.length - 1];
    const isKnown = (change: SyncChange): boolean => this.inDoubt(change) && !(removal && change.version > removal.version);
    return latest?.kind === "saved" && !since.some(isKnown) ? latest : undefined;
  }

  /**
   * Based mode: one change per record (its latest), each naming its base. Taken: the base moves to it.
   * Merged or restamped: the server's record replaces the local one. Refused as stale: the local copy
   * stays, held, with the server's version as its base, and `onConflict` hears of it. A record edited again
   * while the push was under way keeps that edit, to be pushed next from what it was made from.
   */
  private async pushBased(ctx: Context, heard: Array<Promise<void>>): Promise<void> {
    let entriesOf = await this.unsent(ctx);
    let latest = await this.latestQueued(entriesOf, ctx);
    let bases = await this.bases(latest.map(keyOfChange), ctx);
    const left: Unsent = new Map(entriesOf);
    const push = (changes: readonly SyncChange[], part: boolean): Promise<Error | null> => {
      const based = changes.map((change): SyncChange => {
        const base = bases.get(keyOfChange(change));
        return { ...change, base: base?.version ?? null, ...(base?.record !== undefined ? { baseRecord: base.record } : {}) };
      });
      return this.send(based, ctx, (change) => change.base === null, async (chunk, answer) => {
        for (const change of chunk) left.delete(keyOfChange(change));
        const stale = await this.exclusive(() => this.settleBased(chunk, answer, entriesOf, bases, ctx));
        for (const { change, rejection } of stale) {
          const key = keyOfChange(change);
          heard.push((await this.openConflict(change, rejection, entriesOf.get(key)!, bases.get(key), ctx)).hook);
        }
      }, part);
    };
    // A record whose push got no answer, and that was edited since: the server is asked for the change it may have, or
    // may still be getting, first. Were it only told of the edit, it would take one without a base for a new record,
    // though another device had removed this one meanwhile, and merge another with the change it was made from as
    // with somebody else's: what the edit took back of it would stay.
    const baseOf = (change: SyncChange): string | null => bases.get(keyOfChange(change))?.version ?? null;
    if (latest.some((change) => baseOf(change) === null && entriesOf.get(keyOfChange(change))!.length > 1)) await this.readSent(ctx);
    const toAsk = () => latest.flatMap((change) => {
      const key = keyOfChange(change);
      const base = baseOf(change);
      const doubted = (each: SyncChange): boolean =>
        base === null ? this.unanswered.has(each.version) || this.inDoubt(each) : this.unanswered.has(each.version) && each.version > base;
      const entries = entriesOf.get(key)!;
      const inDoubt = entries.map((entry) => entry.change).filter((each) => each !== change && doubted(each));
      if (!inDoubt.length) return [];
      const sent = inDoubt.reduce((a, b) => (b.version < a.version ? b : a));
      return [{ key, latest: change.version, sent, upTo: entries.filter((entry) => entry.change.version <= sent.version) }];
    });
    let whole = this.remote.atomic?.(ctx) ?? false; // or asked enough: the latest are pushed
    for (let rounds = 0, asked = toAsk(); asked.length && rounds < MAX_ASKS && !whole; rounds++, asked = toAsk()) {
      entriesOf = new Map(asked.map(({ key, upTo }) => [key, upTo]));
      for (const { key, latest: edit } of asked) this.edited.set(key, edit); // made since
      try {
        await push(asked.map(({ sent }) => sent), true);
      } catch (error) {
        // An answer that it can't take these, or takes no part of a push, isn't one to the edits made since: they may be
        // what sets it right, and it has none of these then.
        if (!isAnswer(error)) throw error;
        whole = true;
      }
      entriesOf = await this.unsent(ctx);
      latest = await this.latestQueued(entriesOf, ctx);
      bases = await this.bases(latest.map(keyOfChange), ctx);
    }
    left.clear();
    for (const [key, entries] of entriesOf) left.set(key, entries);
    await this.forgetSent(entriesOf, ctx);
    const tooLarge = await push(latest, false);
    // Passed over for an edit that was discarded since, or still ahead of what the push was answered.
    await this.exclusive(() => this.takeTheirs([...this.deferred.values()], left, ctx));
    if (tooLarge) throw tooLarge;
  }

  /** Store what a based push was answered; returns the changes refused as stale. */
  private async settleBased(
    chunk: readonly SyncChange[],
    answer: SyncPushResult,
    entriesOf: Unsent,
    bases: ReadonlyMap<string, BaseRow>,
    ctx: Context
  ): Promise<Array<{ change: SyncChange; rejection: SyncRejection }>> {
    const acknowledged = new Set(answer.acknowledged);
    const rejected = byKey(answer.rejected);
    const merged = byKey(answer.merged);
    const ignored = byKey(answer.ignored);
    const conflicts = byKey(answer.conflicts);
    const rows = await this.localRecords(chunk, ctx);
    // What is here isn't what was pushed: edited in another tab, or synced from there, answer and all. (Of one that is to go again
    // as it is here, also what that has stored since the record was read.)
    const isStrange = (change: SyncChange): boolean =>
      versionOf(rows.get(keyOfChange(change))) !== change.version || rejected.get(keyOfChange(change))?.code === "VERSION_AHEAD";
    // (Nor is a change to be told of twice whose hidden fields another tab has dropped.)
    const strange = chunk.filter((change) => !this.editedSince(change) && (isStrange(change) || ignored.has(keyOfChange(change))));
    const settled = strange.length ? (await this.noticeOthers(strange.map(keyOfChange), entriesOf, ctx)).settled : new Set<string>();
    const stale: Array<{ change: SyncChange; rejection: SyncRejection }> = [];
    // What each base moves to once the record it names is in the store (as in `takeTheirs`).
    const moves: Array<() => void> = [];
    const without: LeftOut[] = [];
    await this.write(() => {
      for (const change of chunk) {
        const key = keyOfChange(change);
        if (settled.has(key)) continue;
        const entries = entriesOf.get(key)!;
        const base = bases.get(key);
        const rejection = rejected.get(key);
        const merge = merged.get(key);
        const passed = this.deferred.get(key);
        // The server's log had moved on past this change already: it was pushed before, and the answer lost.
        if (!passed || rejection || passed.version <= (merge ?? change).version) this.deferred.delete(key);
        const yields = rejection?.code === "STALE_BASE" && this.yields(entries, rejection.current);
        if (rejection?.code === "STALE_BASE" && !yields) {
          // What it missed may be this client's own, stored by a push it had given up on: then it goes again, from there.
          const current = rejection.current?.version;
          if (current !== undefined && isOwn(entries, current)) this.setBase(key, { version: current, held: false, ...fieldsOf(base) }, ctx);
          else stale.push({ change, rejection });
          continue;
        }
        const winner = conflicts.get(key);
        // Then what is here stays, whatever becomes of that edit while this is stored. (Of what is refused, only one stored since does.)
        const edited = rejection ? this.storedSince(change) : this.editedSince(change);
        if (!rejection) this.isTheirs(change, ctx);
        if (rejection) {
          if (yields) this.storeTheirs(rejection.current!, ctx);
          else this.adoptRejected(rejection, change, rows, ctx, rejection.code === "VERSION_AHEAD" ? entries : []);
          // (Edited since, only that edit goes on, which has this one's.)
          if (rejection.code === "VERSION_AHEAD" && edited) this.setBase(key, { version: null, held: false, ...base, fields: setBy(entries, base) }, ctx);
          const current = rejection.current;
          // Refused for its stamp alone, the edit is queued again, from the same base.
          if (current !== undefined && rejection.code !== "VERSION_AHEAD") {
            if (current && edited) this.deferred.set(key, current);
            moves.push(() => {
              if (edited) return;
              // Where the server's doesn't fit yet, what is here is the refused edit, made from what it was made from.
              if (this.aside.has(key)) this.setBase(key, { version: change.base ?? null, held: false, ...(change.baseRecord !== undefined ? { record: change.baseRecord } : {}) }, ctx);
              else this.moveBase(key, current?.version ?? null, ctx);
            });
          }
        } else if (merge) {
          this.hlc.update(merge.version);
          if (!edited) this.storeTheirs(merge, ctx);
          const missed = merge.version !== change.version && merge.base !== change.base;
          moves.push(() => {
            if (!missed) return this.setBase(key, { version: merge.version, held: false, ...(edited ? { isPart: true } : {}) }, ctx);
            // What is here, or an edit made since is of, is the change as pushed, without what the server merged into it.
            const stays = edited || this.aside.has(key);
            const record = change.kind === "removed" ? null : (change.record ?? null);
            if (stays || this.editedSince(change)) this.setBase(key, { version: change.version, held: false, record }, ctx);
            if (!stays) this.moveBase(key, merge.version, ctx);
          });
        } else if (winner) {
          // A target that doesn't compare and set answers last-write-wins conflicts: adopt the winner as such.
          if (edited) this.deferred.set(key, winner);
          else if (this.receive(winner, rows, new Map([[key, entries]]), ctx)) {
            moves.push(() => void (this.aside.has(key) || this.moveBase(key, winner.version, ctx)));
          }
        } else if (acknowledged.has(change.uuid)) {
          this.setBase(key, { version: change.version, held: false }, ctx);
          if ((this.aside.get(key)?.change.version ?? "") <= change.version) this.setAside(key, null); // the server has this in its place
        }
        // (What the server has made of it, stored above, is without them.)
        if (merge || acknowledged.has(change.uuid)) {
          without.push(...this.leaveOut(ignored.get(key), change, entries, base?.fields, merge ? undefined : rows.get(key), ctx));
        }
        if (rejection?.code !== "VERSION_AHEAD") this.dropEntries(entries, ctx);
      }
    }, ctx);
    if (moves.length) await this.write(() => moves.forEach((move) => move()), ctx);
    await this.tellIgnored(without, ctx);
    return stale;
  }

  /**
   * Hold a record whose push was refused as stale, and call `onConflict` (its call is what this returns).
   * Edits made since the push left didn't know of the conflict either, so they are part of it: all of the
   * record's queued changes go, `pushed` and those since, and only a save after the hook was called pushes from the
   * server's version.
   */
  private async openConflict(
    change: SyncChange,
    rejection: SyncRejection,
    pushed: readonly OutboxEntry[],
    base: BaseRow | undefined,
    ctx: Context
  ): Promise<{ hook: Promise<void> }> {
    const { model, uuid } = change;
    const key = keyOf(model, uuid);
    const theirs = rejection.current ?? null;
    if (theirs) this.hlc.update(theirs.version);
    for (;;) {
      // Those not persisted yet are stored now, those of a persist under way by it.
      if (this.waiting.some((write) => keyOf(write.model, String(write.record.uuid)) === key)) await flushQueued(this, ctx);
      const opened = await this.exclusive(async () => {
        const local = (await this.localRecords([change], ctx)).get(key);
        // (Edited in another tab, it is another record here than the one pushed …)
        const elsewhere = !this.editedSince(change) && versionOf(local) !== change.version;
        const again = elsewhere || this.editedSince(change);
        const entries = again ? (await this.outbox(ctx)).filter((entry) => keyOfChange(entry.change) === key) : pushed;
        // (… and where nothing of the push is left, that is the answer to the conflict, which was opened there.)
        if (elsewhere && !entries.some((entry) => pushed.some(({ uuid }) => uuid === entry.uuid))) return { hook: Promise.resolve() };
        if (this.unsettled.has(key)) return null; // edited again meanwhile
        // From the check above to the hook's call nothing else runs.
        const stored = this.write(() => {
          this.dropEntries(entries, ctx);
          this.setAside(key, null); // the application settles it from what the server has now
          const from = rejection.current === undefined && base?.record !== undefined ? { record: base.record } : {};
          const held = { held: true, ...from, fields: setBy(entries, base) };
          this.setBase(key, { version: (rejection.current === undefined ? base?.version : theirs?.version) ?? null, ...held }, ctx);
        }, ctx);
        this.edited.delete(key);
        let hook: void | Promise<void> = undefined;
        try {
          hook = this.onConflict?.({ model, uuid, local: isLive(local) ? withoutDerived(local!) : null, theirs });
        } catch {
          // a notification hook must not stop the sync
        }
        const settled = Promise.resolve(hook).catch(() => undefined);
        await stored;
        return { hook: settled };
      });
      if (opened) return opened;
    }
  }

  /**
   * Plain and field-level mode: push what is queued. What is to go again then goes at once: until it does, others have a record
   * that is mixed with the one before it, or lacks something. Each of a record's edits may be refused by itself, and the rest be
   * to go again after that. The next `reconcile` goes on once that settles nothing more.
   */
  private async push(ctx: Context): Promise<void> {
    let tooLarge: Error | null = null;
    let again = true;
    for (let round = 0, before = 0; again; round++) {
      const entriesOf = await this.unsent(ctx);
      const left = [...entriesOf.values()].reduce((sum, entries) => sum + entries.length, 0);
      if (round > 1 && left >= before) break;
      before = left;
      await this.forgetSent(entriesOf, ctx);
      const pushed = await this.pushLatest(entriesOf, ctx);
      again = pushed.again;
      tooLarge = pushed.tooLarge ?? tooLarge;
    }
    if (tooLarge) throw tooLarge;
  }

  /** Push the latest of the queued changes of each record, and the ones before where the server refuses that. */
  private async pushLatest(entriesOf: Unsent, ctx: Context): Promise<{ again: boolean; tooLarge: Error | null }> {
    let tooLarge: Error | null = null;
    /** Whether there is something to push again: a record made anew, or what an edit has brought along. */
    let again = false;
    /** The last change refused of each record that has earlier ones to go on their own. */
    const refused = new Map<string, { change: SyncChange; rejection: SyncRejection }>();
    for (let first = true; entriesOf.size; first = false) {
      // An edit the server refuses doesn't stand for the ones before it: those then go on their own. Not where a push
      // is all or nothing: without the rest of what they were made with, they would be a part of it.
      const isWhole = this.remote.atomic?.(ctx) ?? false;
      const earlier: Unsent = new Map();
      const sending = entriesOf;
      const latest = byKey(await this.latestQueued(sending, ctx));
      const settle = (chunk: readonly SyncChange[], answer: SyncPushResult) =>
        this.exclusive(async () => {
          const rows = await this.localRecords(chunk, ctx);
          const [pushed, rejected, ignored] = [byKey(chunk), byKey(answer.rejected), byKey(answer.ignored)];
          const isUndone = [...rejected.values()].some(({ code }) => code === "NOT_APPLIED");
          // What was done to those records while the push was under way counts, and what another tab has settled is.
          const isAsked = rejected.size > 0 || ignored.size > 0 || answer.conflicts.some((change) => change.kind === "removed");
          const queued = isAsked ? (await this.noticeOthers([...pushed.keys()], sending, ctx)).stored : sending;
          const isAnew = (removal: SyncChange): boolean => {
            const own = this.unknownThere(queued.get(keyOfChange(removal)), removal);
            return own !== undefined && isUnaware(own, removal);
          };
          /** The records whose removal the server didn't take, though it isn't a refusal to tell of: they are removed. */
          const removed = new Set<string>();
          this.brought.clear();
          const without: LeftOut[] = [];
          await this.write(() => {
            // The remote rejected some in favour of a newer version: adopt it locally.
            for (const conflict of answer.conflicts) {
              const change = pushed.get(keyOfChange(conflict));
              const isOlder = conflict.kind === "removed" && change !== undefined && conflict.version < change.version;
              if (isOlder && change.kind === "removed") {
                // It isn't this user's to remove once more. Nobody else hears of that removal, so what is made anew under
                // the uuid may be older: the one the server has takes its place.
                const stands = withTombstone(conflict);
                removed.add(keyOfChange(change));
                if (!this.storedSince(change)) this.replace(change.model, change.uuid, received(stands), rows, ctx, stands);
                continue;
              }
              again ||= conflict.kind === "removed" && isAnew(conflict);
              this.receive(conflict, rows, queued, ctx, { isTold: isOlder });
            }
            again ||= this.brought.size > 0;
            for (const change of chunk) {
              const key = keyOfChange(change);
              let settled = sending.get(key)!;
              const rejection = rejected.get(key);
              const removal = rejection?.current?.kind === "removed" ? rejection.current : undefined;
              const isAlone = !rejection || rejection.code === "VERSION_AHEAD" || isUndone || isWhole;
              const left = new Set(isAlone ? [] : queued.get(key)?.map((entry) => entry.uuid));
              // The one refused is that with its version. (Two may have it, from two tabs with one `nodeId` in one millisecond: then
              // the one that the record here is of. That alone doesn't tell: it may be the earlier one of two tabs, stored last.)
              const isIt = ({ change: queued }: OutboxEntry): boolean =>
                queued.version === change.version && (latest.get(key)!.version !== change.version || queued === latest.get(key));
              const others = settled.filter((entry) => !isIt(entry) && left.has(entry.uuid));
              const isOfRemoved = rejection?.code === "FORBIDDEN" && removal && this.fieldLevel && !isUndone && isAnew(removal);
              if (isOfRemoved && this.receive(removal, rows, queued, ctx, { isRefused: true })) {
                // Refused as an edit of what somebody else had removed. A record made here isn't that one, and goes as what it is.
                again = true;
                settled = settled.filter((entry) => !others.includes(entry)); // refused as that too, it leaves them to go
              } else if (rejection) {
                const isAhead = rejection.code === "VERSION_AHEAD";
                if (isAhead) settled = []; // they stay, under new stamps, as does what was made meanwhile
                this.adoptRejected(rejection, change, rows, ctx, isAhead ? (queued.get(key) ?? []) : others);
                if (others.length) {
                  settled = settled.filter((entry) => !others.includes(entry));
                  earlier.set(key, others);
                  refused.set(key, { change, rejection });
                }
              } else {
                this.isTheirs(change, ctx);
                if (!first && !removed.has(key)) this.receive(change, rows, null, ctx); // its refused successor was taken back here
              }
              // Pushed or superseded: either way resolved.
              const done = settled.filter((entry) => !this.brought.has(entry.uuid));
              this.dropEntries(done, ctx);
              // (What goes again is answered again. What another tab has settled, that one has told of.)
              const isThere = ({ uuid }: OutboxEntry): boolean => !!queued.get(key)?.some((entry) => entry.uuid === uuid);
              if (!rejection) without.push(...this.leaveOut(ignored.get(key), change, done.filter(isThere), [], rows.get(key), ctx));
            }
          }, ctx);
          await this.tellIgnored(without, ctx);
        });
      try {
        const isNew = (change: SyncChange) => sending.get(keyOfChange(change))!.some((entry) => entry.insert);
        const changes = [...latest].map(([key, change]) => together(change, sending.get(key)!));
        const failed = await this.send(changes, ctx, isNew, settle, !first);
        tooLarge ??= failed;
      } catch (error) {
        if (first || !isAtomic(error)) throw error;
        // The server takes no part of what there was: these went with what it refused, and what it has takes their place too.
        await this.exclusive(async () => {
          const rows = await this.localRecords([...refused.values()].map(({ change }) => change), ctx);
          await this.write(() => {
            for (const [key, entries] of sending) {
              const { change, rejection } = refused.get(key)!;
              this.takeBack(rejection, change, rows, ctx);
              this.dropEntries(entries, ctx);
            }
          }, ctx);
        });
      }
      entriesOf = earlier;
    }
    return { again, tooLarge };
  }

  /**
   * Queue what a change the server refused leaves here (`takeBack`), or the edit again where only its stamp was refused
   * (`stampAnew`; `entries`: see there). Then `onRejected` hears of it.
   */
  private adoptRejected(rejection: SyncRejection, change: SyncChange, rows: Rows, ctx: Context, entries: readonly OutboxEntry[]): void {
    if (rejection.code === "VERSION_AHEAD") this.stampAnew(rejection, change, rows, ctx, entries);
    else {
      this.takeBack(rejection, change, rows, ctx, entries);
      if (!this.fieldLevel && change.record) {
        const theirs = rejection.current?.record ?? {};
        const differs = (field: string): boolean => isData(field) && !sameField(theirs, change.record!, field);
        this.refusedIn.set(keyOfChange(change), Object.keys({ ...theirs, ...change.record }).filter(differs));
      }
    }
    notify(() => this.onRejected?.({ ...rejection, local: change.kind === "saved" ? { ...change.record } : null }));
  }

  /**
   * In a `write`: the server took `change` without some fields, which its policy hides from this client (`ignored`). They go from the
   * copy here too, `local`, or each later edit brought them along again, and one that was changed here would outlast what the server
   * has of it. Not where the record was edited since, or something of the server's waits that has to go first: then the answer to the
   * next edit names them once more. `pushed`: the edits it was. `before`: see `BaseRow.fields`. `tellIgnored` takes what this answers.
   */
  private leaveOut(
    ignored: SyncIgnored | undefined, change: SyncChange, pushed: readonly OutboxEntry[], before: readonly string[] = [],
    local: JsonObject | undefined, ctx: Context
  ): LeftOut[] {
    const { record, fieldVersions = {} } = change;
    if (!record || change.kind === "removed" || !Array.isArray(ignored?.fields)) return [];
    const names = ignored.fields.filter((name) => isData(name) && (hasField(record, name) || hasField(fieldVersions, name)));
    if (!names.length) return [];
    // (The value may be another device's by now, which has come over the one that was set here.)
    const isSetBy = (name: string, { fields, change: own }: OutboxEntry): boolean =>
      (!fields || fields.includes(name)) && sameField(own.record ?? {}, record, name);
    const changed = names.filter((name) => before.includes(name) || pushed.some((entry) => isSetBy(name, entry)));
    const left: LeftOut = { change, record, names, changed, isDone: false };
    this.dropHidden(left, local, ctx);
    return [left];
  }

  /** In a `write`: take the hidden fields of a change out of the record here (`local`), as far as they are still as they were pushed. */
  private dropHidden(left: LeftOut, local: JsonObject | undefined, ctx: Context): void {
    const { change, record, names } = left;
    const key = keyOfChange(change);
    // (Another tab may have made a new edit of the record, or stored what the server has by now.)
    const isIts = isLive(local) && (this.fieldLevel || versionOf(local) === change.version);
    const stamps = isIts ? versionsOf(local!) : {};
    const isHere = (name: string): boolean => (hasField(local!, name) || hasField(stamps, name)) && sameField(local!, record, name);
    const gone = isIts && !this.editedSince(change) && !this.aside.has(key) ? names.filter(isHere) : [];
    left.isDone = !gone.length;
    if (left.isDone) return;
    const next = withFields(local!, {}, gone);
    if (this.fieldLevel) next[FIELD_VERSIONS_FIELD] = Object.fromEntries(Object.entries(stamps).filter(([name]) => !gone.includes(name)));
    const dirty = [...withDerivedDirty(this.derived.get(change.model) ?? [], gone), ...(this.fieldLevel ? [FIELD_VERSIONS_FIELD] : [])];
    const stored = () => {
      this.stored(key, next);
      left.isDone = true;
    };
    const row = this.withDerived(change.model, next);
    this.queue.push({ kind: "save", model: change.model, record: row, ctx, dirty, stored, isOptional: true });
  }

  /**
   * The answer is stored: `onIgnored` hears of the hidden fields that the user had changed. Where the store refused to take them out
   * of the records along with the rest, it is asked once more for each by itself. One it doesn't take then stays as it is until the
   * next edit: a unique index, say, leaves out the records that have the field.
   */
  private async tellIgnored(leftOut: readonly LeftOut[], ctx: Context): Promise<void> {
    for (const { change: { model, uuid }, record, changed } of leftOut) {
      if (changed.length) notify(() => this.onIgnored?.({ model, uuid, fields: [...changed], local: { ...record } }));
    }
    const again = leftOut.filter(({ isDone }) => !isDone);
    const rows = again.length ? await this.localRecords(again.map(({ change }) => change), ctx) : new Map<string, JsonObject>();
    for (const left of again) await this.write(() => this.dropHidden(left, rows.get(keyOfChange(left.change)), ctx), ctx);
  }

  /**
   * This replica's clock ran ahead of the server's. The edits are fine; their stamps aren't. Start the clock from real time again
   * and give the refused one, those queued after it, and those before it that are ahead too, new stamps past what the server has:
   * each its own, in their order, for the server may yet refuse one of them for what it says, and that is to leave the others. They
   * are refused again only while the device clock is still wrong, and never dropped, but for one that what others have done since
   * counts over: that stands (a stamp past what the server has would undo it). `queued`: all that is queued of the record.
   */
  private stampAnew(rejection: SyncRejection, change: SyncChange, rows: Rows, ctx: Context, queued: readonly OutboxEntry[]): void {
    const { model, uuid, current } = rejection;
    this.hlc.reset();
    if (this.based && this.storedSince(change)) return this.dropEntries(queued, ctx); // that one has all of it, and goes instead
    const now = this.hlc.after(current?.version);
    const isAhead = (at: string): boolean => at > now || hlcIsUnfit(at);
    const inOrder = inOrderMade(queued);
    const from = inOrder.findIndex((entry) => entry.change.version >= change.version || isAhead(entry.change.version));
    if (from < 0) return;
    // (Past those that keep theirs, too: one of them may be just past what the server has.)
    const kept = inOrder[from - 1]?.change.version;
    const first = kept === undefined || kept < now ? now : this.hlc.after(kept);
    const anew = new Map<string, string>();
    let version = first;
    for (const { change: { version: at } } of inOrder.slice(from)) {
      anew.set(at, version);
      version = this.hlc.after(version);
    }
    // One that is ahead and none of theirs is of an edit from before them. The others are fine, or aren't this replica's.
    const stampFor = (at: string): string => anew.get(at) ?? (isAhead(at) ? first : at);
    const again = (each: SyncChange): SyncChange => {
      const version = stampFor(each.version);
      if (each.kind === "removed") return removal(model, uuid, version);
      const versions = Object.entries(each.fieldVersions ?? {}).map(([field, at]) => [field, stampFor(at)]);
      return stamped(model, each.record!, version, each.fieldVersions && Object.fromEntries(versions));
    };
    // The server hasn't got them, so a record that was made here still was. (Not where an earlier push of it may have got there.)
    const isMade = this.unknownThere(queued) !== undefined;
    const key = keyOf(model, uuid);
    const local = rows.get(key);
    const own = new Set(queued.map((entry) => entry.change.version));
    const others = isMade || this.based || !local ? undefined : besides(changeOf(change, local), own);
    const left = inOrder.flatMap((entry, i): OutboxEntry[] => {
      if (i < from && (isMade || !entry.insert)) return [entry];
      this.drop(OUTBOX_MODEL, entry.uuid, ctx);
      const made = i < from || !others ? entry.change : this.withOthers(entry.change, others, own);
      if (!made) return [];
      const known = { ...(isMade && entry.insert ? { insert: entry.insert } : {}), ...(entry.fields ? { fields: entry.fields } : {}) };
      const next = { uuid: generateUuid(), change: again(made), ...known };
      this.put(OUTBOX_MODEL, next as unknown as JsonObject, ctx);
      return [next];
    });
    const aside = this.aside.get(key);
    // What waits here may be this record as it was made again (`makeAgain`), or be there in place of a refused edit.
    if (aside) {
      const over = aside.over === undefined ? {} : { over: stampFor(aside.over) };
      this.setAside(key, { ...aside, change: anew.has(aside.change.version) ? again(aside.change) : aside.change, ...over });
    }
    if (!local || !left.length) return;
    // With what another tab has stored since the record was read.
    const here = received(again(changeOf(change, local)));
    const next = applyChange(here, together(latestOf(left), left), this.fieldLevel, this.conflict) ?? here;
    this.startOver ||= this.fieldLevel && revives(here, next);
    rows.set(key, next);
    this.put(model, this.withDerived(model, next), ctx);
  }

  /**
   * A queued `change` with what `others` have done to the record since it was made, under its own version. `undefined` where nothing is
   * left of it, nor of the `own` ones it was made from: they have removed the record, or, of whole records, stored a later one.
   */
  private withOthers(change: SyncChange, others: SyncChange, own: ReadonlySet<string>): SyncChange | undefined {
    const next = applyChange(received(change), others, this.fieldLevel, this.conflict);
    if (next === undefined) return change;
    const stamps = isLive(next) && change.fieldVersions ? Object.values(versionsOf(next!)) : [];
    return stamps.some((at) => own.has(at)) ? { ...changeOf(change, next!), version: change.version } : undefined;
  }

  /**
   * Queue the server's version in place of the local one, whatever the clocks say (the refused edit will never be accepted),
   * or drop the local copy where the server has none this client may see. It is left alone where it was edited since: that
   * edit is still to be pushed. `earlier`: those before the refused one that are too now. They count here until they are
   * answered, as their push may not get through: a record that isn't here could be made once more meanwhile. (Also over
   * the removal of an earlier record of its uuid, if it was made here: the answer to its push then has it made again.)
   */
  private takeBack(rejection: SyncRejection, change: SyncChange, rows: Rows, ctx: Context, earlier: readonly OutboxEntry[] = []): void {
    const { model, uuid, current } = rejection;
    const key = keyOf(model, uuid);
    if (this.storedSince(change) || !uuid) return; // the newer edit is judged on its own
    if (current === undefined) {
      this.put(STATE_MODEL, { uuid: KEPT + key }, ctx);
      this.kept.add(key);
      return;
    }
    this.isTheirs(rejection, ctx);
    // Where the server has nothing for it this client may see, its copy goes too.
    const theirs = current ? applyChange(undefined, current, this.fieldLevel, this.conflict) ?? undefined : undefined;
    const own = current?.kind === "removed" ? this.unknownThere(earlier, current) : undefined;
    const left = earlier.length ? together(latestOf(earlier), earlier) : undefined;
    const ours = own ? received(own) : left && applyChange(theirs, left, this.fieldLevel, this.conflict);
    // Where the two don't fit here, what the server has waits by itself: what is queued comes over it again then (`receiveAll`).
    const adopted = current ?? (ours ? changeOf(change, ours) : undefined);
    this.replace(model, uuid, ours ?? theirs ?? null, rows, ctx, adopted, versionOf(rows.get(key)) ?? "");
    // Field by field, the server's latest change isn't all it has of the record.
    this.startOver ||= this.fieldLevel;
  }

  /** Queue `next` (`null`: none), which `theirs` makes of the local record, in place of what is there; `over`: see `Aside`. */
  private replace(model: string, uuid: Uuid, next: JsonObject | null, rows: Rows, ctx: Context, theirs?: SyncChange, over?: string): void {
    const key = keyOf(model, uuid);
    const local = rows.get(key) ?? this.passedOver.get(key);
    // A save made before this that doesn't say what it changed doesn't undo it (`Write.received`).
    const saves = [...(this.unsettled.get(key) ?? [])].filter((write) => write.kind === "save" && !write.dirty);
    const both = saves.length ? Object.keys({ ...local, ...next }).filter(isData) : [];
    const changed = both.filter((field) => !sameField(local ?? {}, next ?? {}, field));
    const stored = () => {
      this.setAside(key, null);
      this.stored(key, next);
      for (const write of saves) for (const field of changed) (write.received ??= new Set()).add(field);
    };
    if (next) {
      rows.set(key, next);
      this.queue.push({ kind: "save", model, record: this.withDerived(model, next), ctx, theirs, over, stored });
    } else {
      rows.delete(key);
      this.queue.push({ kind: "remove", model, record: { uuid }, ctx, stored });
    }
  }

  /**
   * Queue what a change from the server makes of the local record, if anything: false where the local one
   * stands. `queued` has the records' own changes still in the outbox, where they were read, and is given what is queued
   * here. `isTold`: a removal older than the change it answers, which counts for a record made anew alone; `isRefused`: one
   * that had such a record refused.
   */
  private receive(
    incoming: SyncChange,
    rows: Rows,
    queued: Unsent | null,
    ctx: Context,
    how: { isTold?: boolean; isRefused?: boolean } = {}
  ): boolean {
    const { model, uuid } = incoming;
    if (isLocalOnly(model)) return false; // a peer's bookkeeping is never ours to adopt
    this.models.add(model);
    this.isTheirs(incoming, ctx);
    this.hlc.update(incoming.version);
    const key = keyOf(model, uuid);
    const entries = queued?.get(key);
    const own = incoming.kind === "removed" ? this.unknownThere(entries, incoming) : undefined;
    const aside = this.aside.get(key);
    if (own && aside && !this.retrying && (aside.change.version <= incoming.version || isOwn(entries, aside.change.version))) {
      // What waits is of the record that was removed, and goes with it. So does a refused edit shown until then.
      const { over } = aside;
      this.setAside(key, null);
      if (over !== undefined && versionOf(rows.get(key)) === over) this.replace(model, uuid, received(own), rows, ctx, own, over);
    }
    if (this.takenAside(incoming)) return false;
    const local = rows.get(key);
    let next = how.isTold ? undefined : applyChange(local, incoming, this.fieldLevel, this.conflict);
    // Field by field, an edit since would else bring back what that record had, among what this one has.
    const mixes = own !== undefined && this.fieldLevel && isUnaware(own, incoming);
    if (next === undefined && mixes) next = applyChange(undefined, incoming, true, this.conflict) ?? null;
    if (next === undefined) {
      this.foundHere(key, incoming, local);
      if (this.fieldLevel && incoming.kind === "removed" && isLive(local) && !own) this.bringAlong(local!, entries, incoming, ctx);
      return false;
    }
    this.replace(model, uuid, next, rows, ctx, incoming);

    if (next && own) queued!.set(key, this.makeAgain(own, entries!, incoming, how.isRefused ?? false, rows, ctx));
    else this.startOver ||= this.fieldLevel && revives(local, next); // those from before the removal are in the server's log
    return true;
  }

  /**
   * A `removal`, stored here now, is of an earlier record of this uuid, unknown when the one here was created: that one
   * stays, as it was last changed (`own`), and goes as one made after that. What a pull has brought into it of the other
   * went with that. `isRefused`: the server hasn't got `own`. Resolves the record's entries.
   */
  private makeAgain(
    own: SyncChange,
    entries: readonly OutboxEntry[],
    removal: SyncChange,
    isRefused: boolean,
    rows: Rows,
    ctx: Context
  ): readonly OutboxEntry[] {
    const { model } = own;
    const mine = withoutOthers(own, entries, removal.version);
    const record = Object.fromEntries(Object.entries(mine.record!).filter(([name]) => !RESERVED.has(name)));
    const isUnseen = own.version.endsWith(hlcInPlace("", this.nodeId)) && !this.sent.has(own.version);
    const entry = isUnseen ? entries.find(({ change }) => change === own) : undefined;
    const insert = isRefused ? sinceMade(entries)[0]!.insert : undefined;
    const made = this.apply({ kind: "save", model, record: this.withDerived(model, record), ctx }, rows, { change: mine, entry, insert })!;
    return [...entries.filter((each) => each !== entry), { uuid: made.entry, change: made.change, insert }];
  }

  /**
   * Queued edits of `local` beat a removal, and bring the record back as they have it. The server may forget what it was
   * before the removal (`compact`), so they are to have what others wrote until then, which came here after they were made,
   * and not have what went by then: with an earlier removal, after which another device had made the record again.
   * (Not one that knows of the removal, nor what is older than one that it was made again after: that is of the record before.)
   */
  private bringAlong(local: JsonObject, entries: readonly OutboxEntry[] = [], removal: SyncChange, ctx: Context): void {
    const stands = versionsOf(local);
    for (const entry of entries) {
      const { record, fieldVersions, version } = entry.change;
      if (!isLive(record) || !fieldVersions || !isUnaware(entry.change, removal)) continue;
      const from = fieldOf(fieldVersions, TOMBSTONE_FIELD) ?? "";
      const isSince = (field: string): boolean => stands[field]! > (fieldOf(fieldVersions, field) ?? from) && stands[field]! < version;
      const since = Object.keys(stands).filter((field) => isData(field) && isSince(field));
      const isAnew = hasField(stands, TOMBSTONE_FIELD) && isSince(TOMBSTONE_FIELD);
      if (!since.length && !isAnew) continue;
      const next = { ...record! };
      const versions = { ...fieldVersions };
      if (isAnew) {
        versions[TOMBSTONE_FIELD] = stands[TOMBSTONE_FIELD]!;
        for (const field of Object.keys(versions)) {
          if (!isData(field) || versions[field]! >= stands[TOMBSTONE_FIELD]!) continue;
          delete versions[field];
          delete next[field];
        }
      }
      for (const field of since) {
        versions[field] = stands[field]!;
        if (hasField(local, field)) next[field] = local[field]!;
        else delete next[field];
      }
      const change = { ...entry.change, record: { ...next, [FIELD_VERSIONS_FIELD]: versions }, fieldVersions: versions };
      this.put(OUTBOX_MODEL, { ...entry, change } as unknown as JsonObject, ctx);
      this.brought.add(entry.uuid);
    }
  }

  /**
   * The server's log has forgotten records, so what is here of one may be gone from everywhere else, and what others wrote
   * to it after it was edited here with it. The edit goes with all there is of the record, as that stays here with it. But
   * one made here that the server never had is that alone, whatever the log had of an earlier one: all of it comes again.
   */
  private async bringAll(ctx: Context): Promise<void> {
    const queued = [...grouped(await this.outbox(ctx)).values()];
    if (!queued.length) return;
    const rows = await this.localRecords(queued.map((entries) => entries[0]!.change), ctx);
    await this.readSent(ctx);
    await this.write(() => {
      for (const entries of queued) {
        const local = rows.get(keyOfChange(entries[0]!.change));
        const change = latestOf(entries);
        if (!isLive(local) || !local![FIELD_VERSIONS_FIELD] || !isLive(change.record)) continue;
        const own = this.unknownThere(entries);
        if (own) {
          const mine = withoutOthers(own, entries);
          this.replace(own.model, own.uuid, received(mine), rows, ctx, mine, versionOf(local) ?? "");
          const entry = entries.find((each) => each.change === own)!;
          if (mine !== own) this.put(OUTBOX_MODEL, { ...entry, change: mine } as unknown as JsonObject, ctx);
          continue;
        }
        // Under its own version, unless something here is later: that is a change of its own then, just past that.
        const at = versionOf(local)!;
        const version = change.version === at ? at : hlcInPlace(at, this.nodeId);
        const entry = entries.find((each) => each.change.version === version) ?? { uuid: generateUuid() };
        const whole = changeOf(change, { ...withoutDerived(local!), [VERSION_FIELD]: version });
        this.put(OUTBOX_MODEL, { ...entry, change: whole } as unknown as JsonObject, ctx);
      }
    }, ctx);
  }

  private excludeTombstones<Plan extends { where: ExpressionNode }>(plan: Plan): Plan {
    // `not(eq)` rather than `neq`, which over a field with no column only the reference can tell from absent.
    const live = not(eq(TOMBSTONE_FIELD, true));
    const where = plan.where.type === "all" ? live : and(parse(plan.where), live);
    return { ...plan, where: where.serialize() };
  }
}

/** The migration steps that change what a record holds, or whether it is there. */
const SHAPING: ReadonlySet<MigrationOp["kind"]> = new Set([
  "renameField", "copyField", "addField", "dropField", "retypeField", "transform", "dropModel"
]);
/** What bringing a queued change to a new shape comes to. */
type Reshaped = "changed" | "dropped" | "same";

/** Whether two states of a record have one value of a field; null and absent are one. */
const sameField = (a: JsonObject, b: JsonObject, field: string): boolean => sameValue(fieldOf(a, field) ?? null, fieldOf(b, field) ?? null);

/** Whether a record has the fields that `of` has as they are there. */
const hasAll = (record: JsonObject, of: JsonObject = {}): boolean =>
  Object.keys(of).every((field) => !isData(field) || sameField(record, of, field));

/** Whether a change that was logged has what an earlier one of the record set itself, or newer. (Of whole records, the later has all.) */
function isIn({ fieldVersions: logged }: SyncChange, { fieldVersions = {}, version }: SyncChange): boolean {
  if (!logged) return true;
  const removal = fieldOf(logged, TOMBSTONE_FIELD) ?? "";
  return Object.entries(fieldVersions).every(([field, at]) => at !== version || at <= (fieldOf(logged, field) ?? removal));
}

const fieldsOf = (base: BaseRow | undefined): Pick<BaseRow, "fields"> => (base?.fields ? { fields: base.fields } : {});

/** The fields that these edits changed, and those dropped for them before (`BaseRow.fields`). */
function setBy(entries: readonly OutboxEntry[], base: BaseRow | undefined): string[] {
  const own = entries.flatMap(({ fields, change }) => fields ?? Object.keys(change.record ?? {}).filter(isData));
  return [...new Set([...(base?.fields ?? []), ...own])];
}

const latestOf = (entries: readonly OutboxEntry[]): SyncChange =>
  entries.map((entry) => entry.change).reduce((a, b) => (b.version > a.version ? b : a));

function grouped(entries: readonly OutboxEntry[]): Unsent {
  const out = new Map<string, OutboxEntry[]>();
  for (const entry of entries) {
    const key = keyOfChange(entry.change);
    const others = out.get(key);
    if (others) others.push(entry);
    else out.set(key, [entry]);
  }
  return out;
}

/** The queued changes of a record as they were made, one after the other. */
const inOrderMade = (entries: readonly OutboxEntry[]): OutboxEntry[] =>
  [...entries].sort((a, b) => (a.change.version < b.change.version ? -1 : 1));

/** The queued changes of a record from the last `create()` of it on, in order; none where it wasn't made here. */
function sinceMade(entries: readonly OutboxEntry[] = []): OutboxEntry[] {
  const inOrder = inOrderMade(entries);
  const made = inOrder.map((entry) => entry.insert !== undefined).lastIndexOf(true);
  return made < 0 ? [] : inOrder.slice(made);
}

/**
 * `own`, the latest of the queued changes of a record made here, without what a pull had brought by then of another one of its
 * uuid: its device shows the two as one, and the user may have gone on editing that. Such a field is as this record had it
 * last, or gone where it never had one. `before`: only those older. (Of a record synced as a whole nothing tells.)
 */
function withoutOthers(own: SyncChange, entries: readonly OutboxEntry[], before?: string): SyncChange {
  const since = sinceMade(entries);
  const latest = together(own, since);
  if (!latest.fieldVersions) return latest;
  // A field is this record's where it was made with that, or set by one of the changes since.
  const set = new Set([...Object.values(since[0]!.change.fieldVersions ?? {}), ...since.map(({ change }) => change.version)]);
  const isOthers = ([field, at]: [string, string]): boolean => isData(field) && !set.has(at) && (before === undefined || at < before);
  const others = Object.entries(latest.fieldVersions).filter(isOthers).map(([field]) => field);
  if (!others.length) return latest;
  const record = { ...latest.record! };
  const fieldVersions = { ...latest.fieldVersions };
  for (const field of others) {
    let [value, at]: [JsonValue | undefined, string | undefined] = [undefined, undefined];
    for (const { change } of since) {
      const stamp = fieldOf(change.fieldVersions ?? {}, field);
      if (stamp !== undefined && set.has(stamp) && stamp > (at ?? "")) [value, at] = [fieldOf(change.record!, field), stamp];
    }
    putField(record, field, value);
    putField(fieldVersions, field, at);
  }
  return { ...latest, record: { ...record, [FIELD_VERSIONS_FIELD]: fieldVersions }, fieldVersions };
}

/**
 * What of a record isn't of its device's `own` changes with these versions, which are still queued: `undefined` for nothing. Field by
 * field, all but the fields they set; a whole record, or a removal, is one of theirs or not.
 */
function besides(here: SyncChange, own: ReadonlySet<string>): SyncChange | undefined {
  if (!here.fieldVersions) return own.has(here.version) ? undefined : here;
  const theirs = Object.fromEntries(Object.entries(here.fieldVersions).filter(([, at]) => !own.has(at)));
  const fields = Object.entries(here.record!).filter(([field]) => !isData(field) || hasField(theirs, field));
  const version = Object.values(theirs).reduce((a, b) => (b > a ? b : a), "");
  return changeOf(here, { ...Object.fromEntries(fields), [VERSION_FIELD]: version, [FIELD_VERSIONS_FIELD]: theirs });
}

/**
 * `latest` of these queued changes of a record, with what one of the others set that it was made without: two tabs over one
 * store that edit a record at the same moment each go by the record as it was before. (Field by field; what is older than a
 * removal it was made again after stays gone. Whole records are as the latest has them.)
 */
function together(latest: SyncChange, entries: readonly OutboxEntry[]): SyncChange {
  if (!latest.fieldVersions || !latest.record) return latest;
  let made: { record: JsonObject; versions: Record<string, string> } | undefined;
  let { version } = latest;
  for (const { change } of entries) {
    if (change === latest || !change.fieldVersions || !change.record) continue;
    for (const [field, at] of Object.entries(change.fieldVersions)) {
      if (at !== change.version || !isData(field)) continue;
      const versions = made?.versions ?? latest.fieldVersions;
      if (at <= (fieldOf(versions, field) ?? "") || at < (fieldOf(versions, TOMBSTONE_FIELD) ?? "")) continue;
      made ??= { record: { ...latest.record }, versions: { ...versions } };
      putField(made.record, field, fieldOf(change.record, field));
      putField(made.versions, field, at);
      if (at > version) version = at;
    }
  }
  return made ? changeOf(latest, { ...made.record, [VERSION_FIELD]: version, [FIELD_VERSIONS_FIELD]: made.versions }) : latest;
}

function removal(model: string, uuid: Uuid, version: string): SyncChange {
  return { model, uuid, kind: "removed", record: tombstone({ uuid, version }), version };
}

/** A save of `record` at a version; field-level, at the highest of that and its fields' versions. */
function stamped(model: string, record: JsonObject, at: string, fieldVersions?: Record<string, string>): SyncChange {
  const version = Object.values(fieldVersions ?? {}).reduce((a, b) => (b > a ? b : a), at);
  const change: SyncChange = { model, uuid: String(record.uuid), kind: "saved", version, ...(fieldVersions ? { fieldVersions } : {}) };
  return { ...change, record: { ...record, [VERSION_FIELD]: version, ...(fieldVersions ? { [FIELD_VERSIONS_FIELD]: fieldVersions } : {}) } };
}

/** A queued value as `coerce` has it; one that has no such form, which only an earlier edit can hold, is the server's to refuse. */
function converted(value: JsonValue, to: StoredType, from?: StoredType): JsonValue {
  try {
    return coerce(value, to, from);
  } catch {
    return value;
  }
}

/** The names of these fields after `ops`. */
function renamed(fields: readonly string[], ops: readonly MigrationOp[]): string[] {
  const names = new Set(fields);
  for (const op of ops) {
    if ((op.kind !== "renameField" && op.kind !== "copyField") || !names.has(op.from)) continue;
    names.add(op.to);
    if (op.kind === "renameField") names.delete(op.from);
  }
  return [...names];
}

/** Bring a queued record (and its field versions) to the shape after `op`, in place. */
function reshape(op: MigrationOp, record: JsonObject | undefined, versions: Record<string, string> | undefined): Reshaped {
  let touched = false;
  switch (op.kind) {
    case "dropModel":
      return "dropped";
    case "addField":
      if (record && !isTombstone(record) && op.fill !== undefined && record[op.field] == null) {
        record[op.field] = converted(structuredClone(op.fill), op.type);
        touched = true;
      }
      break;
    case "retypeField":
      if (record?.[op.field] != null) {
        record[op.field] = converted(record[op.field]!, op.to, op.from);
        touched = true;
      }
      break;
    case "renameField":
      if (record && op.from in record) {
        record[op.to] = converted(record[op.from]!, op.type);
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
        record[op.to] = converted(record[op.from]!, op.type);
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
