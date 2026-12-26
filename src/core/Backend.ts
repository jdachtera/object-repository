import type { Capabilities, Context, JsonObject, JsonValue, Uuid } from "./types.ts";
import type { QueryPlan, AggregatePlan, AggregateResultRow, WindowPlan, ExpressionNode, ValueNode } from "./QueryPlan.ts";
import type { MigrationOp } from "../migrations/types.ts";
import type { JournalRow } from "../migrations/journal.ts";
import type { VectorMetric } from "./vector.ts";

/**
 * The spine of the whole library (ARCHITECTURE.md §2).
 *
 * Every layer — real stores (InMemory, IndexedDB, SQL, Mongo), decorators (PolicyBackend,
 * SyncBackend), and network proxies (HttpClientBackend) — implements this one contract. The
 * Repository only ever talks to "a backend" and never knows how deep the stack goes.
 *
 * Records cross this boundary as plain JSON objects (`JsonObject`). Mapping to/from model
 * instances is the Repository's job, above this seam, so the contract stays serializable and
 * usable as the network protocol.
 *
 * `T` is reserved for a typed-record refinement; records are `JsonObject`.
 */
export interface Backend<_T = JsonObject> {
  /** What this backend can do natively; used by the query planner to push down vs. fall back. */
  readonly capabilities: Capabilities;

  // --- reads -------------------------------------------------------------------------------

  /** Execute a query plan. Backends compile `plan.where` natively or evaluate it in memory. */
  query(plan: QueryPlan, ctx: Context): Promise<JsonObject[]>;

  /** Return only the matching uuids (used by relation decompose-and-stitch, §6). */
  queryUuids(plan: QueryPlan, ctx: Context): Promise<Uuid[]>;

  // --- writes (unit of work) ---------------------------------------------------------------
  //
  // A backend may hold many models (queries carry `plan.model`), so writes name their model too.

  /**
   * Queue a record to be written to `model` on the next `persist()`. `dirty`, when present, names
   * the top-level fields that actually changed since the caller's last-known-persisted state (an
   * hint, computed by `Repository` from its write baseline — ARCHITECTURE.md §12): `record` is always the
   * complete row, but the fields not named are in it as the caller knew them. The library's stores write
   * only those named, and what another writer has changed of the others stays. A backend that ignores
   * `dirty` stores what this caller has seen of the record.
   */
  save(model: string, record: JsonObject, ctx: Context, dirty?: readonly string[], insert?: InsertMode): void;

  /**
   * Queue a save in which nothing has changed since the record was read or stored. There is nothing to store for
   * it, and writing the record all the same would undo what others have written since: so a repository queues it
   * only where a backend asks for it with this method. A `SyncBackend` does: it tells it of a record the server
   * hasn't got as it is here. Not sent over the wire: a server knows of no other copy than its own.
   */
  resave?(model: string, record: JsonObject, ctx: Context): void;

  /**
   * Queue a removal from `model` (soft-delete/tombstone for sync, §9) for the next `persist()`.
   *
   * With `where`, only while the record still matches it: that is judged in the flush, in one step with the
   * removal, on the record as the flush's own saves leave it. One that doesn't match (or isn't there) is left
   * alone, is not in `PersistResult.removed` and sends no event. With `unmet: "fail"` it fails the flush instead,
   * which then stores nothing (`RemovalConditionError`), for a removal that others in the flush depend on.
   * A backend from before 3.0.0 doesn't know these arguments and removes the record in any case.
   */
  remove(model: string, record: JsonObject, ctx: Context, where?: ExpressionNode, unmet?: UnmetRemoval): void;

  /**
   * Flush queued writes/removes. Resolves with what changed (drives cache + changelog). Takes the
   * whole queue in the call's first synchronous step, before any `await`; a flush that fails leaves
   * nothing queued (and, where `capabilities.transactions` is set, stores none of it). But a flush a store
   * couldn't begin (IndexedDB, while another tab keeps it from opening) goes back on the queue for the next one. A
   * repository takes it off again for a transaction and for a write that is stored at once (`Repository.create`).
   */
  persist(ctx: Context): Promise<PersistResult>;

  /**
   * Drop queued-but-unpersisted writes/removes without applying them.
   *
   * Required in practice by every backend without an interactive `transaction()`: it is how
   * `RepositoryManager.transaction` rolls back writes queued through the outer repositories when its
   * callback throws, and how a migration drops a page that failed half-queued. Without it, the next
   * `persist()` — anyone's — commits what was rolled back. So `RepositoryManager.transaction()`,
   * `migrate()` and `rollback()` refuse such a backend rather than leave it to chance. A decorator that
   * forwards writes to an inner backend must forward this too, unless it queues them itself and hands them on only in
   * the step that flushes them (`PolicyBackend`): what is queued there then is someone else's.
   *
   * Optional in the type only so that a backend that never runs those (a read model, a test double)
   * needn't implement it.
   */
  discardPending?(): void;

