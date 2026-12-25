import { Sequence, type SequenceOptions } from "./sequence.ts";
import type { Backend, IndexSpec, IndexField, FieldSpec } from "../core/Backend.ts";
import { isDerivedName, LIBRARY_PREFIX, withDerivedFields } from "./derived.ts";
import { vectorType, type VectorMetric } from "../core/vector.ts";
import { isChecking, isJournalSource, isProvisionWarning, isRawQueryable, isSchemaAware, isTransactional, migrationTarget } from "../core/Backend.ts";
import { runMigrations, rollbackMigrations, type RunnerOptions } from "../migrations/run.ts";
import { BackendJournal, type JournalRow } from "../migrations/journal.ts";
import { downOps } from "../migrations/ops.ts";
import { WindowState } from "./windowState.ts";
import { planMigrations } from "../migrations/plan.ts";
import type { MigrateOptions, Migration, MigrationOp, MigrationPlan, MigrationReport } from "../migrations/types.ts";
import { commandClient, isChangeDeliverable, type CommandClient, type CommandMap } from "../transport/command.ts";
import type { Transport } from "../core/Transport.ts";
import type { Expression } from "../expressions/Expression.ts";
import type { ExpressionNode } from "../core/QueryPlan.ts";
import type { Context, JsonObject, SchemaVersioning } from "../core/types.ts";
import { RESERVED_RECORD_FIELDS, SYSTEM_CONTEXT } from "../core/types.ts";
import type { AnyProperty, PropertyMap } from "../properties/infer.ts";
import type { ScalarProperty } from "../properties/ScalarProperty.ts";
import { schemaFingerprint } from "../properties/fingerprint.ts";
import { date, softDeleteMarker } from "../properties/factories.ts";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.ts";
import { declareModel } from "../backends/util/declaredModels.ts";
import {
  Repository, TIMESTAMP_FIELDS, type RelationResolver, type SoftDeleteConfig, type TimestampFields, type TransactionMode,
  type TransactionState
} from "./Repository.ts";
import { PendingWrites } from "./pendingWrites.ts";
import { QueryCache } from "./QueryCache.ts";
import { Batch } from "./batch.ts";
import { canSetApart, flushAlone, rejected } from "./storeQueue.ts";
import { UnitOfWork, type Check } from "./unitOfWork.ts";
import {
  beginInside, closedAfter, goesAhead, refuseBeside, refuseEnded, refuseLeft, Turns, txContext, type ActiveTransaction
} from "./txContext.ts";
import { ObjectRepositoryError, REMOVAL_CONDITION, RemoteError, RemovalConditionError, TransactionConflictError } from "../core/errors.ts";
import { UniqueConstraintError } from "../backends/util/unique.ts";
import { foldMistypedFilter } from "./storedForm.ts";

/**
 * The `createdAt` / `updatedAt` properties added by `timestamps` (typed as `Date`), under their
 * configured names: `timestamps: { createdAt: "created_at", updatedAt: "updated_at" }` types
 * `created_at` and `updated_at`.
 *
 * A type alias, not an interface: an interface has no implicit index signature, so `P &` an interface
 * is no `PropertyMap`, and `Model<typeof repo>` (which infers through `Repository<P extends
 * PropertyMap>`) would come out `never` for every repository defined with `timestamps` or `softDelete`.
 */
export type TimestampProperties<C extends string = "createdAt", U extends string = "updatedAt"> = {
  // A name only known as `string` adds no key: the type can't say which one the runtime uses.
  [K in (string extends C ? never : C) | (string extends U ? never : U)]: ScalarProperty<Date, number>;
};

/** `define()`'s `timestamps`: `true` for `createdAt`/`updatedAt`, or the names to store them under. */
export type TimestampsOption<C extends string = "createdAt", U extends string = "updatedAt"> = true | { createdAt?: C; updatedAt?: U };

/** The default column name the soft-delete marker is stored under. */
export const SOFT_DELETE_FIELD = "deletedAt";

/**
 * The nullable marker property added by `softDelete` (typed as `Date | null`), under its configured
 * name: `deletedAt` for `softDelete: true`, `deleted_at` for `softDelete: { field: "deleted_at" }`. A
 * name only known as `string` adds no key (the type can't say which one the runtime uses).
 */
export type SoftDeleteProperties<F extends string = typeof SOFT_DELETE_FIELD> = string extends F
  ? {}
  : { [K in F]: ScalarProperty<Date | null, number | null> };

/**
 * `P` plus the properties `define()` injects, as the runtime adds them: a property the model declares
 * itself under an injected name is kept, not replaced (`withTimestamps`, `withSoftDelete`).
 */
type WithInjected<P extends PropertyMap, I> = P & Omit<I, keyof P>;

export interface RepositoryManagerOptions {
  /** Backend shared by every repository this manager defines (defaults to in-memory). */
  backend?: Backend;
  /** Ambient context passed to every backend operation (defaults to the system context). */
  context?: Context;
  /**
   * Mint a new record id (defaults to a 32-char uuid). Override to match an adopted store's id shape
   * — e.g. `() => new ObjectId().toString()` alongside a Mongo `objectIdIdentity`.
   */
  generateId?: () => string;
  /**
   * Called when a schema-aware backend fails to provision a model (table/index DDL). `define()` is
   * synchronous, so the failure cannot be thrown there; it is reported here (default: `console.error`)
   * and also rejects `ready()`. Whether the backend tries again is its own: the SQL backends provision
   * the model again on its next operation, and MongoBackend builds its indexes again on its next write
   * (each fails until provisioning succeeds); SQLite only creates a missing table again, and indexes (and
   * unique-constraint mapping) are otherwise NOT retried.
   *
   * It also receives a `ProvisionWarning`: the model is provisioned and its writes go on, but the store
   * holds something the operator should act on: an index of a declared name that is another one than declared (over
   * other fields, unique where a plain one is declared, a plain one that duplicates keep from becoming the unique
   * one), with the migration to write, or on Mongo a TTL index the model no longer declares, with the
   * `dropIndex` to run (docs/backends.md). A warning does not reject `ready()`.
   */
  onProvisionError?: (model: string, error: unknown) => void;
  /**
   * The schema versions this build declares (ARCHITECTURE.md §13). Omitting it means ungated: every
   * migration operation applies immediately.
   */
  schema?: SchemaVersioning;
  /**
   * Read `get()` and `list()` through to the store rather than serving the repositories' caches.
   *
   * The caches (the identity map's instances and the query-result cache) are kept fresh by the
   * backend's change feed, which reports this process's writes only. Over a store other processes write
   * to as well (Postgres, MySQL and Mongo: `capabilities.sharedStore`), a cached `list()` or `get()`
   * would keep serving rows another instance of the app has since changed. So there the default is to
   * read through: every `list()` and `get()` asks the store, and the records it returns update the
   * cached instances in place (object identity stays; a field edited here and not yet saved keeps the
   * edit). Records reached through a relation are still served from the identity map once loaded.
   *
   * `false` keeps the caches on such a store (one process only, or staleness you accept); `true` reads
   * through on any store. Default: `backend.capabilities.sharedStore`.
   */
  readThrough?: boolean;
}

export interface DefineConfig<P extends PropertyMap> {
  name: string;
  properties: P;
  /**
   * Auto-manage `createdAt` / `updatedAt` (`date()` fields, added to the model type). `createdAt`
   * is set once on first save; `updatedAt` is set on every save and `patch`. Fields you declare
   * yourself with those names are respected (not overwritten with a default property). Pass the names
   * to store them under another (`{ createdAt: "created_at", updatedAt: "updated_at" }`, an existing
   * table's columns); the model type names them the same.
   */
  timestamps?: boolean | { createdAt?: string; updatedAt?: string };
  /**
   * Soft-delete: `remove()` stamps a nullable `deletedAt` marker instead of deleting the row, and every
   * read excludes soft-deleted rows by default (use `.includeDeleted()` to include them, `restore()` to
   * bring one back, or `remove(instance, { hard: true })` to truly delete). Pass `{ field }` to rename
   * the marker column (the model type names it the same: `{ field: "deleted_at" }` types `deleted_at`).
   * A soft-deleted row keeps occupying any `unique` value (restore or hard-delete to reuse it).
   */
  softDelete?: boolean | { field?: string };
  /** Model-level indexes (compound, unique, TTL, text, partial) beyond the per-scalar `index`/`unique` hints. */
  indexes?: IndexDecl[];
}

/**
 * The handle `RepositoryManager.transaction` passes to its callback. `repository(name)` returns the
 * tx-scoped repository for a model — over a transactional backend its reads and writes run on the
 * transaction's connection (interactive isolation). Pass the outer repo's type to recover full typing:
 * `tx.repository<typeof users>("User")`.
 */
export interface TransactionScope {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  repository<R extends Repository<any> = Repository<any>>(model: string): R;
  /**
   * Run `fn` as a transaction inside this one, as `orm.transaction` called in its callback does: stored when the outermost one
   * commits, and taken back by itself where it throws. It needs no `AsyncLocalStorage` to tell that it belongs here, so in a
   * browser this is the way.
   */
  transaction<T>(fn: (tx: TransactionScope) => Promise<T>): Promise<T>;
}