  /**
   * Take every queued-but-unpersisted write off the queue and return it, as is: nothing runs again
   * (no hook, no policy check, no new sync version). `restorePending` puts it back. Returns `undefined`
   * when this backend can't (a decorator over one that can't).
   *
   * `RepositoryManager.transaction` uses the pair to commit a write-batching transaction's writes alone:
   * it takes what other callers queued and haven't persisted, starts the flush of its own writes (which
   * takes the queue in its first synchronous step), and puts theirs back in the same turn. Without it,
   * such a commit flushes their writes with its own. A backend whose `persist` takes part of its queue
   * only after an `await` must not leave that part to be swept up: take it in the first step.
   */
  takePending?(): PendingQueue | undefined;

  /**
   * Put writes `takePending` took back on the queue, ahead of anything queued since, in their order. The same ones may
   * be put back once more, when a flush of them failed for a removal's condition (`RemovalConditionError`).
   */
  restorePending?(taken: PendingQueue): void;

  // --- reactivity --------------------------------------------------------------------------

  /**
   * Subscribe to changes. Required because sync is *push*, not just pull (§7): the request/response
   * methods can only answer "the value now".
   *
   * The Repository keeps its caches fresh from this feed alone — the query-result cache, the identity
   * map, and the write baselines its dirty diff and field preservation work from (Repository.ts, the
   * constructor's handler). A `persist()` does not refresh them itself. So every write this backend
   * commits must be reported here: one `saved` event with the full stored record per saved record and
   * one `removed` event per removal, once the write has committed (never for one that rolls back) —
   * an in-process store before the call that committed it resolves. (One for a record that a flush or a
   * transaction writes several times: what it was in between is nowhere stored.) A backend that doesn't is not a
   * valid `Backend`: its own writes leave every cached query stale. What may be missing is only what
   * this backend can't observe: writes other processes make to the same store (`capabilities.changeFeed`
   * says whether those are reported).
   */
  changes(listener: ChangeListener, ctx: Context): Unsubscribe;
}

/**
 * Insert-only write (`Repository.create`): `"fail"` raises if the uuid exists, `"ignore"` leaves the
 * existing record untouched and omits it from `PersistResult.saved`. Only honored when
 * `capabilities.insertOnly` is true.
 */
export type InsertMode = "fail" | "ignore";

/** What becomes of a removal whose condition isn't met (`Backend.remove`): it is left out, or it fails the flush. */
export type UnmetRemoval = "ignore" | "fail";

/** Writes `Backend.takePending` took off a queue: opaque, handed back to the same backend's `restorePending`. */
export type PendingQueue = { readonly __pendingQueue: unique symbol };

export interface PersistResult {
  saved: PersistedChange[];
  removed: PersistedChange[];
}

/** A record that was written or removed, paired with the model it belongs to. */
export interface PersistedChange {
  model: string;
  record: JsonObject;
  /** See `Backend.save`'s `dirty` param — carried through the queue so `persist()` can use it. */
  dirty?: readonly string[];
  /** Set when queued via `save(..., insert)`: this write must not overwrite an existing record. */
  insert?: InsertMode;
  /** Set when queued via `remove(..., where, unmet)`: what the record has to match to be removed. */
  where?: ExpressionNode;
  unmet?: UnmetRemoval;
}

/** One field of an index, with sort direction. */
export interface IndexField {
  path: string;
  descending?: boolean;
  /**
   * Key the field on its value with A–Z folded to a–z (ASCII only, as `lower()`), so a unique index
   * refuses "Ann@x" next to "ann@x" while "Jörg" and "JÖRG" stay distinct. For a top-level `text()` field.
   * SQLite, Postgres and MySQL index the folded expression; Mongo keeps a folded copy of the value
   * (`__ci.<path>`, stripped from every read); IndexedDB and the reference compare folded keys.
   */
  caseInsensitive?: boolean;
}

/**
 * A secondary index a backend should build for a model — derived from property `index`/`unique`
 * hints (single-field) or declared at the model level (`define({ indexes })`). A backend builds what
 * it can and ignores the rest: SQLite/IndexedDB do compound + unique (+ direction); `ttlSeconds` and
 * `text` are Mongo features the others skip without loss of correctness.
 *
 * `where` (partial) may be skipped on a non-unique index — a full index serves the same lookups — but
 * never on a unique one: there it says which records hold the key, and enforced on every record the
 * constraint would refuse the records the predicate leaves out. Every backend honours it or refuses the
 * index when the model is registered (see `IndexSpec.where`).
 */
export interface IndexSpec {
  name: string;
  /** One entry = single-field; several = compound. */
  fields: IndexField[];
  unique?: boolean;
  sparse?: boolean;
  /**
   * Mongo TTL — expire documents `ttlSeconds` after the value of the index's one field, a `date()`.
   * MongoBackend builds it over a BSON date copy of the field that every write keeps, and refuses one
   * over several fields or over a field declared with another type.
   */
  ttlSeconds?: number;
  /**
   * A full-text index over the fields: Mongo's text index, Postgres's GIN index over their `tsvector`.
   * `search(query, { index })` reads through it where the engine has one (`TextSearchingBackend`).
   */
  text?: boolean;
  /** A text index's language: Postgres's text search configuration, Mongo's `default_language`. Default: none (no stemming, no stop words). */
  language?: string;
  /**
   * On a `text` index: the repository also stores the distinct words of each field with every record
   * (`__words_<field>`), which `search(query, { index })` reads through where the engine has no text search
   * of its own (docs/VECTOR_SEARCH.md).
   */
  portable?: boolean;
  /**
   * A vector index over the one `vector()` field: HNSW on Postgres with pgvector. `portable: "compact"` also
   * stores about one bit per dimension with every record (`__vec_<field>`), which `nearest` ranks by where the
   * engine has no vector search of its own. Other engines build nothing for it.
   */
  vector?: { metric: VectorMetric; dimensions: number; portable?: "compact" };
  /**
   * Partial index predicate. On a `unique` index, only a record it matches — as the reference evaluates
   * a filter — holds the key; any number of the others may share the values. Mongo builds a
   * `partialFilterExpression`, SQLite and Postgres a native partial index, MySQL (which has none) keys
   * each part on `CASE WHEN <where> THEN <part> END`, IndexedDB checks the key inside the write
   * transaction, and the reference and the SQL/Mongo pre-checks test the predicate (`uniqueKey`). A
   * predicate an engine can't express is refused when the model is registered: Postgres/MySQL take one
   * that compiles to SQL; MongoBackend takes what a partial index can hold — eq, inList, contains,
   * ranges, between, exists(field), isNull, isNotNull, and()/or() — and refuses the rest by name.
   */
  where?: ExpressionNode;
}

/** One scalar field of a model, with its stored type — enough for a backend to build a real column. */
export interface FieldSpec {
  name: string;
  /**
   * The stored-type tag (`text` / `integer` / `float` / `boolean` / `date` / `json` / `array` / `scalar`), also
   * `decimal(p,s)`, and `vector(n)`: text (`[0.1,0.2]`) that a store may keep in a vector column of its own.
   */
  type: string;
  /**
   * While a rename's compatibility window is open, the legacy field that actually holds this field's
   * value. A layer below the Repository that evaluates its own expressions against stored records (row
   * policy) substitutes it, exactly as the Repository does for queries. Absent once the window closes.
   */
  mirroredBy?: string;
}

/**
 * Optional capability for backends with an explicit schema (IndexedDB object stores, SQL tables).
 * The RepositoryManager calls `registerModel` during `define` so the backend can provision stores
 * and indexes. `fields` (the scalar columns, in declaration order) lets a backend build a real
 * columnar table; backends that store a document/blob simply ignore it. Schemaless backends
 * (in-memory, document stores) don't implement this interface at all.
 */
export interface SchemaAwareBackend {
  registerModel(model: string, indexes: IndexSpec[], fields?: FieldSpec[]): void | Promise<void>;
  /**
   * True when `fields` decide where values are stored (a SQL table's columns). Writing a model such a
   * store hasn't been given the layout of would put every value in the JSON overflow, so a migration
   * pass refuses to; a store that keeps whole documents needs no layout to be written correctly.
   */
  readonly columnar?: boolean;
  /**
   * The indexes `model` is registered with, if any — so a migration adding or dropping one index on a
   * store it has no model layout for can register the rest unchanged rather than lose them.
   */
  registeredIndexes?(model: string): IndexSpec[] | undefined;
  /**
   * The registered model that a read of `model` would read: `model` itself, or another one that the store takes it for
   * (SQLite and, on some systems, MySQL compare the names of tables without case; Postgres cuts one to 63 bytes).
   * `undefined` for none.
   */
  registeredAs?(model: string): string | undefined;
}

/**
 * What a schema-aware backend's `registerModel` rejects with when the model is provisioned and its writes
 * go on, but something in the store needs the operator: an index an earlier deploy or release left that
 * this one keeps rather than fail every write over (MongoBackend names the `dropIndex` to run). The
 * RepositoryManager reports it through `onProvisionError` and does not reject `ready()` with it; the
 * migration runner's own registrations pass over it.
 */
export class ProvisionWarning extends Error {
  readonly model: string;
  constructor(model: string, message: string) {
    super(message);
    this.name = "ProvisionWarning";
    this.model = model;
  }
}

/** True for a `ProvisionWarning`: provisioning succeeded, with something to report. */
export function isProvisionWarning(error: unknown): error is ProvisionWarning {
  return error instanceof ProvisionWarning || (error as { name?: unknown } | null)?.name === "ProvisionWarning";
}

/** Narrow a backend to the schema-aware interface. */
export function isSchemaAware(backend: object): backend is SchemaAwareBackend {
  return typeof (backend as Partial<SchemaAwareBackend>).registerModel === "function";
}

/**
 * Optional capability: realize a migration operation natively instead of through the portable
 * reference executor (ARCHITECTURE.md §11).
 *
 * The same relationship as every other pushdown here: the shared executor in `src/migrations/execute.ts`
 * defines what an operation *means* using nothing but `query`/`save`/`persist`, and a backend that can
 * do better implements this. SQL turns a rename into an O(1) `ALTER TABLE ... RENAME COLUMN` rather
 * than rewriting every row. **A backend changes a migration's cost, never its effect on the record
 * set** — which is what lets one migration run truthfully on a columnar table, a document collection
 * and a browser object store alike.
 *
 * Declining is first-class and expected: resolve `null` for any operation this backend has no better
 * answer for (or cannot express at all) and the reference executor runs it instead.
 */