/** Options of `RepositoryManager.transaction`. */
export interface TransactionOptions {
  /**
   * How often `fn` may be run again (default 0), in a new transaction after a short random pause, when the transaction was lost to
   * a concurrent one: a `TransactionConflictError` at the commit, or a deadlock or serialization failure that Postgres or MySQL
   * reports, or a `PatchContentionError` there. Any other error is thrown at once. `fn` runs again as a whole, so what it does besides
   * writing to this store, an email it sends say, is done again too: do that after the transaction. Read the records in it, for the
   * same reason: an instance from outside that it changes keeps what the lost run has changed on it. The pause is longer each time
   * (10 ms, 20 ms, and so on, on average), so 5 are enough for some twenty that want one record at once. A number from 0 on; anything
   * else is refused.
   */
  retries?: number;
}

/** A model-level index declaration — `{ fields: ["a", { path: "b", descending: true }], unique: true }`. */
export interface IndexDecl {
  /**
   * Index name; derived from the field paths (and a vector index's metric) when omitted. No two different
   * indexes of a model may share one.
   */
  name?: string;
  fields: Array<string | IndexField>;
  unique?: boolean;
  sparse?: boolean;
  /** Mongo TTL — expire documents `ttlSeconds` after the date in the index's one `date()` field. */
  ttlSeconds?: number;
  /**
   * A full-text index over the (text) fields: Mongo's text index, a GIN index over their `tsvector` on
   * Postgres. `search(query, { index })` reads through it where the engine has one; elsewhere it is the
   * portable search over the same fields.
   */
  text?: boolean;
  /** A text index's language (`"english"`, `"german"`, …): stemming and stop words on Postgres and Mongo. */
  language?: string;
  /**
   * On a `text` index: also store the fields' distinct words with every record, so `search(query, { index })`
   * finds matching records in the store on engines without a text search of their own. Whole words only.
   * Add it to stored records with a migration's `addIndex` (docs/VECTOR_SEARCH.md).
   */
  portable?: boolean;
  /**
   * A vector index over one `vector()` field, for `nearest()`: HNSW on Postgres with pgvector.
   * `portable: "compact"` also stores a compact copy of the vector with every record, which `nearest()`
   * ranks by on engines without a vector search of their own (docs/VECTOR_SEARCH.md).
   */
  vector?: { metric?: VectorMetric; portable?: "compact" };
  /**
   * Partial-index predicate. With `unique`, the key is held only by the records it matches: `{ fields:
   * ["slug"], unique: true, where: eq("status", "published") }` keeps published slugs unique and lets
   * drafts share one. Every backend enforces it so, or refuses the index (`ready()` rejects) where its
   * engine can't express the predicate — see `IndexSpec.where`.
   */
  where?: Expression;
}

/**
 * How long a transaction that was lost to a concurrent one waits before it runs again, at most (ms): twice as long each time. Where many
 * want the same record one of them gets it at a time, so they have to spread out, over more than the commit of one takes.
 */
const FIRST_PAUSE = 10;
const LONGEST_PAUSE = 1_000;

/** How many records are read again at once before a commit that the store can't hold to them itself (`compare`). */
const COMPARED_AT_ONCE = 500;

/**
 * What Postgres (`deadlock_detected`, `serialization_failure`) and MySQL tell of a transaction that they ended for another one's sake;
 * and what a write in one of theirs fails with that goes on being shown a record as it was when that began, and so can't be made on it as
 * it is now (`PatchContentionError`, `RemovalConditionError`).
 */
const LOST_TO_ANOTHER: ReadonlySet<unknown> = new Set(["40P01", "40001", "ER_LOCK_DEADLOCK", 1213, "PATCH_CONTENTION", REMOVAL_CONDITION]);

/** Whether `error` is such a failure, or carries one: as the `cause` of the application's own, say. */
function isLostToAnother(error: unknown, depth = 0): boolean {
  if (typeof error !== "object" || error === null || depth > 8) return false;
  const { code, errno, cause, errors } = error as { code?: unknown; errno?: unknown; cause?: unknown; errors?: unknown };
  if (LOST_TO_ANOTHER.has(code) || LOST_TO_ANOTHER.has(errno)) return true;
  return isLostToAnother(cause, depth + 1) || (Array.isArray(errors) && errors.some((one) => isLostToAnother(one, depth + 1)));
}

/** The records of `model` that have been written in the transaction. */
const writtenIn = ({ unit, written }: ActiveTransaction, model: string): Iterable<string> =>
  unit ? unit.rows(model).keys() : (written.get(model) ?? []);

/** Whether `error` says that nothing is stored: a refusal, or a transaction ended for another one's sake. */
const isKnown = (error: unknown): boolean =>
  (error instanceof ObjectRepositoryError && !(error instanceof RemoteError)) || isLostToAnother(error);

/** The one of two write baselines that is what the record was the last time it was read, or told of. */
const laterOf = (a: JsonObject | undefined, b: JsonObject | undefined): JsonObject | undefined =>
  a && b ? (QueryCache.knownSince(a) > QueryCache.knownSince(b) ? a : b) : (a ?? b);

/**
 * Entry point for defining models (ARCHITECTURE.md §5).
 *
 * All repositories from one manager share a single backend, which serves many models keyed by
 * `plan.model`. Swapping the backend (in-memory → IndexedDB → a sync composite) is a one-line
 * change here, by design.
 */
export class RepositoryManager {
  private readonly backend: Backend;
  private readonly ctx: Context;
  private readonly generateId: (() => string) | undefined;
  private readonly schema: SchemaVersioning | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly registry = new Map<string, Repository<any>>();
  private readonly resolve: RelationResolver = Object.assign((model: string) => this.registry.get(model), {
    all: () => this.registry.values()
  });
  /** Enough of each model's definition to rebuild it over a tx-scoped backend (interactive transactions). */
  private readonly defs = new Map<
    string,
    {
      properties: PropertyMap;
      timestamps: TimestampFields | null;
      softDelete: SoftDeleteConfig | null;
      /** Retained because a migration's generic pass needs to re-register the model's full layout. */
      indexes: IndexDecl[] | undefined;
    }
  >();
  /** Shared with every repository so an immediately-persisting write can refuse to escape a transaction. */
  private readonly txState: TransactionState = { mode: "none" };
  /**
   * Transactions open on this manager. They can end in any order (two requests' transactions
   * interleave), so the mode goes back to "none" when the last one ends — not when the most recent
   * one's predecessor did.
   */
  private openTransactions = 0;
  /** Writes the outer repositories queued on the backend and haven't flushed, so a failed flush can drop them. */
  private readonly pending: PendingWrites;
  /** Whether the repositories read `get()`/`list()` through to the store (see the `readThrough` option). */
  private readonly readThrough: boolean;
  /** Which compatibility windows the store says have closed — read once a model declares one. */
  private readonly windows = new WindowState();
  private windowsLoaded = false;
  /**
   * Set while this manager starts a migration run: the journal it is about to write may withhold a
   * unique index a model declares, so a model registered meanwhile goes without its unique indexes and
   * is registered again once the run has recorded what it withheld.
   */
  private migrationStarting = false;
  private readonly registerAfterRun = new Set<string>();
  /**
   * Baselines taken before this process's own migrate()/rollback() ran: its writes reach the baselines
   * through the change feed as they happen, so by the time the run's ops are replayed onto the cached
   * instances, the baselines no longer say what those instances were loaded as.
   */
  private runSnapshots: Map<string, Map<string, JsonObject>> | null = null;
  /** The applied journal rows this process knows about; newer ones changed the store behind it. */
  private seenApplied: Map<string, JournalRow> | null = null;

  private readonly onProvisionError: (model: string, error: unknown) => void;
  private readonly provisioning: Promise<void>[] = [];

  constructor(options: RepositoryManagerOptions = {}) {
    this.onProvisionError =
      options.onProvisionError ?? ((model, error) => console.error(`[object-repository] provisioning "${model}" failed`, error));
    this.backend = options.backend ?? new InMemoryBackend();
    this.pending = new PendingWrites(this.backend);
    this.ctx = options.context ?? SYSTEM_CONTEXT;
    this.readThrough = options.readThrough ?? this.backend.capabilities.sharedStore === true;
    this.generateId = options.generateId;
    this.schema = options.schema;
    // Behind a RemoteBackend, the journal read a window-declaring `define()` starts goes out before the
    // handshake can (its fingerprint needs every model defined), and a versioned server refuses it: read
    // again once the handshake has set this client's advertisement, or every window stays open.
    let target: Backend | null = null;
    try {
      target = migrationTarget(this.backend);
    } catch {
      // a store migrations refuse to reach through (a multi-write backend): no journal to follow
    }
    if (target && isJournalSource(target)) {
      target.onSchemaAdvertised?.(() => {
        if (!this.windowsLoaded) return;
        // Unknown again until re-read: a save made meanwhile is held, as it is at startup.
        this.windows.known = false;
        this.windows.ready = this.windows.ready
          .then(() => this.refreshSchemaState().catch(() => {}))
          .then(() => {
            this.windows.known = true;
          });
      });
    }
  }