export interface MigrationLoweringBackend {
  /** Realize `op` natively, or resolve `null` to decline and let the reference executor handle it. */
  lowerMigrationOp(op: MigrationOp, ctx: Context): Promise<{ rows: number } | null>;
  /**
   * `lowerMigrationOp`, with `record` committed in the same transaction as the op's data changes, so
   * a runner can journal the op as done atomically with it. For a store whose transactions can't hold
   * DDL (MySQL): the op's DDL, written to be safe to repeat, runs first; the rest can't run twice.
   */
  lowerMigrationOpRecorded?(
    op: MigrationOp,
    ctx: Context,
    record: (tx: Backend) => Promise<void>
  ): Promise<{ rows: number } | null>;
  /**
   * Render the native form of each op, in order, for a plan preview — `[]` for one that would run
   * generically. Reads the store's current shape and follows the ops' effect on it, so a later op sees
   * what an earlier one did. Never changes anything.
   */
  previewMigrationOps?(ops: MigrationOp[]): Promise<string[][]>;
  /**
   * Apply structural operations inside whatever exclusive window this store requires.
   *
   * Deliberately a *batch* rather than a callback the runner drives: IndexedDB's structural changes
   * are legal only inside `onupgradeneeded`, and that transaction goes inactive on the first non-IDB
   * await, so per-op dispatch from outside is impossible.
   */
  applySchemaOps?(ops: MigrationOp[], ctx: Context): Promise<void>;
}

/**
 * Optional capability: hear about each migration phase the runner has applied to this backend's store
 * (`migrationTarget`), with the phase's ops. A layer that keeps records of the store's models in a form
 * of its own — a sync outbox's queued changes — brings them to the new shape here.
 */
export interface MigrationObservingBackend {
  migrationApplied(ops: MigrationOp[], ctx: Context): Promise<void>;
}

/** Narrow a backend to the migration-observing interface. */
export function isMigrationObserving(backend: object): backend is MigrationObservingBackend {
  return typeof (backend as Partial<MigrationObservingBackend>).migrationApplied === "function";
}

/** Narrow a backend to the migration-lowering interface. */
export function isMigrationLowering(backend: object): backend is MigrationLoweringBackend {
  return typeof (backend as Partial<MigrationLoweringBackend>).lowerMigrationOp === "function";
}

/**
 * Optional capability: an expiring, single-holder lease, claimed with one atomic compare-and-set.
 *
 * The migration runner uses it so two replicas cannot both migrate. A read-then-write protocol cannot
 * give that guarantee: both runners can read "free" before either writes. So each store claims with
 * the one conditional write it has (SQL `UPDATE … WHERE`, a Mongo upsert against a unique key, a single
 * IndexedDB transaction, a synchronous in-process check).
 *
 * The lease is the row `key` of `model`, holding `owner` and `expiresAt`.
 */
export interface LeasingBackend {
  /**
   * Claim `key` for `owner` until `now + ttlMs`. Succeeds when the lease is free, expired, or already
   * `owner`'s (so this also renews). Resolves `false` when another owner holds a live lease.
   */
  acquireLease(model: string, key: string, owner: string, now: number, ttlMs: number, ctx: Context): Promise<boolean>;
  /** Give the lease up, but only if `owner` still holds it: never free a successor's lease. */
  releaseLease(model: string, key: string, owner: string, ctx: Context): Promise<void>;
}

/** The prefix of the library's own bookkeeping models: the migration journal, schema state and lease. */
export const RESERVED_MODEL_PREFIX = "_object_repository_";

/** Is `model` the library's own bookkeeping rather than application data? */
export function isReservedModel(model: string): boolean {
  return model.startsWith(RESERVED_MODEL_PREFIX);
}

/**
 * Optional: a decorator names the store underneath it that schema migrations should run against.
 *
 * A migration is maintenance on the *store*, not an application write. Run through a decorator it
 * would be filtered by row policy (a user context rewrites only its own rows and journals the
 * migration as applied), fire the application's hooks for every record, and — through a sync layer —
 * restamp every record as a fresh edit that overwrites other replicas' offline work. A decorator that
 * cannot sensibly be migrated through (a fan-out over several stores) throws instead.
 */
export interface MigrationTargeting {
  migrationTarget(): Backend;
}

/** The store a migration against `backend` should actually run on: every decorator unwrapped. */
export function migrationTarget(backend: Backend): Backend {
  let current = backend;
  for (;;) {
    const unwrap = (current as Partial<MigrationTargeting>).migrationTarget;
    if (typeof unwrap !== "function") return current;
    const next = unwrap.call(current);
    if (next === current) return current;
    current = next;
  }
}

/**
 * Optional capability: read the migration journal of a store this backend fronts but can't query the
 * reserved journal models of — a `RemoteBackend`, whose server refuses every `_`-prefixed model. A
 * client learns from it which compatibility windows have closed. Rows carry only the structural ops
 * (`dropField`, `renameField`, `dropModel`) that windows and write baselines follow.
 */