  /**
   * Resolves once every defined model is provisioned; rejects with the first provisioning failure. A
   * model declaring a compatibility window is registered only after the journal is read, so that wait
   * is included.
   */
  async ready(): Promise<void> {
    await this.windows.ready;
    await Promise.all(this.provisioning);
  }

  /** Define a model and get back a repository typed by its property map. */
  define<P extends PropertyMap, F extends string = typeof SOFT_DELETE_FIELD, C extends string = "createdAt", U extends string = "updatedAt">(
    config: DefineConfig<P> & { timestamps: TimestampsOption<C, U>; softDelete: true | { field?: F } }
  ): Repository<WithInjected<P, TimestampProperties<C, U> & SoftDeleteProperties<F>>>;
  define<P extends PropertyMap, F extends string = typeof SOFT_DELETE_FIELD>(
    config: DefineConfig<P> & { softDelete: true | { field?: F } }
  ): Repository<WithInjected<P, SoftDeleteProperties<F>>>;
  define<P extends PropertyMap, C extends string = "createdAt", U extends string = "updatedAt">(
    config: DefineConfig<P> & { timestamps: TimestampsOption<C, U> }
  ): Repository<WithInjected<P, TimestampProperties<C, U>>>;
  define<P extends PropertyMap>(config: DefineConfig<P>): Repository<P>;
  define<P extends PropertyMap>(config: DefineConfig<P>): Repository<P> {
    const softDelete = config.softDelete
      ? { field: (typeof config.softDelete === "object" ? config.softDelete.field : undefined) ?? SOFT_DELETE_FIELD }
      : null;
    const timestamps = timestampFields(config.name, config.timestamps);
    if (timestamps) {
      for (const name of [timestamps.createdAt, timestamps.updatedAt]) {
        // Stamped on every save: under the soft-delete marker's name it would hide every record.
        if (softDelete?.field === name) throw new Error(`define("${config.name}"): timestamps can't use "${name}", the soft-delete marker's name.`);
      }
    }
    let properties = timestamps ? withTimestamps(config.properties, timestamps) : config.properties;
    if (softDelete) properties = withSoftDelete(properties, softDelete.field);
    const typed = properties as P;
    assertNoReservedNames(config.name, typed);
    assertMirrorsAreSound(config.name, typed);
    namedIndexes(typed, config.indexes); // refuses two of one name
    const repository = new Repository<P>(
      config.name,
      typed,
      this.backend,
      this.ctx,
      this.resolve,
      timestamps,
      softDelete,
      this.generateId,
      { state: this.txState, pending: this.pending },
      this.windows,
      this.readThrough,
      searchIndexes(typed, config.indexes)
    );
    // Registered by name so relations resolve their target regardless of definition order.
    this.registry.set(config.name, repository);
    this.defs.set(config.name, {
      properties: typed,
      timestamps,
      softDelete,
      indexes: config.indexes
    });

    const waits = this.waitsForJournal(config.name);
    if (waits && !this.windowsLoaded) {
      this.windowsLoaded = true;
      this.windows.known = false;
      this.windows.ready = this.refreshSchemaState()
        .catch(() => {
          // An unreadable journal leaves every window open: right until the contract runs, and the
          // same state this process would have without the journal at all.
        })
        .then(() => {
          this.windows.known = true;
          for (const name of this.defs.keys()) if (this.waitsForJournal(name)) this.registerGated(name);
        });
    }
    // Let schema-aware backends (IndexedDB, SQL) provision stores/indexes/columns from the metadata.
    // A model declaring a window waits for the journal (registered just above, once it is read):
    // registered with every window open, it would re-create a legacy column a contract has dropped.
    // So does a unique index on a versioned manager: built now, it would refuse an older build's writes
    // before the contract that adds it is released.
    if (!waits) this.register(config.name);
    else if (this.windows.known) this.registerGated(config.name);
    else this.declare(config.name); // (a policy knows of the window from now on)

    return repository;
  }

  /**
   * A sequence: numbers handed out once each, across every process on this store — the portable
   * AUTO_INCREMENT. `await orm.sequence("posts").next()` takes the next one; `reserve(n)` a block.
   * Not transactional, like a database sequence: a number taken inside a transaction that rolls back is
   * not given back (see `Sequence`). Only on a single Postgres or MySQL connection, instead of a pool, is it part of the
   * transaction that is open there, and handed out again.
   */
  sequence(name: string, options?: SequenceOptions): Sequence {
    return new Sequence(this.backend, this.ctx, name, options);
  }