export interface JournalSourceBackend {
  readMigrationJournal(ctx: Context): Promise<JournalRow[]>;
  /**
   * Called whenever the client's schema advertisement changes (its handshake). A versioned server
   * refuses a journal read made before it — and a model declaring a window reads the journal when it
   * is defined, which is before the handshake can be — so a reader retries from here.
   */
  onSchemaAdvertised?(listener: () => void): () => void;
}

export function isJournalSource(backend: object): backend is JournalSourceBackend {
  return typeof (backend as Partial<JournalSourceBackend>).readMigrationJournal === "function";
}

/**
 * Optional capability: say whether the store already holds `model` (its table, object store,
 * collection) without creating it. A read-only caller — a migration plan run against production with
 * a read-only login — skips a model that isn't there instead of provisioning it by reading it.
 */
export interface ModelProbingBackend {
  hasModel(model: string): Promise<boolean>;
}

export function isModelProbing(backend: object): backend is ModelProbingBackend {
  return typeof (backend as Partial<ModelProbingBackend>).hasModel === "function";
}

/** Narrow a backend to the leasing interface. */
export function isLeasing(backend: object): backend is LeasingBackend {
  const candidate = backend as Partial<LeasingBackend>;
  return typeof candidate.acquireLease === "function" && typeof candidate.releaseLease === "function";
}

/**
 * Optional capability: count matching rows natively (ARCHITECTURE.md §11). A store that can count
 * without materializing rows (IndexedDB `count`, SQL `COUNT(*)`) implements this; otherwise the
 * engine falls back to fetching and counting in memory. Same result either way — only faster.
 */
export interface CountingBackend {
  count(plan: QueryPlan, ctx: Context): Promise<number>;
}

/**
 * Optional capability: answer a semi-join (`existsIn` / `notExistsIn`, a `related` node in the plan's
 * `where`) inside one query of the store, instead of the repository reading the other model first. The
 * repository asks per read (`compilesRelated`) and sends the node only on a yes: the node's `where`
 * is then the other model's filter as its repository would read it (soft-delete, renamed fields), and
 * `local`/`remote` name stored fields.
 *
 * A method, not a `Capabilities` flag, on purpose: a decorator that changes what a read returns (a
 * `PolicyBackend` filtering rows by the caller) doesn't implement it, so a semi-join through it keeps
 * reading the other model through the whole stack, its rules applied.
 */
export interface RelatedPushdownBackend {
  /** Whether `plan` (a `list` when `kind` is "query", a `count` when "count") runs whole in one query, its semi-joins included. */
  compilesRelated(plan: QueryPlan, kind: "query" | "count"): Promise<boolean>;
}

/** Narrow a backend to the semi-join push-down interface. */
export function isRelatedPushdown(backend: object): backend is RelatedPushdownBackend {
  return typeof (backend as Partial<RelatedPushdownBackend>).compilesRelated === "function";
}

/**
 * Optional capability: search a declared `text` index with the engine's own full-text search — Postgres
 * `tsvector @@ tsquery`, Mongo `$text`, SQLite's FTS5 — ranked best first, under the plan's filter. The query
 * is the library's (`parseTextQuery`): what a person types is never the engine's syntax. Stemming, stop words, what
 * a stored text's words are and how hits rank are the engine's, so results differ between engines; `null` where it
 * can't (no such index, or a filter it can't compile), and `search` falls back to the portable one. A
 * `PolicyBackend` passes it on with its read filter in the plan.
 */
export interface TextSearchingBackend {
  /**
   * Whether a score depends on records outside the plan's filter (SQLite's `bm25` weighs a word by how
   * rare it is in the whole table). Under a read filter a `PolicyBackend` then answers `null`, since the
   * scores would tell something about the records the filter leaves out. So it does where this isn't said: `false`
   * has to be.
   */
  readonly textScoresSpanTable?: boolean;
  /**
   * Set where `textSearch` heeds its `options`. A backend or a layer from before 3.0.0 has it without them, and would
   * answer for every word of the query where any of them is asked for: it isn't asked for that, and `search` is portable.
   */
  readonly textMatchesAny?: boolean;
  /** `null` for a `match` it doesn't know, too. */
  textSearch(plan: QueryPlan, index: string, query: string, ctx: Context, options?: TextSearchOptions): Promise<Array<{ row: JsonObject; score: number }> | null>;
}

/** How a text search reads its query. */
export interface TextSearchOptions {
  /** Whether a record has to hold every word and phrase of the query (`"all"`, the default) or any of them (`"any"`). */
  match?: "all" | "any";
}

/** Narrow a backend to the native text search interface. */
export function isTextSearching(backend: object): backend is TextSearchingBackend {
  return typeof (backend as Partial<TextSearchingBackend>).textSearch === "function";
}

/** What a nearest-vector search asks for (`VectorSearchingBackend`). */
export interface VectorSearch {
  /** The stored field holding the vectors. */
  field: string;
  vector: readonly number[];
  metric: VectorMetric;
  /** How many hits to return. */
  limit: number;
  /** How many records an approximate index should weigh before the best `limit` of them are returned; its own default without it. */
  candidates?: number;
  /** Compare every matching vector instead of going through an approximate index. */
  exact: boolean;
}