  /**
   * Run `fn` as one atomic unit and commit everything it wrote, or roll back on error.
   *
   *   await orm.transaction(async () => { accounts.save(from); accounts.save(to); });
   *
   * `fn` also receives a `tx` **scope**: its repositories (`tx.repository(name)`) write into this
   * transaction alone, whatever else runs concurrently on the same backend.
   *
   * On a backend with interactive transactions (Postgres / MySQL), the `tx` repositories read and write
   * on the transaction's own connection: a write you `persist()` through one is visible to a later read
   * through the same scope, before commit, and `patch`/`upsert` run inside the transaction —
   *
   *   await orm.transaction(async (tx) => {
   *     const accounts = tx.repository<typeof accounts>("Account");
   *     const a = await accounts.get(id);           // reads on the tx connection
   *     accounts.save({ ...a, balance: a.balance - 10 });
   *     await accounts.persist();                   // now visible to the next tx read
   *   });
   *
   * Every other backend (in-memory, IndexedDB, SQLite / D1, Mongo) **batches**: the `tx` repositories
   * queue their writes in a unit of work of the transaction's own, and it commits as one flush when `fn`
   * returns. There a `tx` repository's `persist()` writes nothing yet, and a query finds the records that
   * matched before the transaction's own writes, though each as those have left it; `get`, `patch`/`patchWhere`/`upsert`/
   * `create` read with those writes applied, and the latter queue what they change.
   * (On Mongo that flush is a multi-document transaction on a replica set, and its writes are undone on
   * failure elsewhere — see `MongoBackend.persist`.)
   *
   * What a write-batching transaction's `patch`/`patchWhere`/`removeWhere`/`upsert` went by is **held** to the commit: that the record is there, the
   * fields a guard or filter names and those an operation or expression computes from, and the whole record with `returning`. Where
   * another writer has changed any of it since, nothing is stored and `transaction()` rejects with a `TransactionConflictError`: run it
   * again, or have `retries` do it (`TransactionOptions`). So a guard decides, and no increment is lost, as in a database's transaction,
   * where the row stays locked. What `get()` and queries read isn't held on any store (Postgres and MySQL run it at their default
   * isolation level), nor what a save of an instance goes over: put what matters into a guard. The store looks at the records in the
   * flush itself; a backend without `queueCheck` (`RemoteBackend`, one of somebody's own) has them read again just before it, which
   * leaves a gap of moments.
   *
   * The instances that `fn` is given are the transaction's own, through whichever repository: what it writes shows on these. Those
   * that the outer repositories serve take the committed values once it commits (except fields edited and not yet saved here). One
   * of these may be saved in there as well: what the application has changed on it is stored then. (Who holds that object sees the
   * change before.)
   *
   * If `fn` throws, nothing it wrote is stored: the DB transaction rolls back, or the unit of work is
   * dropped. An instance you hold is then what it would be without the transaction, with what you have changed on it: also what was saved
   * in there is a change not saved yet. One that was made in there is nobody's record, until it is saved again.
   *
   * The transaction covers the code running inside `fn`, followed through every `await` (an
   * `AsyncLocalStorage` context), and nothing else. What is done through the *outer* repositories inside
   * `fn` is done in it as if through `tx` (an outer `persist()` there writes nothing until the transaction
   * ends, on a batching backend). In a database transaction, though, reads through them see only committed data, and
   * `patch`/`patchWhere`/`upsert`/`create` on them are refused: use the `tx` repositories for
   * those. Code outside `fn` is untouched: it reads what is committed, a concurrent request's writes are neither committed nor
   * discarded with the transaction, and its `patch()`/`upsert()` run as usual.
   *
   * Called in the callback of a transaction of the same manager, it is a **part of that one**: it sees what that has written, and what
   * it writes is stored when the outermost commits. If its `fn` throws, only that is taken back, and the outer one may catch the error
   * and go on (on Postgres and MySQL it is a savepoint). What `fn` has left running then (the others of a `Promise.all()`) may not
   * write any more while the outermost is open. Several begun at once run one after the other, and the outer one's own
   * writes wait for them meanwhile: an inner one that waits for such a write in turn never ends. Another manager's is independent, but
   * on a single Postgres or MySQL connection, which has one transaction at a time: there all that is written meanwhile, whoever does,
   * is part of the one that is open.
   *
   * Where the runtime has no `AsyncLocalStorage` (a browser), the transaction can't tell its own code
   * from a concurrent caller's, and falls back to covering the whole manager while it is open: outer
   * writes go to the backend's shared queue and commit with the transaction, a throw discards that
   * queue, and every outer `patch()`/`upsert()`/`create()` is refused meanwhile. Nor can it tell that a
   * transaction begins inside another: `orm.transaction` is one of its own there, and `tx.transaction` a part of `tx`. While that runs,
   * writing with the scope of `tx` is refused, for it can't be told either whether that is done in the inner one or beside it.
   *
   * A batching backend must be able to drop its queue (`Backend.discardPending`), or the rolled-back
   * writes would be committed by the next `persist()`; a backend without it is refused.
   */
  async transaction<T>(fn: (tx: TransactionScope) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    if (this.txState.migrating) throw new Error(`transaction() while ${this.txState.migrating} is running on the same store. Wait for it to finish.`);
    const { retries = 0 } = options;
    if (!(retries >= 0)) throw new RangeError(`transaction(…, { retries }) takes how often to try again, a number from 0 on: got ${String(retries)}.`);
    let outer = txContext.current(this.txState);
    while (outer?.ending) outer = outer.parent; // (called by what its callback has left running)
    if (outer) refuseLeft(this.txState, "transaction()");
    if (outer) return this.inside(outer, fn); // (what `retries` run again is the outermost)
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.outermost(fn);
      } catch (error) {
        const lost = this.refused.has(error as object) || isLostToAnother(error);
        if (!lost || attempt > retries) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(FIRST_PAUSE * 2 ** attempt, LONGEST_PAUSE)));
      }
    }
  }

  /** The errors that commits here were refused with for a conflict: one that a callback throws is none of its transaction's. */
  private readonly refused = new WeakSet<object>();

  private async outermost<T>(fn: (tx: TransactionScope) => Promise<T>): Promise<T> {
    // So no write inside `fn` has to wait for the journal to be read, and saves held until it was are
    // committed before the transaction, as their persist() would have.
    await this.windows.settled();
    this.pending.release();
    // A backend that has transaction() but declares `transactions: false` (a SQL executor with no
    // transaction hook) can't isolate or roll back: it takes the write-batching path below.
    if (isTransactional(this.backend) && this.backend.capabilities.transactions) return this.inDatabase(this.backend, fn);
    if (typeof this.backend.discardPending !== "function") {
      throw new Error(
        "transaction() needs a backend that can drop queued writes (`discardPending`) when it has no interactive `transaction()`: without it, a rolled-back transaction's writes would be committed by the next persist(). Implement discardPending on the backend (and forward it through any decorator)."
      );
    }
    return this.inUnit(fn);
  }

  /** Store what a write-batching transaction has written, all of it or, where what it went by isn't so any more, nothing. */
  private async commit(active: ActiveTransaction): Promise<void> {
    const { backend } = this;
    const unit = active.unit!;
    const { flying } = this.pending.store;
    const taken = new Batch();
    /** Whether the flush has begun: what becomes of one that then fails isn't known, unless the store has refused it. */
    let isSent = false;
    try {
      // Writes other callers queued and haven't persisted stay theirs. Not so where the backend can't set them apart, nor
      // without the async context, where the writes the outer repositories made inside `fn` are among them.
      const [repository] = this.registry.values();
      const alone = !repository || (txContext.available && canSetApart(backend));
      const checks = unit.checks();
      // Nobody writes in between where the store looks at the records in the flush. Before it, a gap is left; but what is queued
      // along with the flush of others isn't to be lost for this one.
      if (checks.length && !(alone && isChecking(backend))) await this.compare(checks);
      const queue = () => {
        // For those who hear of its writes (`StoreQueue.told`), they are the manager's: its repositories go on hearing of the records.
        for (const model of active.repositories.keys()) {
          for (const [uuid, write] of unit.rows(model)) if (write) this.registry.get(model)!.noteCommitted(taken, uuid, write);
        }
        flying.add(taken);
        if (isChecking(backend)) for (const { model, uuid, check, ctx } of checks) backend.queueCheck(model, uuid, check, ctx);
        unit.replay((model, uuid) => laterOf(this.registry.get(model)?.known(uuid), active.repositories.get(model)?.known(uuid)));
        isSent = true;
      };
      await (alone ? flushAlone(backend, queue, this.ctx) : repository.persistWith(queue));
    } catch (thrown) {
      const error = await this.conflictIn(unit, thrown);
      if (error instanceof TransactionConflictError) this.refused.add(error);
      else if (isSent && typeof error === "object" && error !== null) this.sent.add(error);
      throw error;
    } finally {
      flying.delete(taken);
    }
  }

  /** Make `checks` on the records as they are read now. */
  private async compare(checks: readonly Check[]): Promise<void> {
    for (const model of new Set(checks.map((check) => check.model))) {
      const own = checks.filter((check) => check.model === model);
      for (let at = 0; at < own.length; at += COMPARED_AT_ONCE) {
        const chunk = own.slice(at, at + COMPARED_AT_ONCE);
        const where: ExpressionNode = { type: "in", property: "uuid", values: chunk.map(({ uuid }) => uuid) };
        const rows = await this.backend.query({ model, where, order: [], paging: { start: 0 } }, this.ctx);
        const found = new Map(rows.map((row) => [String(row.uuid), row]));
        for (const { uuid, check } of chunk) check(found.get(uuid));
      }
    }
  }

  /**
   * What a commit was refused with: a conflict too, where another writer has inserted a record that the transaction was to insert itself,
   * since it looked for one; or has changed one that was to be removed with another (`RemovalConditionError`).
   */
  private async conflictIn(unit: UnitOfWork, error: unknown): Promise<unknown> {
    if (error instanceof RemovalConditionError) return new TransactionConflictError(error.model, error.uuid);
    if (!(error instanceof UniqueConstraintError) || String(error.fields) !== "uuid") return error;
    const inserted = [...unit.checks().filter(({ isAbsent }) => isAbsent), ...unit.inserted].filter(({ model }) => model === error.model);
    return this.compare(inserted).then(() => error, (conflict: unknown) => (conflict instanceof TransactionConflictError ? conflict : error));
  }

  /**
   * Run `fn` as a part of `outer`, a transaction that is open. Those of one transaction run one after the other (`Turns`).
   */
  private inside<T>(outer: ActiveTransaction, fn: (tx: TransactionScope) => Promise<T>): Promise<T> {
    const before = outer.turn ?? Promise.resolve();
    const turn = (goesAhead(outer) ? Promise.resolve() : before).then(async () => {
      if (outer.ending) throw new Error("The transaction that this one is a part of has failed before its turn came.");
      // What the outer one has queued comes before what the inner one writes, as it was made. If it is refused, that is for the
      // outer one's own `persist()` to tell, or its end: whoever catches what the inner one fails with needn't know of it.
      const [repository] = outer.repositories.values();
      if (repository && outer.pending.isQueued) {
        await repository.persist().catch((error: unknown) => outer.pending.refuse(error));
      }
      return outer.turns.inside(() => (outer.unit ? this.inUnit(fn, outer) : this.inDatabase(outer.backend, fn, outer)));
    });
    outer.turn = Promise.allSettled([before, turn]);
    return turn;
  }

  /** Run `fn` in a transaction of `backend`, a database's: with `outer`, the one it is the backend of, as a savepoint in that. */
  private async inDatabase<T>(backend: Backend, fn: (tx: TransactionScope) => Promise<T>, outer?: ActiveTransaction): Promise<T> {
    const pending = new PendingWrites();
    let active: ActiveTransaction | undefined;
    let done: (() => void) | undefined;
    const run = async (txBackend: Backend) => {
      if (active) await this.giveBack(active, outer, done, false); // (by an executor that runs one again which was lost to another)
      done = undefined;
      active = this.begin({ mode: "interactive", backend: txBackend, pending, store: pending.store }, outer);
      const result = await this.run(active, fn);
      done = this.expect(active);
      return result;
    };
    // (One of somebody's own whose transactions know of none inside them: what fails takes the whole of it back.)
    const isNestable = !outer || (isTransactional(backend) && backend.capabilities.transactions);
    let result: T;
    try {
      result = await (isNestable && isTransactional(backend) ? backend.transaction(run, this.ctx) : run(backend));
    } catch (error) {
      if (!isNestable) outer.spoiled ??= { reason: error };
      // Rolled back: what its writes carried was never stored. (Where it is the commit that fails, that needn't be so.)
      if (active) await this.giveBack(active, outer, done, !!done && !outer && !isKnown(error));
      throw error;
    }
    await this.handOver(active!, outer);
    return result;
  }

  /** Run `fn` with a unit of work, which holds what it writes: in front of the one of `outer`, inside that. */
  private async inUnit<T>(fn: (tx: TransactionScope) => Promise<T>, outer?: ActiveTransaction): Promise<T> {
    const unit = new UnitOfWork(this.backend, outer?.unit, (model, uuid) => active.repositories.get(model)?.follow(uuid));
    const pending = new PendingWrites();
    const active = this.begin({ mode: "batching", backend: unit.view, pending, store: this.pending.store, unit }, outer);
    let done: (() => void) | undefined;
    let result: T;
    try {
      result = await this.run(active, fn);
      done = this.expect(active);
      if (!outer) await this.commit(active);
    } catch (error) {
      // The unit's writes, the outer repositories' made inside `fn` among them, are just dropped.
      unit.leave();
      if (!done && !outer && !txContext.available) {
        // Without the async context, those of the outer repositories are on the backend's queue: discard it, and stop
        // serving the instances it carried.
        const outside = this.pending.take();
        this.backend.discardPending!();
        outside.drop(error);
        outside.outcome = rejected(error);
      }
      await this.giveBack(active, outer, done, this.sent.has(error as object) && !isKnown(error));
      throw error;
    }
    if (outer) {
      const written = [...active.repositories.keys()].map((model) => [model, [...unit.rowsInside(outer.unit, model).keys()]] as const);
      unit.finish();
      for (const [model, uuids] of written) for (const uuid of uuids) outer.repositories.get(model)?.follow(uuid);
    }
    await this.handOver(active, outer);
    return result;
  }

  /** The errors that a commit has failed with after it was sent to the store. */
  private readonly sent = new WeakSet<object>();

  /** A transaction that begins, inside `outer` where that is given: with repositories of its own, made as they are used. */
  private begin(
    parts: Pick<ActiveTransaction, "mode" | "backend" | "pending" | "store" | "unit">, outer?: ActiveTransaction
  ): ActiveTransaction {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const repositories = new Map<string, Repository<any>>();
    const resolve = Object.assign((model: string) => repositories.get(model) ?? make(model), {
      all: () => [...this.defs.keys()].map((model) => resolve(model)!)
    });
    const outside = outer?.resolve ?? this.resolve;
    const turns = new Turns(() => active);
    const active: ActiveTransaction = { owner: this.txState, ...parts, written: new Map(), turns, repositories, resolve, outside };
    const backend = closedAfter(active.backend, active);
    const make = (model: string) => {
      const def = this.defs.get(model);
      if (!def) return undefined;
      const own = { state: this.txState, pending: active.pending, active };
      const repository = new Repository(
        model, def.properties, backend, this.ctx, resolve, def.timestamps, def.softDelete, this.generateId, own, this.windows,
        this.readThrough, searchIndexes(def.properties, def.indexes)
      );
      repositories.set(model, repository);
      if (active.closed) repository.dispose();
      return repository;
    };
    beginInside(active, outer);
    return active;
  }

  /** Run the callback of the transaction `active`, and all that it began and didn't wait for. */
  private async run<T>(active: ActiveTransaction, fn: (tx: TransactionScope) => Promise<T>): Promise<T> {
    this.enterTransaction(active.mode);
    /** The transactions inside it that it has begun. (One that failed has told its caller.) */
    const inner = async () => {
      for (let turn: unknown; turn !== active.turn; ) await (turn = active.turn);
    };
    try {
      const answer = await txContext.run(active, () => fn(this.scopeOf(active)));
      await inner();
      active.ending = true;
      await active.pending.finished(); // a persist() `fn` didn't wait for
      await active.turns.end(); // nor for these: sent once the transaction has ended, they would be stored by themselves
      const refused = active.pending.takeRefused();
      if (refused) throw refused.reason;
      await this.settleRemovals(active);
      if (active.spoiled) throw active.spoiled.reason;
      return answer;
    } catch (error) {
      active.ending = true;
      active.failed = true;
      await inner();
      await active.turns.end();
      throw error;
    } finally {
      this.close(active);
    }
  }

  /**
   * `active` is about to be stored, or to go over to the one around it: see `Repository.expect`. Returns what puts that back.
   */
  private expect(active: ActiveTransaction): () => void {
    const undo = [...active.repositories].map(([model, repository]) => repository.expect(active.outside(model)!));
    return () => undo.forEach((putBack) => putBack());
  }

  /** `active` is stored, or a part of `outer` now: what its repositories hold goes over to those around it. */
  private async handOver(active: ActiveTransaction, outer?: ActiveTransaction): Promise<void> {
    for (const [model, repository] of active.repositories) repository.handOver(active.outside(model)!);
    if (outer?.unit) return;
    // What has been written is read again where these hold instances of it: an event tells the fields a write didn't name as the writer
    // knew them. (It is stored, whether that can be asked for or not.)
    for (const [model] of active.repositories) await active.outside(model)!.refresh(writtenIn(active, model)).catch(() => {});
  }

  /**
   * `active` is taken back. `done` puts back what was expected of its commit, if it came to that; `isPerhapsStored`: that has failed,
   * and what it stored isn't known.
   */
  private async giveBack(
    active: ActiveTransaction, outer: ActiveTransaction | undefined, done: (() => void) | undefined, isPerhapsStored: boolean
  ): Promise<void> {
    active.failed = true;
    done?.();
    const backend = outer?.backend ?? this.backend;
    for (const [model, repository] of active.repositories) {
      if (isPerhapsStored) repository.rememberSaves(active.outside(model)!);
      await repository.giveBack((values) => {
        return backend.query({ model, where: { type: "in", property: "uuid", values }, order: [], paging: { start: 0 } }, this.ctx);
      });
      // (What the outer one has read beside it on its connection may have been of this one.)
      if (outer && !outer.unit) await outer.repositories.get(model)?.refresh(active.written.get(model) ?? []).catch(() => {});
    }
  }

  /**
   * The relations' `onDelete` for the removals a transaction queued and didn't persist itself, into its commit (a
   * refusal rolls it back).
   */
  private async settleRemovals(active: ActiveTransaction): Promise<void> {
    const [repository] = active.repositories.values();
    if (active.pending.hasRemovals() && repository) await txContext.run(active, () => repository.settleRemovals());
  }

  /**
   * The transaction's callback has returned or thrown: code it started that runs on (a timer, a
   * fire-and-forget write) is no longer inside it, and its own backend refuses further use. Its repositories hear of no change any more.
   */
  private close(active: ActiveTransaction): void {
    active.closed = true;
    for (const repository of active.repositories.values()) repository.dispose();
    this.leaveTransaction();
  }

  private enterTransaction(mode: TransactionMode): void {
    this.openTransactions++;
    this.txState.mode = mode;
  }

  private leaveTransaction(): void {
    if (--this.openTransactions === 0) this.txState.mode = "none";
  }

  /** What the callback of `active` is given. */
  private scopeOf(active: ActiveTransaction): TransactionScope {
    /** (A database's would have to create the table of a later one in the transaction, which MySQL commits with that.) */
    const models = active.unit ? this.defs : new Set(this.defs.keys());
    return {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      repository: <R extends Repository<any> = Repository<any>>(model: string): R => {
        const repository = active.resolve(model);
        if (!repository) throw new Error(`No model named "${model}" is defined on this manager.`);
        if (!models.has(model)) throw new Error(`The model "${model}" was defined after this transaction had begun. Define it before.`);
        return repository as unknown as R;
      },
      transaction: async (fn) => {
        const outer = txContext.innermost(active);
        refuseEnded(outer.ending ? { ...outer, closed: true } : outer, "A transaction's scope (tx.transaction(…))");
        refuseBeside(active, "transaction()");
        refuseLeft(this.txState, "transaction()");
        return this.inside(outer, fn);
      }
    };
  }

  /**
   * Have the backend tell none of this manager's repositories of writes any more: for one made for a single request or job,
   * once that is done. Without it, the backend keeps the manager, with every record it has read, for as long as it lives itself.
   * (Nobody has to call it for a manager made in a client's command.)
   */
  dispose(): void {
    for (const repository of this.registry.values()) repository.dispose();
  }

  /**
   * Escape hatch to the backend's native query language for what the compiler can't express — a
   * SQL string + params on the SQL backends, an aggregation pipeline on Mongo. Runs through the
   * backend's own connection and decorator stack (so it still reaches the real store the same way
   * every other operation does), and returns the driver rows untouched:
   *
   *   const rows = await orm.raw<{ region: string; n: number }>({
   *     sql: `SELECT region, COUNT(*) n FROM "sales" GROUP BY region`
   *   });
   *
   * The query is opaque, so row-level read policy is *not* woven into it — scope it yourself. Throws
   * if the configured backend has no raw hatch (e.g. in-memory / IndexedDB).
   */
  async raw<R extends Record<string, unknown> = Record<string, unknown>>(query: unknown, ctx?: Context): Promise<R[]> {
    if (!isRawQueryable(this.backend)) {
      throw new Error("The configured backend does not support raw queries.");
    }
    return (await this.backend.raw(query, ctx ?? this.ctx)) as R[];
  }

  /**
   * Apply a versioned migration set — renames, drops, type changes, index changes and data rewrites
   * the additive auto-provisioner can't do (ARCHITECTURE.md §13).
   *
   * Works on **every** backend, not just SQL: operations are portable, and a backend that can realize
   * one natively does, while the rest fall back to a shared record-rewriting reference. Run at
   * deploy/startup, before defining models against the new shape.
   *
   *   await orm.migrate([
   *     { name: "0001_add_status", up: (m) => m.addField("User", "status", "text", { fill: "active" }) },
   *     { name: "0012_fullname", schemaVersion: 7, up: (m) => m.renameField("User", "name", "fullName", "text") }
   *   ]);
   *
   * **This never destroys anything on its own.** A migration carrying a `schemaVersion` has its
   * destructive half withheld until `minSupportedSchemaVersion` reaches that number *and* the caller
   * passes `applyContracts` — until then those operations come back in the report's `deferred` and
   * `releasable` lists rather than running.
   */
  async migrate(migrations: Migration[], options: MigrateOptions = {}): Promise<MigrationReport> {
    return this.migrating("migrate()", async () => {
      await this.snapshotJournal();
      this.runSnapshots = this.snapshotAll();
      try {
        return await runMigrations(this.backend, migrations, this.runnerOptions(options));
      } finally {
        await this.refreshSchemaState().catch(() => {});
        this.runSnapshots = null;
      }
    });
  }

  /**
   * Run `body` with this manager's repositories refusing writes. The runner queues its pages on the
   * same backend: an application write queued meanwhile would be flushed with a page (before the
   * page's resume marker, on some stores) or discarded with a page that failed — silently either way.
   */
  private async migrating<T>(what: string, body: () => Promise<T>): Promise<T> {
    if (this.txState.migrating) throw new Error(`${what} while ${this.txState.migrating} is already running on this manager.`);
    if (this.txState.mode !== "none") throw new Error(`${what} can't run inside a transaction.`);
    this.migrationStarting = true;
    try {
      return await this.migratingNow(what, body);
    } finally {
      this.migrationStarting = false;
      // Registered without their unique indexes while the run started: now the journal says which of
      // them a pending contract still owes (`refreshSchemaState` ran at the end of the run).
      const models = [...this.registerAfterRun];
      this.registerAfterRun.clear();
      for (const model of models) this.register(model);
    }
  }

  private async migratingNow<T>(what: string, body: () => Promise<T>): Promise<T> {
    // Models defined just before the run may still be provisioning; their DDL racing the run's writes
    // deadlocks on MySQL. A failed provisioning is reported through onProvisionError and ready().
    await Promise.allSettled(this.provisioning);
    // Writes the application queued and hasn't persisted yet go out first, as it asked, under the shape
    // it wrote them for. Left queued, the runner's first flush would commit them with its own writes,
    // and a failed run's discard would drop them.
    const [repository] = this.registry.values();
    if (repository) await repository.persist();
    else await this.backend.persist(this.ctx);
    this.txState.migrating = what;
    try {
      return await body();
    } finally {
      delete this.txState.migrating;
    }
  }

  /**
   * Re-read the migration journal: stop mirroring compatibility windows whose contract has run, and
   * bring the repositories' write baselines in line with any field a migration has since dropped or
   * renamed (otherwise a save of a record loaded earlier writes the dropped field back). `migrate()` and `rollback()` do this for their own process; a long-running
   * process whose store was migrated by another (a deploy step releasing a contract) calls it to pick
   * the change up, or is restarted without the retired property.
   */
  async refreshSchemaState(): Promise<void> {
    const rows = await this.loadJournal();
    // Journalled work this process hasn't seen yet changed the stored shape under its repositories.
    const applied = rows.filter((row) => row.status === "applied");
    if (this.seenApplied) {
      // Replayed in the order they ran — the journal loads in id (hash) order, and a rename followed
      // by a drop of the renamed field, replayed backwards, would leave the field behind to resurrect.
      const fresh = applied.filter((row) => !this.seenApplied!.has(journalKey(row))).sort(appliedOrder);
      await this.replayOnto(fresh.flatMap((row) => row.ops));
      // A row that has gone was rolled back — elsewhere, since this process's own rollbacks report
      // each reverted migration as it goes. Its `down` isn't journalled, so what it changed can't be
      // replayed: re-read what the store now holds for the models it touched.
      const current = new Set(applied.map(journalKey));
      const touched = new Set<string>();
      for (const [key, row] of this.seenApplied) {
        if (current.has(key)) continue;
        for (const op of row.ops) if ("model" in op) touched.add(op.model);
      }
      for (const model of touched) await this.registry.get(model)?.reloadBaselines();
    } else {
      // No earlier read to tell what ran since records were loaded (a process that never migrated or
      // declared a window): re-read every loaded record's baseline from the store, which is exact.
      for (const repository of this.registry.values()) await repository.reloadBaselines();
    }
    this.seenApplied = new Map(applied.map((row) => [journalKey(row), row]));
    const changed = this.windows.update(rows);
    for (const model of changed) {
      this.register(model);
      this.registry.get(model)?.windowsChanged();
    }
  }

  /**
   * Apply ops a migration ran to this process's repositories: their baselines follow the stored shape,
   * and cached instances take the values the ops rewrote (compared against the baselines as they were
   * before any op was replayed, so a field the application edited meanwhile is left alone).
   */
  private async replayOnto(ops: MigrationOp[]): Promise<void> {
    const snapshots = new Map<string, Map<string, JsonObject>>();
    for (const op of ops) {
      if (!("model" in op) || !rewritesValues(op) || snapshots.has(op.model)) continue;
      const repository = this.registry.get(op.model);
      if (repository) snapshots.set(op.model, this.runSnapshots?.get(op.model) ?? repository.snapshotBaselines());
    }
    for (const op of ops) if ("model" in op) this.registry.get(op.model)?.storeChanged(op);
    for (const [model, snapshot] of snapshots) {
      const repository = this.registry.get(model)!;
      await repository.adoptMigratedValues(snapshot);
      this.runSnapshots?.set(model, repository.snapshotBaselines()); // what its instances now reflect
    }
  }

  /** Every repository's baselines, as they stand before this process runs a migration. */
  private snapshotAll(): Map<string, Map<string, JsonObject>> {
    return new Map([...this.registry].map(([model, repository]) => [model, repository.snapshotBaselines()]));
  }

  /** The store's journal — through the server, for a client whose server won't serve the journal models. */
  private loadJournal(): Promise<JournalRow[]> {
    const target = migrationTarget(this.backend);
    return isJournalSource(target) ? target.readMigrationJournal(this.ctx) : new BackendJournal(target, this.ctx).load();
  }

  /** Remember which journal rows exist before this process migrates, so it can tell what ran. */
  private async snapshotJournal(): Promise<void> {
    if (this.seenApplied) return;
    try {
      const rows = await this.loadJournal();
      this.seenApplied = new Map(rows.filter((row) => row.status === "applied").map((row) => [journalKey(row), row]));
    } catch {
      // unreadable: nothing to compare against, as for a process that never read it
    }
  }

  /**
   * Whether `model` is provisioned only once the journal is read: it declares a compatibility window,
   * or, on a versioned manager, a unique index (which a pending contract may still owe).
   */
  private waitsForJournal(model: string): boolean {
    const def = this.defs.get(model);
    if (!def) return false;
    if (declaresWindow(def.properties)) return true;
    return this.schema !== undefined && indexSpecs(def.properties, def.indexes).some((index) => index.unique);
  }

  /**
   * Register a model that waited for the journal. While this manager is starting a migration, the
   * journal may be about to withhold one of its unique indexes: register it without them for now.
   */
  private registerGated(model: string): void {
    if (!this.migrationStarting) return this.register(model);
    this.registerAfterRun.add(model);
    this.register(model, true);
  }

  /** (Re-)register a model's layout under the current window state; `holdUnique` leaves out its unique indexes. */
  private register(model: string, holdUnique = false): void {
    this.declare(model);
    if (!this.defs.has(model) || !isSchemaAware(this.backend)) return;
    // define() stays synchronous, so a rejected async provision must not become an unhandled rejection
    // (fatal on Workers/Node). Report it via onProvisionError and keep it observable through ready().
    // Whether the backend retries lazily is its own (see `onProvisionError`).
    let provisioned: Promise<void>;
    try {
      const layout = this.layout(model);
      provisioned = Promise.resolve(
        this.backend.registerModel(
          model,
          // A unique index a pending contract still owes is the contract's to build (`isWithheld`).
          layout.indexes.filter((index) => !(index.unique && (holdUnique || this.windows.isWithheld(model, index.name)))),
          layout.fields
        )
      );
    } catch (error) {
      provisioned = Promise.reject(error);
    }
    // A warning means the model is provisioned and its writes go on: report it, don't fail ready() with it.
    provisioned = provisioned.catch((error: unknown) => {
      if (!isProvisionWarning(error)) throw error;
      this.onProvisionError(model, error);
    });
    this.provisioning.push(provisioned);
    provisioned.catch((error) => this.onProvisionError(model, error));
  }

  /**
   * Revert exactly the `count` most recently applied migrations (default 1), newest first.
   *
   * Refuses the whole rollback, before anything runs, if one of them can't be reverted safely: no
   * `down`, a compatibility window still open, or data destroyed that `down` cannot restore. See
   * docs/MIGRATIONS.md.
   */
  async rollback(migrations: Migration[], count = 1, options: MigrateOptions = {}): Promise<MigrationReport> {
    return this.migrating("rollback()", () => this.rollbackNow(migrations, count, options));
  }

  private async rollbackNow(migrations: Migration[], count: number, options: MigrateOptions): Promise<MigrationReport> {
    await this.snapshotJournal();
    this.runSnapshots = this.snapshotAll();
    try {
      return await rollbackMigrations(this.backend, migrations, count, {
        ...this.runnerOptions(options),
        // A `down` isn't journalled, so apply each one that ran to the baselines directly — as it
        // runs, so a rollback that fails part-way still accounts for the migrations it reverted.
        onRolledBack: async (migration) => {
          await this.replayOnto(await downOps(migration));
          for (const key of [...(this.seenApplied?.keys() ?? [])]) {
            if (this.seenApplied!.get(key)!.name === migration.name) this.seenApplied!.delete(key);
          }
        }
      });
    } finally {
      await this.refreshSchemaState().catch(() => {});
      this.runSnapshots = null;
    }
  }

  /**
   * What `migrate` *would* do: the operations pending, what the gate is withholding, and what
   * `applyContracts` would destroy right now. Reads the store and writes nothing, so it is safe in
   * production and belongs in CI as the "what does this deploy touch?" check.
   */
  async plan(migrations: Migration[], options: MigrateOptions = {}): Promise<MigrationPlan> {
    return planMigrations(this.backend, migrations, this.runnerOptions(options));
  }

  /**
   * Every defined model's stored layout: its fields as the backend stores them (name and stored type)
   * and its indexes. What `migrate()` hands the runner, and what `sqliteColumnsSql` takes.
   */
  layouts(): Record<string, { fields: FieldSpec[]; indexes: IndexSpec[] }> {
    const models: Record<string, { fields: FieldSpec[]; indexes: IndexSpec[] }> = {};
    for (const name of this.defs.keys()) models[name] = this.layout(name);
    return models;
  }

  /** Let the layers over the store that this manager doesn't write through know of `model` as well (`declareModel`). */
  private declare(model: string): void {
    try {
      declareModel(this.backend, model, this.layout(model));
    } catch {
      // an index it can't have: that is for `register` to tell
    }
  }

  private layout(model: string): { fields: FieldSpec[]; indexes: IndexSpec[] } {
    const { properties, indexes: declared } = this.defs.get(model)!;
    const indexes = indexSpecs(properties, declared);
    return { fields: withDerivedFields(fieldSpecs(properties, (legacy) => this.windows.isClosed(model, legacy)), indexes), indexes };
  }

  /**
   * Fill in what the runner needs from this manager: the declared schema versions, and every defined
   * model's field/index layout — without which a generic rewrite through a schema-aware backend would
   * refuse (it can't write a columnar table whose columns it hasn't been told about).
   */
  private runnerOptions(options: MigrateOptions): RunnerOptions {
    const models = this.layouts();
    return {
      ctx: this.ctx,
      ...(this.schema ? { schemaVersion: this.schema.schemaVersion } : {}),
      ...(this.schema?.minSupportedSchemaVersion !== undefined
        ? { minSupportedSchemaVersion: this.schema.minSupportedSchemaVersion }
        : {}),
      ...options,
      models: { ...models, ...(options.models ?? {}) }
    };
  }

  /**
   * A typed client for the server's command plane (task-based RPC), dispatched over `transport`. Type
   * it with the server's command-map type: `orm.commands<typeof commands>(transport)`. It integrates
   * with the data system automatically — the change events a command's writes produce come back with
   * the reply and are fed through this manager's backend, so a command-triggered mutation invalidates
   * the same query caches and drives the same reactive reloads as a local write (even over plain HTTP).
   */
  commands<M extends CommandMap>(transport: Transport): CommandClient<M> {
    return commandClient<M>(transport, {
      context: this.ctx,
      // A server that declares a schema version checks every request, commands included. Worked out per
      // call: a client made before its models are defined must not send the empty set's fingerprint,
      // and one with no models at all has no shape to compare — only its versions.
      schema: () => ({ ...(this.registry.size ? { fingerprint: this.fingerprint() } : {}), ...(this.schema ?? {}) }),
      onChanges: (events) => {
        // Route into the backend's change feed when it can receive them (a RemoteBackend); for an
        // in-process backend the command already ran against it, so its own feed fired the events.
        if (isChangeDeliverable(this.backend)) this.backend.deliverChanges(events);
      }
    });
  }

  /** Look up a previously defined repository by model name. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  repository(model: string): Repository<any> | undefined {
    return this.registry.get(model);
  }

  /**
   * A stable fingerprint of every model defined on this manager — the schema contract to compare
   * across a transport (`RemoteBackend.handshake`) so client/server drift is caught at connect time.
   */
  fingerprint(): string {
    const models: Record<string, PropertyMap> = {};
    for (const [name, repository] of this.registry) models[name] = repository.properties;
    return schemaFingerprint(models);
  }
}

/** The field names `timestamps` asks for, or `null` without it. */
function timestampFields(model: string, option: DefineConfig<PropertyMap>["timestamps"]): TimestampFields | null {
  if (!option) return null;
  if (option === true) return TIMESTAMP_FIELDS;
  const fields = { createdAt: option.createdAt ?? TIMESTAMP_FIELDS.createdAt, updatedAt: option.updatedAt ?? TIMESTAMP_FIELDS.updatedAt };
  for (const name of [fields.createdAt, fields.updatedAt]) {
    if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`define("${model}"): timestamps field name ${JSON.stringify(name)} must be a plain field name (letters, digits and _).`);
    }
  }
  if (fields.createdAt === fields.updatedAt) throw new Error(`define("${model}"): timestamps' createdAt and updatedAt can't share the name "${fields.createdAt}".`);
  return fields;
}

/** Add default `date()` timestamp properties, but never clobber ones the caller declared. */
function withTimestamps(properties: PropertyMap, fields: TimestampFields): PropertyMap {
  return { [fields.createdAt]: date(), [fields.updatedAt]: date(), ...properties };
}

/** Add the nullable soft-delete marker property, unless the caller already declared one by that name. */
function withSoftDelete(properties: PropertyMap, field: string): PropertyMap {
  if (field in properties) return properties;
  return { ...properties, [field]: softDeleteMarker() };
}