/**
 * Optional capability: the records whose vector is nearest to a given one, in one query of the store
 * (Postgres with pgvector), under the plan's filter, best first, with `vectorScore`'s scores. The plan's
 * order and page don't apply. `null` where it can't (no extension, a filter it can't compile), and
 * `nearest` falls back to the portable search. A `PolicyBackend` passes it on with its read filter.
 */
export interface VectorSearchingBackend {
  vectorSearch(plan: QueryPlan, search: VectorSearch, ctx: Context): Promise<Array<{ row: JsonObject; score: number }> | null>;
}

/** Narrow a backend to the native vector search interface. */
export function isVectorSearching(backend: object): backend is VectorSearchingBackend {
  return typeof (backend as Partial<VectorSearchingBackend>).vectorSearch === "function";
}

/**
 * Optional capability: walk a tree or thread (`recurse`) in one query — SQL `WITH RECURSIVE` — instead of
 * one read per level. `plan` is the start (filter and order, no page); a step goes from a record to the
 * records whose `remote` equals its `local` and that match `where` (both as the repository reads them).
 * Each record comes once, at its least depth, by depth and then the plan's order; `null` where the
 * backend can't, and the repository walks level by level. Not offered through a `PolicyBackend`.
 */
export interface RecursingBackend {
  recurse(
    plan: QueryPlan,
    step: { local: string; remote: string; where: ExpressionNode; maxDepth?: number },
    ctx: Context
  ): Promise<Array<{ row: JsonObject; depth: number }> | null>;
}

/**
 * Optional capability: pairs of two models' rows (`join`) in one query — a SQL `JOIN` — instead of a read
 * of each side. Both plans are as their repositories read them; `left`'s page cuts its rows, `right` has
 * none. Pairs come in `left`'s order, then `right`'s; with `kind: "left"`, a `left` row nothing matches
 * comes once with `right: null`. `null` where the backend can't. Not offered through a `PolicyBackend`.
 */
export interface JoiningBackend {
  join(
    left: QueryPlan,
    right: QueryPlan,
    on: { local: string; remote: string },
    kind: "inner" | "left",
    ctx: Context
  ): Promise<Array<{ left: JsonObject; right: JsonObject | null }> | null>;
}

/** Narrow a backend to the join interface. */
export function isJoining(backend: object): backend is JoiningBackend {
  return typeof (backend as Partial<JoiningBackend>).join === "function";
}

/** Narrow a backend to the recursive walk interface. */
export function isRecursing(backend: object): backend is RecursingBackend {
  return typeof (backend as Partial<RecursingBackend>).recurse === "function";
}

/** Narrow a backend to the counting interface. */
export function isCounting(backend: object): backend is CountingBackend {
  return typeof (backend as Partial<CountingBackend>).count === "function";
}

/**
 * Optional capability: compute grouped aggregates natively (ARCHITECTURE.md §11) — SQL `GROUP BY`,
 * Mongo `$group`. A backend that can implements this; otherwise the engine fetches the filtered set
 * and reduces it in memory (the reference semantics), so the result is identical, only slower.
 */
export interface AggregatingBackend {
  aggregate(plan: AggregatePlan, ctx: Context): Promise<AggregateResultRow[]>;
}

/** Narrow a backend to the aggregating interface. */
export function isAggregating(backend: object): backend is AggregatingBackend {
  return typeof (backend as Partial<AggregatingBackend>).aggregate === "function";
}

/**
 * Optional capability: compute ranking window functions natively (SQL `ROW_NUMBER()/RANK()/DENSE_RANK()
 * OVER (PARTITION BY … ORDER BY …)`, Mongo `$setWindowFields`). Returns the filtered rows (decoded
 * columns) each with the plan's window columns merged in, or `null` when this plan can't be pushed down
 * (e.g. a partition/order key that isn't a real column) — the engine then computes it over the fetched
 * set with the shared reference (`computeWindow`), so the result is identical, only slower.
 */
export interface WindowingBackend {
  window(plan: WindowPlan, ctx: Context): Promise<JsonObject[] | null>;
}

/** Narrow a backend to the windowing interface. */
export function isWindowing(backend: object): backend is WindowingBackend {
  return typeof (backend as Partial<WindowingBackend>).window === "function";
}

/** A single field mutation in an atomic patch (ARCHITECTURE.md §11, DB-side arithmetic). */
export type PatchOp =
  | { kind: "set"; value: JsonValue }
  // Set a field to a *computed* value expression evaluated server-side (Mongo update pipeline,
  // SQL `SET x = <expr>`). All expressions in one patch see the pre-update record (snapshot).
  | { kind: "setExpr"; value: ValueNode }
  | { kind: "unset" }
  // `by` is a number, or a `bigint()` field's stored key (`core/bigint.ts`): then the sum is exact.
  | { kind: "inc"; by: number | string }
  | { kind: "mul"; by: number | string }
  // Array mutations (Mongo `$push`/`$addToSet`/`$pullAll`). `push` appends; `addToSet` appends only
  // values not already present; `pull` removes every element equal to any of `values`.
  | { kind: "push"; values: JsonValue[] }
  | { kind: "addToSet"; values: JsonValue[] }
  | { kind: "pull"; values: JsonValue[] };