/** A field's type as a store is told it: a vector() is text, but one a store may have a column type of its own for. */
function storedType(property: { type: string; dimensions: number | undefined }): string {
  return property.dimensions === undefined ? property.type : vectorType(property.dimensions);
}

/**
 * The scalar columns a backend should provision, in declaration order.
 *
 * The legacy half of a compatibility window is omitted once that window is `closed` — its contract
 * has dropped the field. Not when the floor is raised: until the release re-copies it, the legacy
 * column is the authoritative copy, and leaving it out of the layout would send every write-through
 * to the JSON overflow while the column itself goes stale.
 */
function fieldSpecs(properties: PropertyMap, closed: (legacy: string) => boolean = () => false): FieldSpec[] {
  const heldBy = new Map<string, string>();
  for (const name of Object.keys(properties)) {
    const property = properties[name] as AnyProperty;
    if (property.kind === "scalar" && property.mirrors && !closed(name)) heldBy.set(property.mirrors, name);
  }
  const fields: FieldSpec[] = [];
  for (const name of Object.keys(properties)) {
    const property = properties[name] as AnyProperty;
    if (property.kind !== "scalar") continue;
    if (property.mirrors && closed(name)) continue;
    const legacy = heldBy.get(name);
    fields.push(legacy ? { name, type: storedType(property), mirroredBy: legacy } : { name, type: storedType(property) });
  }
  return fields;
}

/** Whether an op changes stored values a cached instance may hold stale (not only indexes). */
function rewritesValues(op: MigrationOp): boolean {
  return op.kind !== "addIndex" && op.kind !== "fillIndex" && op.kind !== "dropIndex" && op.kind !== "rawSql" && op.kind !== "createModel";
}

function declaresWindow(properties: PropertyMap): boolean {
  return Object.values(properties).some((property) => (property as AnyProperty).kind === "scalar" && Boolean((property as ScalarProperty<unknown>).mirrors));
}

/**
 * Property names a store keeps for itself, compared without case (MySQL column names ignore it), with
 * what holds them. A property by one of these names would collide with the store's own: the columnar
 * SQL stores would list the column twice and fail provisioning, while the reference, SQLite, IndexedDB
 * and Mongo would silently make a `uuid` property the record identity (and Mongo drops `_id`, and
 * `__ttl`, on read).
 */
const RESERVED_PROPERTY_NAMES: ReadonlyMap<string, string> = new Map([
  ["uuid", "the record identity, which every store keys records by (set it with createInstance({ uuid }))"],
  ["_extra", "the SQL stores' overflow column for fields without a column of their own (OVERFLOW_COLUMN)"],
  ["_id", "Mongo's document key"],
  ["__ttl", "the Mongo backend's BSON date copies of a model's TTL fields, which it strips from every read"],
  ["__ci", "the Mongo backend's folded copies of a model's case-insensitive index fields, which it strips from every read"],
  ...[...RESERVED_RECORD_FIELDS].map((name): [string, string] => [name.toLowerCase(), "the sync layer's bookkeeping on every stored record"])
]);