/**
 * Optional capability: apply field mutations to one record atomically, server-side — an `inc`/`mul`
 * avoids the read-modify-write race a whole-record upsert has. Backends that can't (in-memory,
 * IndexedDB) omit it, and the Repository falls back to read-modify-write.
 *
 * Like `persist`, a native write announces itself on `changes`: a `saved` event for each record it
 * wrote, carrying the record as stored after the write (the same holds for `patchMany` and `upsert`).
 */
export interface PatchingBackend {
  /**
   * Resolves to 0 where there is no record of that uuid, else to 1. (A backend may leave it out: then the repository takes the
   * record to have been there.)
   */
  patch(model: string, uuid: Uuid, ops: Record<string, PatchOp>, ctx: Context): Promise<number | void>;
}

/** Narrow a backend to the patching interface. */
export function isPatching(backend: object): backend is PatchingBackend {
  return typeof (backend as Partial<PatchingBackend>).patch === "function";
}

/**
 * Optional capability: apply field mutations to *every* record matching a filter, server-side
 * (Mongo `updateMany`, SQL `UPDATE ... WHERE`). The peer of `PatchingBackend` for the set-based
 * case; backends that can't omit it and the Repository falls back to query-then-write. Returns the
 * number of records the store reports as modified.
 *
 * `written`, when given, is for the uuids of those records: a backend that knows them adds each. A repository then
 * patches several records in one call, each only as it was read and with its own value (an op that branches on
 * the uuid), and knows which to try again. Without it (a backend may ignore the argument) it patches them one by one.
 */
export interface MultiPatchingBackend {
  patchMany(model: string, where: ExpressionNode, ops: Record<string, PatchOp>, ctx: Context, written?: Uuid[]): Promise<number>;
}

/** Narrow a backend to the multi-patching interface. */
export function isMultiPatching(backend: object): backend is MultiPatchingBackend {
  return typeof (backend as Partial<MultiPatchingBackend>).patchMany === "function";
}

/** What a rewrite makes of a stored record: the record to store (`dirty` as `Backend.save` takes it), its removal, or `null` to leave it. */
export type Rewritten = { save: JsonObject; dirty?: readonly string[] } | { remove: true } | null;

/**
 * Optional capability: queue a write computed from the record as it stands when it is written. The migration
 * runner writes its record passes with it, so the application can go on writing beside one: saved instead, a
 * record would come back after its removal, and take fields back to what they were when the pass read them. A
 * repository writes with it the patches a store can't compute (`Repository.patch`).
 */
export interface RewritingBackend {
  /**
   * Queue a rewrite of `uuid` for the next `persist()`, which hands `change` the stored record and writes what it
   * returns, with no write of another client's in between: the two are one step for every record. A record that
   * is gone by then stays gone, and `change` isn't called. `change` is synchronous, computes from its argument
   * alone, and is called again where the store has to start over. The rewrites of a persist are written in the order
   * they were queued, before its saves, and count towards its result and its events like those; `discardPending`,
   * `takePending` and `restorePending` cover them. Queue no other write of the same record beside one.
   */
  queueRewrite(model: string, uuid: Uuid, change: (stored: JsonObject) => Rewritten, ctx: Context): void;
  /**
   * How many rewrites one `persist()` had better hold, where it has to make all of them again once a record of one was
   * written meanwhile (D1): many at once would be a long while in which that can happen. Unset: any number.
   */
  readonly rewritesPerPersist?: number | undefined;
  /** Set where a persist writes its rewrites in a step of their own (Mongo): they stay when the rest of it is refused. */
  readonly rewritesApart?: boolean;
}

/**
 * Optional capability: hold a `persist()` to a record that was read before it. A `PolicyBackend` asks its rules about the
 * record a write replaces, and has the store look at it again as it writes. So does a transaction that is written in one flush
 * (`RepositoryManager.transaction`) with the records its patches were computed from.
 */
export interface CheckingBackend {
  /**
   * Queue a look at the record `uuid` for the next `persist()`, which hands `check` the record as it is stored (`undefined`:
   * there is none) before anything of that persist is written, and lets no other client's write of the record in between that
   * and its own. What `check` throws fails the persist, which stores nothing. It is synchronous, and is called again
   * where the store has to start over. `discardPending`, `takePending` and `restorePending` cover it as they do the writes.
   *
   * It may bring a record that the persist saves with `dirty` up to the one it is handed, in place, in the other fields:
   * so a store that writes them takes them from the record it was given to save, after its checks, and a layer that
   * passes this on passes on the records themselves.
   */
  queueCheck(model: string, uuid: Uuid, check: (stored: JsonObject | undefined) => void, ctx: Context): void;
}

/**
 * Optional capability: have patches made one after the other. It is for a backend that takes a patch only as a read and a save,
 * for what it makes of a save goes by more than the record (`SyncBackend` stamps each and queues it for the server, a hook
 * above it is run), and that others write to beside the repository, as a pull does. A repository reads the records, computes
 * them and saves them in one such step, held to what it has read where the backend can do that (`CheckingBackend`), and does so
 * again where one of them was changed in between.
 */
export interface SerialPatchingBackend {
  /**
   * Run `step` once every step given before it has ended, whichever way, and resolve to what it does. A layer passes this on as
   * it is, so that the patches made above it and those made beside it take turns. (It holds back patches alone: a save, a
   * removal and a pull go on meanwhile, and `step` may persist.)
   */
  patchInTurn<T>(step: () => Promise<T>): Promise<T>;
}

/** Narrow a backend to the interface for patches made in turn. */
export function isSerialPatching(backend: object): backend is SerialPatchingBackend {
  return typeof (backend as Partial<SerialPatchingBackend>).patchInTurn === "function";
}

/** Narrow a backend to the checking interface. */
export function isChecking(backend: object): backend is CheckingBackend {
  return typeof (backend as Partial<CheckingBackend>).queueCheck === "function";
}

/** Narrow a backend to the rewriting interface. */
export function isRewriting(backend: object): backend is RewritingBackend {
  return typeof (backend as Partial<RewritingBackend>).queueRewrite === "function";
}

/**
 * Optional capability: an atomic insert-or-update by a key filter (Mongo `updateOne` with
 * `upsert: true`). `set` applies on both insert and update; `setOnInsert` only on insert. A store
 * that can do this race-free implements it; otherwise the Repository falls back to read-then-write
 * (correct, but not atomic). Records are the stored JSON form.
 *
 * `setOnInsert` is the whole record an insert creates — its `uuid`, the match's equality fields,
 * defaults, empty relations — less the fields in `set`, which never repeat there: the new record is
 * `{ ...setOnInsert, ...set }`, nothing taken from `where` (Mongo's server copies the filter's equality
 * fields into an upserted document; `setOnInsert` already holds the declared ones).
 */
export interface UpsertingBackend {
  /** Resolves to the uuid of the record it has written, where the backend knows it: `set` may have moved it out of what `where` matches. */
  upsert(
    model: string,
    where: ExpressionNode,
    set: JsonObject,
    setOnInsert: JsonObject,
    ctx: Context
  ): Promise<Uuid | void>;
}

/** Narrow a backend to the upserting interface. */
export function isUpserting(backend: object): backend is UpsertingBackend {
  return typeof (backend as Partial<UpsertingBackend>).upsert === "function";
}

/**
 * Optional capability: run a backend-native query the compiler can't express — a typed escape hatch
 * that still goes through the ORM's own connection/pool (and decorator stack) instead of reaching for
 * the raw driver. `Q` is the backend-native query shape (SQL backends take `{ sql, params }`; Mongo
 * takes `{ collection, pipeline }`) and `R` the row shape; both default to opaque. Rows come back
 * untouched — the caller owns the query, so mapping to model instances is out of scope. Decorators
 * that can't rewrite the opaque query (e.g. row-level policy) forward it as-is (see `RawQueryable`
 * uses for the caveats).
 */
export interface RawQueryable<Q = unknown, R = Record<string, unknown>> {
  raw(query: Q, ctx: Context): Promise<R[]>;
}

/** Narrow a backend to the raw-query interface. */
export function isRawQueryable(backend: object): backend is RawQueryable {
  return typeof (backend as Partial<RawQueryable>).raw === "function";
}

/**
 * Optional capability: run `fn` inside a real, *interactive* backend transaction. `fn` receives a
 * tx-scoped `Backend` — writes it persists are visible to reads it issues on that same scoped backend
 * *before* commit, which the plain write-batching `persist` can't do (its writes only land at flush).
 * `fn` returning commits; throwing rolls back, drops this backend's queue, and re-throws. The change
 * events of writes made inside reach this backend's listeners only once the transaction commits.
 * Each call must be isolated from every other one in flight (its own connection). Backends without
 * that (in-memory, IndexedDB, SQLite's single connection, Mongo) omit this, and the manager gives each
 * transaction a unit of work of its own instead (write-batching).
 *
 * The scoped backend's own `transaction` runs one inside it, a savepoint: what throws there takes back that part alone. Where the
 * scoped backend has none, the manager runs an inner transaction's writes on it as they are, and one that throws takes all of the
 * outer one back.
 */
export interface TransactionalBackend {
  transaction<T>(fn: (tx: Backend) => Promise<T>, ctx: Context): Promise<T>;
}

/** Narrow a backend to the transactional interface. */
export function isTransactional(backend: object): backend is TransactionalBackend {
  return typeof (backend as Partial<TransactionalBackend>).transaction === "function";
}

export interface ChangeEvent {
  model: string;
  uuid: Uuid;
  kind: "saved" | "removed";
  /** Present for `saved`; absent for `removed`. */
  record?: JsonObject;
}

export type ChangeListener = (event: ChangeEvent) => void;
export type Unsubscribe = () => void;

/**
 * Optional capability for stores that can resolve a filter against their own AST natively.
 * Compiling backends (SQL, Mongo, IndexedDB) implement this; scan-only backends omit it and
 * the planner falls back to in-memory `match()` (ARCHITECTURE.md §3).
 *
 * `R` is the backend-native query representation (a SQL string + params, a Mongo filter
 * object, an IDBKeyRange, ...).
 */
export interface CompilingBackend<R> {
  compile(plan: QueryPlan): R;
}