/**
 * Refuse a property a store can't hold under its name, the same way on every engine, when the model is
 * defined: a reserved name (`RESERVED_PROPERTY_NAMES`), a name with a `.` (every filter, sort and index
 * reads it as a path into a subdocument), or one starting with `$` (Mongo reads it as an operator).
 */
function assertNoReservedNames(model: string, properties: PropertyMap): void {
  for (const name of Object.keys(properties)) {
    const reserved = RESERVED_PROPERTY_NAMES.get(name.toLowerCase());
    const why = reserved
      ? `"${name}" is reserved for ${reserved}`
      : name.includes(".")
        ? `a "." in a property name reads as a path into a subdocument`
        : name.startsWith("$")
          ? `a property name can't start with "$" (Mongo reads it as an operator)`
          : isDerivedName(name)
            ? `names starting with "${LIBRARY_PREFIX}" are reserved for the fields the library keeps on a record, such as a portable index's`
            : null;
    if (why) throw new Error(`"${model}.${name}": ${why}. Declare the field under another name.`);
  }
}

/**
 * Reject compatibility-window declarations that can't hold: each is a case where mirroring would
 * appear to work and then quietly produce wrong data, so it is refused at definition time.
 */
function assertMirrorsAreSound(model: string, properties: PropertyMap): void {
  const scalars = new Set(
    Object.keys(properties).filter((name) => (properties[name] as AnyProperty).kind === "scalar")
  );
  for (const name of Object.keys(properties)) {
    const property = properties[name] as AnyProperty;
    if (property.kind !== "scalar" || !property.mirrors) continue;
    const canonical = property.mirrors;

    if (!scalars.has(canonical)) {
      throw new Error(
        `"${model}.${name}" mirrors "${canonical}", which is not a declared scalar property on this model.`
      );
    }
    if (property.deprecatedSince === undefined) {
      throw new Error(`"${model}.${name}" declares \`mirrors\` without \`deprecatedSince\`, so its window has no gate to close.`);
    }
    const target = properties[canonical] as AnyProperty;
    if (target.kind === "scalar" && (storedType(target) !== storedType(property) || (target.type === "scalar" && target.codec !== property.codec))) {
      // Mirroring copies stored values between the halves as they are. Different types would hand
      // the canonical field values in the legacy field's encoding — strings from an integer field,
      // comparisons that never match — and write them back into a field an older build reads.
      throw new Error(
        `"${model}.${name}" (${storedType(property)}) mirrors "${canonical}" (${storedType(target)}). Both halves of a window must have the same type; change a type by adding a new field and migrating values with a transform.`
      );
    }
    if (target.kind === "scalar" && target.unique) {
      // Two unique constraints over one logical value double-report in the uniqueness pre-check, and
      // the legacy half already carries the constraint until the contract runs.
      throw new Error(
        `"${model}.${canonical}" cannot be \`unique\` while "${name}" mirrors it — the legacy field carries the constraint until the window closes.`
      );
    }
    if (target.kind === "scalar" && target.mirrors) {
      throw new Error(
        `"${model}.${name}" mirrors "${canonical}", which mirrors "${target.mirrors}". Chained windows are not supported — close one before opening the next.`
      );
    }
  }
}

/**
 * Index specs from per-scalar `index`/`unique` hints plus the model-level `indexes` declarations. Two that
 * share a name are one index declared twice (in full, or by the hint and then in detail), or refused: a store
 * would build the first and skip the other.
 */
function namedIndexes(properties: PropertyMap, declared: IndexDecl[] | undefined): IndexSpec[] {
  const specs: IndexSpec[] = [];
  for (const name of Object.keys(properties)) {
    const property = properties[name] as AnyProperty;
    if (property.kind === "scalar" && (property.index || property.unique)) {
      specs.push({ name, fields: [{ path: name }], unique: property.unique });
    }
  }
  for (const decl of declared ?? []) {
    const fields: IndexField[] = decl.fields.map((f) => (typeof f === "string" ? { path: f } : f));
    const vector = vectorIndex(properties, decl, fields);
    if (decl.portable && !decl.text) throw new Error(`Index over "${fields.map((f) => f.path).join(", ")}": portable belongs to a text index (a vector index takes vector: { portable: "compact" }).`);
    specs.push({
      name: decl.name ?? `${fields.map((f) => f.path).join("_")}${vector ? `_${vector.metric}` : ""}_idx`,
      fields,
      unique: decl.unique,
      sparse: decl.sparse,
      ttlSeconds: decl.ttlSeconds,
      text: decl.text,
      ...(decl.language !== undefined ? { language: decl.language } : {}),
      ...(decl.portable ? { portable: true } : {}),
      ...(vector ? { vector } : {}),
      // A mistyped comparison in the predicate gets the reference's answer, as in a filter.
      where: decl.where ? foldMistypedFilter(decl.where.serialize(), properties) : undefined
    });
  }
  const hinted = specs.length - (declared?.length ?? 0);
  const byName = new Map<string, IndexSpec>();
  const definition = (spec: IndexSpec) => JSON.stringify(spec, (_key, value: unknown) => (value === false ? undefined : value));
  specs.forEach((spec) => {
    const same = byName.get(spec.name);
    const path = (index: IndexSpec) => index.fields.map((f) => f.path).join(", ");
    // A property's own `index: true` says less than a declaration of that index, which takes its place. `unique: true`
    // says more than one that holds the key for some of the records (`where`), or for none (a TTL index).
    const weaker = same?.unique && (spec.where !== undefined || spec.ttlSeconds !== undefined);
    const refined = same && specs.indexOf(same) < hinted && path(same) === path(spec) && !spec.text && !spec.vector && !weaker;
    if (same && !refined && definition(same) !== definition(spec)) {
      throw new Error(
        `Two different indexes are named "${spec.name}", over "${path(same)}" and "${path(spec)}": give one of them a \`name\` of its own.`
      );
    }
    if (!same || refined) byName.set(spec.name, refined && same.unique ? { ...spec, unique: true } : spec);
  });
  return [...byName.values()];
}

/** The model's indexes as a store is told them (`namedIndexes`), their fields checked. */
function indexSpecs(properties: PropertyMap, declared: IndexDecl[] | undefined): IndexSpec[] {
  const specs = namedIndexes(properties, declared);
  for (const field of specs.flatMap((spec) => spec.fields)) {
    if (!field.caseInsensitive) continue;
    const property = properties[field.path] as AnyProperty | undefined;
    if (property?.kind !== "scalar" || property.type !== "text") {
      throw new Error(`Index field "${field.path}" is caseInsensitive: it must be a top-level text() property.`);
    }
  }
  return specs;
}

/** The indexes a repository itself acts on: what `search` and `nearest` go through, and what they keep. */
function searchIndexes(properties: PropertyMap, declared: IndexDecl[] | undefined): IndexSpec[] {
  return indexSpecs(properties, declared?.filter((index) => index.text || index.vector || index.portable)).filter((index) => index.text || index.vector);
}

/** A declared vector index's settings, with the dimensions of the field it covers. */
function vectorIndex(properties: PropertyMap, decl: IndexDecl, fields: IndexField[]): IndexSpec["vector"] {
  if (!decl.vector) return undefined;
  const { metric = "cosine", portable } = decl.vector;
  const property = fields.length === 1 ? (properties[fields[0]!.path] as AnyProperty | undefined) : undefined;
  const refuse = (why: string) => new Error(`Vector index over "${fields.map((f) => f.path).join(", ")}": ${why}`);
  if (property?.kind !== "scalar" || property.dimensions === undefined) throw refuse("it takes exactly one vector() field.");
  if (!["cosine", "dot", "euclidean"].includes(metric)) throw refuse(`unknown metric "${metric}" (cosine, dot or euclidean).`);
  if (portable !== undefined && portable !== "compact") throw refuse(`portable must be "compact".`);
  if (decl.unique || decl.text || decl.ttlSeconds !== undefined || decl.where) throw refuse("it can't also be unique, text, TTL or partial.");
  return { metric, dimensions: property.dimensions, ...(portable ? { portable } : {}) };
}

/** A journal row's identity across reads: re-applying a phase (after a rollback) is a new event. */
function journalKey(row: JournalRow): string {
  return `${row.name}\0${row.phase}\0${row.appliedAt}`;
}

/**
 * The order journal rows were applied in: by time, then — for rows stamped in the same millisecond —
 * by name (migration names are conventionally sequence-prefixed) and phase (an expand precedes its
 * contract).
 */
function appliedOrder(a: JournalRow, b: JournalRow): number {
  if (a.appliedAt !== b.appliedAt) return a.appliedAt - b.appliedAt;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.phase === b.phase ? 0 : a.phase === "expand" ? -1 : 1;
}
