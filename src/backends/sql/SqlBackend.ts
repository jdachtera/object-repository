/**
 * A compiling, columnar SQL backend over any engine, driven by a `SqlDialect` (ARCHITECTURE.md §3,
 * §11).
 *
 * Each model is a **real table** with one natively-typed column per scalar field (plus a `uuid`
 * primary key and a JSON `_extra` overflow column for anything without a declared scalar column —
 * e.g. embedded relations). So filters/sort/paging/COUNT and grouped aggregates compile to plain
 * column SQL and secondary indexes are ordinary column indexes; anything the compiler can't express
 * (see `compile.ts`) falls back to fetching rows and running the in-memory reference, so results are
 * identical either way.
 *
 * Capabilities: reads, count, and aggregate push-down, schema-aware table + index creation, and the
 * change feed. `patchMany` runs natively under row locks; upserts use the repository's
 * read-modify-write fallback.
 */
import { askedTerms, type AskedTerm } from "../../expressions/textSearch.ts";
import type {
  AggregatingBackend,
  LeasingBackend,
  Backend,
  ChangeEvent,
  ChangeListener,
  CountingBackend,
  FieldSpec,
  IndexSpec,
  InsertMode,
  UnmetRemoval,
  PersistResult,
  PersistedChange,
  PatchOp,
  PatchingBackend,
  MultiPatchingBackend,
  RawQueryable,
  RewritingBackend,
  Rewritten,
  CheckingBackend,
  SchemaAwareBackend,
  TransactionalBackend,
  TextSearchingBackend,
  TextSearchOptions,
  VectorSearch,
  VectorSearchingBackend,
  Unsubscribe, PendingQueue
} from "../../core/Backend.ts";
import type { Capabilities, Context, JsonObject, JsonValue, Uuid } from "../../core/types.ts";
import type { MigrationOp, StoredType } from "../../migrations/types.ts";
import { changesColumns, lowerToSql, retypeThenRewrite, type Statement } from "./lower.ts";
import { canHold, columnKindOf, engineColumns, engineTypeName, narrowerColumn, narrowerColumnNotice, type EngineColumn } from "./engineColumns.ts";
import { blobConversionStatements } from "../sqlite/blobLayout.ts";
import { bigintKeyOf } from "../../core/bigint.ts";
import { decimalKeyOf, decimalSpec } from "../../core/decimal.ts";
import type { AggregatePlan, AggregateResultRow, ExpressionNode, QueryPlan, WindowPlan } from "../../core/QueryPlan.ts";
import { notify } from "../../core/notify.ts";
import { generateUuid } from "../../core/uuid.ts";
import { compensatedSum, reduceAggregatePlan } from "../../expressions/aggregateReduce.ts";
import { compareText } from "../../expressions/nodes.ts";
import { namedPaths } from "../../expressions/names.ts";
import { fieldsNamed, scan, scanPage } from "../util/scan.ts";
import { asOne, asStored, sayOf } from "../util/ontoStored.ts";
import {
  queuedCheck, queuedRewrite, resolveRewrites, splitQueue, type QueuedCheck, type QueuedRewrite, type Resolved
} from "../util/rewrites.ts";
import { batches, lengthOf } from "../util/batches.ts";
import { fieldPathsOf, isOver, renameInIndex } from "../util/indexFields.ts";
import { applyPatch, sameValue } from "../../repository/patch.ts";
import { PatchContentionError } from "../../repository/returning.ts";
import { columnKeeps, columnTakes } from "../../core/columnTakes.ts";
import { compileAggregate, compileOrder, compileWhere, compileWindow, INLINE_LIST_MAX, jsonSource, leftToMemory, longestList, mayFail, sortableColumn, supersetOf, type SqlFrag } from "./compile.ts";
import {
  castTruncate,
  encodeValue,
  jsonText,
  fieldTypeOfColumn,
  mysqlHash,
  mysqlIndexColumns,
  mysqlPrefixLength,
  mysqlWholeBytes,
  MYSQL_HASH_BYTES,
  MYSQL_PREFIXED_TYPES,
  OVERFLOW_COLUMN,
  physicalIndexName,
  postgresDialect,
  type IndexKey,
  type VectorColumnType,
  type SqlDialect
} from "./dialect.ts";
import { checkPaired } from "../util/inlineSql.ts";
import { DuplicateTries } from "../util/duplicateTries.ts";
import { RemovalConditions, unmet as unmetRemoval } from "../util/removals.ts";
import { copyStored } from "../../core/copy.ts";
import { RemovalConditionError } from "../../core/errors.ts";
import { UniqueConstraintError, uniqueKey, uniqueKeySpecs, uniqueKeyValue, uniqueScope, sameBatchConflict, type UniqueKeySpec } from "../util/unique.ts";
import { compileIndexPredicate, partialIndexWhere } from "./indexPredicate.ts";
import { indexDifferences, type StoredIndex } from "./indexDefinition.ts";
import { partOfAnother } from "./resilience.ts";
import { inSavepoint, savepointName } from "./sharedConnection.ts";
import { IndexConflictError } from "../../migrations/errors.ts";
import { mapUniqueError, type UniqueIndexInfo } from "../sqlite/uniqueError.ts";
import { ObjectRepositoryError } from "../../core/errors.ts";
import { ProvisionWarning, RESERVED_MODEL_PREFIX } from "../../core/Backend.ts";
import { canonicalVector, formatVector, parseVector, vectorDimensions, vectorScore, vectorType } from "../../core/vector.ts";

/**
 * What a concrete backend provides: run a parameterized statement, and (optionally) run a set of
 * statements inside a real DB transaction — `fn` receives a tx-scoped executor and its throw rolls
 * the whole thing back. Without it, `persist` still works, just not atomically.
 */
export interface SqlExecutor {
  run(sql: string, params: unknown[]): Promise<Record<string, unknown>[]>;
  transaction?<T>(fn: (tx: SqlExecutor) => Promise<T>, options?: TransactionOptions): Promise<T>;
  /**
   * The driver has no interactive transaction (Cloudflare D1): a transaction's writes are sent as one
   * batch when it ends and its reads run at once, outside it. So the backend never reads-then-writes
   * there: a patch is one `UPDATE`, a guarded one where it has to (`patchMany`).
   */
  readonly batchOnly?: boolean;
  /**
   * Inside a batch-only transaction: queue a write whose rows (`RETURNING`) come back once the batch has
   * run — so don't await it inside the transaction. `run` would run a statement with `RETURNING` at once.
   */
  queue?(sql: string, params: unknown[]): Promise<Record<string, unknown>[]>;
  /**
   * Run one read under server settings of its own (Postgres). A transaction that is open on the connection,
   * the library's or the application's, stays open and keeps its settings. Without it, the settings are left
   * out: they change how a search finds its records, not what a record is.
   */
  runWith?(settings: Readonly<Record<string, string>>, sql: string, params: unknown[]): Promise<Record<string, unknown>[]>;
  /**
   * Whether a transaction is open on the connection `run` uses, so that what it creates there can still be
   * rolled back. For one connection shared with the application, on an engine whose DDL a rollback undoes.
   */
  transactionOpen?(): Promise<boolean>;
  /**
   * On the executor a transaction is given: run `fn` as a part of it that ends with it, and is taken back by itself where `fn`
   * throws. `name`: for its savepoint, which no other one around it has. Without it, the backend sets the savepoint with `run`.
   */
  savepoint?<T>(fn: (tx: SqlExecutor) => Promise<T>, name: string): Promise<T>;
  /** On that executor, where others share its connection: `savepoint` for one write's statements, with no other set or released meanwhile. */
  inOneGo?<T>(write: () => Promise<T>, name: string): Promise<T>;
  /**
   * On that executor too, where others share its connection: whether the calling code runs in a transaction inside its own. The connection
   * runs what else is asked for there once that one is done, which so mustn't wait for it.
   */
  isAround?(): boolean;
}

/** What an executor is told of a transaction it is asked for; one may ignore it. */
export interface TransactionOptions {
  /** `fn` runs the application's code, which may wait for another transaction on the same executor. */
  interactive?: boolean;
}

/**
 * A raw SQL statement the compiler can't express — written in the target dialect's own placeholder
 * style (Postgres `$1`, MySQL `?`), run as-is. This is the SQL shape of `RawQueryable`'s `Q`.
 */
export interface SqlRawQuery {
  sql: string;
  params?: unknown[];
}

/** A migration step done natively. `restore`: the model has to be registered again after the run (`refreshModel`). */
interface Lowered {
  rows: number;
  restore?: boolean;
}

/** The savepoint of one write in a transaction on MySQL (`SqlBackend.inScope`). */
const WRITE_SAVEPOINT = "object_repository_write";

/** That of statements which belong together, where the application has a transaction open (`SqlBackend.atomically`). */
const STEP_SAVEPOINT = "object_repository_step";

/** ER_LOCK_DEADLOCK: the server has rolled back the whole transaction. */
const MYSQL_DEADLOCK = 1213;

/**
 * `exec`, a transaction's, telling `failed` of each statement that does. After a deadlock MySQL has ended the transaction: what
 * came after it would be stored at once, each statement by itself. So it is refused, with the error that ended it.
 */
function watched(exec: SqlExecutor, failed: (error: unknown) => void): SqlExecutor {
  let ended: { error: unknown } | undefined;
  return new Proxy(exec, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      const method = (value as (...args: unknown[]) => unknown).bind(target);
      if (key !== "run" && key !== "runWith") return method;
      return async (...args: unknown[]) => {
        if (ended) throw ended.error;
        try {
          return await method(...args);
        } catch (error) {
          if (isMySqlDeadlock(error)) ended = { error };
          failed(error);
          throw error;
        }
      };
    }
  });
}

const isMySqlDeadlock = (error: unknown): boolean => (error as { errno?: unknown } | null)?.errno === MYSQL_DEADLOCK;

/** Rows per multi-row statement — bounded so `rows × columns` params stay well under driver limits. */
const MAX_BATCH_ROWS = 500;

/**
 * And how much text it carries, in characters: MySQL refuses a statement over `max_allowed_packet`, 64 MB by
 * default and less on some services, and a character takes up to 3 bytes there.
 */
const MAX_BATCH_LENGTH = 4_000_000;

/** The most parameters Postgres's protocol counts for a statement (16 bits). */
const PG_MAX_PARAMS = 65_535;

/** Do two declared field sets describe the same columns? */
function sameFields(a: FieldSpec[], b: FieldSpec[]): boolean {
  if (a.length !== b.length) return false;
  const byName = new Map(a.map((field) => [field.name, field.type]));
  return b.every((field) => byName.get(field.name) === field.type);
}

/** Group persisted changes by model, preserving first-seen order. */
function groupByModel<T extends PersistedChange>(changes: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const change of changes) {
    const list = groups.get(change.model);
    if (list) list.push(change);
    else groups.set(change.model, [change]);
  }
  return groups;
}

/**
 * A MySQL index read back from the catalog. A part is a column (`name`, maybe keyed on a prefix of `sub`
 * characters) or an expression: a functional key part, such as the hash a unique index keys a TEXT
 * column on.
 */
interface MySqlIndex {
  unique: boolean;
  parts: { name: string | null; expr: string | null; sub: number | null; desc: boolean }[];
}

function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Backend-level options shared by the SQL backends (Postgres/MySQL). */
export interface SqlBackendOptions {
  /**
   * Run a pre-emptive `SELECT` before a write to raise a friendly `UniqueConstraintError` (matching the
   * in-memory reference) instead of leaning on the DB unique index to throw at write time. Off by
   * default — it costs one round-trip per model per unique key that the DB index already covers. It also
   * closes the MySQL divergence where an `ON DUPLICATE KEY UPDATE` silently absorbs a secondary-unique
   * collision. Not a lock: a concurrent inserter between the SELECT and the write is still caught only by
   * the DB index (the real backstop). Covers unique keys over columns and over top-level fields held in
   * the `_extra` overflow (a to-one relation); one over a dotted path into a subdocument is enforced by the
   * DB index alone, which raises the driver's own error.
   */
  uniquePreCheck?: boolean;
  /**
   * Called each time a query is answered by reading rows and filtering, ordering or paging them in
   * memory, because the filter or the sort can't be compiled whole (a `LIKE` with `_` in the pattern, a
   * case-insensitive match, a sort by an undeclared field). `narrowed` says whether the compilable part
   * of the filter still narrowed the read; `rows` is how many rows were read. Log it, or count it, to find
   * the queries that read more than they return. Not called for a query that compiles whole.
   */
  onScan?: (event: ScanEvent) => void;
  /**
   * Offer `transaction()` (default `true`): a callback run inside one real database transaction. A
   * single-connection engine (SQLite, D1) sets `false`: a callback holding its one connection across its
   * own `await`s would make all other work wait, and D1 has no interactive transaction at all. Then
   * `orm.transaction` batches instead, and `persist()` stays atomic through the executor.
   */
  interactiveTransactions?: boolean;
  /**
   * Create tables, columns and indexes on first use (default `true`). `false` when the schema is the
   * application's own (migration files run by a deploy tool, such as wrangler's for D1): registration then
   * issues no DDL, and the tables must already be what provisioning would have built.
   */
  ensureSchema?: boolean;
  /**
   * The most parameters one statement may bind (default: 65,535 on Postgres, elsewhere no limit beyond the
   * batch size). A multi-row write or delete is split to stay within it: SQLite's limit is 32,766, D1's 100.
   */
  maxParams?: number;
  /** Capabilities that differ from a database server's (an embedded engine's `sharedStore: false`). */
  capabilities?: Partial<Capabilities>;
  /**
   * SQLite only: convert a table still in the layout of 3.0.0-rc.3 and earlier (the record as JSON in
   * `data`) to columns when its model is provisioned, in one transaction. Off by default: such a table is
   * refused (`SqliteBlobLayoutError`) until it is converted, here or by `sqliteColumnsSql`'s statements.
   */
  convertBlobTables?: boolean;
}

/** A query answered in memory over rows read from the store (see `SqlBackendOptions.onScan`). */
export interface ScanEvent {
  model: string;
  /** The filter as given; what part of it couldn't be compiled is what made this a scan. */
  where: ExpressionNode;
  /** Whether the compilable part of the filter narrowed the read (else the whole table was read). */
  narrowed: boolean;
  /** Rows read from the store. */
  rows: number;
}

export class SqlBackend
  implements
    Backend,
    SchemaAwareBackend,
    CountingBackend,
    AggregatingBackend,
    RawQueryable<SqlRawQuery>,
    TransactionalBackend,
    LeasingBackend,
    PatchingBackend,
    MultiPatchingBackend,
    RewritingBackend,
    CheckingBackend,
    TextSearchingBackend,
    VectorSearchingBackend
{
  readonly capabilities: Capabilities;
  /** Declared fields are real columns: a model's layout decides where its values are stored. */
  readonly columnar = true;
  /** SQLite's `bm25` weighs a word by its rarity in the whole table; Postgres's `ts_rank` reads only the row. */
  readonly textScoresSpanTable: boolean;
  readonly textMatchesAny = true;

  private readonly dialect: SqlDialect;
  private readonly exec: SqlExecutor;
  private readonly schemas = new Map<string, FieldSpec[]>();
  private readonly indexes = new Map<string, IndexSpec[]>();
  private readonly provisioned = new Map<string, Promise<unknown>>();
  /** Each model's latest provisioning failure, until a later attempt succeeds (see `ensure`). */
  private readonly provisionErrors = new Map<string, unknown>();
  private readonly duplicates = new DuplicateTries();
  /**
   * On a transaction's scoped backend: provisioning failures it must not retry. It never provisions
   * a model the outer backend failed to: that DDL would run inside the transaction, and on MySQL commit
   * the writes before it. It refuses with the failure instead.
   */
  private refused: Map<string, unknown> | null = null;
  /** Models whose layout this backend changed (registration or DDL) — what a transaction scope hands back. */
  private readonly touched = new Set<string>();
  private readonly uniquePreCheck: boolean;
  private readonly ensureSchema: boolean;
  private readonly convertBlobTables: boolean;
  private readonly maxParams: number;
  private readonly onScan: ((event: ScanEvent) => void) | undefined;
  private saveQueue: PersistedChange[] = [];
  private removeQueue: PersistedChange[] = [];
  private readonly listeners = new Set<ChangeListener>();
  /** The writes on their way (`onItsWay`), each with the records of which others have been told of since it began. */
  private readonly underWay = new Set<Set<string>>();
  /** The server's answer to `dialect.collation`, once asked — shared with the transaction scopes. */
  private collationAnswer: { dialect?: Promise<SqlDialect> } = {};
  /** The server's pgvector, `null` without it, once asked; `created`: after trying to create it. */
  private vectorAnswer: { found?: Promise<PgVector | null>; created?: Promise<PgVector | null> } = {};
  /**
   * The columns of each model's table that are of pgvector's own type, with their dimensions (-1 where it names
   * none): read from the catalog, since a `vector(n)` field is text in a table made without the extension.
   */
  private readonly vectorColumns = new Map<string, ReadonlyMap<string, number>>();
  /**
   * The columns of each model's table that hold no text, with their type there (Postgres): a field declared as text,
   * or as a vector, that a migration has yet to change can't be indexed or searched as one.
   */
  private readonly otherColumns = new Map<string, ReadonlyMap<string, string>>();
  /** The columns of each model's table as the catalog last told them (`liveColumns`), where it tells their types. */
  private readonly engineColumns = new Map<string, ReadonlyMap<string, EngineColumn>>();
  /** The physical names of vector indexes seen in the catalog as they are declared (`vectorIndexState`). */
  private readonly vectorIndexes = new Set<string>();
  /** By model, the declared fields that a record read here holds in the overflow too, from before they were declared. */
  private overflown = new Map<string, Set<string>>();
  /** Whether this is the backend of one transaction (`forTransaction`). */
  private isScoped = false;
  /** The physical names of the declared indexes a stored value is too long for (`buildIndex`). */
  private unbuilt = new Set<string>();
  /** What provisioning found for the operator about a model's indexes and vector columns (`ProvisionWarning`). */
  private readonly notices = new Map<string, string[]>();
  /** On a transaction's scoped backend: its events, held for the outer backend's listeners until commit. */
  private held: ChangeEvent[] | null = null;
  /** In a transaction: the last write in it (`inScope`), or transaction inside it (`nested`). */
  private scopeTurn: Promise<unknown> = Promise.resolve();
  /** In a transaction: how many it is inside, with itself; and why it can't commit, for a part of it couldn't be taken back (`nested`). */
  private depth = 0;
  private spoiled: { error: unknown } | undefined;
  /** See `nativePartialIndexes`. */
  private nativePartial: Promise<boolean> | undefined;

  constructor(dialect: SqlDialect, executor: SqlExecutor, options: SqlBackendOptions = {}) {
    this.dialect = dialect;
    this.textScoresSpanTable = dialect.name === "sqlite";
    this.exec = executor;
    this.uniquePreCheck = options.uniquePreCheck ?? false;
    this.ensureSchema = options.ensureSchema ?? true;
    this.convertBlobTables = options.convertBlobTables ?? false;
    this.maxParams = options.maxParams ?? (dialect.name === "postgres" ? PG_MAX_PARAMS : Number.POSITIVE_INFINITY);
    this.onScan = options.onScan;
    this.capabilities = {
      indexes: true,
      ranges: true,
      sortPushdown: true,
      joins: false,
      transactions: typeof executor.transaction === "function",
      transactionalDdl: dialect.name !== "mysql", // MySQL commits implicitly on DDL
      changeFeed: true,
      // A database server: other app instances write to it too, and nothing here hears of their writes.
      sharedStore: true,
      insertOnly: true,
      ...options.capabilities
    };
    // An own `undefined` hides the method, so `isTransactional` says no (see `interactiveTransactions`).
    if (options.interactiveTransactions === false) Object.defineProperty(this, "transaction", { value: undefined });
  }

  registeredIndexes(model: string): IndexSpec[] | undefined {
    return this.indexes.get(model);
  }

  registeredAs(model: string): string | undefined {
    if (this.indexes.has(model)) return model;
    const { name, maxIdentifierLength } = this.dialect; // (Postgres keeps the case of a quoted name, and cuts a longer one)
    const table = (of: string) => (name === "postgres" ? of.slice(0, maxIdentifierLength) : of.toLowerCase());
    return [...this.indexes.keys()].find((registered) => table(registered) === table(model));
  }

  async registerModel(model: string, indexes: IndexSpec[], fields: FieldSpec[] = []): Promise<void> {
    this.touched.add(model);
    // Provisioning is memoized per model, so a *re-registration* that widens the declared field set
    // would otherwise update the field list without ever creating the columns — and every subsequent
    // query would then name a column that isn't there. Drop the memo when the shape actually changes.
    // A provisioning run before any registration (a write to a model not yet defined) knew no columns:
    // it doesn't stand for this layout either.
    // A changed index set counts too: restoring a model's unique indexes after a migration pass (or
    // declaring one whose build failed over duplicates since removed) must build them.
    const previous = this.schemas.get(model);
    const previousIndexes = this.indexes.get(model);
    if (!previous || !sameFields(previous, fields) || JSON.stringify(previousIndexes ?? []) !== JSON.stringify(indexes)) {
      this.provisioned.delete(model);
      this.provisionErrors.delete(model); // a new layout is a new attempt, not the old failure
      this.duplicates.forget(model);
      this.refused?.delete(model);
    }
    this.schemas.set(model, fields);
    this.indexes.set(model, indexes);
    await this.ensure(model);
    const notices = this.notices.get(model);
    this.notices.delete(model);
    if (notices?.length) throw new ProvisionWarning(model, notices.join("\n"));
  }

  /**
   * Realize a migration operation as DDL, or decline so the portable executor rewrites rows instead
   * (ARCHITECTURE.md §11). Declining is routine, not a failure: a field held in the `_extra` JSON
   * overflow — a relation, or anything the model never declared as a scalar — has no column to alter,
   * and emitting DDL against one would simply throw.
   */
  async lowerMigrationOp(op: MigrationOp, ctx: Context): Promise<{ rows: number } | null> {
    return this.lowerRecorded(op, ctx, null);
  }

  async lowerMigrationOpRecorded(
    op: MigrationOp,
    ctx: Context,
    record: (tx: Backend) => Promise<void>
  ): Promise<{ rows: number } | null> {
    return this.lowerRecorded(op, ctx, record);
  }

  /**
   * Run an op's statements. With `record`, its data changes (not its DDL, which MySQL would commit
   * anyway) run in one transaction with `record`: an op like a JSON-quoting retype must not run twice,
   * and a runner that journals it as done in that same transaction guarantees it can't.
   */
  private async lowerRecorded(
    op: MigrationOp,
    ctx: Context,
    record: ((tx: Backend) => Promise<void>) | null,
    ahead: Statement[] = []
  ): Promise<Lowered | null> {
    const present = "model" in op ? await this.liveColumns(op.model) : new Set<string>();
    let result: Lowered | null;
    let data: Statement[] = [];
    if (op.kind === "dropIndex") {
      result = await this.dropIndexNamed(op.model, op.index);
    } else {
      if (op.kind === "copyField" && !(await this.copiesAsStored(op))) return null;
      if (op.kind === "renameField" && present.has(op.from) && present.has(op.to)) {
        const moved = await this.renameOnto(op, ctx, record, present);
        if (moved !== "clear") return moved;
      }
      if (op.kind === "addField" && present.size && !present.has(op.field)) {
        // Safe to repeat, so it needs no place in the transaction below; what is left of the op is its fill.
        await this.addColumn(op.model, op.field, op.type);
        present.add(op.field);
      }
      // A table that `define()` has made as it is in the end lacks what later steps of the history take away again.
      if (op.kind === "createModel" && present.size && this.ensureSchema) {
        for (const { name, type } of op.fields.filter((field) => !present.has(field.name))) {
          await this.addColumn(op.model, name, type);
          present.add(name);
        }
      }
      if (op.kind === "retypeField" && this.dialect.name === "sqlite") await this.resumeRetype(op, present);
      const dialect = await this.columnDialect(typesOf(op), true);
      const types = "model" in op ? await this.indexColumnTypes(op) : undefined;
      let statements = lowerToSql(op, dialect, present, types, await this.keyedPartial(op), "model" in op ? this.engineTypes(op.model) : undefined);
      const lowered = statements;
      if (op.kind === "addIndex" || op.kind === "createModel") statements = await this.withIndexes(op, statements, present);
      if (!statements) {
        await this.buildSearchIndexes(op);
        return null;
      }
      if (op.kind === "retypeField" && this.dialect.name === "mysql") statements = await this.keepingIndexes(op, statements);
      if ((op.kind === "retypeField" || op.kind === "dropField") && this.dialect.name === "sqlite") {
        statements = await this.sqliteKeepingIndexes(op, statements);
      }
      if (this.dialect.name === "sqlite") statements = await this.keepingFts5(op, statements);
      if ((op.kind === "dropField" || op.kind === "renameField") && this.dialect.name === "mysql") {
        statements = await this.withoutFunctionalDependents(op, statements);
      }
      if (ahead.length) statements = [...ahead, ...statements];
      if (retypeThenRewrite(op)) {
        // Convert the column natively, then decline: the reference pass rewrites each value into
        // `coerce()`'s text form (safe to repeat, so no journalling needed here). SQLite rebuilds the column in
        // several statements: in one transaction, or a write to it in between would go with the old column.
        const run = (exec: SqlExecutor) => this.runStatements(op, statements, exec);
        await (this.dialect.name === "sqlite" && this.exec.transaction ? this.exec.transaction(run) : run(this.exec));
        if ("model" in op) this.refreshModel(op);
        return null;
      }
      // The data statements go into the transaction that journals the op. On SQLite, where DDL is
      // transactional too, every statement does, in order: a retype there is DDL around a data copy.
      const deferred = record && this.exec.transaction ? (this.dialect.name === "sqlite" ? statements : statements.filter(isDataStatement)) : [];
      data = deferred;
      const now = statements.filter((statement) => !deferred.includes(statement));
      const run = (exec: SqlExecutor) => this.runStatements(op, now, exec);
      // The steps of an index's replacement belong together, as do all of SQLite's; any other statement here can run by itself.
      result = {
        rows: await (now.length > 1 && (statements !== lowered || this.dialect.name === "sqlite") ? this.atomically(run) : run(this.exec))
      };
    }
    // The DDL has run (and, on MySQL, committed): follow the table's new shape now, before anything
    // that can still fail — a stale layout would name a dropped column on every later write.
    if ("model" in op && changesColumns(op) && this.refreshModel(op)) result = { ...result!, restore: true };
    if (op.kind === "createModel" && !record) await this.buildSearchIndexes(op);
    if (record) {
      // On SQLite not provisioned first: the op's own DDL runs in this transaction, and provisioning the
      // layout it leads to beforehand would make the change itself (adding the column twice). Elsewhere
      // the DDL has already run, and provisioning stays outside the transaction (MySQL commits on DDL).
      const journal = async (tx: Backend) => {
        result!.rows += await this.runStatements(op, data, (tx as SqlBackend).exec);
        if (op.kind === "createModel") await (tx as SqlBackend).buildSearchIndexes(op); // the table is there from here
        await record(tx);
      };
      // Through `transaction()` where it is offered, as every other caller goes; SQLite hides it.
      if (this.dialect.name === "sqlite") await this.inTransaction(journal, ctx, false);
      else await this.transaction(journal, ctx);
    }
    return result;
  }

  /**
   * Rename a field whose new column is there: an application that defines its models before it migrates has added
   * it. The values move into it and the old column goes, as one that was renamed would have: left in place,
   * its name and its type would be taken for those of a field added later under that name. A new column of
   * another type (the one a later step takes the field to) makes way for the old one while it holds nothing:
   * `"clear"`, to be renamed like any other. `null` where neither will do: the reference moves each value, and drops
   * the column after.
   */
  private async renameOnto(
    op: Extract<MigrationOp, { kind: "renameField" }>,
    ctx: Context,
    record: ((tx: Backend) => Promise<void>) | null,
    present: Set<string>
  ): Promise<Lowered | null | "clear"> {
    const [table, from, to] = [this.dialect.ref(op.model), this.dialect.column(op.from), this.dialect.column(op.to)];
    if (this.dialect.collation && !(await this.alterDialect()).collation) return null; // pg-mem: a row found by its key is the one before the ALTER
    // What an older build writes to the old column between the statements would go with it.
    if (this.held && this.dialect.collation) await this.exec.run(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`, []);
    const vectors = this.vectorColumns.get(op.model);
    const kinds = await this.columnKinds(op.model);
    const kind = vectors?.has(op.from) ? kinds.get(op.from) : columnKindOf(this.dialect.columnType(op.type));
    const declared = this.fields(op.model).find((field) => field.name === op.to)?.type;
    if (kinds.get(op.from) !== kind) return null;
    if (kinds.get(op.to) !== kind || vectors?.get(op.from) !== vectors?.get(op.to)) {
      if (!this.ensureSchema || (await this.holdsValues(op.model, op.to))) return null;
      await this.dropColumnOnly(op.model, op.to, ctx);
      present.delete(op.to);
      return "clear";
    }
    // A text column alone holds values of several types, each in a form of its own: not to be mixed in one.
    const otherForm = kind === "text" && declared !== undefined && declared !== op.type;
    if (otherForm && (await this.holdsValues(op.model, op.to))) return null;
    const move = this.dialect.finalize(`UPDATE ${table} SET ${to} = ${from}, ${from} = NULL WHERE ${from} IS NOT NULL`);
    // (One transaction on SQLite, or what another process writes to the old column in between goes with it.)
    const together = this.dialect.name === "sqlite";
    if (!together) await this.exec.run(move, []);
    await this.dropColumnOnly(op.model, op.from, ctx, together ? [{ sql: move, params: [] }] : []);
    const restore = this.refreshModel(op);
    if (record) await (this.dialect.name === "sqlite" ? this.inTransaction(record, ctx, false) : this.transaction(record, ctx));
    return { rows: 0, restore };
  }

  private async holdsValues(model: string, field: string): Promise<boolean> {
    return (await this.exec.run(`SELECT 1 AS held FROM ${this.dialect.ref(model)} WHERE ${this.dialect.column(field)} IS NOT NULL LIMIT 1`, [])).length > 0;
  }

  /**
   * Before a migration's `addField`: a column of that name that is there already, added by an application that
   * defined the model or by an interrupted run, is of the field's type, or of the one the application declares it
   * with (`declared`), which later steps lead to. One of another is what a field of that name left behind. It is
   * dropped if it holds nothing; otherwise the step fails, rather than leave the field in a column that rounds or
   * refuses its values. On SQLite an empty one that later steps lead to makes way as well, and they convert the column.
   */
  async clearForField(op: Extract<MigrationOp, { kind: "addField" }>, declared: string | undefined, ctx: Context): Promise<void> {
    await this.liveColumns(op.model);
    const there = this.engineColumns.get(op.model)?.get(op.field);
    const fits = (type: string) => canHold(this.dialect.name, there!, type, this.dialect.columnType(type));
    if (!there || fits(op.type)) return;
    const leads = declared !== undefined && fits(declared);
    // (SQLite's driver binds every number as a REAL: copied into a column of text, 5 would be "5.0" ever after.)
    if (leads && !(this.dialect.name === "sqlite" && this.ensureSchema)) return;
    if (!this.ensureSchema || (await this.holdsValues(op.model, op.field))) {
      if (leads) return;
      throw new Error(
        `Can't add "${op.field}" to "${op.model}" as ${op.type}: the table has a column of that name for ${engineTypeName(there)} values, which another field left there. ` +
          `Rename that field first (renameField) to keep them, or drop it (dropField).`
      );
    }
    await this.dropColumnOnly(op.model, op.field, ctx);
  }

  /**
   * Before a migration renames a field whose name the application declares another one under: `define()` has found the
   * old column in the place of that later field's, and built these indexes over it or left them there. They would be
   * renamed with it, so they go, as they do with a column whose values move (`renameOnto`), and are built again once the later
   * field is there. (Not where the schema is left to migrations: what they built over the old field is that field's.)
   * Whether there was one.
   */
  async clearForRename(model: string, field: string, indexes: readonly IndexSpec[]): Promise<boolean> {
    if (!this.ensureSchema) return false;
    const [stored, fts5] = [await this.storedIndexes(model), this.dialect.name === "sqlite" ? await this.storedFts5(model) : []];
    const over = indexes.filter(({ name }) => {
      const found = stored?.get(physicalIndexName(model, name, this.dialect.maxIdentifierLength));
      return (found && readsColumn(found.sql, field)) || fts5.some((index) => index.name === name && index.fields.includes(field));
    });
    for (const { name } of over) await this.dropIndexNamed(model, name);
    return over.length > 0;
  }

  /**
   * Drop a column, and the indexes over it with it, leaving the layout the model is registered with as it is. `ahead`:
   * what to run before it, in the same transaction.
   */
  private async dropColumnOnly(model: string, field: string, ctx: Context, ahead: Statement[] = []): Promise<void> {
    const [fields, indexes] = [this.schemas.get(model), this.indexes.get(model)];
    await this.lowerRecorded({ kind: "dropField", model, field }, ctx, null, ahead);
    if (fields) this.schemas.set(model, fields);
    if (indexes) this.indexes.set(model, indexes);
  }

  /**
   * Build the text and vector indexes an op adds. `lowerToSql` has no statement for them: registering the model
   * with one builds it, except where the schema is left to migrations (`ensureSchema: false`).
   */
  private async buildSearchIndexes(op: MigrationOp): Promise<void> {
    if (this.ensureSchema || (op.kind !== "addIndex" && op.kind !== "createModel")) return;
    const types = op.kind === "addIndex" ? await this.indexColumnTypes(op) : new Map(op.fields.map((field) => [field.name, field.type]));
    for (const index of op.kind === "addIndex" ? [op.index] : (op.indexes ?? [])) {
      if (index.text) await this.provisionTextIndex(op.model, index, types, null);
      if (index.vector) await this.provisionVectorIndex(op.model, index, types);
    }
  }

  /**
   * SQLite drops no column an index covers (`DROP COLUMN` fails), and a retype is a column drop
   * (`alterColumnTypeSteps`). So the indexes over the column are dropped first and, for a retype, built
   * again from their own `CREATE INDEX` text once the column is back under its name; a dropped column's
   * indexes go with it, as on the server engines.
   */
  private async sqliteKeepingIndexes(op: Extract<MigrationOp, { kind: "retypeField" | "dropField" }>, statements: Statement[]): Promise<Statement[]> {
    if (!statements.some((statement) => /\bDROP COLUMN\b/i.test(statement.sql))) return statements;
    const rows = await this.exec.run(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`, [op.model]);
    const covering = rows.filter((row) => readsColumn(String(row.sql), op.field));
    if (!covering.length) return statements;
    // An amount is stored as digits of its own, which the number in a predicate doesn't compare with.
    const inPredicate = (row: Record<string, unknown>) => columnPattern(op.field).test(/ WHERE (.*)$/is.exec(String(row.sql))?.[1] ?? "");
    const compares = op.kind === "retypeField" && decimalSpec(op.to) ? covering.find(inPredicate) : undefined;
    if (compares) {
      throw new Error(
        `Can't retype "${op.field}" on "${op.model}" on SQLite: the index "${String(compares.name)}" is over the records where ` +
          `that field compares with a number, and would be over others once it holds amounts. Drop the index in the migration ` +
          `first (dropIndex), and declare it anew after.`
      );
    }
    const drops = covering.map((row) => ({ sql: this.dialect.dropIndex(op.model, String(row.name)), params: [] }));
    const rebuilds = op.kind === "retypeField" ? covering.map((row) => ({ sql: String(row.sql), params: [] })) : [];
    return [...drops, ...statements, ...rebuilds];
  }

  /**
   * A retype on SQLite that a release before 3.0.0 left half done, brought to where it can start over. Its steps
   * (`alterColumnTypeSteps`) could run one by one there, so the converted column may still be beside the old one,
   * or in its place under the name it was built with. An old column behind it in the table was added since, by an
   * application that found none: what it doesn't hold is only in the converted one.
   */
  private async resumeRetype(op: Extract<MigrationOp, { kind: "retypeField" }>, present: Set<string>): Promise<void> {
    const built = `__retype_${op.field}`;
    if (!present.has(built)) return;
    const [table, from, to] = [this.dialect.ref(op.model), this.dialect.column(built), this.dialect.column(op.field)];
    const names = [...present];
    const statements = !present.has(op.field)
      ? [this.dialect.renameColumn(op.model, built, op.field)]
      : [
          ...(names.indexOf(built) < names.indexOf(op.field) ? [`UPDATE ${table} SET ${to} = ${from} WHERE ${to} IS NULL`] : []),
          this.dialect.dropColumn(op.model, built)
        ];
    const run = async (exec: SqlExecutor) => {
      for (const sql of statements) await exec.run(sql, []);
    };
    await (this.exec.transaction ? this.exec.transaction(run) : run(this.exec));
    present.delete(built);
    present.add(op.field);
  }

  /**
   * MySQL won't change an indexed column to TEXT: a TEXT column is indexed only with a key-length
   * prefix, which the index it already has lacks. The column change becomes one ALTER that drops each
   * index covering it, modifies it, and adds them back as they were, the column keyed the way
   * provisioning keys a TEXT-backed one: on a prefix, and in a unique index on a hash of its whole value
   * too (`mysqlIndexColumns`). One statement, so a crash can't leave the indexes dropped.
   */
  private async keepingIndexes(op: Extract<MigrationOp, { kind: "retypeField" }>, statements: Statement[]): Promise<Statement[]> {
    const type = this.dialect.columnType(op.to);
    const alter = this.dialect.finalize(this.dialect.alterColumnType(op.model, op.field, type));
    if (!statements.some((statement) => statement.sql === alter)) return statements;
    const indexes = await this.mysqlIndexes(op.model);
    const field = this.dialect.column(op.field);
    // An index covers the column if a part is the column, or an expression over it — every part of a
    // partial unique index is one (`CASE WHEN <where> THEN <part> END`), keyed by the column's type.
    const covering = [...indexes].filter(([, index]) => index.parts.some((part) => part.name === op.field || part.expr?.includes(field)));
    if (!covering.length) return statements;
    const types = this.columnTypes(op.model);
    types.set(op.field, op.to);
    const present = await this.liveColumns(op.model);
    const columns = (name: string, index: MySqlIndex) => {
      // An expression part reading the column is rebuilt from the index's declaration, keyed for the
      // new type as provisioning would key it; the catalog's text of it would keep the old type.
      if (index.parts.some((part) => part.expr !== null && keyReads(part.expr, field))) {
        return this.declaredKeyParts(op.model, name, types, present) ?? refuseRebuild(op.model, name, `retype "${op.field}"`);
      }
      const text = MYSQL_PREFIXED_TYPES.has(op.to);
      const hash = text && index.unique && !index.parts.some((part) => part.expr?.includes(`sha2(${field},256)`));
      // The bytes the other parts take decide how long a prefix the retyped column gets.
      const bytes = (part: MySqlIndex["parts"][number]) =>
        part.expr !== null ? MYSQL_HASH_BYTES : part.sub !== null ? part.sub * 4 : mysqlWholeBytes(part.name === "uuid" ? "uuid" : types.get(part.name!));
      const others = index.parts.filter((part) => part.name !== op.field);
      const fixed = others.reduce((sum, part) => sum + bytes(part), 0) + (hash ? MYSQL_HASH_BYTES : 0);
      const parts = index.parts.map((part) => {
        const sql =
          part.expr !== null
            ? `(${part.expr})`
            : part.name === op.field
              ? `${field}${text ? `(${mysqlPrefixLength(fixed, 1)})` : ""}`
              : `${this.dialect.column(part.name!)}${part.sub !== null ? `(${part.sub})` : ""}`;
        return `${sql}${part.desc ? " DESC" : ""}`;
      });
      return [...parts, ...(hash ? [mysqlHash(field)] : [])].join(", ");
    };
    const sql =
      `ALTER TABLE ${this.dialect.ref(op.model)} ` +
      [
        ...covering.map(([name]) => `DROP INDEX ${this.dialect.column(name)}`),
        `MODIFY COLUMN ${this.dialect.column(op.field)} ${type}`,
        ...covering.map(([name, index]) => `ADD ${index.unique ? "UNIQUE " : ""}INDEX ${this.dialect.column(name)} (${columns(name, index)})`)
      ].join(", ");
    return statements.map((statement) => (statement.sql === alter ? { sql: this.dialect.finalize(sql), params: [] } : statement));
  }

  /**
   * MySQL won't drop or rename a column a functional key part reads ("has a functional index
   * dependency"), and a unique index keys each TEXT-backed column on one: the hash of its whole value
   * (`mysqlIndexColumns`). So the DROP COLUMN or RENAME COLUMN becomes one ALTER that also drops each
   * index such a part of which reads the column — as Postgres drops an index over a dropped column — and,
   * for a rename, adds it back over the new name. One statement, so a crash can't leave it half done.
   * An index with no functional part goes with a dropped column too: MySQL would leave it over its other columns,
   * and a unique one would refuse records that share those. A renamed column MySQL follows in it by itself.
   */
  private async withoutFunctionalDependents(
    op: Extract<MigrationOp, { kind: "dropField" | "renameField" }>,
    statements: Statement[]
  ): Promise<Statement[]> {
    const column = op.kind === "dropField" ? op.field : op.from;
    const ddl = this.dialect.finalize(
      op.kind === "dropField" ? this.dialect.dropColumn(op.model, op.field) : this.dialect.renameColumn(op.model, op.from, op.to)
    );
    if (!statements.some((statement) => statement.sql === ddl)) return statements;
    const quoted = this.dialect.column(column);
    const depends = (part: MySqlIndex["parts"][number]) => part.expr?.includes(quoted) || (op.kind === "dropField" && part.name === column);
    const dependents = [...(await this.mysqlIndexes(op.model))].filter(([, index]) => index.parts.some(depends));
    if (!dependents.length) return statements;
    const change =
      op.kind === "dropField"
        ? `DROP COLUMN ${quoted}`
        : `RENAME COLUMN ${quoted} TO ${this.dialect.column(op.to)}`;
    const present = new Set(await this.liveColumns(op.model));
    if (op.kind === "renameField") {
      present.delete(op.from);
      present.add(op.to);
    }
    const types = new Map(this.columnTypes(op.model));
    if (op.kind === "renameField" && !types.has(op.to)) types.set(op.to, types.get(op.from) ?? op.type);
    types.delete(column);
    const rebuilt =
      op.kind === "dropField"
        ? []
        : dependents.map(([name, index]) => {
            // From the index's declaration, renamed: the catalog's text of an expression is escaped twice
            // and keeps a non-ASCII literal only as mojibake.
            const declared = this.declaredKeyParts(op.model, name, types, present, { from: op.from, to: op.to });
            if (declared !== null) return `ADD ${index.unique ? "UNIQUE " : ""}INDEX ${this.dialect.column(name)} (${declared})`;
            if (index.parts.some((part) => part.expr !== null && /[^\x00-\x7f]/.test(part.expr))) refuseRebuild(op.model, name, `rename "${op.from}"`);
            const renamed = this.dialect.column(op.to);
            const parts = index.parts.map((part) => {
              const sql =
                part.expr !== null
                  ? `(${part.expr.split(quoted).join(renamed)})`
                  : `${this.dialect.column(part.name === column ? op.to : part.name!)}${part.sub !== null ? `(${part.sub})` : ""}`;
              return `${sql}${part.desc ? " DESC" : ""}`;
            });
            return `ADD ${index.unique ? "UNIQUE " : ""}INDEX ${this.dialect.column(name)} (${parts.join(", ")})`;
          });
    const sql =
      `ALTER TABLE ${this.dialect.ref(op.model)} ` +
      [...dependents.map(([name]) => `DROP INDEX ${this.dialect.column(name)}`), change, ...rebuilt].join(", ");
    return statements.map((statement) => (statement.sql === ddl ? { sql: this.dialect.finalize(sql), params: [] } : statement));
  }

  /**
   * The statements of a step that builds indexes, with what `lowerToSql` can't know:
   *
   * - A unique index over a value held as JSON (a path into a document, a relation), keyed as provisioning keys it.
   *   Left to provisioning, it was never built where that is off (`ensureSchema: false`).
   * - What the table has under the name. The same index is left as it is, as is a unique one that is the plain one
   *   asked for otherwise, and a unique one takes the place of a plain one (`replacing`). Anything else fails an
   *   `addIndex` (`IndexConflictError`), whose statement would pass over it, and the step count as applied with
   *   nothing built. `createModel` leaves it: what it finds is a table that is there, and the model's
   *   registration reports how its indexes differ.
   */
  private async withIndexes(
    op: Extract<MigrationOp, { kind: "addIndex" | "createModel" }>,
    statements: Statement[] | null,
    present: ReadonlySet<string>
  ): Promise<Statement[] | null> {
    const adds = op.kind === "addIndex";
    if (adds) await this.refuseOtherSearchIndex(op);
    const there = present.size ? await this.storedIndexes(op.model) : null;
    const types = adds ? await this.indexColumnTypes(op) : new Map(op.fields.map((field) => [field.name, textOfVector(field.type)]));
    const columns = new Set([...present, ...(adds ? [] : ["uuid", ...types.keys(), OVERFLOW_COLUMN])]);
    let result = statements;
    for (const index of adds ? [op.index] : (op.indexes ?? [])) {
      const name = physicalIndexName(op.model, index.name, this.dialect.maxIdentifierLength);
      const quoted = this.dialect.column(name);
      let statement = result?.find(({ sql }) => new RegExp(`^CREATE (UNIQUE )?INDEX (IF NOT EXISTS )?${quoted} ON `).test(sql));
      // (How the fields of a model nobody has defined here are stored isn't known: the reference refuses the step.)
      if (!statement && index.unique && !index.text && (!adds || this.schemas.has(op.model))) {
        const create = await this.columnIndex(op.model, index, types, columns);
        if (create) result = [...(result ?? []), (statement = { sql: create(name), params: [] })];
      }
      const sql = statement?.sql ?? (index.text && adds ? await this.textIndexSql(op.model, index, name) : null);
      const found = there?.get(name);
      if (!found || !sql) continue;
      const differences = indexDifferences(found, { unique: !!index.unique, sql }, this.dialect.name, columns);
      const stands = !differences.length || (differences.length === 1 && !index.unique && found.unique && found.valid);
      const replaced = !stands && !!index.unique && isPlain(found);
      if (!stands && !replaced && adds)
        throw new IndexConflictError(op.model, index.name, `${differences.join(" and ")}: ${brief(found.sql)}`);
      const instead = replaced ? this.replacing(op.model, name, (as) => sql.replace(quoted, this.dialect.column(as))) : [];
      if (result && statement)
        result = result.flatMap((other) => (other === statement ? instead.map((sql) => ({ sql, params: [] })) : [other]));
    }
    return result;
  }

  /** The same for an index the catalog doesn't list as one (SQLite's FTS5 tables), or whose definition has a check of its own (HNSW). */
  private async refuseOtherSearchIndex({ model, index }: Extract<MigrationOp, { kind: "addIndex" }>): Promise<void> {
    const refuse = (difference: string) => {
      throw new IndexConflictError(model, index.name, difference);
    };
    if (index.text && this.dialect.name === "sqlite") {
      const state = await this.ftsState(model, index.name, index.fields.map((field) => field.path));
      if (typeof state === "object") refuse(`is over ${state.fields.join(", ")}`);
    }
    const vector = index.vector && this.dialect.name === "postgres" ? await this.pgVector() : null;
    const type = vector && indexableVector(vector.version, index.vector!.dimensions);
    if (type && (await this.vectorIndexState(model, index, type)) === "differs") refuse("has another metric or number of dimensions");
  }

  /** A table's indexes as its catalog has them, by name, or `null` where there is none to ask (pg-mem). */
  private async storedIndexes(model: string, exec = this.exec): Promise<Map<string, StoredIndex> | null> {
    try {
      if (this.dialect.name === "mysql") {
        const part = ({ name, expr }: MySqlIndex["parts"][number]) => (expr !== null ? `(${expr})` : this.dialect.column(name!));
        return new Map(
          [...(await this.mysqlIndexes(model, exec))].map(([name, { unique, parts }]) => [
            name,
            { unique, valid: true, sql: `ON (${parts.map(part).join(", ")})` }
          ])
        );
      }
      const sql =
        this.dialect.name === "sqlite"
          ? `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`
          : `SELECT c.relname AS "name", pg_get_indexdef(i.indexrelid) AS "sql", i.indisvalid AS "valid" ` +
            `FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid ` +
            `JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace ` +
            `WHERE n.nspname = current_schema() AND t.relname = $1`;
      const rows = await exec.run(sql, [model]);
      return new Map(
        rows.map((row) => [
          String(row.name),
          { unique: /^CREATE UNIQUE /i.test(String(row.sql)), valid: row.valid !== false, sql: String(row.sql) }
        ])
      );
    } catch {
      return null;
    }
  }

  /**
   * The statements that put the unique index `create` makes in the place of the plain one named `name`, to be run
   * together: where the rows refuse it, the plain one is still there. On Postgres it is built beside the other
   * first, so that reads go on meanwhile (dropping an index locks them out until the transaction ends).
   */
  private replacing(model: string, name: string, create: (name: string) => string): string[] {
    const drop = this.dialect.finalize(this.dialect.dropIndex(model, name));
    if (this.dialect.name === "sqlite") return [drop, create(name)];
    if (this.dialect.name === "mysql") {
      const [sql, index] = [create(name), this.dialect.column(name)];
      const key = sql.slice(sql.indexOf("(", sql.indexOf(" ON ")));
      return [`ALTER TABLE ${this.dialect.ref(model)} DROP INDEX ${index}, ADD UNIQUE INDEX ${index} ${key}`];
    }
    const beside = physicalIndexName(model, `${name}__new`, this.dialect.maxIdentifierLength);
    return [create(beside), drop, `ALTER INDEX ${this.dialect.column(beside)} RENAME TO ${this.dialect.column(name)}`];
  }

  /**
   * Run statements that belong together as one transaction, or as part of the one this backend is in. SQLite begins none
   * inside one the application has open: there they are a savepoint of it, as on the other engines.
   */
  private async atomically<T>(run: (exec: SqlExecutor) => Promise<T>): Promise<T> {
    if (!this.exec.transaction) return run(this.exec);
    if (this.dialect.name !== "sqlite" || !(await this.exec.transactionOpen?.())) return this.exec.transaction(run);
    await this.exec.run(`SAVEPOINT ${STEP_SAVEPOINT}`, []);
    try {
      return await run(this.exec);
    } catch (error) {
      await this.exec.run(`ROLLBACK TO ${STEP_SAVEPOINT}`, []);
      throw error;
    } finally {
      await this.exec.run(`RELEASE ${STEP_SAVEPOINT}`, []);
    }
  }

  /** A MySQL table's secondary indexes and their key parts, in order, from the catalog. */
  private async mysqlIndexes(model: string, exec = this.exec): Promise<Map<string, MySqlIndex>> {
    const rows = await exec.run(
      "SELECT index_name AS name, column_name AS col, expression AS expr, non_unique AS nonUnique, sub_part AS sub, collation AS coll FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name <> 'PRIMARY' ORDER BY index_name, seq_in_index",
      [model]
    );
    const indexes = new Map<string, MySqlIndex>();
    for (const row of rows) {
      const name = String(row.name);
      const index = indexes.get(name) ?? { unique: Number(row.nonUnique) === 0, parts: [] };
      index.parts.push({
        name: row.col === null || row.col === undefined ? null : String(row.col),
        // The catalog escapes the expression's text once more (`_utf8mb4\'it\\\'s\'` for `'it\'s'`):
        // undo that one level, every escape in a single pass.
        expr: row.expr === null || row.expr === undefined ? null : String(row.expr).replace(/\\(.)/gs, "$1"),
        sub: row.sub === null || row.sub === undefined ? null : Number(row.sub),
        desc: row.coll === "D"
      });
      indexes.set(name, index);
    }
    return indexes;
  }

  /**
   * A MySQL index's key parts as provisioning builds them, from the declaration of the index of that
   * physical name — with `rename` applied to its fields and predicate, and keyed by `types`. `null` when
   * no declared index of the model has that name (or it has no keys over these columns).
   */
  private declaredKeyParts(
    model: string,
    physical: string,
    types: ReadonlyMap<string, string>,
    present: ReadonlySet<string>,
    rename?: { from: string; to: string }
  ): string | null {
    const spec = (this.indexes.get(model) ?? []).find((index) => physicalIndexName(model, index.name, this.dialect.maxIdentifierLength) === physical);
    if (!spec || spec.text || spec.vector || spec.ttlSeconds !== undefined) return null;
    const index = rename ? renameInIndex(spec, rename.from, rename.to) : spec;
    // A declaration that names a column the table doesn't have isn't this index's (it has drifted from
    // what was built): building it would key the index on a path that is always NULL.
    const heads = [...index.fields.map((field) => field.path), ...(index.where !== undefined ? fieldPathsOf(index.where) : [])].map((path) => path.split(".")[0]!);
    if (!heads.every((head) => head === "uuid" || (types.has(head) && present.has(head)))) return null;
    const keys = indexKeys(index, types, present);
    if (typeof keys === "string") return null;
    return mysqlIndexColumns(keys, types, !!index.unique, partialIndexWhere(model, index, this.dialect, types));
  }

  private async runStatements(op: MigrationOp, statements: Statement[], exec: SqlExecutor): Promise<number> {
    let rows = 0;
    for (const statement of statements) {
      let result: unknown;
      try {
        result = await exec.run(statement.sql, statement.params);
      } catch (error) {
        // MySQL's index DDL has no IF [NOT] EXISTS. A retry after a crash between the DDL and the
        // journal write must find the index already in its target state and carry on, not fail.
        if (!alreadyInTargetState(op, error)) throw error;
      }
      rows += Array.isArray(result) ? result.length : 0;
    }
    return rows;
  }

  /**
   * Column types an op's lowering depends on. An index added by a migration usually runs before the
   * model is defined in this process, so the declared layout may not know the column at all: read the
   * table's physical types too — they decide whether MySQL needs a key-length prefix. A declared type stands
   * where the column is one of it: the catalog says no more than "text" of an embedded document, which a
   * partial index's `where` may look into, and "integer" of SQLite's booleans. (A copy goes by the declared
   * types alone, for the same reason.)
   */
  private async indexColumnTypes(op: MigrationOp & { model: string }): Promise<Map<string, string>> {
    const types = this.columnTypes(op.model);
    if (op.kind !== "addIndex") return types;
    for (const { name, type } of await this.liveFieldSpecs(op.model)) {
      const declared = types.get(name);
      if (declared === undefined || fieldTypeOfColumn(this.dialect.columnType(declared).replace(/\(.*$| COLLATE .*$/i, "")) !== type)
        types.set(name, type);
    }
    return types;
  }

  /**
   * Whether a plain `SET to = from` is `coerce()`'s result: both fields hold the copy's type. It is
   * otherwise the engine's cast (refusing text → bigint, rounding 1.5, reading 'abc' as 0) or a raw copy
   * between text-backed types that store values differently (`array`/`scalar` hold JSON, `text` doesn't),
   * and the reference converts each value instead. Declared types decide; where the model isn't
   * registered, the catalog's — which tell text-backed types apart only as far as "text". So they do for a
   * source nothing declares, where they tell enough: an amount or a 64-bit integer, which is only read as a
   * rounded number without its type.
   */
  private async copiesAsStored(
    op: Extract<MigrationOp, { kind: "copyField" }>,
    catalog?: ReadonlyMap<string, string>
  ): Promise<boolean> {
    const declared = this.columnTypes(op.model);
    if (op.fromType && op.fromType !== op.type) return false;
    // A native vector column prints its values in a form of its own: copied as it is only into another one.
    const native = this.vectorColumns.get(op.model);
    if (native?.has(op.from) || native?.has(op.to)) return native.get(op.from) === native.get(op.to);
    const source = declared.get(op.from) ?? op.fromType;
    if (declared.has(op.from) || declared.has(op.to)) {
      const type = textOfVector(op.type);
      if (declared.get(op.to) !== type) return false;
      if (source !== undefined) return textOfVector(source) === type;
    }
    const physical = catalog ?? (await this.columnKinds(op.model));
    const kind = columnKindOf(this.dialect.columnType(op.type));
    if (physical.get(op.from) !== kind || physical.get(op.to) !== kind) return false;
    return !declared.has(op.to) || (kind !== "text" && (op.type === "bigint" || decimalSpec(op.type) !== null));
  }

  /** What each of a table's columns holds, as far as its type there tells. */
  private async columnKinds(model: string): Promise<Map<string, string>> {
    const probe = this.dialect.columnTypesQuery(model);
    const columns = engineColumns(await this.exec.run(probe.sql, probe.params));
    return new Map([...columns].map(([name, column]) => [name, columnKindOf(engineTypeName(column))]));
  }

  /**
   * The stored type of a column of exact numbers, for a migration's copy from a field nothing declares: read as
   * the plain number `liveFieldSpecs` has it for, an amount of many digits would be copied rounded.
   */
  async exactColumnType(model: string, field: string): Promise<StoredType | undefined> {
    const kind = (await this.columnKinds(model)).get(field);
    return kind === "integer" ? "bigint" : decimalSpec(kind) ? (kind as StoredType) : undefined;
  }

  /**
   * The names of a table's indexes, or `null` where there's no catalog to ask (pg-mem has no
   * `pg_indexes`) — or, with `rethrow`, the error asking failed with.
   */
  private async indexNames(model: string, rethrow = false): Promise<Set<string> | null> {
    try {
      const probe = this.dialect.indexesQuery(model);
      return new Set((await this.exec.run(probe.sql, probe.params)).map((row) => String(row.name)));
    } catch (error) {
      if (rethrow) throw error;
      return null;
    }
  }

  /** Whether the table exists, asked of the catalog: nothing is provisioned. */
  async hasModel(model: string): Promise<boolean> {
    const probe = this.dialect.columnsQuery(model);
    return (await this.exec.run(probe.sql, probe.params)).length > 0;
  }

  /**
   * The table's physical columns as field specs — including ones the model no longer declares. A
   * migration pass registers these alongside the declared layout, so a transform reading a column
   * the application has since stopped declaring sees its values instead of `undefined`.
   */
  async liveFieldSpecs(model: string): Promise<FieldSpec[]> {
    const probe = this.dialect.columnTypesQuery(model);
    const rows = await this.exec.run(probe.sql, probe.params);
    const vectors = await this.readVectorColumns(model, rows);
    return rows
      .map((row) => String(row.column_name))
      .map((name, i) => ({ name, type: vectors?.has(name) ? vectorType(vectors.get(name)!) : fieldTypeOfColumn(String(rows[i]!.data_type)) }))
      .filter((field) => field.name !== "uuid" && field.name !== OVERFLOW_COLUMN);
  }

  /**
   * Drop a model's index by its declared name. Provisioning names it `<model>_<name>` (shortened with a
   * hash where that is too long), so another table's same-named index is never dropped.
   */
  private async dropIndexNamed(model: string, declared: string): Promise<{ rows: number }> {
    const physical = physicalIndexName(model, declared, this.dialect.maxIdentifierLength);
    // No index catalog to ask (an in-process stand-in): drop the provisioned name if it exists.
    const names = await this.indexNames(model);
    if (!names || names.has(physical)) {
      try {
        await this.exec.run(this.dialect.finalize(this.dialect.dropIndex(model, physical)), []);
      } catch (error) {
        if (!alreadyInTargetState({ kind: "dropIndex", model, index: physical }, error)) throw error;
      }
    }
    if (this.dialect.name === "sqlite" && (await this.storedFts5(model)).some(({ name }) => name === declared)) {
      await this.atomically(async (exec) => {
        for (const sql of this.fts5Drops(model, declared)) await exec.run(sql, []);
      });
    }
    const fields = this.indexes.get(model);
    if (fields) this.indexes.set(model, fields.filter((index) => index.name !== declared));
    return { rows: 0 };
  }

  /**
   * Claim the lease with one conditional write. The seed insert never overwrites an existing row, and
   * the `UPDATE … WHERE` only lands when the lease is expired or already ours. Each is atomic on its
   * own, so two runners can never both read "free" and both claim.
   */
  async acquireLease(model: string, key: string, owner: string, now: number, ttlMs: number, _ctx: Context): Promise<boolean> {
    await this.ensure(model);
    const table = this.dialect.ref(model);
    const [uuid, ownerCol, expires] = [this.dialect.column("uuid"), this.dialect.column("owner"), this.dialect.column("expiresAt")];
    const seed =
      this.dialect.name === "mysql"
        ? `INSERT IGNORE INTO ${table} (${uuid}, ${ownerCol}, ${expires}) VALUES (?, ?, ?)`
        : `INSERT INTO ${table} (${uuid}, ${ownerCol}, ${expires}) VALUES (?, ?, ?) ON CONFLICT (${uuid}) DO NOTHING`;
    await this.exec.run(this.dialect.finalize(seed), [key, owner, now + ttlMs]);
    await this.exec.run(
      this.dialect.finalize(
        `UPDATE ${table} SET ${ownerCol} = ?, ${expires} = ? WHERE ${uuid} = ? AND (${expires} IS NULL OR ${expires} <= ? OR ${ownerCol} = ?)`
      ),
      [owner, now + ttlMs, key, now, owner]
    );
    const rows = await this.exec.run(this.dialect.finalize(`SELECT ${ownerCol} AS owner FROM ${table} WHERE ${uuid} = ?`), [key]);
    return rows.length === 1 && String(rows[0]!.owner) === owner;
  }

  async releaseLease(model: string, key: string, owner: string, _ctx: Context): Promise<void> {
    await this.ensure(model);
    const [uuid, ownerCol] = [this.dialect.column("uuid"), this.dialect.column("owner")];
    await this.exec.run(
      this.dialect.finalize(`DELETE FROM ${this.dialect.ref(model)} WHERE ${uuid} = ? AND ${ownerCol} = ?`),
      [key, owner]
    );
  }

  /**
   * The rendered SQL for a plan preview. Never executed. The columns come from the table itself — not
   * the run's cache, which a plan never fills and a later run must not inherit — and follow each op.
   */
  async previewMigrationOps(ops: MigrationOp[]): Promise<string[][]> {
    const tables = new Map<string, Set<string>>();
    // The catalog's types, followed through the ops like the columns: a copy into a column an earlier
    // op adds is judged by the type that op gives it.
    const catalogs = new Map<string, Map<string, string>>();
    const catalogOf = async (model: string): Promise<Map<string, string>> => {
      let catalog = catalogs.get(model);
      if (!catalog) {
        catalog = await this.columnKinds(model);
        catalogs.set(model, catalog);
      }
      return catalog;
    };
    const columnsOf = async (model: string): Promise<Set<string>> => {
      let columns = tables.get(model);
      if (!columns) {
        const probe = this.dialect.columnsQuery(model);
        const rows = await this.exec.run(probe.sql, probe.params);
        this.engineColumns.set(model, engineColumns(rows));
        columns = new Set(rows.map((row) => String(row.column_name)));
        tables.set(model, columns);
      }
      return columns;
    };
    const previews: string[][] = [];
    for (const op of ops) {
      const dialect = await this.columnDialect(typesOf(op), false);
      const present = "model" in op ? await columnsOf(op.model) : new Set<string>();
      const types = "model" in op ? await this.indexColumnTypes(op) : undefined;
      const native = op.kind !== "copyField" || (await this.copiesAsStored(op, await catalogOf(op.model)));
      const engine = "model" in op ? this.engineTypes(op.model) : undefined;
      const statements = native ? (lowerToSql(op, dialect, present, types, await this.keyedPartial(op), engine) ?? []) : [];
      previews.push(statements.map((statement) => statement.sql));
      if ("model" in op) {
        followColumns(present, op);
        const catalog = await catalogOf(op.model);
        if (op.kind === "createModel" && catalog.size === 0) {
          for (const field of op.fields) catalog.set(field.name, columnKindOf(this.dialect.columnType(field.type)));
        } else if (op.kind === "addField") catalog.set(op.field, columnKindOf(this.dialect.columnType(op.type)));
        else if (op.kind === "dropField") catalog.delete(op.field);
        else if (op.kind === "renameField" && catalog.has(op.from)) {
          catalog.set(op.to, catalog.get(op.from)!);
          catalog.delete(op.from);
        } else if (op.kind === "retypeField") catalog.set(op.field, columnKindOf(this.dialect.columnType(op.to)));
      }
    }
    return previews;
  }

  /**
   * The columns a table actually has, read afresh for every op: a raw SQL step, a registration, or
   * another process between two runs can change them, and a stale answer re-adds a column or misses
   * one. One catalog query per migration op is nothing next to what the op itself does.
   */
  private async liveColumns(model: string): Promise<Set<string>> {
    const probe = this.dialect.columnsQuery(model);
    const rows = await this.exec.run(probe.sql, probe.params);
    await this.readVectorColumns(model, rows);
    this.engineColumns.set(model, engineColumns(rows));
    const others = this.dialect.name !== "postgres" ? [] : rows.filter((row) => row.data_type !== undefined && !TEXT_TYPES.has(String(row.data_type)));
    this.otherColumns.set(model, new Map(others.map((row) => [String(row.column_name), String(row.data_type)])));
    return new Set(rows.map((row) => String(row.column_name)));
  }

  /** The engine's type of each of `model`'s columns, as last read (`liveColumns`). */
  private engineTypes(model: string): ReadonlyMap<string, string> {
    return new Map([...(this.engineColumns.get(model) ?? [])].map(([name, { type }]) => [name, type]));
  }

  /** Keep which of `model`'s columns are pgvector's: asked only where the catalog's `columns` have a type that isn't built in. */
  private async readVectorColumns(model: string, columns: Record<string, unknown>[]): Promise<ReadonlyMap<string, number> | undefined> {
    const asked = this.dialect.name === "postgres" && columns.some((column) => column.data_type === "USER-DEFINED");
    const rows = !asked
      ? []
      : await this.exec.run(
          `SELECT a.attname AS "name", a.atttypmod AS "dimensions" FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid ` +
            `JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace ` +
            `WHERE n.nspname = current_schema() AND c.relname = $1 AND t.typname = 'vector' AND a.attnum > 0`,
          [model]
        );
    if (rows.length) this.vectorColumns.set(model, new Map(rows.map((row) => [String(row.name), Number(row.dimensions)])));
    else this.vectorColumns.delete(model);
    return this.vectorColumns.get(model);
  }

  /**
   * Track a model's shape through the DDL just applied.
   *
   * Both halves matter. The cached column set and provisioning memo go stale immediately — without
   * clearing them the next write would still name a column that has just been dropped, or miss one
   * just added. And `schemas` drives both `encodeRow` and `decodeRow`, so after an
   * `ALTER TABLE ... RENAME COLUMN` the physical column has moved but reads would still look for the
   * old name and silently return nothing for it.
   *
   * Whether something the model is registered with was left out, to be registered again once the run is over.
   */
  private refreshModel(op: MigrationOp & { model: string }): boolean {
    this.touched.add(op.model);
    this.provisioned.delete(op.model);

    const fields = this.schemas.get(op.model);
    /** Leave out what is declared over `field`, which has no column until a later step adds it; whether anything was. */
    const withoutIndexesOver = (field: string): boolean => {
      const indexes = this.indexes.get(op.model) ?? [];
      const others = indexes.filter((index) => !isOver(index, field));
      this.indexes.set(op.model, others);
      return others.length < indexes.length;
    };
    switch (op.kind) {
      case "createModel": {
        // `CREATE TABLE IF NOT EXISTS` may have been a no-op on an existing table: keep the columns
        // already known, or they vanish from reads and writes to them go to the overflow.
        const known = new Set(op.fields.map((field) => field.name));
        this.schemas.set(op.model, [...op.fields, ...(fields ?? []).filter((field) => !known.has(field.name))]);
        break;
      }
      case "dropModel":
        this.schemas.delete(op.model);
        this.indexes.delete(op.model);
        break;
      case "addField":
        // A model this backend has no declaration for still gets the column: without it, reads would
        // skip the new column and a fill written into it would look absent.
        if (!fields?.some((field) => field.name === op.field)) {
          this.schemas.set(op.model, [...(fields ?? []), { name: op.field, type: op.type }]);
        }
        break;
      case "dropField":
        // (Built meanwhile, an index over it would be over the overflow's values, and stay so under the declared one's name.)
        if (!fields) break;
        this.schemas.set(op.model, fields.filter((field) => field.name !== op.field));
        return withoutIndexesOver(op.field);
      case "renameField":
        // An application that has defined the model declares the new name already, and maybe another field under the
        // old one, which has no column until a later step adds it: nor can what is declared over it be built yet.
        if (fields?.some((field) => field.name === op.to)) {
          this.schemas.set(op.model, fields.filter((field) => field.name !== op.from));
          withoutIndexesOver(op.from);
          return true;
        }
        if (fields) {
          this.schemas.set(
            op.model,
            fields.map((field) => (field.name === op.from ? { name: op.to, type: field.type } : field))
          );
        }
        {
          // The indexes over it follow it too: a later rebuild from their declarations
          // (`declaredKeyParts`) must name the column as it is now called.
          const indexes = this.indexes.get(op.model);
          if (indexes) this.indexes.set(op.model, indexes.map((index) => renameInIndex(index, op.from, op.to)));
        }
        // Registered with neither name (an earlier step dropped the field the new one had): its column isn't known here yet.
        if (fields && !fields.some((field) => field.name === op.from)) return true;
        break;
      case "retypeField":
        if (fields) {
          this.schemas.set(
            op.model,
            fields.map((field) => (field.name === op.field ? { name: field.name, type: op.to } : field))
          );
        }
        break;
    }
    return false;
  }

  async query(plan: QueryPlan, ctx: Context): Promise<JsonObject[]> {
    await this.ensure(plan.model);
    let dialect = this.withRelated(await this.readDialect(plan), plan.model);
    const cols = this.schemas.has(plan.model) ? this.columnTypes(plan.model) : undefined;
    const where = cols ? compileWhere(plan.where, dialect, cols) : null;
    const order = cols ? compileOrder(plan.order, dialect, cols) : plan.order.length ? null : { sql: "", params: [] };
    if (where && order) {
      const sql = `SELECT ${this.selected(plan)} FROM ${this.dialect.ref(plan.model)} WHERE ${where.sql}` + order.sql + this.pagingClause(plan);
      const rows = await this.attempt(statement(dialect, sql, [...where.params, ...order.params]));
      if (rows) return this.project(rows.map((r) => this.decodeRow(plan.model, r)), plan.project);
      dialect = withoutArithmetic(dialect);
    }
    // Scan fallback: read what the compilable part of the filter narrows to, and evaluate the whole
    // plan in memory over it (filter + order + paging). A page in uuid order is read only as far as it goes.
    const narrowed = cols ? supersetOf(plan.where, dialect, cols) : null;
    if (cols && order && !where) { // (with both, the database has refused)
      let read = 0;
      const residual: ExpressionNode = { type: "and", expressions: leftToMemory(plan.where, dialect, cols) };
      const page = await scanPage(plan, narrowed ?? { type: "all" }, residual, async (part) => {
        const rows = await this.query(part, ctx);
        read += rows.length;
        return rows;
      });
      if (page) {
        this.scanned({ model: plan.model, where: plan.where, narrowed: narrowed !== null, rows: read });
        return this.project(page, plan.project);
      }
    }
    const needed = plan.project && [...plan.project, ...fieldsNamed([plan.where, plan.order])];
    const rows = await this.scanRows(plan, needed, dialect, cols);
    // (A semi-join is one only the database can tell, which has: see `compilesRelated`.)
    const isHeld = where && compileWhere(plan.where, dialect, cols) !== null;
    return this.project(scan(rows, isHeld ? { ...plan, where: { type: "all" } } : plan), plan.project);
  }

  /**
   * The rows of a read, or `null` where the database refuses it over what one stored record holds, and it is to be worked out
   * in memory: MySQL sorts by no text longer than its `sort_buffer_size` (256 KB unless set), and Postgres and MySQL compute
   * no number that is past a double's range, or on Postgres too close to zero for one. Any user can store such a value, and
   * would end everybody's list. Not in a transaction of Postgres's, which is over with the first statement that fails.
   */
  private attempt([sql, params]: [sql: string, params: unknown[]]): Promise<Record<string, unknown>[] | null> {
    return this.orInMemory(() => this.exec.run(sql, params));
  }

  /** `attempt` for a read of several statements. */
  private async orInMemory<T>(read: () => Promise<T>): Promise<T | null> {
    try {
      return await read();
    } catch (error) {
      const { errno, code } = (error ?? {}) as { errno?: unknown; code?: unknown };
      if (this.dialect.name === "mysql" && (REFUSED_ERRNOS.has(errno) || REFUSED_CODES.has(code))) return null;
      if (this.dialect.name === "postgres" && code === "22003") {
        const isInside = this.isScoped || (await this.exec.transactionOpen?.().catch(() => true));
        if (!isInside) return null;
      }
      throw error;
    }
  }

  /**
   * The columns a read of `plan` needs: a projection's own, and the overflow, where a field without a column
   * (or one written before it had one) is kept. All of them where a row's columns tell its table's layout
   * (`decodeRow`'s check for the rc.3 one).
   */
  private selected(plan: Pick<QueryPlan, "model" | "project">): string {
    if (!plan.project || (this.dialect.name === "sqlite" && !this.ensureSchema)) return "*";
    const wanted = new Set(plan.project);
    const columns = this.fields(plan.model).filter((field) => field.name !== "uuid" && wanted.has(field.name));
    return ["uuid", ...columns.map((field) => field.name), OVERFLOW_COLUMN].map((name) => this.dialect.column(name)).join(", ");
  }

  /**
   * The server's pgvector, or `null` where it has none this role can use, asked once. With `create`, a missing
   * extension is created first where the server allows it: in `public` if it can be, since vector columns
   * would go with the extension if the schema of one tenant held it and were dropped.
   */
  private async pgVector(create = false): Promise<PgVector | null> {
    const memo = this.vectorAnswer;
    const once = (key: "found" | "created", ask: () => Promise<PgVector | null>) => {
      if (!memo[key]) {
        const answer = ask();
        memo[key] = answer;
        answer.catch(() => {
          if (memo[key] === answer) delete memo[key];
        });
      }
      return memo[key];
    };
    const ask = async () => {
      const dialect = await this.alterDialect();
      if (!dialect.vector) return null;
      const rows = await this.exec.run(
        `SELECT e.extversion AS "version", n.nspname AS "schema" FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector' AND has_schema_privilege(n.oid, 'USAGE')`,
        []
      );
      const [major = 0, minor = 0] = String(rows[0]?.version ?? "").split(".").map(Number);
      return rows.length ? { version: major * 1000 + minor, schema: String(rows[0]!.schema) } : null;
    };
    const found = await (memo.created ?? once("found", ask));
    if (found || !create || memo.created || !(await this.alterDialect()).vector) return found;
    return once("created", async () => {
      // Each attempt in a block of its own, so a refusal doesn't abort a transaction this runs in.
      const attempt = (where: string, otherwise: string) => `BEGIN CREATE EXTENSION IF NOT EXISTS vector${where}; EXCEPTION WHEN OTHERS THEN ${otherwise}; END`;
      await this.exec.run(`DO $$ ${attempt(" SCHEMA public", attempt("", "NULL"))} $$`, []);
      return ask();
    });
  }

  /**
   * The dialect for statements that create columns of `types`: where pgvector is there (or, with `create`, can
   * be), a `vector(n)` is a column of its type, which holds and compares numbers instead of parsing text.
   */
  private async columnDialect(types: readonly string[], create: boolean): Promise<SqlDialect> {
    const dialect = await this.alterDialect();
    const vector = types.some((type) => vectorDimensions(type) !== null) ? await this.pgVector(create) : null;
    if (!vector) return dialect;
    const columnType = (type: string) => {
      const dimensions = vectorDimensions(type);
      return dimensions === null ? dialect.columnType(type) : dialect.vector!.columnType(vector.schema, dimensions);
    };
    return { ...dialect, columnType, createTable: (model, fields) => dialect.createTable(model, fields, columnType) };
  }

  /**
   * A `vector` index: HNSW over the column, a text one cast to pgvector's type (Postgres), creating the extension
   * where the server allows it. Elsewhere there is nothing to build. What keeps it from being built doesn't
   * fail the model, which works without: it is reported (`ProvisionWarning`), unless the index is `portable`
   * and so has another way to be fast.
   */
  private async provisionVectorIndex(model: string, index: IndexSpec, types: ReadonlyMap<string, string>): Promise<void> {
    if (this.dialect.name !== "postgres") return;
    const { metric, dimensions, portable } = index.vector!;
    const field = index.fields[0]!.path;
    const notice = (message: string) => {
      if (!portable) this.notice(model, `The vector index "${index.name}" on "${model}" ${message}`);
    };
    if (!holdsVectors(types.get(field)) || this.unindexable(model, index, "vector")) return;
    const vector = await this.pgVector(true);
    if (!vector) {
      notice(`wasn't built: the server has no pgvector extension this role can create or use. nearest() reads every matching record; install pgvector, or declare the index portable: "compact".`);
      return;
    }
    const type = indexableVector(vector.version, dimensions);
    if (!type) {
      notice(`wasn't built: this version of pgvector has no index for ${dimensions} dimensions. nearest() compares every matching record in the database.`);
      return;
    }
    const name = physicalIndexName(model, index.name, this.dialect.maxIdentifierLength);
    this.vectorIndexes.delete(name);
    let state = await this.vectorIndexState(model, index, type);
    if (state === "missing") {
      // A stored value the index can't take leaves it out, and doesn't abort a transaction this runs in.
      const create = this.dialect.vector!.index(vector.schema, model, name, this.dialect.column(field), type, dimensions, metric);
      await this.createIndexOnce(
        model,
        index.name,
        name,
        `DO $index$ BEGIN ${create}; EXCEPTION WHEN data_exception THEN NULL; END $index$`
      );
      state = await this.vectorIndexState(model, index, type);
    }
    if (state === "missing") {
      notice(
        `wasn't built: a stored vector doesn't fit it, being of another number of dimensions` +
          (type === "halfvec" ? ", or holding a value of 65,520 or more, which an index of more than 2,000 dimensions can't" : "") +
          `. nearest() compares every matching record in the database.`
      );
    } else if (state === "differs") {
      notice(`was built with another metric or number of dimensions, so searches don't use it. Drop it and add it again in a migration.`);
    }
  }

  /**
   * Whether the table has the vector index `index` with the metric and size it is declared with. `IF NOT EXISTS`
   * keeps one of its name whatever it is over, and one can be missing: a search must not count on it. Asked
   * until it is there.
   */
  private async vectorIndexState(model: string, index: IndexSpec, type: VectorColumnType): Promise<"built" | "differs" | "missing"> {
    const { metric, dimensions } = index.vector!;
    const name = physicalIndexName(model, index.name, this.dialect.maxIdentifierLength);
    if (this.vectorIndexes.has(name)) return "built";
    const [built] = await this.exec.run("SELECT indexdef AS \"def\" FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1", [name]);
    if (!built) return "missing";
    const def = String(built.def);
    const ops = { cosine: "cosine", dot: "ip", euclidean: "l2" }[metric];
    // Over a native column the index is on the column, whose type says the dimensions, not on a cast.
    const sized = def.includes(`${type}(${dimensions})`) || (type === "vector" && this.vectorColumns.get(model)?.get(index.fields[0]!.path) === dimensions);
    if (!sized || !def.includes(`${type}_${ops}_ops`)) return "differs";
    this.vectorIndexes.add(name);
    return "built";
  }

  /**
   * Whether a field of `index` is in a column of another type than it is declared with, which no index of this
   * `kind` can be over: reported, and the model works without the index.
   */
  private unindexable(model: string, index: IndexSpec, kind: "text" | "vector"): boolean {
    const field = index.fields.find(({ path }) => this.otherColumns.get(model)?.has(path))?.path;
    if (field === undefined) return false;
    this.notice(
      model,
      `The ${kind} index "${index.name}" on "${model}" wasn't built: "${field}" is declared as ${kind}, and its column holds ${this.otherColumns.get(model)!.get(field)}. ` +
        `Change the column in a migration (retypeField, or a new field); until then, ${kind === "text" ? "search()" : "nearest()"} reads the matching records.`
    );
    return true;
  }

  private notice(model: string, message: string): void {
    this.notices.set(model, [...(this.notices.get(model) ?? []), message]);
  }

  /** The records nearest to a vector, by pgvector (`VectorSearchingBackend`). */
  vectorSearch(plan: QueryPlan, search: VectorSearch, _ctx: Context): Promise<Array<{ row: JsonObject; score: number }> | null> {
    return this.orInMemory(() => this.searchVectors(plan, search));
  }

  private async searchVectors(plan: QueryPlan, search: VectorSearch): Promise<Array<{ row: JsonObject; score: number }> | null> {
    if (this.dialect.name !== "postgres") return null;
    await this.ensure(plan.model);
    if (!this.schemas.has(plan.model)) return null;
    const cols = this.columnTypes(plan.model);
    if (!holdsVectors(cols.get(search.field)) || this.otherColumns.get(plan.model)?.has(search.field)) return null;
    const vector = await this.pgVector();
    if (!vector) return null;
    const dialect = this.withRelated(await this.alterDialect(), plan.model);
    const where = compileWhere(plan.where, dialect, cols);
    if (!where) return null;
    const dimensions = search.vector.length;
    const native = this.vectorColumns.get(plan.model)?.get(search.field) ?? -1;
    if (native >= 0 && native !== dimensions) return []; // no stored vector is of this size
    const column = dialect.column(search.field);
    const matching = `FROM ${dialect.ref(plan.model)} WHERE ${where.sql} AND ${column} IS NOT NULL`;
    const query = formatVector(search.vector);
    const scored = (rows: Record<string, unknown>[]) =>
      rows
        .flatMap(({ __distance: _distance, __outside: _outside, ...raw }) => {
          const row = this.decodeRow(plan.model, raw);
          // Scored here again, so a record's score is the same number on every engine (pgvector sums in 32 bits).
          const stored = parseVector(row[search.field]);
          const score = stored && vectorScore(search.metric, search.vector, stored);
          return score === null ? [] : [{ row, score }];
        })
        .sort((a, b) => b.score - a.score || compareText(String(a.row.uuid), String(b.row.uuid)))
        .slice(0, search.limit);

    const index = this.indexes
      .get(plan.model)
      ?.find((candidate) => candidate.vector?.metric === search.metric && candidate.vector.dimensions === dimensions && candidate.fields[0]!.path === search.field);
    const type = index && !search.exact && search.limit <= MAX_EF_SEARCH ? indexableVector(vector.version, dimensions) : null;
    if (type && (await this.vectorIndexState(plan.model, index!, type)) === "built") {
      const settings = {
        // The planner takes a comparison for almost free, and from some limit on would rather make all of them.
        enable_seqscan: "off",
        "hnsw.ef_search": String(Math.min(MAX_EF_SEARCH, Math.max(100, search.limit * 4, search.candidates ?? 0))),
        ...(vector.version >= 8 ? { "hnsw.iterative_scan": "relaxed_order" } : {})
      };
      const distance = dialect.vector!.distance(vector.schema, column, type, dimensions, search.metric);
      const nearest = `SELECT *, ${distance} AS "__distance" ${matching} ORDER BY "__distance"${dialect.paging(search.limit, 0)}`;
      const [sql, params] = statement(dialect, nearest, [query, ...where.params]);
      const hits = scored(await (this.exec.runWith ? this.exec.runWith(settings, sql, params) : this.exec.run(sql, params)));
      // HNSW filters what it found, so a strict filter can leave fewer than match.
      if (hits.length >= search.limit) return hits;
    }

    // pgvector sums squares in 32 bits: past this range they turn into infinity or 0, and the distance into
    // one of the values below, whatever the vectors are.
    const inRange = (norm: string) => `(${norm} BETWEEN 1e-15 AND 1e15 OR ${norm} = 0)`;
    const length = Math.sqrt(search.vector.reduce((sum, value) => sum + value * value, 0));
    if (length !== 0 && !(length >= 1e-15 && length <= 1e15)) return null;
    const norm = dialect.vector!.norm(vector.schema, column, dimensions);
    const distance = dialect.vector!.distance(vector.schema, column, "vector", dimensions, search.metric);
    const exact = async (condition = "") => {
      const suspect = `"__distance" IN (0, 1, 2, 'NaN', 'Infinity', '-Infinity')`;
      // Computed once a row, behind OFFSET 0. The stored form is exact to 32 bits, so this measures the full vector.
      const sql =
        `SELECT *, CASE WHEN ${suspect} THEN NOT ${inRange(norm)} ELSE FALSE END AS "__outside" FROM (SELECT *, ${distance} AS "__distance" ${matching}${condition} OFFSET 0) "__near" ` +
        `ORDER BY "__outside" DESC, "__distance", ${dialect.column("uuid")}${dialect.paging(search.limit, 0)}`;
      return this.exec.run(...statement(dialect, sql, [query, ...where.params]));
    };
    const rows = await exact();
    if (rows[0]?.__outside !== true) return scored(rows);
    // Some stored vectors are outside it: those are scored here, and only the others in the database.
    const outside = await this.exec.run(
      ...statement(dialect, `SELECT * ${matching} AND NOT ${inRange(norm)}${dialect.paging(MAX_OUTSIDE + 1, 0)}`, where.params)
    );
    return outside.length > MAX_OUTSIDE ? null : scored([...outside, ...(await exact(` AND ${inRange(norm)}`))]);
  }

  /**
   * The GIN index of a `text` index (Postgres). Skipped where the engine has none, or a field isn't a
   * text column: `search` then reads without it, the portable way.
   */
  private async provisionTextIndex(
    model: string,
    index: IndexSpec,
    types: ReadonlyMap<string, string>,
    there: ReadonlyMap<string, StoredIndex> | null
  ): Promise<void> {
    if (this.dialect.name === "sqlite") return this.provisionFts5(model, index, types);
    if (!index.fields.every((field) => types.get(field.path) === "text")) return;
    const name = physicalIndexName(model, index.name, this.dialect.maxIdentifierLength);
    const sql = await this.textIndexSql(model, index, name);
    if (sql && !this.unindexable(model, index, "text")) await this.buildIndex(model, index, name, () => sql, there);
  }

  /** The statement of a `text` index, or `null` where the engine has none the library uses. */
  private async textIndexSql(model: string, index: IndexSpec, name: string): Promise<string | null> {
    const { fullText } = await this.alterDialect();
    return fullText?.index(model, name, index.fields.map((field) => this.dialect.column(field.path)), index.language ?? "simple") ?? null;
  }

  /**
   * A `text` index on SQLite: an FTS5 table over the fields (`<model>__fts_<index>`, the model's table as
   * its content, `unicode61` folding case and accents), kept in step by triggers on the model's table, and
   * filled from it when first built. Skipped where a field isn't a text column, or the build has no FTS5.
   *
   * All of it is one transaction (one batch on D1): the table without its content would pass for the index at the next
   * start, and searches through it miss every record stored before. One left that way by 3.0.0-rc.9 or
   * earlier is built again (`ftsState`).
   */
  private async provisionFts5(model: string, index: IndexSpec, types: ReadonlyMap<string, string>): Promise<void> {
    if (!index.fields.every((field) => types.get(field.path) === "text")) return;
    const fields = index.fields.map((field) => field.path);
    const state = await this.ftsState(model, index.name, fields);
    if (state === "built") return;
    if (typeof state === "object") {
      this.notice(
        model,
        `The text index "${index.name}" on "${model}" isn't the one declared: in the database it is over ${state.fields.join(", ")}. ` +
          `Searches read the matching records without it. ${rebuildingMigration(model, index)}`
      );
      return;
    }
    try {
      await this.atomically(async (exec) => {
        for (const sql of [
          ...(state === "unfilled" ? this.fts5Drops(model, index.name) : []),
          ...this.fts5Creates(model, index.name, fields)
        ])
          await exec.run(sql, []);
      });
    } catch (error) {
      // A build without FTS5: search stays the portable one.
      if (/no such module/i.test(String((error as { message?: unknown } | null)?.message))) return;
      if ((await this.ftsState(model, index.name, fields)) === "built") return; // by another process, started together with this one
      throw provisionError(`index "${index.name}" could not be created on "${model}"`, error);
    }
  }

  /**
   * What the database has of a model's FTS5 index over `fields`: nothing, the index, one over other fields, or one
   * that was begun and never filled. That shows in its triggers, or in the oldest records: a later write puts
   * its own record into the index, and leaves those before it out. (A hundred of them, so that a start doesn't
   * count a large table.)
   */
  private async ftsState(
    model: string,
    name: string,
    fields: readonly string[]
  ): Promise<"missing" | "built" | "unfilled" | { fields: string[] }> {
    const table = `${model}__fts_${name}`;
    const [row] = await this.exec.run(
      `SELECT (SELECT json_group_array(name) FROM pragma_table_info(?)) AS fields, ` +
        `(SELECT count(*) FROM sqlite_master WHERE type = 'trigger' AND name IN (?, ?, ?)) AS triggers`,
      [table, `${table}_ai`, `${table}_ad`, `${table}_au`]
    );
    const there = JSON.parse(String(row?.fields ?? "[]")) as string[];
    if (!there.length) return "missing";
    if (there.join() !== fields.join()) return { fields: there };
    if (Number(row!.triggers) < 3) return "unfilled";
    const missed = await this.exec.run(
      `SELECT 1 AS missed FROM (SELECT rowid AS r FROM ${this.dialect.ref(model)} ORDER BY rowid LIMIT 100) ` +
        `WHERE r NOT IN (SELECT id FROM ${this.dialect.column(`${table}_docsize`)}) LIMIT 1`,
      []
    );
    return missed.length ? "unfilled" : "built";
  }

  /** The statements that build a model's FTS5 index over `fields` and fill it. */
  private fts5Creates(model: string, name: string, fields: readonly string[]): string[] {
    const q = (name: string) => this.dialect.column(name);
    const table = `${model}__fts_${name}`;
    const cols = fields.map(q);
    const values = (row: "new" | "old") => cols.map((col) => `${row}.${col}`).join(", ");
    const remove = `INSERT INTO ${q(table)} (${q(table)}, rowid, ${cols.join(", ")}) VALUES ('delete', old.rowid, ${values("old")});`;
    const add = `INSERT INTO ${q(table)} (rowid, ${cols.join(", ")}) VALUES (new.rowid, ${values("new")});`;
    const ref = this.dialect.ref(model);
    return [
      `CREATE VIRTUAL TABLE ${q(table)} USING fts5(${cols.join(", ")}, ` +
        `content=${sqlText(model)}, content_rowid='rowid', tokenize='unicode61 remove_diacritics 2')`,
      `CREATE TRIGGER ${q(`${table}_ai`)} AFTER INSERT ON ${ref} BEGIN ${add} END`,
      `CREATE TRIGGER ${q(`${table}_ad`)} AFTER DELETE ON ${ref} BEGIN ${remove} END`,
      `CREATE TRIGGER ${q(`${table}_au`)} AFTER UPDATE ON ${ref} BEGIN ${remove} ${add} END`,
      `INSERT INTO ${q(table)} (${q(table)}) VALUES ('rebuild')`
    ];
  }

  private fts5Drops(model: string, name: string): string[] {
    const table = `${model}__fts_${name}`;
    return [
      ...["ai", "ad", "au"].map((suffix) => `DROP TRIGGER IF EXISTS ${this.dialect.column(`${table}_${suffix}`)}`),
      `DROP TABLE IF EXISTS ${this.dialect.column(table)}`
    ];
  }

  /** A model's FTS5 indexes as the database has them, by name, each with its fields. */
  private async storedFts5(model: string): Promise<Array<{ name: string; fields: string[] }>> {
    const prefix = `${model}__fts_`;
    const rows = await this.exec.run(
      `SELECT name, (SELECT json_group_array(c.name) FROM pragma_table_info(m.name) c) AS fields FROM sqlite_master m ` +
        `WHERE type = 'table' AND substr(name, 1, ?) = ? AND sql LIKE 'CREATE VIRTUAL TABLE%'`,
      [prefix.length, prefix]
    );
    return rows.map((row) => ({ name: String(row.name).slice(prefix.length), fields: JSON.parse(String(row.fields)) as string[] }));
  }

  /**
   * A step that takes a column away, renames it or builds it anew, with the model's FTS5 indexes down for it (their
   * triggers name the columns) and up again after it, over the columns as they are then: from what the database has,
   * for the model may not be defined in this process. An index over a column that is gone, or holds
   * something else, goes with it, as on the other engines. All in the step's transaction, so it fails with its indexes.
   */
  private async keepingFts5(op: MigrationOp, statements: Statement[]): Promise<Statement[]> {
    if (
      !statements.length ||
      !(op.kind === "dropField" || op.kind === "renameField" || op.kind === "retypeField" || op.kind === "dropModel")
    )
      return statements;
    const there = await this.storedFts5(op.model);
    const kept = there.flatMap(({ name, fields }) => {
      if (op.kind === "renameField") return [{ name, fields: fields.map((field) => (field === op.from ? op.to : field)) }];
      return op.kind === "dropModel" || (fields.includes(op.field) && !(op.kind === "retypeField" && op.to === "text"))
        ? []
        : [{ name, fields }];
    });
    const ddl = (sql: string): Statement => ({ sql, params: [] });
    return [
      ...there.flatMap(({ name }) => this.fts5Drops(op.model, name)).map(ddl),
      ...statements,
      ...kept.flatMap(({ name, fields }) => this.fts5Creates(op.model, name, fields)).map(ddl)
    ];
  }

  /**
   * An FTS5 search (SQLite): every word and phrase required (or any of them), `-` ones excluded, case- and
   * accent-folded, best `bm25` first (its score negated, so higher is better), under the plan's filter. Each term
   * is a string of its words in FTS5's syntax, where nothing in it is an operator.
   */
  private async searchFts5(plan: QueryPlan, index: IndexSpec, query: string, asked: TextSearchOptions): Promise<Array<{ row: JsonObject; score: number }> | null> {
    const table = `${plan.model}__fts_${index.name}`;
    const [there] = await this.exec.run(`SELECT json_group_array(name) AS fields FROM pragma_table_info(?)`, [table]);
    if (String(there?.fields) !== JSON.stringify(index.fields.map((field) => field.path))) return null; // not there, or over the fields an earlier deploy declared
    const { include, exclude, matchesNone } = askedTerms(query);
    if (matchesNone) return [];
    if (include.length === 0 || include.length + exclude.length > MAX_FTS5_TERMS) return null;
    const cols = this.columnTypes(plan.model);
    const where = compileWhere(plan.where, this.dialect, cols);
    if (!where) return null;
    const phrases = (terms: readonly AskedTerm[], between: string) => `(${terms.map(({ words }) => `"${words.join(" ")}"`).join(between)})`;
    const match = phrases(include, asked.match === "any" ? " OR " : " AND ") + (exclude.length ? ` NOT ${phrases(exclude, " OR ")}` : "");
    const q = (name: string) => this.dialect.column(name);
    const [t, f] = [q("__t"), q(table)];
    const sql =
      `SELECT ${t}.*, -bm25(${f}) AS ${q("__score")} FROM ${f} JOIN (SELECT rowid AS ${q("__rowid")}, * FROM ${this.dialect.ref(plan.model)} WHERE ${where.sql}) ${t} ` +
        `ON ${t}.${q("__rowid")} = ${f}.rowid WHERE ${f} MATCH ? ORDER BY ${q("__score")} DESC, ${t}.${q("uuid")} ASC` +
        this.pagingClause(plan);
    const rows = await this.exec.run(...statement(this.dialect, sql, [...where.params, match]));
    return rows.map((raw) => {
      const { __score: score, __rowid: _rowid, ...row } = raw;
      return { row: this.decodeRow(plan.model, row), score: Number(score) };
    });
  }

  /**
   * Search a declared `text` index with the engine's own full-text search (`TextSearchingBackend`):
   * under the plan's filter, best `ts_rank` first, ties by uuid, cut to the plan's page. `null` where it
   * can't: no such index, an engine without one, a field that isn't a text column, a filter that doesn't
   * compile, a `match` it doesn't know, a query with nothing to look for or of too many words.
   */
  async textSearch(plan: QueryPlan, indexName: string, query: string, _ctx: Context, asked: TextSearchOptions = {}): Promise<Array<{ row: JsonObject; score: number }> | null> {
    if (!["all", "any"].includes(asked.match ?? "all")) return null;
    await this.ensure(plan.model);
    const index = this.indexes.get(plan.model)?.find((candidate) => candidate.name === indexName && candidate.text);
    if (!index || !this.schemas.has(plan.model)) return null;
    if (this.dialect.name === "sqlite") return this.searchFts5(plan, index, query, asked);
    const dialect = await this.alterDialect();
    const fullText = dialect.fullText;
    const cols = this.columnTypes(plan.model);
    if (!fullText || !index.fields.every((field) => cols.get(field.path) === "text" && !this.otherColumns.get(plan.model)?.has(field.path))) return null;
    const where = compileWhere(plan.where, dialect, cols);
    if (!where) return null;
    // Without the index, Postgres would make the words of each record as it searches, and fail over the one that has too many.
    if (this.unbuilt.has(physicalIndexName(plan.model, index.name, this.dialect.maxIdentifierLength))) return null;
    const columns = index.fields.map((field) => dialect.column(field.path));
    const config = index.language ?? "simple";
    const { include, exclude, matchesNone } = askedTerms(query);
    if (matchesNone) return [];
    if (include.length + exclude.length === 0) return null;
    const { condition, score } = fullTextSearch(fullText, columns, config, query, include, exclude, asked.match === "any") ?? {};
    if (!condition || !score) return null;
    const sql =
      `SELECT *, ${score.sql} AS "__score" FROM ${dialect.ref(plan.model)} WHERE ${where.sql} AND ${condition.sql}` +
        ` ORDER BY "__score" DESC, ${dialect.column("uuid")} ASC` +
        this.pagingClause(plan);
    const rows = await this.attempt(statement(dialect, sql, [...score.params, ...where.params, ...condition.params]));
    return rows && rows.map((raw) => {
      const { __score: score, ...row } = raw;
      return { row: this.decodeRow(plan.model, row), score: Number(score) };
    });
  }

  /**
   * Pairs of two models' rows in one statement (`JoiningBackend`): each side numbered by its own order
   * (`ROW_NUMBER()`, uuid last) under its own filter, `left`'s page cut by that number, joined on the two
   * keys, ordered by the left number and then the right one. The columns come back by position, so long
   * or shared names don't collide. `null` where it can't: keys that aren't columns of one type, a filter
   * or order that doesn't compile, a page on `right`, pg-mem (no window functions).
   */
  async join(
    left: QueryPlan,
    right: QueryPlan,
    on: { local: string; remote: string },
    kind: "inner" | "left",
    _ctx: Context
  ): Promise<Array<{ left: JsonObject; right: JsonObject | null }> | null> {
    await Promise.all([this.ensure(left.model), this.ensure(right.model)]);
    if (!this.schemas.has(left.model) || !this.schemas.has(right.model)) return null;
    if (right.paging.start !== 0 || right.paging.end !== undefined) return null;
    if (this.dialect.collation && (await this.alterDialect()) !== this.dialect) return null;
    const dialect = await this.readDialect({ where: { type: "and", expressions: [left.where, right.where] } });
    const lcols = this.columnTypes(left.model);
    const rcols = this.columnTypes(right.model);
    if (!joinable(keyType(lcols, on.local), keyType(rcols, on.remote))) return null;
    const lw = compileWhere(left.where, dialect, lcols);
    const rw = compileWhere(right.where, dialect, rcols);
    const lo = compileOrder(left.order, dialect, lcols);
    const ro = compileOrder(right.order, dialect, rcols);
    if (!lw || !rw || !lo || !ro) return null;
    const q = (name: string) => dialect.column(name);
    const [l, r, ln, rn] = ["__l", "__r", "__ln", "__rn"].map(q) as [string, string, string, string];
    const numbered = (model: string, order: string[], where: string, as: string) =>
      `(SELECT *, ROW_NUMBER() OVER (ORDER BY ${[...order, `${q("uuid")} ASC`].join(", ")}) AS ${as} FROM ${dialect.ref(model)} WHERE ${where})`;
    const lnames = this.columns(left.model);
    const rnames = this.columns(right.model);
    const select = [...lnames.map((c, i) => `${l}.${q(c)} AS ${q(`l${i}`)}`), ...rnames.map((c, i) => `${r}.${q(c)} AS ${q(`r${i}`)}`)].join(", ");
    const { start, end } = left.paging;
    const page = [`${l}.${ln} > ${Math.max(0, Math.floor(start))}`, ...(end !== undefined ? [`${l}.${ln} <= ${Math.max(0, Math.floor(end))}`] : [])].join(" AND ");
    const sql =
      `SELECT ${select} FROM ${numbered(left.model, lo.keys, lw.sql, ln)} ${l} ` +
        `${kind === "left" ? "LEFT JOIN" : "JOIN"} ${numbered(right.model, ro.keys, rw.sql, rn)} ${r} ON ${r}.${q(on.remote)} = ${l}.${q(on.local)} ` +
        `WHERE ${page} ORDER BY ${l}.${ln} ASC, ${r}.${rn} ASC`;
    const rows = await this.attempt(statement(dialect, sql, [...lo.params, ...lw.params, ...ro.params, ...rw.params]));
    if (!rows) return null;
    const side = (row: Record<string, unknown>, names: string[], prefix: string) => Object.fromEntries(names.map((c, i) => [c, row[`${prefix}${i}`]]));
    return rows.map((row) => {
      const rightRow = side(row, rnames, "r");
      return { left: this.decodeRow(left.model, side(row, lnames, "l")), right: rightRow.uuid == null ? null : this.decodeRow(right.model, rightRow) };
    });
  }

  /**
   * A tree or thread walked in one statement (`RecursingBackend`): `WITH RECURSIVE` from the plan's rows,
   * each step joining the rows whose `remote` equals a reached row's `local` and that match the step's
   * filter, then each row once at its least depth, by depth, the plan's order and uuid. The walk stops
   * at `maxDepth` or, without one, at as many steps as there are rows to be reached (none is further away),
   * so a cycle ends. Whoever writes a comment can make it its own parent: that mustn't cost a step for every row of
   * the table, each with all of its answers. `null` where it can't: keys that aren't columns of one type, a filter or
   * order that doesn't compile, a page on the start, pg-mem, and on MySQL a walk past its recursion limit.
   */
  async recurse(
    plan: QueryPlan,
    step: { local: string; remote: string; where: ExpressionNode; maxDepth?: number },
    _ctx: Context
  ): Promise<Array<{ row: JsonObject; depth: number }> | null> {
    await this.ensure(plan.model);
    if (!this.schemas.has(plan.model) || plan.paging.start !== 0 || plan.paging.end !== undefined) return null;
    if (this.dialect.collation && (await this.alterDialect()) !== this.dialect) return null;
    const dialect = await this.readDialect(plan);
    const cols = this.columnTypes(plan.model);
    if (!joinable(keyType(cols, step.local), keyType(cols, step.remote))) return null;
    const start = compileWhere(plan.where, dialect, cols);
    const next = compileWhere(step.where, dialect, cols);
    const order = compileOrder(plan.order, dialect, cols);
    if (!start || !next || !order) return null;
    const t = dialect.ref(plan.model);
    const q = (name: string) => dialect.column(name);
    const [walk, id, depth, w, p, n, m] = ["__walk", "__id", "__depth", "__w", "__p", "__n", "__m"].map(q) as [string, string, string, string, string, string, string];
    const from = `SELECT ${q("uuid")} FROM ${t} WHERE ${start.sql}`;
    const nextOf =
      `JOIN ${t} ${p} ON ${p}.${q("uuid")} = ${w}.${id} ` +
      `JOIN (SELECT * FROM ${t} WHERE ${next.sql}) ${n} ON ${n}.${q(step.remote)} = ${p}.${q(step.local)}`;
    let bound = step.maxDepth ?? Infinity;
    if (!Number.isFinite(bound)) {
      const reached = `WITH RECURSIVE ${walk}(${id}) AS (${from} UNION SELECT ${n}.${q("uuid")} FROM ${walk} ${w} ${nextOf}) SELECT COUNT(*) AS n FROM ${walk}`;
      const counted = await this.attempt(statement(dialect, reached, [...start.params, ...next.params])).catch((error: unknown) => {
        if ((error as { errno?: unknown } | null)?.errno === MYSQL_RECURSION_LIMIT) return [{ n: Infinity }];
        throw error;
      });
      if (!counted) return null;
      bound = Number(counted[0]?.n ?? 0);
    }
    bound = Math.max(0, Math.floor(bound));
    if (dialect.name === "mysql" && bound >= 1000) return null; // cte_max_recursion_depth
    // (Where the start is met again, everything has been reached from it at a lesser depth: a cycle that leads back is left.)
    const sql =
      `WITH RECURSIVE ${walk}(${id}, ${depth}) AS (` +
        `SELECT ${q("uuid")}, 0 FROM ${t} WHERE ${start.sql} ` +
        `UNION SELECT ${n}.${q("uuid")}, ${w}.${depth} + 1 FROM ${walk} ${w} ${nextOf} ` +
        `WHERE ${w}.${depth} < ? AND ${n}.${q("uuid")} NOT IN (${from})) ` +
        `SELECT ${t}.*, ${m}.${depth} AS ${depth} FROM ${t} ` +
        `JOIN (SELECT ${id}, MIN(${depth}) AS ${depth} FROM ${walk} GROUP BY ${id}) ${m} ON ${t}.${q("uuid")} = ${m}.${id} ` +
        `ORDER BY ${[`${m}.${depth} ASC`, ...order.keys, `${t}.${q("uuid")} ASC`].join(", ")}`;
    const rows = await this.attempt(statement(dialect, sql, [...start.params, ...next.params, bound, ...start.params, ...order.params]));
    return rows && rows.map((raw) => {
      const { __depth, ...row } = raw;
      return { row: this.decodeRow(plan.model, row), depth: Number(__depth) };
    });
  }

  /**
   * Whether `plan` runs whole in one statement, its semi-joins (`related`) as `EXISTS`
   * (`RelatedPushdownBackend`): the filter, and for a list the order, compile, each semi-join
   * included. Asked by the repository before it sends a `related` node, so a plan holding one never
   * reaches the scan fallback, which can't evaluate it.
   */
  async compilesRelated(plan: QueryPlan, kind: "query" | "count"): Promise<boolean> {
    const models = new Set<string>([plan.model]);
    collectRelatedModels(plan.where, models);
    await Promise.all([...models].map((model) => this.ensure(model)));
    if (![...models].every((model) => this.schemas.has(model))) return false;
    // pg-mem (the Postgres engine without collations) resolves no outer column in a subquery.
    if (this.dialect.collation && (await this.alterDialect()) !== this.dialect) return false;
    const dialect = this.withRelated(await this.readDialect(plan), plan.model);
    const cols = this.columnTypes(plan.model);
    if (!compileWhere(plan.where, dialect, cols)) return false;
    // What the database may refuse to compute is worked out in memory then (`attempt`), where there is no semi-join.
    if (mayFail(plan.where, dialect)) return false;
    return kind === "count" || compileOrder(plan.order, dialect, cols) !== null;
  }

  /**
   * `dialect` with semi-joins from `outer`'s table: `EXISTS (SELECT 1 FROM other AS __r WHERE
   * __r.remote = outer.local AND …)`. The two key fields must be columns of one comparable type (or the
   * uuid and a text column), not arrays or JSON, so `=` is the reference's equality; anything else is
   * `null`, and the repository reads the other model instead. The other model's filter compiles over its
   * own columns, its unqualified names resolving to `__r`; a semi-join inside it is not pushed.
   */
  private withRelated(dialect: SqlDialect, outer: string): SqlDialect {
    if (!this.schemas.has(outer)) return dialect;
    return {
      ...dialect,
      related: (node) => {
        if (!this.schemas.has(node.model)) return null;
        const outerCols = this.columnTypes(outer);
        const innerCols = this.columnTypes(node.model);
        if (!joinable(keyType(outerCols, node.local), keyType(innerCols, node.remote))) return null;
        const inner = compileWhere(node.where, { ...dialect, related: undefined }, innerCols);
        if (!inner) return null;
        const alias = dialect.column("__r");
        const sql =
          `EXISTS (SELECT 1 FROM ${dialect.ref(node.model)} ${alias} WHERE ${alias}.${dialect.column(node.remote)} = ` +
          `${dialect.ref(outer)}.${dialect.column(node.local)} AND ${inner.sql})`;
        return { sql, params: inner.params };
      }
    };
  }

  /**
   * The rows a filter that can't be compiled whole may match, with the `needed` fields (all without it): those
   * of the compilable part of it (`supersetOf`), or every row when no part narrows it. The caller filters
   * them again in memory.
   */
  private async scanRows(
    { model, where }: Pick<QueryPlan, "model" | "where">,
    needed: string[] | undefined,
    dialect: SqlDialect,
    cols: ReadonlyMap<string, string> | undefined
  ): Promise<JsonObject[]> {
    const superset = cols && supersetOf(where, dialect, cols);
    const narrowed = superset && compileWhere(superset, dialect, cols);
    const columns = this.selected({ model, project: cols && needed });
    const rows = narrowed
      ? await this.attempt(statement(dialect, `SELECT ${columns} FROM ${this.dialect.ref(model)} WHERE ${narrowed.sql}`, narrowed.params))
      : await this.exec.run(`SELECT ${columns} FROM ${this.dialect.ref(model)}`, []);
    if (!rows) {
      const narrower: ExpressionNode = dialect.arithmetic === false ? { type: "all" } : where;
      const read = await this.scanRows({ model, where: narrower }, needed, withoutArithmetic(dialect), cols);
      return scan(read, { model, where, order: [], paging: { start: 0 } }); // a caller that has compiled the filter whole goes by it
    }
    this.scanned({ model, where, narrowed: !!narrowed, rows: rows.length });
    return rows.map((r) => this.decodeRow(model, r));
  }

  private scanned(event: ScanEvent): void {
    notify(() => this.onScan?.(event));
  }

  async queryUuids(plan: QueryPlan, ctx: Context): Promise<Uuid[]> {
    return (await this.query({ ...plan, project: ["uuid"] }, ctx)).map((row) => String(row.uuid));
  }

  async count(plan: QueryPlan, _ctx: Context): Promise<number> {
    await this.ensure(plan.model);
    let dialect = this.withRelated(await this.readDialect(plan), plan.model);
    const where = this.schemas.has(plan.model) ? compileWhere(plan.where, dialect, this.columnTypes(plan.model)) : null;
    if (where) {
      const sql = `SELECT COUNT(*) AS n FROM ${this.dialect.ref(plan.model)} WHERE ${where.sql}`;
      const rows = await this.attempt(statement(dialect, sql, where.params));
      if (rows) return rows[0] ? Number(rows[0].n) : 0;
      dialect = withoutArithmetic(dialect);
    }
    const cols = this.schemas.has(plan.model) ? this.columnTypes(plan.model) : undefined;
    return scan(await this.scanRows(plan, [...fieldsNamed(plan.where)], dialect, cols), { ...plan, order: [], paging: { start: 0 } }).length;
  }

  async aggregate(plan: AggregatePlan, _ctx: Context): Promise<AggregateResultRow[]> {
    // Nothing to select, which is an error, or on Postgres an answer for each record: of all of them there is one, and it is empty.
    if (!plan.groupBy.length && !plan.aggregates.length) return [{ key: [], values: {} }];
    await this.ensure(plan.model);
    let dialect = await this.readDialect(plan);
    const cols = this.schemas.has(plan.model) ? this.columnTypes(plan.model) : undefined;
    const where = cols ? compileWhere(plan.where, dialect, cols) : null;
    // pg-mem (the Postgres engine without collations) can't GROUP BY the position of a key with a bound
    // parameter. Asked of the backend's own dialect: `dialect` is already pg-mem's for a long IN list.
    const repeatKeys = !!this.dialect.collation && plan.groupBy.length > 0 && (await this.alterDialect()) !== this.dialect;
    const agg = cols ? compileAggregate(plan, dialect, cols, repeatKeys) : null;
    if (where && agg) {
      const cut = plan.limit !== undefined && plan.groupBy.length ? this.dialect.paging(plan.limit, 0) : "";
      const sql = `SELECT ${agg.columns} FROM ${this.dialect.ref(plan.model)} WHERE ${where.sql}${agg.groupBy}${cut}`;
      const rows = await this.attempt(statement(dialect, sql, [...agg.params, ...where.params, ...agg.groupParams]));
      if (rows) return rows.map((row) => ({
        key: plan.groupBy.map((_, i) => {
          const value = row[`g${i}`] as JsonValue;
          // A computed whole number past 2^53, which no answer to a client could be written with. (SQLite's driver: the
          // others hand back a number. A column of 64-bit integers isn't grouped by here: `compileValue`.)
          if (typeof (value as unknown) === "bigint") return Number(value);
          // SQLite hands a JSON key back as its JSON text: `"o1"`, `true`.
          return agg.jsonKeys?.[i] && typeof value === "string" ? (JSON.parse(value) as JsonValue) : value;
        }),
        values: Object.fromEntries(plan.aggregates.map((a, i) => [a.name, finishAggregate(a.op, agg.finish?.[i], row, i)]))
      }));
      dialect = withoutArithmetic(dialect);
    }
    const needed = [...fieldsNamed([plan.where, plan.groupBy, plan.aggregates])];
    const filtered = scan(await this.scanRows(plan, needed, dialect, cols), { model: plan.model, where: plan.where, order: [], paging: { start: 0 } });
    return reduceAggregatePlan(plan, filtered);
  }

  /**
   * Compute ranking window functions with `ROW_NUMBER()/RANK()/DENSE_RANK() OVER (PARTITION BY … ORDER
   * BY …)` — one scan of the table, no client-side sort. Returns `null` when the partition/order can't
   * push down (a nested/undeclared key), so the repository computes it in memory with the reference.
   */
  async window(plan: WindowPlan, _ctx: Context): Promise<JsonObject[] | null> {
    await this.ensure(plan.model);
    if (!this.schemas.has(plan.model) || !plan.functions.length) return null;
    // pg-mem (the Postgres engine without collations) has no `OVER`: ranked in memory.
    if (this.dialect.collation && (await this.alterDialect()) !== this.dialect) return null;
    const dialect = await this.readDialect(plan);
    const cols = this.columnTypes(plan.model);
    const where = compileWhere(plan.where, dialect, cols);
    const win = compileWindow(plan, dialect, cols);
    if (!where || !win) return null;
    // Window columns are in the SELECT list, so their params bind before the WHERE params.
    const ranked = `SELECT *, ${win.columns} FROM ${this.dialect.ref(plan.model)} WHERE ${where.sql}`;
    // `topPerGroup`: the rows past the cut never leave the store.
    const kept = plan.keep ? plan.functions.findIndex((fn) => fn.name === plan.keep!.name) : -1;
    const sql = kept >= 0 ? `SELECT * FROM (${ranked}) ranked WHERE w${kept} <= ${Number(plan.keep!.max)}` : ranked;
    const rows = await this.attempt(statement(dialect, sql, [...win.params, ...where.params]));
    return rows && rows.map((r) => {
      const decoded = this.decodeRow(plan.model, r);
      plan.functions.forEach((fn, i) => (decoded[fn.name] = Number(r[`w${i}`] ?? 0)));
      return decoded;
    });
  }

  /**
   * Escape hatch for SQL the compiler can't express (CTEs, window functions, engine-specific
   * operators). Runs through the same executor — so it shares the injected client/pool — and returns
   * the driver rows untouched (no column decoding; the query's shape is the caller's). Write your
   * placeholders in the target dialect's style: Postgres `$1, $2`, MySQL `?`.
   */
  async raw<R extends Record<string, unknown> = Record<string, unknown>>(
    query: SqlRawQuery,
    _ctx: Context
  ): Promise<R[]> {
    return (await this.exec.run(query.sql, query.params ?? [])) as R[];
  }

  save(model: string, record: JsonObject, _ctx: Context, dirty?: readonly string[], insert?: InsertMode): void {
    this.saveQueue.push(insert ? { model, record, dirty, insert } : { model, record, dirty });
  }

  remove(model: string, record: JsonObject, _ctx: Context, where?: ExpressionNode, unmet?: UnmetRemoval): void {
    this.removeQueue.push(where ? { model, record, where, unmet } : { model, record });
  }

  queueRewrite(model: string, uuid: Uuid, change: (stored: JsonObject) => Rewritten, _ctx: Context): void {
    this.saveQueue.push(queuedRewrite(model, uuid, change));
  }

  queueCheck(model: string, uuid: Uuid, check: (stored: JsonObject | undefined) => void, _ctx: Context): void {
    this.saveQueue.push(queuedCheck(model, uuid, check));
  }

  /** As many as D1 reads in one statement, where the rows aren't locked between the read and the write. */
  get rewritesPerPersist(): number | undefined {
    return this.exec.batchOnly ? this.rowsPer(1) : undefined;
  }

  async persist(_ctx: Context): Promise<PersistResult> {
    return this.onItsWay((told) => this.flush(told));
  }

  /**
   * Do `write`, and note the records that other writes are told of meanwhile. D1 may answer in another order than it has made them, so the
   * event of a write that comes after one of the same record says that it may be the earlier of the two (`sayOf`).
   */
  private async onItsWay<T>(write: (told: ReadonlySet<string>) => Promise<T>): Promise<T> {
    const told = new Set<string>();
    if (this.exec.batchOnly) this.underWay.add(told);
    try {
      return await write(told);
    } finally {
      this.underWay.delete(told);
    }
  }

  private async flush(told: ReadonlySet<string>): Promise<PersistResult> {
    const { checks, rewrites, saves: queued } = splitQueue(this.saveQueue);
    let removed = this.removeQueue;
    this.saveQueue = [];
    this.removeQueue = [];

    for (const change of queued) {
      if (typeof change.record.uuid !== "string" || change.record.uuid.length === 0) {
        change.record.uuid = generateUuid();
      }
    }
    const runs = this.writeRuns(queued, new Set(checks.map(({ model, record }) => `${model}\0${String(record.uuid)}`)));
    const given = runs.map((run) => run.inserts);
    const saves = runs.flatMap((run) => run.saves);
    // Provision tables/indexes (DDL) *before* the transaction: MySQL implicitly commits on DDL, so a
    // CREATE inside the tx would break its atomicity. The writes then run as one atomic unit.
    const models = [...new Set([...checks, ...rewrites, ...queued, ...removed].map((c) => c.model))];
    let fields = await this.ensureAll(models);

    // An "ignore" insert another writer's row beat is known only from its statement's result, which a
    // batch-only driver (D1) hands back once the batch has run.
    const lost = new Set<PersistedChange>();
    const settled: Array<Promise<unknown>> = [];
    // The same of a removal whose condition isn't met.
    const kept = new Set<PersistedChange>();
    const conditional = await this.conditionalRemovals(removed);
    let rewritten: Resolved = { saved: [], removed: [] };
    const writes = async (exec: SqlExecutor) => {
      for (const tried of [kept, lost]) tried.clear(); // (tried again)
      settled.length = 0;
      await this.runChecks(exec, checks);
      // A check may have brought the saves queued for its record up to what is stored (`CheckingBackend`).
      if (checks.length) for (const { merged } of runs) for (const [one, { of }] of merged) one.record = asOne(of).record;
      const removals = await this.judgeRemovals(exec, conditional, runs.flatMap((run) => [...run.saves, ...run.inserts]), kept);
      const certain = removed.filter((change) => !change.where || removals.certain.has(change));
      for (const [i, run] of runs.entries()) {
        run.inserts = await this.writeInserts(exec, given[i]!, lost, settled);
        if (i === 0 && rewrites.length) {
          rewritten = await this.applyRewrites(exec, rewrites, rewritten);
          await this.writeChanges(exec, rewritten.saved, rewritten.removed, true);
        }
        await this.writeChanges(exec, run.saves, i === runs.length - 1 ? certain : []);
      }
      await this.removeConditionally(exec, removals, kept, settled);
    };
    const several = checks.length + rewrites.length + queued.length + removed.length > 1;
    const write = async () => {
      if (this.exec.transaction) await this.exec.transaction(writes);
      else await this.inScope(() => writes(this.exec), several);
      await Promise.all(settled);
    };
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await write();
          break;
        } catch (error) {
          // Another manager has defined one of the models with other fields since: the write named columns that are only being
          // made. It was taken back, and is made again once they are there. (After any other error it isn't: where a COMMIT's
          // answer is lost, say, it may be stored.)
          const isTakenBack = this.exec.batchOnly || (this.exec.transaction && !partOfAnother.has(error as object));
          if (isTakenBack && isOfAnotherShape(error) && attempt < PATCH_ATTEMPTS && models.some((model, i) => !sameFields(fields[i]!, this.fields(model)))) {
            fields = await this.ensureAll(models);
            rewritten = { saved: [], removed: [] };
            continue;
          }
          // A batch taken back because a row it checks or rewrites was written since it was read (`holdAsRead`) is made again.
          const [read] = [...checks, ...rewrites];
          if (!read || !this.exec.batchOnly || !/malformed JSON/i.test(String(error))) throw error;
          if (attempt === PATCH_ATTEMPTS) throw new PatchContentionError(read.model, PATCH_ATTEMPTS, "rewrite");
          rewritten = { saved: [], removed: [] };
        }
      }
    } catch (error) {
      throw this.uniqueViolation(error) ?? conditionFailure(error, removed) ?? (await this.blobLayoutFailure(error, queued.map((c) => c.model))) ?? error;
    }
    removed = removed.filter((change) => !kept.has(change));
    // Reported in the order queued, several saves of a record written as one where the last of them was (`WriteRun`); an
    // ignored insert wrote nothing and isn't reported.
    const written = [...runs.flatMap((run) => run.inserts).filter((change) => !lost.has(change)), ...saves];
    const place = new Map(queued.map((change, i) => [change, i]));
    for (const { merged } of runs) for (const [change, { last }] of merged) place.set(change, last);
    written.sort((a, b) => place.get(a)! - place.get(b)!);
    for (const change of rewritten.saved) asStored(change.record);
    if (this.depth) for (const { record, insert, dirty } of written) sayOf(record, insert ? { before: null } : { written: dirty });
    const saved = [...rewritten.saved, ...written];
    removed = [...rewritten.removed, ...removed];

    for (const change of saved) {
      this.emit({ model: change.model, uuid: String(change.record.uuid), kind: "saved", record: change.record }, told);
    }
    for (const change of removed) {
      this.emit({ model: change.model, uuid: String(change.record.uuid), kind: "removed" }, told);
    }
    return { saved, removed };
  }

  /**
   * A flush's saves and inserts in the runs they are written in. All of them are one run where that comes to the same,
   * its inserts first (they go their own way, for they never overwrite; a second one of a uuid is a duplicate, as in
   * the reference), and a record saved several times written once, for Postgres doesn't upsert a row twice in one statement.
   *
   * A unique index sees each write as it lands, though, and a value that one record gives up is free for those written
   * after it. So a record saved again with another value of a unique key starts a new run: written once, as it was last
   * saved, it would still hold the value it had meanwhile given up, or never give up one another takes. And so
   * does an insert after a save that may have given one up. `there`: the records known to be stored.
   */
  private writeRuns(queued: readonly PersistedChange[], there: ReadonlySet<string>): WriteRun[] {
    const inserts = new Set(claimInserts(queued));
    const keys = new Map<string, UniqueKeySpec[]>();
    const keysOf = (model: string) => keys.get(model) ?? keys.set(model, uniqueKeySpecs(this.indexes.get(model) ?? [])).get(model)!;
    const newRun = () => ({
      inserts: [] as PersistedChange[],
      saves: new Map<string, MergedSaves>(),
      moved: new Set<string>()
    });
    const runs: Array<ReturnType<typeof newRun>> = [];
    const start = () => (runs.push(newRun()), runs[runs.length - 1]!);
    let run = start();
    const queuedAs = new Map<string, JsonObject>(); // by record, what this flush has made of it so far
    const savedYet = new Set<string>();
    queued.forEach((change, at) => {
      const { model, record } = change;
      if (change.insert && !inserts.has(change)) return;
      const key = `${model}\0${String(record.uuid)}`;
      const before = queuedAs.get(key);
      queuedAs.set(key, record);
      if (change.insert) {
        if (run.moved.has(model) && !savedYet.has(key)) run = start();
        run.inserts.push(change);
        return;
      }
      savedYet.add(key);
      const specs = keysOf(model);
      const moves = before !== undefined && specs.some((spec) => uniqueKey(before, spec) !== uniqueKey(record, spec));
      if (moves && run.saves.has(key)) run = start();
      // (One that says nothing of its fields is most often of a new record, which gives nothing up.)
      if (moves || specs.some((spec) => (change.dirty ? movesKey(change.dirty, spec) : there.has(key)))) run.moved.add(model);
      const several = run.saves.get(key);
      if (!several) return void run.saves.set(key, { of: [change], last: at });
      several.of.push(change);
      several.last = at;
    });
    return runs.map(({ inserts, saves }) => {
      const merged = new Map<PersistedChange, MergedSaves>();
      const written = [...saves.values()].map((several) => {
        if (several.of.length === 1) return several.of[0]!;
        const one = asOne(several.of);
        merged.set(one, several);
        return one;
      });
      return { inserts, saves: written, merged };
    });
  }

  /** The conditional ones of these removals (`Backend.remove`), by table, condition and what follows if it isn't met. */
  private async conditionalRemovals(removed: readonly PersistedChange[]): Promise<RemovalGroup[]> {
    const groups: RemovalGroup[] = [];
    for (const change of removed) {
      if (!change.where) continue;
      const { model, where, unmet } = change;
      let group = groups.find((other) => other.where === where && other.model === model && other.unmet === unmet);
      if (!group) {
        // What the database may refuse to compute (`attempt`) is judged here, over the rows alone that are to go.
        const filter = compileWhere(where, withoutArithmetic(await this.readDialect({ where })), this.columnTypes(model));
        groups.push((group = { model, where, unmet, filter: filter && filter.params.length + 2 <= this.maxParams ? filter : null, changes: [] }));
      }
      group.changes.push(change);
    }
    return groups;
  }

  /**
   * Which of the conditional removals are to be made (`certain`), as told before anything is written, and which
   * their own statement decides (`removeConditionally`): it holds the condition, or on a driver without an
   * interactive transaction (D1) the row as it was read here. MySQL's DELETE doesn't say what it removed: there,
   * and wherever SQL can't hold the condition or the flush depends on it, the rows are locked and judged first.
   * What the flush saves itself is judged as it saves it. A removal that isn't to be made goes into `kept`.
   */
  private async judgeRemovals(exec: SqlExecutor, groups: readonly RemovalGroup[], saved: readonly PersistedChange[], kept: Set<PersistedChange>): Promise<JudgedRemovals> {
    const judged: JudgedRemovals = { certain: new Set(), byStatement: [], asRead: new Map() };
    if (!groups.length) return judged;
    const conditions = new RemovalConditions(saved);
    const settle = (change: PersistedChange, met: boolean) => void (met ? judged.certain : kept).add(change);
    const uuidOf = (change: PersistedChange) => String(change.record.uuid);
    const key = this.dialect.column("uuid");
    for (const group of groups) {
      const { model, filter } = group;
      for (const change of group.changes) if (conditions.savedAs(change)) settle(change, conditions.isMet(change, undefined));
      const stored = group.changes.filter((change) => !conditions.savedAs(change));
      if (filter && group.unmet !== "fail" && this.dialect.name !== "mysql") {
        judged.byStatement.push({ ...group, changes: stored });
        continue;
      }
      // In uuid order, as `patchMany` locks them: two flushes over the same rows wait for each other, not both.
      stored.sort((a, b) => byCodePoint(uuidOf(a), uuidOf(b)));
      for (const chunk of chunked(stored, this.rowsPer(1))) {
        const uuids = chunk.map(uuidOf);
        if (filter && !exec.batchOnly && uuids.length * 2 + filter.params.length <= this.maxParams) {
          const { sql, params } = this.meeting(filter, uuids);
          const matching = `SELECT ${key} AS uuid FROM ${this.dialect.ref(model)} WHERE ${sql} ORDER BY ${key}`;
          const rows = await exec.run(
            ...statement(this.dialect, this.dialect.name === "sqlite" ? matching : `${matching} FOR UPDATE`, params)
          );
          const met = new Set(rows.map((row) => String(row.uuid)));
          for (const change of chunk) settle(change, met.has(uuidOf(change)) || unmetRemoval(change));
          continue;
        }
        const rows = (await exec.run(this.dialect.lockMany(model, uuids.length), uuids)).map((row) => this.decodeRow(model, row));
        const byUuid = new Map(rows.map((row) => [String(row.uuid), row]));
        for (const change of chunk) {
          const row = byUuid.get(uuidOf(change));
          const met = conditions.isMet(change, row);
          if (met && exec.batchOnly) judged.asRead.set(change, row!);
          else settle(change, met);
        }
      }
    }
    return judged;
  }

  /** The rows of `uuids` that meet the condition of removals. */
  private meeting(filter: SqlFrag, uuids: readonly string[]): SqlFrag {
    return { sql: `${this.dialect.column("uuid")} IN (${uuids.map(() => "?").join(", ")}) AND (${filter.sql})`, params: [...uuids, ...filter.params] };
  }

  /** Make the removals their own statements decide (`judgeRemovals`); those that remove nothing go into `kept`. */
  private async removeConditionally(exec: SqlExecutor, { byStatement, asRead }: JudgedRemovals, kept: Set<PersistedChange>, settled: Array<Promise<unknown>>): Promise<void> {
    const key = this.dialect.column("uuid");
    /** Run a statement now, or with the batch: its rows then come once that has run. */
    const run = async (sql: string, params: JsonValue[], then: (rows: Record<string, unknown>[]) => void): Promise<void> => {
      const whole = statement(this.dialect, sql, params);
      if (!exec.queue) return then(await exec.run(...whole));
      const queued = exec.queue(...whole).then(then);
      queued.catch(() => {}); // a failed batch fails the persist itself
      settled.push(queued);
    };
    const remove = (changes: readonly PersistedChange[], where: string, params: JsonValue[]) =>
      run(`DELETE FROM ${this.dialect.ref(changes[0]!.model)} WHERE ${where} RETURNING ${key}`, params, (rows) => {
        const gone = new Set(rows.map((row) => String(row.uuid)));
        for (const change of changes) if (!gone.has(String(change.record.uuid))) kept.add(change);
      });
    for (const group of byStatement) {
      const room = this.maxParams - group.filter!.params.length;
      for (const chunk of chunked(group.changes, Math.min(MAX_BATCH_ROWS, room))) {
        const { sql, params } = this.meeting(group.filter!, chunk.map((change) => String(change.record.uuid)));
        await remove(chunk, sql, params);
      }
    }
    for (const [change, row] of asRead) {
      const same = this.columns(change.model).map((column) => `${this.dialect.column(column)} IS ?`).join(" AND ");
      const params = this.encodeRow(change.model, row) as JsonValue[];
      // A batch can't be left half way: where the row has changed, this statement fails, and takes all of it down.
      const check = `SELECT json(CASE WHEN EXISTS (SELECT 1 FROM ${this.dialect.ref(change.model)} WHERE ${same}) THEN '1' ELSE '{' END)`;
      if (change.unmet === "fail") await run(check, params, () => {});
      await remove([change], same, params);
    }
  }

  /**
   * Make a persist's checks (`queueCheck`) on the rows as they stand, which stay locked until it ends. Without an
   * interactive transaction (D1) they are read outside the batch, which fails if one has changed by then.
   */
  private async runChecks(exec: SqlExecutor, checks: readonly QueuedCheck[]): Promise<void> {
    // In the order of their keys, as `patchMany` locks them: two flushes over the same rows wait for each other, not both.
    for (const [model, queued] of [...groupByModel(checks)].sort(([a], [b]) => byCodePoint(a, b))) {
      const stored = new Map<string, JsonObject>();
      const uuids = [...new Set(queued.map(({ record }) => String(record.uuid)))].sort(byCodePoint);
      for (const chunk of chunked(uuids, this.rowsPer(1))) {
        const rows = await exec.run(this.dialect.lockMany(model, chunk.length), chunk);
        for (const row of rows) stored.set(String(row.uuid), this.decodeRow(model, row));
        if (exec.batchOnly) this.holdAsRead(exec, model, rows);
      }
      for (const { record, check } of queued) check(stored.get(String(record.uuid)));
    }
  }

  /**
   * The saves and removals a persist's rewrites come to, from the rows as they stand once locked (`lockMany`, on
   * the write's own transaction). `earlier`: what an attempt before this one wrote. A resilient executor starts a
   * transaction over whose commit it had no answer to, and a row that is as that attempt left it had its rewrite.
   *
   * Without an interactive transaction (D1) the rows are read outside the batch that writes them, which fails if
   * one of those it writes has changed by then.
   */
  private async applyRewrites(exec: SqlExecutor, rewrites: QueuedRewrite[], earlier: Resolved): Promise<Resolved> {
    const key = (model: string, uuid: unknown) => `${model}\u0000${String(uuid)}`;
    const stored = new Map<string, JsonObject>();
    const read: Array<[model: string, rows: Record<string, unknown>[]]> = [];
    for (const [model, changes] of groupByModel(rewrites)) {
      for (const chunk of chunked(changes, this.rowsPer(1))) {
        const rows = await exec.run(this.dialect.lockMany(model, chunk.length), chunk.map(({ record }) => String(record.uuid)));
        for (const row of rows) stored.set(key(model, row.uuid), this.decodeRow(model, row));
        read.push([model, rows]);
      }
    }
    const landed = new Map(earlier.saved.map((change) => [key(change.model, change.record.uuid), change]));
    const result = resolveRewrites(
      rewrites.map((queued) => {
        const done = landed.get(key(queued.model, queued.record.uuid));
        if (!done) return queued;
        return { ...queued, rewrite: (row) => (sameRecord(row, done.record) ? { save: done.record, dirty: done.dirty } : queued.rewrite(row)) };
      }),
      rewrites.map(({ model, record }) => stored.get(key(model, record.uuid)))
    );
    if (this.depth) for (const { model, record } of result.saved) sayOf(record, { before: stored.get(key(model, record.uuid)) });
    if (exec.batchOnly) {
      const written = new Set([...result.saved, ...result.removed].map((change) => key(change.model, change.record.uuid)));
      for (const [model, rows] of read) this.holdAsRead(exec, model, rows.filter((row) => written.has(key(model, row.uuid))));
    }
    return result;
  }

  /**
   * Have a batch (D1) fail unless each of `rows` still is as it was read: `json()` refuses a text that isn't JSON,
   * and with one statement's error the whole batch is taken back.
   */
  private holdAsRead(exec: SqlExecutor, model: string, rows: Record<string, unknown>[]): void {
    for (const chunk of chunked(rows, this.rowsPer(Object.keys(rows[0] ?? {}).length))) {
      const params: unknown[] = [];
      const asRead = chunk.map(({ uuid, ...row }) => {
        // An integer past 2^53 is rounded on its way from D1, so the row can't be told by it.
        const told = Object.entries(row).filter(([, value]) => !Number.isInteger(value) || Number.isSafeInteger(value));
        params.push(uuid, ...told.map(([, value]) => value));
        const columns = told.map(([name]) => this.dialect.column(name)).join(", ");
        return `EXISTS (SELECT 1 FROM ${this.dialect.ref(model)} WHERE ${this.dialect.column("uuid")} = ? AND (${columns}) IS (${told.map(() => "?").join(", ")}))`;
      });
      const sql = `SELECT json(CASE WHEN ${asRead.join(" AND ")} THEN 'true' ELSE 'a row changed since it was read' END)`;
      exec.queue!(sql, params).catch(() => {}); // the batch's failure is the persist's
    }
  }

  /** Patch one record (see `patchMany`). A uuid that names no record patches nothing. */
  patch(model: string, uuid: Uuid, ops: Record<string, PatchOp>, ctx: Context): Promise<number> {
    return this.patchMany(model, { type: "compare", property: "uuid", comparator: "=", value: uuid }, ops, ctx);
  }

  /**
   * Apply `ops` to every record matching `where`, atomically per record: the matching rows are read
   * with `SELECT … FOR UPDATE` inside a transaction, so a concurrent patch of the same row waits for
   * this one and then sees its result — concurrent `inc`s all count, and a guard (`where`) is tested
   * against the row as it stands once locked, so an optimistic lock lets one writer through. The ops are
   * applied as the reference applies them (`applyPatch`), and the rows written back in the same
   * transaction. Returns the number of records patched.
   *
   * The candidates are found first, without a lock; each is then tested again once locked. A record
   * that starts to match in between is not patched — as if the patch had run just before that write.
   * Without a transaction-capable executor the read-modify-write is not atomic.
   */
  async patchMany(model: string, where: ExpressionNode, ops: Record<string, PatchOp>, ctx: Context): Promise<number> {
    await this.ensure(model);
    const plan: QueryPlan = { model, where, order: [], paging: { start: 0 } };
    // No interactive transaction (D1): a read here is outside the write, so never read-then-write.
    if (this.exec.batchOnly) return this.onItsWay((told) => this.patchWithoutTransaction(model, plan, ops, ctx, told));
    // The candidates come from a superset of `where` without its value expressions: a computed patch's
    // range guard (`Repository.rangeGuard`) would overflow in the database (`1e308 * 10`), where the
    // reference just leaves the row out. The exact filter is tested on the locked rows below.
    // Locked in uuid order, in every chunk and across chunks, so two patches over overlapping rows
    // take their locks in the same order and can't deadlock.
    const candidates = (await this.queryUuids({ ...plan, where: withoutValueExpressions(where) }, ctx)).sort(byCodePoint);
    if (candidates.length === 0) return 0;
    const run = async (exec: SqlExecutor): Promise<PersistedChange[]> => {
      const locked: JsonObject[] = [];
      for (const chunk of chunked(candidates, this.rowsPer(1))) {
        const rows = await exec.run(this.dialect.lockMany(model, chunk.length), chunk);
        for (const row of rows) locked.push(this.decodeRow(model, row));
      }
      const changes: PersistedChange[] = scan(locked, plan).map((row) => {
        if (this.depth) sayOf(row, { before: copyStored(row) });
        applyPatch(row, ops);
        return { model, record: row, dirty: Object.keys(ops) };
      });
      if (changes.length) await this.writeChanges(exec, changes, [], !!this.exec.transaction);
      return changes;
    };
    let written: PersistedChange[];
    try {
      written = this.exec.transaction ? await this.exec.transaction(run) : await this.inScope(() => run(this.exec), true);
    } catch (error) {
      throw this.uniqueViolation(error) ?? error;
    }
    for (const change of written) this.emit({ model, uuid: String(change.record.uuid), kind: "saved", record: asStored(change.record) });
    return written.length;
  }

  /**
   * `patchMany` where the driver has no interactive transaction (D1), so a read can't be held to the
   * write that follows it. Ops the database can compute itself — `set`, `unset`, `inc`, `mul` on the
   * model's own scalar columns — are one `UPDATE … SET col = COALESCE(col, 0) + ? … WHERE … RETURNING *`,
   * atomic as any one statement is. Any other patch (array ops, a value expression, a field in `_extra`, a
   * filter SQL can't hold) is a compare-and-set per row: read it, apply the ops as the reference does, and
   * write the columns that change only if each still holds what was read (`… WHERE uuid = ? AND col IS ?`),
   * reading it again when another writer got in between.
   */
  private async patchWithoutTransaction(
    model: string, plan: QueryPlan, ops: Record<string, PatchOp>, ctx: Context, told: ReadonlySet<string>
  ): Promise<number> {
    let written = (await this.patchInOneStatement(model, plan, ops)) ?? (await this.patchByCompareAndSet(model, plan, ops, ctx));
    // A field that was cleared by its column alone still stands in the overflow, if it was stored before it had one.
    const cleared = Object.entries(ops).filter(([, op]) => op.kind === "unset" || (op.kind === "set" && op.value === null));
    const left = written.filter((record) => cleared.some(([name]) => (record[name] ?? null) !== null)).map((record) => String(record.uuid));
    if (left.length) {
      const those: QueryPlan = { ...plan, where: { type: "in", property: "uuid", values: left } };
      const again = await this.patchByCompareAndSet(model, those, Object.fromEntries(cleared), ctx);
      const rewritten = new Map(again.map((record) => [record.uuid, record]));
      written = written.map((record) => rewritten.get(record.uuid) ?? record);
    }
    for (const record of written) this.emit({ model, uuid: String(record.uuid), kind: "saved", record: asStored(record) }, told);
    return written.length;
  }

  /** The patch as one `UPDATE … RETURNING *`, or `null` when it isn't one SQL can compute (see `patchWithoutTransaction`). */
  private async patchInOneStatement(model: string, plan: QueryPlan, ops: Record<string, PatchOp>): Promise<JsonObject[] | null> {
    const types = this.columnTypes(model);
    const assignments: Array<{ sql: string; params: unknown[] }> = [];
    for (const [name, op] of Object.entries(ops)) {
      const type = types.get(name);
      if (!type || !ARITHMETIC_COLUMNS.has(type)) return null;
      const column = this.dialect.column(name);
      if (op.kind === "set" && columnTakes(type, op.value))
        assignments.push({ sql: `${column} = ?`, params: [encodeValue(type, op.value, this.dialect)] });
      else if (op.kind === "unset") assignments.push({ sql: `${column} = NULL`, params: [] });
      else if ((op.kind === "inc" || op.kind === "mul") && typeof op.by === "number" && (type === "integer" || type === "float")) {
        assignments.push({ sql: `${column} = COALESCE(${column}, 0) ${op.kind === "inc" ? "+" : "*"} ?`, params: [op.by] });
      } else return null;
    }
    const where = compileWhere(plan.where, this.dialect, types);
    if (!where || assignments.length === 0) return null;
    const sql = `UPDATE ${this.dialect.ref(model)} SET ${assignments.map((a) => a.sql).join(", ")} WHERE ${where.sql} RETURNING *`;
    try {
      const rows = await this.exec.run(
        ...statement(this.dialect, sql, [...assignments.flatMap((a) => a.params), ...where.params] as JsonValue[])
      );
      return rows.map((row) => this.decodeRow(model, row));
    } catch (error) {
      throw this.uniqueViolation(error) ?? error;
    }
  }

  /**
   * The patch as a compare-and-set per matching row (see `patchWithoutTransaction`): of the columns it changes, and those that it goes by,
   * which the filter names and the expressions read.
   */
  private async patchByCompareAndSet(model: string, plan: QueryPlan, ops: Record<string, PatchOp>, ctx: Context): Promise<JsonObject[]> {
    const candidates = await this.queryUuids({ ...plan, where: withoutValueExpressions(plan.where) }, ctx);
    const columns = this.columns(model);
    const computedFrom = Object.values(ops).flatMap((op) => (op.kind === "setExpr" ? namedPaths(op.value) : []));
    const goneBy = new Set([...namedPaths(plan.where), ...computedFrom].map((path) => path.split(".")[0]!));
    goneBy.delete("uuid");
    const written: JsonObject[] = [];
    for (const uuid of candidates) {
      for (let attempt = 1; ; attempt++) {
        const [stored] = await this.exec.run(this.dialect.lockMany(model, 1), [uuid]);
        if (!stored) break; // removed meanwhile
        const before = this.decodeRow(model, stored);
        if (scan([before], plan).length === 0) break; // no longer matches
        const after = structuredClone(before);
        applyPatch(after, ops);
        // (As it stands there, where a field can be in the overflow that has a column by now: `movedFields`.)
        const isRaw = (column: string) => column === OVERFLOW_COLUMN || (stored[column] ?? null) === null;
        const old = this.encodeRow(model, before).map((value, i) => (isRaw(columns[i]!) ? (stored[columns[i]!] ?? null) : value));
        const next = this.encodeRow(model, after, [...Object.keys(ops), ...columns.filter((column) => !isRaw(column))]);
        const changed = columns.map((_, i) => i).filter((i) => i > 0 && !sameEncoded(old[i], next[i]));
        if (changed.length === 0) {
          written.push(after);
          break;
        }
        // (Of a field without a column, or that is there from before it had one, by what is beside the columns. Not of an integer past
        // 2^53, which is rounded on its way from D1.)
        const heldBy = new Set([...goneBy].flatMap((name) => ((stored[name] ?? null) === null ? [name, OVERFLOW_COLUMN] : [name])));
        const held = columns.map((column, i) => ({ column, i, value: stored[column] ?? null }))
          .filter(({ column, i, value }) => heldBy.has(column) && !changed.includes(i) && (!Number.isInteger(value) || Number.isSafeInteger(value)));
        const asRead = [...changed.map((i) => ({ column: columns[i]!, value: old[i] })), ...held];
        const update =
          `UPDATE ${this.dialect.ref(model)} SET ${changed.map((i) => `${this.dialect.column(columns[i]!)} = ?`).join(", ")} ` +
          `WHERE ${this.dialect.column("uuid")} = ?`;
        const params = [...changed.map((i) => next[i]), uuid];
        let rows: Record<string, unknown>[];
        try {
          if (params.length + asRead.length <= this.maxParams) {
            const sql = `${update} AND ${asRead.map(({ column }) => `${this.dialect.column(column)} IS ?`).join(" AND ")} RETURNING *`;
            rows = await this.exec.run(...statement(this.dialect, sql, [...params, ...asRead.map(({ value }) => value)] as JsonValue[]));
          } else {
            const row = Object.fromEntries([["uuid", uuid], ...asRead.map(({ column }) => [column, stored[column] ?? null])]);
            rows = await this.updateAsRead(model, row, ...statement(this.dialect, `${update} RETURNING *`, params as JsonValue[]));
          }
        } catch (error) {
          throw this.uniqueViolation(error) ?? error;
        }
        if (rows[0]) {
          written.push(this.decodeRow(model, rows[0]));
          break;
        }
        // Another writer changed the row between the read and the write: read it again.
        if (attempt >= PATCH_ATTEMPTS) throw new Error(`patch on "${model}" ${uuid}: the row kept changing under ${PATCH_ATTEMPTS} attempts; nothing was written to it.`);
      }
    }
    return written;
  }

  /**
   * Run `sql`, which updates the record of `row`, where that still is as it was read: for more fields than one statement binds. Each is
   * told from what it was by a statement of its own then, in one batch with the update (`holdAsRead`). Returns the rows it answers, none
   * where it isn't.
   */
  private async updateAsRead(
    model: string, row: Record<string, unknown>, sql: string, params: unknown[]
  ): Promise<Record<string, unknown>[]> {
    try {
      const updating = await this.exec.transaction!(async (exec) => {
        this.holdAsRead(exec, model, [row]);
        const answered = exec.queue!(sql, params);
        answered.catch(() => {}); // a failed batch fails the transaction itself
        return { answered };
      });
      return await updating.answered;
    } catch (error) {
      if (/malformed JSON/i.test(String(error))) return [];
      throw error;
    }
  }

  /** Rows per multi-row statement that binds `perRow` parameters a row, within `maxParams`. */
  private rowsPer(perRow: number): number {
    return Math.max(1, Math.min(MAX_BATCH_ROWS, Math.floor(this.maxParams / Math.max(1, perRow))));
  }

  /** `changes` in the runs that a statement of `perRow` parameters a row writes each. */
  private writeBatches(changes: readonly PersistedChange[], perRow: number): PersistedChange[][] {
    return batches(changes, this.rowsPer(perRow), MAX_BATCH_LENGTH, ({ record }) => lengthOf(record));
  }

  /**
   * The store's unique violation as the driver-agnostic `UniqueConstraintError`, as the reference raises it
   * (`mapUniqueError`): the index is told by its physical name in the driver's error, the primary key as
   * `uuid`.
   */
  private uniqueViolation(error: unknown): UniqueConstraintError | undefined {
    const indexes = new Map<string, UniqueIndexInfo>();
    for (const [model, specs] of this.indexes) {
      for (const spec of specs) {
        if (spec.unique) indexes.set(physicalIndexName(model, spec.name, this.dialect.maxIdentifierLength), { model, fields: spec.fields.map((field) => field.path) });
      }
    }
    return mapUniqueError(error, indexes);
  }

  /**
   * Write insert-only saves on `exec`: one whose uuid is already stored fails the persist
   * (`UniqueConstraintError`, mode `"fail"`) or is dropped (`"ignore"`). The read that tells which only
   * answers early: the statements decide, so a row another writer inserts between the read and the write
   * is caught too. A `"fail"` insert is a plain `INSERT`, which the primary key refuses; an `"ignore"` one
   * gives way (`ON CONFLICT DO NOTHING`, MySQL row by row) and its `RETURNING` says whether it wrote — those
   * that didn't go into `lost`, once `settled` has (a batch-only driver answers after the batch). Returns
   * the inserts written, `lost` aside.
   */
  private async writeInserts(
    exec: SqlExecutor,
    inserts: PersistedChange[],
    lost: Set<PersistedChange>,
    settled: Array<Promise<unknown>>
  ): Promise<PersistedChange[]> {
    if (!inserts.length) return [];
    const kept: PersistedChange[] = [];
    for (const [model, changes] of groupByModel(inserts)) {
      const existing = new Set<string>();
      // (A MySQL transaction is shown the rows as they were when it began, those that have been removed since among them.)
      const isOfItsBeginning = this.depth > 0 && this.dialect.name === "mysql";
      for (const chunk of isOfItsBeginning ? [] : chunked(changes, this.rowsPer(1))) {
        const uuids = chunk.map((change) => String(change.record.uuid));
        const rows = await exec.run(
          this.dialect.finalize(`SELECT ${this.dialect.column("uuid")} AS uuid FROM ${this.dialect.ref(model)} WHERE ${this.dialect.column("uuid")} IN (${uuids.map(() => "?").join(", ")})`),
          uuids
        );
        for (const row of rows) existing.add(String(row.uuid));
      }
      // Against the table and the batch's earlier inserts: the first insert of a uuid wins.
      const fresh = changes.filter((change) => {
        const uuid = String(change.record.uuid);
        if (!existing.has(uuid)) {
          existing.add(uuid);
          return true;
        }
        if (change.insert === "fail") throw new UniqueConstraintError(model, ["uuid"]);
        return false;
      });
      const columns = this.columns(model);
      if (this.dialect.name !== "mysql") {
        // Postgres, SQLite and D1: a plain INSERT for "fail", which the primary key refuses on a row another
        // writer inserted meanwhile; ON CONFLICT DO NOTHING … RETURNING for "ignore", the rows it returns the
        // ones it wrote.
        const plain = (rows: number) => this.dialect.upsertMany(model, columns, rows, []).replace(/ ON CONFLICT \(uuid\) DO NOTHING$/, "");
        const yielding = (rows: number) => `${this.dialect.upsertMany(model, columns, rows, [])} RETURNING ${this.dialect.column("uuid")}`;
        for (const mode of ["fail", "ignore"] as const) {
          for (const chunk of this.writeBatches(fresh.filter((change) => change.insert === mode), columns.length)) {
            const params = chunk.flatMap((change) => this.encodeRow(model, change.record));
            if (mode === "fail") {
              await exec.run(plain(chunk.length), params);
              continue;
            }
            const written = (rows: Record<string, unknown>[]) => {
              const uuids = new Set(rows.map((row) => String(row.uuid)));
              for (const change of chunk) if (!uuids.has(String(change.record.uuid))) lost.add(change);
            };
            if (exec.queue) {
              const answered = exec.queue(yielding(chunk.length), params).then(written);
              answered.catch(() => {}); // a failed batch fails the persist itself
              settled.push(answered);
            }
            else written(await exec.run(yielding(chunk.length), params));
          }
        }
        kept.push(...fresh);
        continue;
      }
      const insertSql = (rows: number) =>
        `INSERT INTO ${this.dialect.ref(model)} (${columns.map((column) => this.dialect.column(column)).join(", ")}) VALUES ${Array.from({ length: rows }, () => `(${columns.map(() => "?").join(", ")})`).join(", ")}`;
      for (const chunk of this.writeBatches(fresh, columns.length)) {
        try {
          await exec.run(insertSql(chunk.length), chunk.flatMap((change) => this.encodeRow(model, change.record)));
        } catch (error) {
          // MySQL: another writer inserted one of these uuids since the read. A failed statement writes
          // none of its rows (the transaction goes on), so insert them one by one: an "ignore" insert
          // that meets the other row gives way, a "fail" one fails the persist.
          if (!isPrimaryKeyDuplicate(error) || !chunk.some((change) => change.insert === "ignore")) throw error;
          for (const change of chunk) {
            try {
              await exec.run(insertSql(1), this.encodeRow(model, change.record));
            } catch (rowError) {
              if (!isPrimaryKeyDuplicate(rowError) || change.insert !== "ignore") throw rowError;
              lost.add(change);
            }
          }
        }
      }
      kept.push(...fresh.filter((change) => !lost.has(change)));
    }
    return kept;
  }

  /** Write saves and removes on `exec` (one transaction's worth: the caller holds it). `locked`: the rows saved are there, and locked by it. */
  private async writeChanges(exec: SqlExecutor, saved: PersistedChange[], removed: PersistedChange[], locked = false): Promise<void> {
    {
      // Opt-in: raise a friendly UniqueConstraintError before any write, on the same executor (so it
      // sees the tx's own uncommitted rows and rolls back cleanly on a throw). The DB unique index
      // remains the real backstop for a concurrent racing insert.
      if (this.uniquePreCheck) await this.precheckUnique(exec, saved, removed);
      // Batch by model into multi-row statements (chunked to stay well under driver parameter limits),
      // further bucketed by which physical columns actually changed (dirty-field tracking,
      // ARCHITECTURE.md §12) — an update then only touches the columns that changed, while same-
      // shaped writes (the common case, e.g. a bulk field bump) still share one statement.
      for (const [model, changes] of groupByModel(saved)) {
        const columns = this.columns(model);
        for (const { updateColumns, items } of this.bucketByDirtyColumns(model, changes)) {
          for (const chunk of this.writeBatches(items, columns.length)) {
            if (this.dialect.name === "mysql") {
              if (locked) await this.updateMySqlRun(exec, model, columns, updateColumns, chunk);
              else await this.writeMySqlChunk(exec, model, columns, updateColumns, chunk);
              continue;
            }
            // A row that is there takes `updateColumns` alone, but the server looks at every value. One of a field nobody
            // declares is read as a number, and rounded past 2^53 it may be out of its own column's range.
            const kept = (i: number) => locked && updateColumns !== undefined && !updateColumns.includes(columns[i]!);
            const isPast = (value: unknown) => typeof value === "number" && Math.abs(value) > Number.MAX_SAFE_INTEGER;
            const rows = chunk.map((c) => this.encodeRow(model, c.record, updateColumns));
            const moved = await this.namedInOverflow(exec, model, chunk, this.movedFields(model, columns, updateColumns, rows));
            const upsert = this.dialect.upsertMany(model, columns, chunk.length, updateColumns);
            const sets = moved.map(({ name, held }) => `${this.dialect.column(name)} = ${held(`excluded.${this.dialect.column(name)}`)}, `);
            const params = rows.flatMap((row) => row.map((value, i) => (isPast(value) && kept(i) ? 0 : value)));
            await exec.run(sets.length ? upsert.replace(" DO UPDATE SET ", (set) => set + sets.join("")) : upsert, params);
          }
        }
      }
      for (const [model, changes] of groupByModel(removed)) {
        for (const chunk of chunked(changes, this.rowsPer(1))) {
          await exec.run(this.dialect.deleteMany(model, chunk.length), chunk.map((c) => String(c.record.uuid)));
        }
      }
    }
  }

  discardPending(): void {
    this.saveQueue = [];
    this.removeQueue = [];
  }

  takePending(): PendingQueue {
    const taken = { saves: this.saveQueue, removes: this.removeQueue };
    this.saveQueue = [];
    this.removeQueue = [];
    return taken as unknown as PendingQueue;
  }

  restorePending(taken: PendingQueue): void {
    const { saves, removes } = taken as unknown as Record<"saves" | "removes", never[]>;
    this.saveQueue = [...saves, ...this.saveQueue];
    this.removeQueue = [...removes, ...this.removeQueue];
  }

  /**
   * MySQL has no upsert keyed on one constraint: `ON DUPLICATE KEY UPDATE` fires on *any* unique key,
   * so a new record colliding with another row on a secondary unique field would silently overwrite
   * that other row. Split the paths instead: rows whose uuid already exists are updated by uuid, the rest
   * are plainly inserted — and a collision on another unique key is then an error, not a rewrite.
   */
  private async writeMySqlChunk(
    exec: SqlExecutor,
    model: string,
    columns: string[],
    updateColumns: string[] | undefined,
    chunk: PersistedChange[]
  ): Promise<void> {
    // The last write to a uuid within one batch wins, as under an upsert.
    const byUuid = new Map(chunk.map((change) => [String(change.record.uuid), change]));
    const uuids = [...byUuid.keys()];
    // A plain read, not `FOR UPDATE`: locking rows that don't exist yet takes gap locks, and two writers
    // probing the same new uuid would deadlock. A writer that slips in between is caught at the insert.
    const found = await exec.run(
      `SELECT \`uuid\` AS uuid FROM ${this.dialect.ref(model)} WHERE \`uuid\` IN (${uuids.map(() => "?").join(", ")})`,
      uuids
    );
    let existing = new Set(found.map((row) => String(row.uuid)));
    if (existing.size) {
      // Lock the rows that do exist — record locks by primary key, no gap locks — so a writer deleting
      // one before the UPDATE can't turn it into a silent no-op. A row gone by now isn't locked, drops
      // out of the set, and is inserted instead.
      const ids = [...existing];
      const locked = await exec.run(
        `SELECT \`uuid\` AS uuid FROM ${this.dialect.ref(model)} WHERE \`uuid\` IN (${ids.map(() => "?").join(", ")}) FOR UPDATE`,
        ids
      );
      existing = new Set(locked.map((row) => String(row.uuid)));
    }

    // In the order the chunk was queued: runs of inserts and of updates, one statement each.
    const ordered = [...byUuid.values()];
    for (let start = 0; start < ordered.length; ) {
      const inserting = !existing.has(String(ordered[start]!.record.uuid));
      let end = start + 1;
      while (end < ordered.length && !existing.has(String(ordered[end]!.record.uuid)) === inserting) end++;
      const run = ordered.slice(start, end);
      start = end;
      if (inserting) await this.insertMySqlRun(exec, model, columns, run, existing);
      // A row another writer inserted since the read is updated instead (`insertMySqlRun` adds it to `existing`).
      const updates = run.filter((change) => existing.has(String(change.record.uuid)));
      if (updates.length) await this.updateMySqlRun(exec, model, columns, updateColumns, updates);
    }
  }

  /** Insert a run of new rows in one statement; a uuid another writer inserted meanwhile joins `existing`. */
  private async insertMySqlRun(exec: SqlExecutor, model: string, columns: string[], inserts: PersistedChange[], existing: Set<string>): Promise<void> {
    {
      const insert = (changes: PersistedChange[]) =>
        exec.run(
          `INSERT INTO ${this.dialect.ref(model)} (${columns.map((c) => this.dialect.column(c)).join(", ")}) VALUES ${changes
            .map(() => `(${columns.map(() => "?").join(", ")})`)
            .join(", ")}`,
          changes.flatMap((change) => this.encodeRow(model, change.record))
        );
      try {
        await insert(inserts);
      } catch (error) {
        if (!isPrimaryKeyDuplicate(error)) throw error; // another unique key: the collision it should be
        // Another writer inserted one of these uuids since the read. Settle it as an upsert would, last
        // write wins: row by row, an existing uuid is updated instead.
        for (const change of inserts) {
          try {
            await insert([change]);
          } catch (rowError) {
            if (!isPrimaryKeyDuplicate(rowError)) throw rowError;
            existing.add(String(change.record.uuid));
          }
        }
      }
    }

  }

  /**
   * The declared fields that a write of the overflow, though not of their columns, moves into these. One stored before it had a
   * column stands in the overflow, which is written without it: each such write lost what the record held there. Those that
   * a row of `rows` (`encodeRow`) has a value for, with its place among `columns` and what its column holds then: what it
   * does, or where that is nothing, and the overflow names the field, the value `given`.
   */
  private movedFields(
    model: string,
    columns: readonly string[],
    updateColumns: readonly string[] | undefined,
    rows: readonly unknown[][]
  ): Array<{ name: string; at: number; held: (given: string) => string }> {
    if (!updateColumns?.includes(OVERFLOW_COLUMN)) return [];
    const own = (column: string) => `${this.dialect.ref(model)}.${this.dialect.column(column)}`;
    const overflow = `CAST(${own(OVERFLOW_COLUMN)} AS ${this.dialect.name === "mysql" ? "CHAR" : "TEXT"})`;
    return columns.flatMap((name, at) => {
      if (name === "uuid" || updateColumns.includes(name) || rows.every((row) => row[at] === null)) return [];
      // (Its name as JSON writes a key. One within a value there does no harm.)
      const held = (given: string) => `COALESCE(${own(name)}, CASE WHEN ${overflow} LIKE '%"${name}":%' THEN ${given} END)`;
      return [{ name, at, held }];
    });
  }

  /**
   * Of `moved`, on SQLite, those that the overflow of one of these records names: it writes the indexes of a column that an
   * update assigns anew, and searches a `text` one's words again, though it is given the value it has. Elsewhere all of them.
   */
  private async namedInOverflow<Field extends { name: string }>(
    exec: SqlExecutor,
    model: string,
    chunk: readonly PersistedChange[],
    moved: Field[]
  ): Promise<Field[]> {
    if (this.dialect.name !== "sqlite" || !moved.length) return moved;
    if (exec.batchOnly) return moved.filter(({ name }) => this.overflown.get(model)?.has(name)); // (nothing is read in a batch)
    const named = moved.map(({ name }, i) => `MAX(${this.dialect.column(OVERFLOW_COLUMN)} LIKE '%"${name}":%') AS f${i}`).join(", ");
    const uuids = chunk.map((change) => String(change.record.uuid));
    const marks = uuids.map(() => "?").join(", ");
    const [found] = await exec.run(`SELECT ${named} FROM ${this.dialect.ref(model)} WHERE uuid IN (${marks})`, uuids);
    return moved.filter((_, i) => Number(found?.[`f${i}`] ?? 0) === 1);
  }

  /** Update a run of existing rows in one statement, in the order they were queued. */
  private async updateMySqlRun(
    exec: SqlExecutor,
    model: string,
    columns: string[],
    updateColumns: string[] | undefined,
    updates: PersistedChange[]
  ): Promise<void> {
    const setColumns = updateColumns ?? columns.filter((column) => column !== "uuid");
    if (!setColumns.length || !updates.length) return;
    // One statement for the whole chunk, keyed by uuid: `col = CASE uuid WHEN ? THEN ? … END`.
    const rows = updates.map(({ record }) => ({ uuid: String(record.uuid), values: this.encodeRow(model, record, updateColumns) }));
    const params: unknown[] = [];
    const given = (column: string) => {
      const index = columns.indexOf(column);
      const cases = rows.map((row) => {
        params.push(row.uuid, row.values[index]);
        return "WHEN ? THEN ?";
      });
      return `CASE \`uuid\` ${cases.join(" ")} END`;
    };
    // (Before the others: an assignment sees what those before it have written.)
    const moved = this.movedFields(model, columns, updateColumns, rows.map(({ values }) => values));
    const sets = [
      ...moved.map(({ name, held }) => `${this.dialect.column(name)} = ${held(given(name))}`),
      ...setColumns.map((column) => `${this.dialect.column(column)} = ${given(column)}`)
    ];
    params.push(...rows.map((row) => row.uuid), ...rows.map((row) => row.uuid));
    // MySQL checks a unique index row by row, in the order the UPDATE visits the rows — the primary
    // key's unless told otherwise: the queue's order instead.
    const marks = rows.map(() => "?").join(", ");
    await exec.run(`UPDATE ${this.dialect.ref(model)} SET ${sets.join(", ")} WHERE \`uuid\` IN (${marks}) ORDER BY FIELD(\`uuid\`, ${marks})`, params);
  }

  /**
   * Run `fn` inside one real DB transaction, handing it a tx-scoped backend bound to the same
   * checked-out connection. Reads `fn` issues on that scoped backend see writes it has already
   * persisted (uncommitted) — true interactive isolation. Writes queued on *this* (outer) backend
   * are not part of it: they wait for their own `persist()`. `fn` returning commits; throwing rolls
   * back and re-throws.
   */
  transaction<T>(fn: (tx: Backend) => Promise<T>, ctx: Context): Promise<T> {
    return this.depth ? this.nested(fn, ctx) : this.inTransaction(fn, ctx);
  }

  /**
   * A transaction inside the one this backend is of (`forTransaction`): a savepoint in it, which commits with it, and can be taken
   * back by itself. One at a time. What this backend itself writes meanwhile would be taken back with it: the caller waits.
   */
  private nested<T>(fn: (tx: Backend) => Promise<T>, ctx: Context): Promise<T> {
    const { exec, depth } = this;
    const run = async (): Promise<T> => {
      let scoped!: SqlBackend;
      let begun = false;
      const body = async ({ savepoint, inOneGo, isAround }: SqlExecutor): Promise<T> => {
        begun = true;
        // (Its statements are the outer one's as well, which has to know of one that ends them both.)
        const inner: SqlExecutor = {
          run: (sql, params) => exec.run(sql, params),
          runWith: exec.runWith && ((settings, sql, params) => exec.runWith!(settings, sql, params)),
          savepoint,
          inOneGo,
          isAround
        };
        const { backend, result } = await this.runScoped(inner, fn, ctx, depth + 1);
        scoped = backend;
        return result;
      };
      const name = savepointName(depth + 1);
      let result: T;
      try {
        result = await (exec.savepoint ? exec.savepoint(body, name) : inSavepoint((sql) => exec.run(sql, []), name, () => body({ run: exec.run })));
      } catch (error) {
        if (begun || (await exec.run("SELECT 1", []).then(() => false, () => true))) throw error;
        // An engine without savepoints (pg-mem): it takes nothing back but the whole.
        result = await body({ run: exec.run }).catch((failure: unknown) => {
          this.spoiled ??= { error: failure };
          throw failure;
        });
      }
      this.adoptSchema(scoped);
      for (const model of scoped.touched) this.touched.add(model);
      for (const event of scoped.held ?? []) this.emit(event);
      return result;
    };
    return this.inScopeTurn(run);
  }

  /** Run a write in this transaction, or a transaction inside it, after those before it. */
  private inScopeTurn<T>(run: () => Promise<T>): Promise<T> {
    const before = this.scopeTurn;
    const turn = this.exec.isAround?.() ? run() : before.then(run); // (they may be waiting for the one that this is called in)
    this.scopeTurn = Promise.allSettled([before, turn]);
    return turn;
  }

  /** Run `fn` with the backend of a transaction, whose statements go to `exec`, and then what is left on its queue. */
  private async runScoped<T>(exec: SqlExecutor, fn: (tx: Backend) => Promise<T>, ctx: Context, depth: number): Promise<{ backend: SqlBackend; result: T }> {
    let failed: { error: unknown } | undefined;
    const backend = this.forTransaction(watched(exec, (error) => (failed ??= { error })), depth);
    /** What `fn` hasn't waited for. Sent once the transaction has ended, it would be stored whatever became of that. */
    const settled = async () => {
      for (let turn: unknown; turn !== backend.scopeTurn; ) await (turn = backend.scopeTurn);
    };
    const result = await fn(backend).catch(async (error: unknown) => {
      await settled();
      throw error;
    });
    await settled();
    if (backend.spoiled) throw backend.spoiled.error;
    // A statement was refused, and `fn` went on: the transaction may have ended with it. Postgres would answer the COMMIT
    // with a rollback, and no error; MySQL has rolled back on a deadlock.
    if (failed) {
      const { error } = failed;
      const ended = isMySqlDeadlock(error) || (await exec.run("SELECT 1", []).then(() => false, () => true));
      if (ended) throw backend.uniqueViolation(error) ?? error;
    }
    await backend.persist(ctx);
    return { backend, result };
  }

  /**
   * Run the statements of one write inside a transaction, all of them or none, and one write at a time: a row it has locked is no
   * less open to another write of the same transaction, which would compute from what is there as well. On MySQL a statement that
   * fails leaves those before it standing, for the commit of a caller who has caught the error: so the write (of `several` records)
   * is a savepoint there. Postgres gives the whole transaction up (`runScoped`).
   */
  private inScope<T>(write: () => Promise<T>, several: boolean): Promise<T> {
    if (!this.depth) return write();
    const { exec } = this;
    return this.inScopeTurn(() => {
      if (!several || this.dialect.name !== "mysql") return write();
      return exec.inOneGo ? exec.inOneGo(write, WRITE_SAVEPOINT) : inSavepoint((sql) => exec.run(sql, []), WRITE_SAVEPOINT, write);
    });
  }

  private async inTransaction<T>(fn: (tx: Backend) => Promise<T>, ctx: Context, provision = true): Promise<T> {
    // Provision every known model *before* opening the tx: MySQL implicitly commits on DDL, so any
    // CREATE/ALTER inside the tx would silently break its atomicity. A model whose provisioning failed
    // has no memo, so it is attempted again here, on the pool: a passing failure heals before BEGIN.
    // One that still fails doesn't fail the transaction: only touching that model inside it does (the
    // scope refuses it with this failure, rather than provisioning it on the transaction's connection).
    if (provision) {
      const models = new Set([...this.schemas.keys(), ...this.provisioned.keys()]);
      await Promise.allSettled([...models].map((model) => this.ensure(model)));
    }
    if (!this.exec.transaction) {
      // Engine can't isolate (bare executor): no uncommitted-read isolation, just batch-flush our queue.
      // A throw drops what `fn` queued, so the next persist() doesn't commit a rolled-back unit.
      let result: T;
      try {
        result = await fn(this);
      } catch (error) {
        this.discardPending();
        throw error;
      }
      await this.persist(ctx);
      return result;
    }
    let scoped: SqlBackend | undefined;
    // Writes queued on this (outer) backend, before the transaction or while it runs, are not its: they
    // belong to whoever queued them, and go out with their own persist() whether it commits or not.
    const result = await this.exec.transaction(async (txExec) => {
      const { backend, result } = await this.runScoped(txExec, fn, ctx, 1);
      scoped = backend;
      return result;
    }, { interactive: true });
    // Committed. Anything the scope learned about table shapes (a migration's DDL, a re-registered
    // model) is now true of the database, so this backend must stop encoding against the old one.
    // And what it wrote is now stored: only now do this backend's listeners hear of it.
    if (scoped) {
      this.adoptSchema(scoped);
      if (scoped.touched.size > 0 && (await this.exec.transactionOpen?.())) for (const model of scoped.touched) this.provisioned.delete(model);
      for (const event of scoped.held ?? []) this.emit(event);
    }
    return result;
  }

  /**
   * Take over what the scope changed — and only that. The scope started from a snapshot of this
   * backend, so copying back everything would undo whatever was registered here while the
   * transaction ran (a `define()` meanwhile, or a re-registration with new fields).
   */
  private adoptSchema(scoped: SqlBackend): void {
    if (scoped.vectorAnswer.created) this.vectorAnswer = scoped.vectorAnswer;
    for (const model of scoped.touched) {
      const vectors = scoped.vectorColumns.get(model);
      if (vectors) this.vectorColumns.set(model, vectors);
      else this.vectorColumns.delete(model);
      this.otherColumns.set(model, scoped.otherColumns.get(model) ?? new Map());
      const fields = scoped.schemas.get(model);
      if (fields) this.schemas.set(model, fields);
      else this.schemas.delete(model);
      const indexes = scoped.indexes.get(model);
      if (indexes) this.indexes.set(model, indexes);
      else this.indexes.delete(model);
      const provisioned = scoped.provisioned.get(model);
      if (provisioned) this.provisioned.set(model, provisioned);
      else this.provisioned.delete(model);
    }
  }

  /**
   * A backend bound to a transaction's executor: same dialect, and it *shares* this backend's schema
   * and provisioning memo (so it runs no DDL). Its executor has no nested `transaction`, so `persist`
   * writes straight onto the tx connection rather than opening a second `BEGIN`. The events its writes
   * produce reach its own listeners (the transaction's repositories) at once, and this backend's only
   * when the transaction commits — a rolled-back write must not move the outer caches. (`depth`: how many it is inside, with itself.)
   */
  private forTransaction(exec: SqlExecutor, depth: number): SqlBackend {
    const scoped = new SqlBackend(this.dialect, exec, {
      uniquePreCheck: this.uniquePreCheck,
      onScan: this.onScan,
      ensureSchema: this.ensureSchema,
      maxParams: this.maxParams,
      capabilities: this.capabilities
    });
    scoped.collationAnswer = this.collationAnswer;
    scoped.vectorAnswer = { ...this.vectorAnswer }; // an extension created in the transaction goes with it, unless it commits
    this.vectorColumns.forEach((columns, model) => scoped.vectorColumns.set(model, columns));
    this.otherColumns.forEach((columns, model) => scoped.otherColumns.set(model, columns));
    this.vectorIndexes.forEach((name) => scoped.vectorIndexes.add(name));
    scoped.unbuilt = this.unbuilt;
    scoped.overflown = this.overflown;
    scoped.isScoped = true;
    scoped.depth = depth;
    scoped.nativePartial = this.nativePartial; // asked of the pool, not inside the transaction
    this.schemas.forEach((fields, model) => scoped.schemas.set(model, fields));
    this.indexes.forEach((specs, model) => scoped.indexes.set(model, specs));
    this.provisioned.forEach((done, model) => scoped.provisioned.set(model, done)); // already provisioned
    scoped.refused = new Map([...(this.refused ?? []), ...this.provisionErrors]); // failed just now, before BEGIN: never retried inside
    scoped.held = [];
    return scoped;
  }

  changes(listener: ChangeListener, _ctx: Context): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** `told`: what others have been told of while this write was on its way. */
  private emit(event: ChangeEvent, told?: ReadonlySet<string>): void {
    const key = `${event.model}\0${event.uuid}`;
    if (event.record && told?.has(key)) sayOf(event.record, { isOverlapped: true });
    for (const other of this.underWay) if (other !== told) other.add(key);
    for (const listener of this.listeners) listener(event);
    this.held?.push(event);
  }

  // --- schema / columns ------------------------------------------------------------------------

  private fields(model: string): FieldSpec[] {
    return this.schemas.get(model) ?? [];
  }

  /** Column order used for INSERT: uuid, each scalar field, then the JSON overflow column. */
  private columns(model: string): string[] {
    return ["uuid", ...this.fields(model).map((f) => f.name), OVERFLOW_COLUMN];
  }

  /**
   * Column name → stored type, for schema-aware push-downs (text search, nested-JSON paths). A vector field is
   * `vector(n)` only where its column is, and text like any other where it isn't.
   */
  private columnTypes(model: string): Map<string, string> {
    const native = this.vectorColumns.get(model);
    return new Map(this.fields(model).map(({ name, type }) => [name, native?.has(name) ? vectorType(native.get(name)!) : textOfVector(type)]));
  }

  /**
   * Group saved changes by which physical columns their `dirty` hint touches, mapping any field
   * without its own declared scalar column (undeclared/embedded/relation fields) to the shared
   * `_extra` overflow column, so a change to one of those still updates it. Changes with no `dirty`
   * hint bucket under `updateColumns: undefined` (the default "update every column" path). Same-
   * shaped changes land in the same bucket so they still batch into one multi-row statement.
   */
  private bucketByDirtyColumns(
    model: string,
    changes: PersistedChange[]
  ): { updateColumns: string[] | undefined; items: PersistedChange[] }[] {
    const types = new Map(this.fields(model).map((f) => [f.name, f.type]));
    const columnsOf = (name: string, value: JsonValue | undefined): string[] => {
      const type = types.get(name);
      if (type === undefined) return [OVERFLOW_COLUMN];
      // As `encodeRow` has it. A field that is cleared goes from there too, or what it held before it had a column were back.
      const isElsewhere = (value === null || value === undefined) && this.overflown.get(model)?.has(name);
      return columnTakes(type, value) && !isElsewhere ? [name] : [name, OVERFLOW_COLUMN];
    };
    // Runs of consecutive changes, not one bucket per column set: the batch is written in the order it
    // was queued, which a unique index sees — a save may take a value an earlier one gave up.
    const runs: { signature: string; updateColumns: string[] | undefined; items: PersistedChange[] }[] = [];
    for (const change of changes) {
      const columns = change.dirty
        ? [...new Set(change.dirty.flatMap((name) => columnsOf(name, change.record[name])))].sort()
        : undefined;
      const signature = columns ? columns.join(",") : "*";
      const last = runs[runs.length - 1];
      if (last?.signature === signature) last.items.push(change);
      else runs.push({ signature, updateColumns: columns, items: [change] });
    }
    return runs.map(({ updateColumns, items }) => ({ updateColumns, items }));
  }

  /**
   * The dialect to build ALTER TABLE statements with: this backend's, unless its column types name a
   * collation the server has none of (`SqlDialect.collation` — pg-mem, which refuses one in ADD COLUMN
   * and ALTER COLUMN … TYPE). Asked once, and only once an ALTER is due: CREATE TABLE never needs it, so
   * a backend that only creates tables never asks. Without collations the dialect in use is kept, with
   * its column types minus their `COLLATE "…"` and no `anyOf`, so a custom dialect's overrides still apply. A
   * failed probe (a dropped connection) is asked again next time rather than remembered as "no collations".
   */
  private alterDialect(): Promise<SqlDialect> {
    const { dialect } = this;
    const collation = dialect.collation;
    if (!collation) return Promise.resolve(dialect);
    const memo = this.collationAnswer;
    if (!memo.dialect) {
      const answer = this.exec.run(collation.probe, []).then((rows) => (rows.length > 0 ? dialect : withoutCollation(dialect)));
      memo.dialect = answer;
      answer.catch(() => {
        if (memo.dialect === answer) delete memo.dialect;
      });
    }
    return memo.dialect;
  }

  /**
   * The dialect to compile a read with. A filter holding an IN list longer than `INLINE_LIST_MAX` binds
   * it as one array parameter (`SqlDialect.anyOf`), except on pg-mem, whose `= ANY` over an indexed
   * column finds nothing: the server is asked once, with `alterDialect`'s probe (pg-mem is the engine
   * without collations), and pg-mem's dialect binds a placeholder per value. Shorter lists never ask.
   */
  private async readDialect(plan: { where: ExpressionNode }): Promise<SqlDialect> {
    const longList = !!this.dialect.anyOf && longestList(plan.where) > (this.dialect.inlineListMax ?? INLINE_LIST_MAX);
    // pg-mem has no function that folds ASCII only (`translate`): it evaluates `lower`/`upper` in memory.
    const serialized = JSON.stringify(plan);
    // Nor `substr` (the string functions).
    const foldsCase = !!this.dialect.collation && (!!this.dialect.caseFold || !!this.dialect.stringFn) && FOLDS_CASE.test(serialized);
    // Nor bitwise operators and `trunc`, nor `jsonb_typeof` / `#>` (the JSON tests).
    const bitwise = !!this.dialect.collation && BITWISE.test(serialized);
    const json = !!this.dialect.collation && !!this.dialect.json && JSON_TEST.test(serialized);
    // Nor a collation in an expression.
    const collates = !!this.dialect.collation && !!this.dialect.codePoint && TEXT_LITERAL.test(serialized);
    if (!longList && !foldsCase && !bitwise && !json && !collates) return this.dialect;
    return this.alterDialect();
  }

  /**
   * Provision a model once: every read and write on it waits for this. A provisioning that fails is not
   * kept — the model's next operation provisions it again. So a passing failure (a dropped connection, a
   * lock wait timeout) heals on its own, and a lasting one (a unique index the rows there violate) fails
   * every operation on the model with its cause, rather than letting one run against a table missing a
   * declared column or unique index. One attempt runs at a time; calls meanwhile share it. A
   * transaction's scope never attempts one the outer backend failed: it rejects with that failure.
   * Duplicates that keep a unique index from being built are the one failure that isn't looked for again each time
   * (`DuplicateTries`).
   */
  private ensure(model: string): Promise<unknown> {
    let pending = this.provisioned.get(model);
    if (!pending) {
      if (this.refused?.has(model)) return Promise.reject(this.refused.get(model));
      if (this.duplicates.areKnown(model)) return Promise.reject(this.provisionErrors.get(model));
      const began = Date.now();
      // In a transaction that is open on the connection it can still be rolled back: not for good yet.
      const attempt = this.provision(model).then((asked) => asked && this.exec.transactionOpen?.());
      pending = attempt;
      this.provisioned.set(model, attempt);
      attempt.then(
        (open) => {
          if (this.provisioned.get(model) !== attempt) return;
          this.provisionErrors.delete(model);
          this.duplicates.forget(model);
          if (open) this.provisioned.delete(model);
        },
        (error: unknown) => {
          if (this.provisioned.get(model) !== attempt) return;
          this.provisioned.delete(model);
          this.provisionErrors.set(model, error);
          this.duplicates.settle(model, began, mapUniqueError((error as { cause?: unknown } | null)?.cause, new Map()) !== undefined);
        }
      );
    }
    return pending;
  }

  /** Provision `models` for a write, as they are declared by the time all of them are: the fields each table has columns for. */
  private async ensureAll(models: readonly string[]): Promise<FieldSpec[][]> {
    for (;;) {
      const fields = models.map((model) => this.fields(model));
      for (const model of models) await this.ensure(model);
      if (models.every((model, i) => sameFields(fields[i]!, this.fields(model)))) return fields;
    }
  }

  /**
   * A SQLite table still in the layout of 3.0.0-rc.3 and earlier: the whole record as JSON in `data`
   * beside `uuid`. Read or written as columns it would look empty and take writes no earlier build sees,
   * so it is refused until it is converted — here, with `convertBlobTables`, or by `sqliteColumnsSql`.
   */
  private async blobLayout(model: string): Promise<void> {
    if (!(await this.isBlobLayout(model, this.exec))) return;
    if (!this.convertBlobTables) throw new SqliteBlobLayoutError(model);
    const statements = blobConversionStatements(model, this.fields(model));
    const convert = async (exec: SqlExecutor): Promise<void> => {
      // Another process may have converted it since: the check runs again inside the transaction.
      if (!(await this.isBlobLayout(model, exec))) return;
      for (const sql of statements) await exec.run(sql, []);
    };
    if (this.exec.transaction) await this.exec.transaction(convert);
    else await convert(this.exec);
  }

  /**
   * With `ensureSchema: false` no table is probed for the rc.3 blob layout up front (a backend built per
   * request would ask on every one). A write to such a table fails on a column it lacks; only then is it
   * looked at, so the failure names its cause. A read of one is caught on its rows (`decodeRow`).
   */
  private async blobLayoutFailure(error: unknown, models: readonly string[]): Promise<Error | undefined> {
    if (this.ensureSchema || this.dialect.name !== "sqlite") return undefined;
    if (!/no such column|has no column named/i.test(error instanceof Error ? error.message : String(error))) return undefined;
    for (const model of new Set(models)) {
      if (await this.isBlobLayout(model, this.exec).catch(() => false)) return new SqliteBlobLayoutError(model);
    }
    return undefined;
  }

  private async isBlobLayout(model: string, exec: SqlExecutor): Promise<boolean> {
    const probe = this.dialect.columnsQuery(model);
    const columns = new Set((await exec.run(probe.sql, probe.params)).map((row) => String(row.column_name)));
    if (columns.size !== 2 || !columns.has("uuid") || !columns.has("data")) return false;
    return !this.fields(model).some((field) => field.name === "data"); // a model with a `data` field and nothing else
  }

  /**
   * Whether the server's own partial indexes (`CREATE INDEX … WHERE`) can be trusted, asked once: on
   * Postgres, yes. pg-mem builds one, but then answers a query on its columns from it — missing every
   * row its predicate leaves out — so a partial unique index there keys its parts instead (`keyed`,
   * `SqlDialect.createIndex`), which enforces the same constraint. pg-mem has no `pg_indexes` catalog,
   * which is how it is told apart. MySQL has no partial indexes at all.
   */
  private nativePartialIndexes(): Promise<boolean> {
    if (this.dialect.name === "sqlite") return Promise.resolve(true);
    if (this.dialect.name !== "postgres") return Promise.resolve(false);
    this.nativePartial ??= this.exec.run("SELECT 1 FROM pg_indexes LIMIT 1", []).then(
      () => true,
      () => false
    );
    return this.nativePartial;
  }

  /** Whether `op` builds a partial unique index whose parts are to be keyed (`lowerToSql`'s `keyedPartial`). */
  private async keyedPartial(op: MigrationOp): Promise<boolean> {
    const indexes = op.kind === "addIndex" ? [op.index] : op.kind === "createModel" ? (op.indexes ?? []) : [];
    if (!indexes.some((index) => index.unique && uniqueScope(index) !== undefined)) return false;
    return !(await this.nativePartialIndexes());
  }

  /**
   * Bring a model's table up to its declared layout: create it, add each declared column it lacks, and
   * build each declared index. Only ever adds — dropping, renaming and retyping are migrations.
   *
   * Each step succeeds or rejects. Something already in place counts as done: a column or index another
   * process created first, an index an earlier run built (MySQL has no `CREATE INDEX IF NOT EXISTS`).
   * Anything else rejects with its cause — so `registerModel` rejects, the `RepositoryManager` reports it
   * through `onProvisionError`, and `ready()` rejects — rather than leave the table without it. A unique
   * index is never left out: one over a field with no column (a to-one relation, an undeclared field, a
   * field of an embedded subdocument) is keyed on the field's JSON value where `_extra` or the embedded
   * column holds it, and one that can't be keyed at all is refused. A non-unique index over such a field
   * is left out: it would serve no lookup, and costs nothing but speed. A partial unique index
   * (`IndexSpec.where`) holds its key only on the rows its predicate matches (`partialIndexWhere`), and
   * one whose predicate has no SQL form is refused rather than built whole.
   *
   * Resolves whether the table was made, changed or asked about, which a transaction that is open can undo.
   */
  private async provision(model: string): Promise<boolean> {
    // The application's migrations own the schema, except the runner's own journal and lease tables,
    // which no application migration creates. A migration's createModel and addIndex lower to DDL of
    // their own (`lowerToSql`), so `migrate()` still builds what it is asked to. Nor is an rc.3 blob table
    // looked for then: converting it (`sqliteColumnsSql`) is the schema owner's, and a backend built per
    // request (a Worker) would ask the database about every model on each one; such a table is caught when
    // a row of it is read or a write to it fails (`blobLayoutFailure`).
    const fields = this.fields(model);
    this.notices.delete(model); // an attempt before this one found the same
    const vectors = fields.filter((field) => vectorDimensions(field.type) !== null).map((field) => field.type);
    if (!this.ensureSchema && !model.startsWith(RESERVED_MODEL_PREFIX)) {
      // Whether a vector is in a column of its own type is for the table to say, whoever made it.
      const asks = vectors.length > 0 && this.dialect.name === "postgres";
      if (asks) await this.liveColumns(model);
      return asks;
    }
    if (this.dialect.name === "sqlite") await this.blobLayout(model);
    // Introspect first: create the table when absent, otherwise add any declared column the existing
    // table is missing. Only ever adds columns; dropping/renaming is a migration.
    const readColumns = () => this.liveColumns(model);
    let present = await readColumns();
    if (present.size === 0) {
      let failure: unknown;
      try {
        const dialect = vectors.length ? await this.columnDialect(vectors, true) : this.dialect;
        await this.exec.run(dialect.createTable(model, fields), []);
      } catch (error) {
        failure = error;
      }
      // Two processes creating the same table at once: the second statement passes over the table (or, on
      // Postgres, can fail on its own catalog's unique index), and the table there now is the other one's, with
      // the columns that one declares. Carry on as for any existing table.
      present = await readColumns();
      if (present.size === 0 && failure) throw failure;
    }
    if (present.size > 0) {
      const missing = fields.filter((field) => !present.has(field.name));
      for (const { name, type } of missing) await this.addColumn(model, name, type);
      if (missing.some((field) => vectors.includes(field.type))) await readColumns();
    }
    for (const { name, type } of fields) {
      const [declared, actual] = [vectorDimensions(type), this.vectorColumns.get(model)?.get(name) ?? -1];
      if (declared === null || actual < 0 || actual === declared) continue;
      this.notice(model, `"${name}" on "${model}" is declared with ${declared} dimensions, and its column holds vectors of ${actual}, so Postgres refuses every new one. Another embedding model needs a field of its own (docs/VECTOR_SEARCH.md).`);
    }
    for (const { name, type } of fields) {
      const column = this.engineColumns.get(model)?.get(name);
      const holds = column && narrowerColumn(this.dialect.name, column, type);
      if (holds) this.notice(model, narrowerColumnNotice(this.dialect.name, model, name, column, holds, type));
    }
    const types = this.columnTypes(model);
    const indexes = this.indexes.get(model) ?? [];
    // What is there is left alone, unlike by a CREATE INDEX IF NOT EXISTS that finds it: on Postgres that one waits
    // for every write to the table, and holds up those after it.
    const there = indexes.length ? await this.storedIndexes(model) : null;
    for (const index of indexes) {
      if (index.text) {
        await this.provisionTextIndex(model, index, types, there);
        continue;
      }
      if (index.vector) {
        await this.provisionVectorIndex(model, index, types);
        continue;
      }
      const create = await this.columnIndex(model, index, types, present);
      if (create)
        await this.buildIndex(model, index, physicalIndexName(model, index.name, this.dialect.maxIdentifierLength), create, there);
    }
    return true;
  }

  /**
   * The statement that builds an index over columns, or over values in a JSON one, under the name it is given;
   * `null` for one that is left out. A unique one that can't be built is refused (see `provision`).
   *
   * The name is scoped to the table: Postgres index names are schema-global, so a bare field name ("email") on a
   * second table would collide and — under `IF NOT EXISTS` — silently skip, dropping that table's constraint.
   * `<model>_<name>` keeps it unique per schema, shortened with a hash where it is longer than the engine keeps
   * (`physicalIndexName`).
   */
  private async columnIndex(
    model: string,
    index: IndexSpec,
    types: ReadonlyMap<string, string>,
    present: ReadonlySet<string>
  ): Promise<((name: string) => string) | null> {
    if (index.ttlSeconds !== undefined) return null; // TTL indexes are Mongo's
    const keys = indexKeys(index, types, present);
    if (keys === "retired") return null;
    if (keys === "unkeyable") {
      if (!index.unique) return null;
      throw new Error(
        `The unique index "${index.name}" on "${model}" can't be built: one of its fields (${index.fields.map((f) => f.path).join(", ")}) ` +
          "is neither a column nor a JSON value in one — a path into a json(), array or scalar column, which no index reaches into."
      );
    }
    if (!index.unique && keys.some((key) => typeof key !== "string")) return null;
    // A partial unique index's predicate, values inlined. One with no SQL form throws here rather than build a
    // full unique index that refuses the rows it leaves out.
    const where = partialIndexWhere(model, index, this.dialect, types);
    const keyed = where !== undefined && !(await this.nativePartialIndexes());
    // MySQL keys a column of text on a prefix, which it refuses on one a migration has yet to make text: that is keyed as
    // it is, and again with the change of its type (`keepingIndexes`).
    const keyTypes = new Map(types);
    if (this.dialect.name === "mysql") {
      for (const [name, column] of this.engineColumns.get(model) ?? []) {
        const kind = columnKindOf(engineTypeName(column));
        if (kind !== "text" && MYSQL_PREFIXED_TYPES.has(types.get(name) ?? "")) keyTypes.set(name, kind);
      }
    }
    return (name) => this.dialect.createIndex(model, name, keys, !!index.unique, keyTypes, where, keyed);
  }

  /**
   * Build a declared index unless the table has it (`there`). One of its name that is another index, which an
   * earlier build of the application declared so (or an earlier release of this library built so), is replaced
   * only where a unique one is declared and the one there is plain: then no constraint is lost, and one is missing
   * until it is built, as with a unique index of a new name. Anything else is reported, with the migration to write
   * (`ProvisionWarning`), and the model works as it has until now:
   *
   * - One that is unique guards something: the build of the application that runs beside this one while it is
   *   deployed may rely on it. Replaced from either side at each start, two builds that declare different ones
   *   would go on dropping each other's, and rebuild an index of a large table each time. (Not so a plain index
   *   turned unique: to the other build, that one serves the same.)
   * - A plain one over other fields costs only speed, and rebuilding it locks the table's writers out.
   *
   * Nor does a value that records share fail the model, as it does where a unique index of a new name can't be
   * built: until now the database has taken such records, and the application has run with them. (It may be about
   * to run the very migration that removes them.)
   */
  private async buildIndex(
    model: string,
    index: IndexSpec,
    name: string,
    create: (name: string) => string,
    there: ReadonlyMap<string, StoredIndex> | null
  ): Promise<void> {
    const found = there?.get(name);
    this.unbuilt.delete(name);
    if (!found) {
      if (index.unique || this.dialect.name !== "postgres" || !(await this.nativePartialIndexes()))
        return this.createIndexOnce(model, index.name, name, create(name));
      // Any user can have stored a value that is too long for it, while the field had no index. That must not stop every
      // query of the model, nor abort a transaction this runs in: there the database itself has to pass over it. Not
      // elsewhere, for a role may be refused a `DO` block.
      const isInside = this.isScoped || (await this.exec.transactionOpen?.().catch(() => true));
      const orNone = `DO $index$ BEGIN ${create(name)}; EXCEPTION WHEN program_limit_exceeded THEN NULL; END $index$`;
      try {
        await this.createIndexOnce(model, index.name, name, isInside ? orNone : create(name));
      } catch (error) {
        if ((error as { cause?: { code?: unknown } }).cause?.code !== "54000") throw error; // program_limit_exceeded
      }
      if ((await this.indexNames(model))?.has(name) !== false) return;
      this.unbuilt.add(name);
      this.notice(
        model,
        `The index "${index.name}" on "${model}" wasn't built: a stored value is too long for it (Postgres indexes a text of up to 2,704 bytes, ` +
          `compressed, and a document of up to 1 MB of words). Queries read without it. Shorten or remove the record; the next start builds it then.`
      );
      return;
    }
    const differences = indexDifferences(
      found,
      { unique: !!index.unique, sql: create(name) },
      this.dialect.name,
      new Set(this.columns(model))
    );
    if (!differences.length) return;
    let instead =
      found.unique && !index.unique
        ? "It still refuses duplicates."
        : index.unique
          ? "It guards that instead of what is declared."
          : "Queries by the declared fields read without it.";
    if (index.unique && isPlain(found)) {
      if (!this.exec.transaction) instead = "The database takes duplicates until it is replaced, which takes a transaction of its own.";
      else if (await this.replaceIndex(model, index, name, create)) return;
      else
        instead =
          "The declared one can't take its place while records share a value of it, and the database goes on taking duplicates. " +
          "Remove them: the next start builds it then.";
    }
    this.notice(
      model,
      `The index "${index.name}" on "${model}" isn't the one declared: in the database it ${differences.join(" and ")}: ` +
        `${brief(found.sql)}. ${instead} ${rebuildingMigration(model, index)}`
    );
  }

  /**
   * Replace the plain index `name` with the unique one declared (`replacing`), or resolve `false` where the rows
   * refuse it. Processes that start together take turns, so only the first one builds it.
   */
  private async replaceIndex(model: string, index: IndexSpec, name: string, create: (name: string) => string): Promise<boolean> {
    // Named by its database: MySQL's locks are the server's. (A service without them builds it twice at worst.)
    const lock = (call: string) => `SELECT ${call.replace("?", "MD5(CONCAT(DATABASE(), ?))")} AS answer`;
    try {
      await this.atomically(async (exec) => {
        if (this.dialect.name === "postgres") await exec.run(`LOCK TABLE ${this.dialect.ref(model)} IN SHARE ROW EXCLUSIVE MODE`, []);
        if (this.dialect.name === "mysql") await exec.run(lock("GET_LOCK(?, -1)"), [name]).catch(() => []);
        try {
          const now = (await this.storedIndexes(model, exec))?.get(name);
          if (now && !isPlain(now)) return;
          for (const sql of this.replacing(model, name, create)) await exec.run(sql, []);
        } finally {
          if (this.dialect.name === "mysql") await exec.run(lock("RELEASE_LOCK(?)"), [name]).catch(() => []);
        }
      });
      return true;
    } catch (error) {
      if (mapUniqueError(error, new Map())) return false;
      throw provisionError(`index "${index.name}" could not be created on "${model}"`, error);
    }
  }

  /**
   * Add a column to a table read not to have it. Another process can have added it since (a starting application
   * and a migration add the same ones): that counts as done if the column is of the type this one would be, and is
   * an error otherwise. Postgres's statement passes over a column that is there, since one that failed would take
   * the transaction it runs in with it; elsewhere it fails, and the catalog says why.
   */
  private async addColumn(model: string, name: string, type: string): Promise<void> {
    const dialect = await this.columnDialect([type], true);
    const columnType = dialect.columnType(type);
    let failure: unknown;
    try {
      await this.exec.run(dialect.finalize(dialect.addColumn(model, name, columnType)), []);
      if (dialect.name !== "postgres") return;
    } catch (error) {
      failure = error;
    }
    const probe = this.dialect.columnTypesQuery(model);
    const columns = await this.exec.run(probe.sql, probe.params).catch(() => []);
    const there = columns.find((column) => column.column_name === name);
    if (!there && failure) throw provisionError(`column "${name}" could not be added to "${model}"`, failure);
    const [wanted, actual] = [columnKind(columnType), columnKind(String(there?.data_type))];
    if (wanted && actual && wanted !== actual) {
      throw provisionError(`column "${name}" of "${model}" was added by another process meanwhile, for ${actual} values, not ${type}`, failure);
    }
  }

  /** Build one index with `create`; one that is there already counts as built. */
  private async createIndexOnce(model: string, declared: string, name: string, create: string): Promise<void> {
    // Postgres locks the table against writes before `IF NOT EXISTS` finds the index there: until the transaction
    // ends, which for a migration's pass over the records is a long one.
    if (this.dialect.name === "postgres" && (await this.indexNames(model))?.has(name)) return;
    // Two processes building the same index at once: Postgres can fail the second
    // `CREATE INDEX IF NOT EXISTS` on its own catalog's unique index (23505) while the first is not yet
    // committed — inside a transaction that may stay open a while. Running the statement again waits
    // for that transaction, then skips the index it built (or builds it, if that one rolled back).
    for (let attempt = 0; ; attempt++) {
      try {
        await this.exec.run(create, []);
        break;
      } catch (error) {
        // Only the catalog's own index: a unique index over duplicate rows is 23505 too, and is no race.
        const { code, constraint } = error as { code?: unknown; constraint?: unknown };
        const racing = code === "23505" && constraint === "pg_class_relname_nsp_index";
        if (racing && attempt < 5) {
          await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
          continue;
        }
        // MySQL has no `IF NOT EXISTS` for an index: one an earlier run (or another process) built is
        // "Duplicate key name". Whether it is there decides — and a failure to ask is the failure to
        // report (a lost connection, say), not the duplicate it would hide.
        if ((await this.indexNames(model, this.dialect.name === "mysql"))?.has(name)) break;
        throw provisionError(`index "${declared}" could not be created on "${model}"`, error);
      }
    }
  }

  /**
   * Pre-write uniqueness check (opt-in): for each model in the batch, catch same-batch duplicates in
   * memory, then `SELECT` for a pre-existing row with a colliding value on any unique key over columns
   * and top-level `_extra` fields (excluding the batch's own saved/removed rows, so a re-save,
   * remove-then-reuse, or two-record value swap is not a conflict). Throws `UniqueConstraintError`
   * before any INSERT, so a violation leaves the store intact. Mirrors `InMemoryBackend.checkUnique`
   * semantics exactly (NULLs distinct, compound keys, and a partial index's key held only by the rows its
   * `where` matches — in the batch by the reference's reading of it, in the table by its SQL).
   */
  private async precheckUnique(exec: SqlExecutor, saved: PersistedChange[], removed: PersistedChange[]): Promise<void> {
    for (const [model, changes] of groupByModel(saved)) {
      const cols = this.columnTypes(model);
      // A key field is a column, or a path into JSON — a top-level field held in `_extra` (a to-one
      // relation) or a dotted path into an embedded column or `_extra` — compared as JSON there,
      // type-exactly, as a filter on that path is. The record's value is read along the same path
      // (`uniqueKeyValue`). A dotted path through any other column (opaque to SQL) is left to the DB index.
      const keyColumn = (field: string): string | null => {
        if (vectorDimensions(cols.get(field)) !== null) return null; // compared by an operator of pgvector's: the DB index's
        if (field === "uuid" || cols.has(field)) return this.dialect.column(field);
        const source = jsonSource(field, cols);
        return source && this.dialect.jsonExtract(source.column, source.path);
      };
      const native = (field: string) => cols.get(field) === "bigint" || decimalSpec(cols.get(field)) !== null;
      const keyParam = (field: string, value: JsonValue): JsonValue =>
        native(field) ? (encodeValue(cols.get(field)!, value, this.dialect) as JsonValue) : field === "uuid" || cols.has(field) ? value : jsonText(value, this.dialect);
      const keyHole = (field: string) => {
        const decimal = decimalSpec(cols.get(field));
        if (decimal) return this.dialect.decimalHole(decimal.precision, decimal.scale);
        return cols.get(field) === "bigint" ? this.dialect.bigintHole : field === "uuid" || cols.has(field) ? "?" : this.dialect.jsonValue();
      };
      const keySets = uniqueKeySpecs(this.indexes.get(model) ?? []).filter((spec) => spec.fields.every((f) => keyColumn(f) !== null) && (!spec.folded || !!this.dialect.caseFold));
      if (keySets.length === 0) continue;

      const dup = sameBatchConflict(changes, keySets);
      if (dup) throw new UniqueConstraintError(model, dup);

      // Records this batch rewrites or removes free their old value — not a conflict against themselves.
      const freed = new Set(changes.map((c) => String(c.record.uuid)));
      for (const change of removed) if (change.model === model) freed.add(String(change.record.uuid));
      const freedList = [...freed];

      for (const spec of keySets) {
        const fields = spec.fields;
        const tuples = changes
          .filter((c) => uniqueKey(c.record, spec) !== null)
          .map((c) => fields.map((f) => uniqueKeyValue(c.record, f, spec) as JsonValue));
        if (tuples.length === 0) continue;
        // Provisioning refused a predicate with no SQL form, so this compiles.
        const scope = spec.where ? compileIndexPredicate(spec.where, this.dialect, cols) : { sql: "1=1", params: [] };
        if (!scope) throw new Error(`The \`where\` of a unique index on "${model}" has no SQL form.`);

        // Past `INLINE_LIST_MAX` values a placeholder per value would overflow Postgres' 16-bit parameter
        // count (32,767 records), so the freed uuids and a single column's keys bind as one array each
        // (`SqlDialect.anyOf`), and a compound key's tuples go in chunks of under 30,000 parameters.
        const listMax = this.dialect.inlineListMax ?? INLINE_LIST_MAX;
        const big = freedList.length > listMax || tuples.length > listMax;
        const d = big && this.dialect.anyOf ? await this.alterDialect() : this.dialect;
        const freedAny = d.anyOf && freedList.length > listMax ? d.anyOf("uuid", freedList) : null;
        // `NOT (… IN …)`, the same where uuid is never NULL: pg-mem crashes on `uuid NOT IN (…)` when it
        // plans it through the primary key and the rest matches nothing (a key no index serves).
        const notIn = freedAny
          ? { sql: `NOT (${freedAny.sql})`, params: freedAny.params as JsonValue[] }
          : { sql: `NOT (uuid IN (${freedList.map(() => "?").join(", ")}))`, params: freedList as JsonValue[] };

        // A case-insensitive field compares its folded column with the folded value (`IndexField.caseInsensitive`).
        const keyColumnOf = (field: string): string | null => {
          const column = keyColumn(field);
          return column && spec.folded?.includes(field) ? (this.dialect.caseFold?.(column, false, true) ?? null) : column;
        };
        const keyParams = (batch: JsonValue[][]) => batch.flatMap((tuple) => tuple.map((value, i) => keyParam(fields[i]!, value)));
        const keyPredicate = (batch: JsonValue[][]): { sql: string; params: JsonValue[] } => {
          const params = keyParams(batch);
          if (fields.length === 1) {
            const isColumn = fields[0] === "uuid" || cols.has(fields[0]!);
            if (d.anyOf && batch.length > listMax && !native(fields[0]!) && params.every((v) => typeof v === "string" || typeof v === "number")) {
              const any = d.anyOf(keyColumnOf(fields[0]!)!, params as (string | number)[], isColumn ? undefined : "jsonb");
              return { sql: any.sql, params: any.params };
            }
            return { sql: `${keyColumnOf(fields[0]!)} IN (${batch.map(() => keyHole(fields[0]!)).join(", ")})`, params };
          }
          const sql = `(${batch.map(() => `(${fields.map((f) => `${keyColumnOf(f)} = ${keyHole(f)}`).join(" AND ")})`).join(" OR ")})`;
          return { sql, params };
        };

        const batchSize = d.anyOf && fields.length > 1 ? Math.max(1, Math.floor(30_000 / fields.length)) : tuples.length;
        // MySQL has every value in the statement: the keys go in statements of a length it takes, and freed uuids that
        // would fill one by themselves are looked for among the rows found instead.
        const listed = !d.anyOf && lengthOf(freedList) > MAX_BATCH_LENGTH / 4;
        for (const batch of batches(tuples, batchSize, d.anyOf ? Number.POSITIVE_INFINITY : MAX_BATCH_LENGTH, lengthOf)) {
          const keys = keyPredicate(batch);
          const found = `SELECT uuid FROM ${d.ref(model)} WHERE ${listed ? "" : `${notIn.sql} AND `}${keys.sql} AND ${scope.sql}${listed ? "" : " LIMIT 1"}`;
          const rows = await exec.run(...statement(d, found, [...(listed ? [] : notIn.params), ...keys.params, ...scope.params]));
          if (rows.some((row) => !listed || !freed.has(String(row.uuid)))) throw new UniqueConstraintError(model, fields);
        }
      }
    }
  }

  /**
   * Decompose a record into column values: scalars typed, everything else JSON in `_extra`, a declared field's value that is
   * none of its column's among it (`columnTakes`). With `written`, the columns that are, a field that isn't one of them may stand in
   * the overflow already (`movedFields`): it stays there where its column would make another value of it, or a unique index could
   * refuse it, and with it a write that is of something else.
   */
  private encodeRow(model: string, record: JsonObject, written?: readonly string[]): unknown[] {
    const fields = this.fields(model);
    const known = new Set(["uuid", ...fields.map((f) => f.name)]);
    const values: unknown[] = [String(record.uuid)];
    const extra: JsonObject = {};
    const there = written && this.overflown.get(model);
    const unique = new Set(there && this.indexes.get(model)?.flatMap((index) => (index.unique ? index.fields.map((field) => field.path) : [])));
    for (const f of fields) {
      const value = record[f.name] as JsonValue | undefined;
      const isNamed = !written || written.includes(f.name) || value === null || value === undefined;
      const staysThere = !isNamed && (!columnKeeps(f.type, value) || (unique.has(f.name) && there!.has(f.name)));
      const isTaken = !staysThere && columnTakes(f.type, value);
      values.push(isTaken ? encodeValue(f.type, value, this.dialect) : null);
      if (!isTaken) extra[f.name] = value!;
    }
    for (const [key, value] of Object.entries(record)) if (!known.has(key)) extra[key] = value;
    values.push(Object.keys(extra).length ? jsonText(extra, this.dialect) : null);
    return values;
  }

  /** Rebuild a record from a table row: typed scalar columns + the merged `_extra` overflow. */
  private decodeRow(model: string, row: Record<string, unknown>): JsonObject {
    const out: JsonObject = {};
    if (row.uuid != null) out.uuid = String(row.uuid);
    if (!this.ensureSchema && this.dialect.name === "sqlite" && "data" in row && !(OVERFLOW_COLUMN in row)) {
      // A row of a table still in the rc.3 blob layout, which `ensureSchema: false` didn't probe for.
      if (!this.fields(model).some((field) => field.name === "data")) throw new SqliteBlobLayoutError(model);
    }
    // A vector column's own way of printing a value (or, with a type parser registered on the driver, the
    // numbers) as the text every other store holds.
    for (const name of this.vectorColumns.get(model)?.keys() ?? []) {
      const value = row[name];
      if (typeof value === "string") row = { ...row, [name]: canonicalVector(value) };
      else if (value != null) row = { ...row, [name]: formatVector(value as number[]) };
    }
    if (!this.schemas.has(model)) {
      // A model this backend was never told the fields of (no `registerModel`: read through a bare
      // backend): its columns as stored — a JSON-encoded array or object stays its text — rather than none.
      for (const [name, value] of Object.entries(row)) {
        if (name === "uuid" || name === OVERFLOW_COLUMN || value === null || value === undefined) continue;
        out[name] = (typeof value === "bigint" ? value.toString() : value) as JsonValue;
      }
    }
    for (const f of this.fields(model)) {
      const value = row[f.name];
      if (value === null || value === undefined) continue; // absent → omit, matching the blob (missing) semantics
      out[f.name] = decodeValue(f.type, value);
    }
    const extra = row[OVERFLOW_COLUMN];
    if (extra != null) {
      // A field written before it was declared stays in the overflow when its column is added, and a
      // save writes only the columns it changed: where the column holds a value, it is the current one.
      const overflow = typeof extra === "string" ? (JSON.parse(extra) as JsonObject) : (extra as JsonObject);
      for (const [key, value] of Object.entries(overflow)) {
        if (!(key in out)) out[key] = value;
        if (this.fields(model).some((field) => field.name === key)) this.overflown.set(model, (this.overflown.get(model) ?? new Set()).add(key));
      }
    }
    return out;
  }

  private pagingClause(plan: QueryPlan): string {
    const { start, end } = plan.paging;
    // An inverted window (end before start) is empty: never hand the dialect a negative LIMIT, which
    // SQLite reads as "no limit". Non-numeric bounds fall through to the dialect's own check.
    const limit = end !== undefined ? (end < start ? 0 : end - start) : null;
    return this.dialect.paging(limit, plan.paging.start);
  }

  private project(records: JsonObject[], fields: string[] | undefined): JsonObject[] {
    if (!fields) return records;
    const keep = ["uuid", ...fields.filter((f) => f !== "uuid")];
    return records.map((record) => Object.fromEntries(keep.filter((f) => f in record).map((f) => [f, record[f]])) as JsonObject);
  }
}

/** Decode a column value back to its stored form (the shape the repository's codec expects). */
function decodeValue(type: string, value: unknown): JsonValue {
  const decimal = decimalSpec(type);
  // A numeric column's text (or SQLite's key digits) as the stored key. A driver's number is exact only
  // where it prints back the value written; anything it rounded fails the precision check.
  if (decimal) return decimalKeyOf(value, decimal.precision, decimal.scale);
  switch (type) {
    case "bigint": // a driver's string, bigint or number, as the stored key
      // A number past 2^53 has already been rounded by the driver (D1 reads every integer as a number,
      // pg-mem too): refused rather than read as a different integer.
      if (typeof value === "number" && !Number.isSafeInteger(value)) {
        throw new RangeError(`A bigint() value past 2^53 came back from the driver as the number ${value}, already rounded: this driver can't read it exactly.`);
      }
      return bigintKeyOf(value);
    case "boolean":
      return typeof value === "boolean" ? value : value === 1 || value === "1" || value === "true";
    case "integer":
    case "float":
    case "date":
      return Number(value); // pg returns bigint as a string; every engine here decodes to a number
    case "array":
    case "embedded":
    case "scalar":
      return typeof value === "string" ? (JSON.parse(value) as JsonValue) : (value as JsonValue);
    case "json":
      return typeof value === "string" ? value : JSON.stringify(value);
    default:
      return typeof value === "string" ? value : (value as JsonValue);
  }
}

/**
 * An aggregate column's value, as `compileAggregate`'s `finish` says: the column itself (0 for an empty
 * group); a group's values summed or averaged with the reference's compensated sum — Postgres hands back
 * an array (an int8 or numeric one as strings), MySQL a JSON array; or an exact `SUM` over a `COUNT`.
 */
function finishAggregate(op: string, finish: "values" | "ratio" | "text" | undefined, row: Record<string, unknown>, i: number): number | string | null {
  const raw = row[`a${i}`];
  if (finish === "text") return raw === null || raw === undefined ? null : String(raw);
  if (finish === "ratio") {
    const count = Number(row[`c${i}`] ?? 0);
    return count ? Number(raw) / count : 0;
  }
  if (finish !== "values") return Number(raw ?? 0);
  const list = typeof raw === "string" ? (JSON.parse(raw) as unknown[]) : Array.isArray(raw) ? raw : [];
  const nums = list.map((v) => (typeof v === "string" ? Number(v) : v)).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return 0;
  const sum = compensatedSum(nums);
  return op === "avg" ? sum / nums.length : sum;
}

/**
 * A statement put together from compiled fragments, as the executor takes it. Its placeholders and values are counted:
 * mysql2 writes the values into the text itself and drops those left over, so one too many early in a statement would
 * put every later one in the place of another without a word, an access policy's with it.
 */
/** MySQL's `ER_OUT_OF_SORTMEMORY` and `ER_DATA_OUT_OF_RANGE` (`attempt`). */
const REFUSED_ERRNOS: ReadonlySet<unknown> = new Set([1038, 1690]);
const REFUSED_CODES: ReadonlySet<unknown> = new Set(["ER_OUT_OF_SORTMEMORY", "ER_DATA_OUT_OF_RANGE"]);

/** `dialect`, leaving what the database can refuse to compute to the memory (SQLite refuses nothing). */
const withoutArithmetic = (dialect: SqlDialect): SqlDialect => (dialect.name === "sqlite" ? dialect : { ...dialect, arithmetic: false });

function statement(dialect: SqlDialect, sql: string, params: JsonValue[]): [sql: string, params: unknown[]] {
  checkPaired(sql, params);
  return [dialect.finalize(sql), coerce(params)];
}

/** Coerce filter params to driver-bindable values (booleans → 1/0, objects → JSON text). */
function coerce(params: JsonValue[]): unknown[] {
  return params.map((value) => {
    if (typeof value === "boolean") return value ? 1 : 0;
    if (value !== null && typeof value === "object") return JSON.stringify(value);
    return value;
  });
}

/**
 * One change per record: the last save of each, with the fields any of its saves changed (a save with
 * no dirty hint makes the whole record dirty).
 */
/** A statement was refused, before anything of it was stored, because the table isn't (or no longer) of the shape it was written for. */
function isOfAnotherShape(error: unknown): boolean {
  for (let one = error as { code?: unknown; errno?: unknown; cause?: unknown } | null | undefined, depth = 0; one && depth < 5; one = one.cause as typeof one, depth++) {
    // Postgres: undefined_column, a cached plan of another result, deadlock. MySQL: ER_BAD_FIELD_ERROR, ER_TABLE_DEF_CHANGED, deadlock.
    if (["42703", "0A000", "40P01"].includes(String(one.code)) || [1054, 1412, MYSQL_DEADLOCK].includes(Number(one.errno))) return true;
    if (/no such column|has no column named|column .+ does not exist/i.test(String((one as { message?: unknown }).message))) return true;
  }
  return false;
}

/**
 * Insert-only writes as the reference takes them: the first of a batch to claim a uuid goes on; one whose uuid an
 * earlier insert or save of the batch has fails the persist (`"fail"`) or is dropped (`"ignore"`).
 */
function claimInserts(queued: readonly PersistedChange[]): PersistedChange[] {
  if (!queued.some((change) => change.insert)) return [];
  const claimed = new Set<string>();
  return queued.filter((change) => {
    const key = `${change.model}\0${String(change.record.uuid)}`;
    if (!claimed.has(key)) {
      claimed.add(key);
      return change.insert !== undefined;
    }
    if (!change.insert) return false;
    if (change.insert === "fail") throw new UniqueConstraintError(change.model, ["uuid"]);
    return false;
  });
}

interface MergedSaves {
  of: PersistedChange[];
  last: number;
}

/** Saves and inserts a flush writes together (`SqlBackend.writeRuns`). */
interface WriteRun {
  inserts: PersistedChange[];
  saves: PersistedChange[];
  /** For a save that stands for several of its record: these, and the place of the last of them in the queue. */
  merged: ReadonlyMap<PersistedChange, MergedSaves>;
}

/** Whether a save of the fields `dirty` may change which value of the unique key `spec` its record holds. */
const movesKey = (dirty: readonly string[], spec: UniqueKeySpec): boolean => {
  const read = [...spec.fields, ...fieldPathsOf(spec.where)].map((path) => path.split(".")[0]!);
  return dirty.some((field) => read.includes(field));
};

/** The conditional removals of a flush (`Backend.remove`) that share a table, a condition and what becomes of them if it isn't met. */
interface RemovalGroup {
  model: string;
  where: ExpressionNode;
  unmet: UnmetRemoval | undefined;
  /** The condition compiled, `null` where SQL can't hold it. */
  filter: SqlFrag | null;
  changes: PersistedChange[];
}

/** A flush's conditional removals, by what decides on each (`SqlBackend.judgeRemovals`). */
interface JudgedRemovals {
  certain: Set<PersistedChange>;
  byStatement: RemovalGroup[];
  /** With the row each was read as. */
  asRead: Map<PersistedChange, JsonObject>;
}

/** The error of a batch a removal's condition brought down (`removeConditionally`, a driver without transactions). */
function conditionFailure(error: unknown, removed: readonly PersistedChange[]): RemovalConditionError | undefined {
  const depended = removed.find((change) => change.unmet === "fail");
  return depended && /malformed JSON/i.test(String((error as { message?: unknown } | null)?.message)) ? new RemovalConditionError(depended.model, String(depended.record.uuid)) : undefined;
}

/** The type a column of `type` has where it isn't native: a vector is text. */
const textOfVector = (type: string): string => (vectorDimensions(type) === null ? type : "text");

/** Whether a column can hold a `vector()` field: one of pgvector's type, or text. */
const holdsVectors = (type: string | undefined): boolean => type === "text" || vectorDimensions(type) !== null;

/** Postgres's `data_type` of a column that holds text, or may: an extension's own type (`citext`, or pgvector's, `readVectorColumns`). */
const TEXT_TYPES = new Set(["text", "character varying", "character", "name", "USER-DEFINED"]);

/** The stored types of the columns `op` creates or changes. */
function typesOf(op: MigrationOp): string[] {
  if (op.kind === "createModel") return op.fields.map((field) => field.type);
  if (op.kind === "addField") return [op.type];
  return op.kind === "retypeField" ? [op.from, op.to] : [];
}

/** MySQL's error for a `WITH RECURSIVE` that goes on past `cte_max_recursion_depth` (1,000 steps). */
const MYSQL_RECURSION_LIMIT = 3636;

/** What a column of an engine's type holds (`fieldTypeOfColumn`), or `undefined` for a type this library's own dialects don't use. */
function columnKind(columnType: string): string | undefined {
  const name = columnType.replace(/\(.*$| COLLATE .*$/i, "");
  const kind = fieldTypeOfColumn(name);
  return kind !== "text" || /^(text|longtext|varchar|character varying)$/i.test(name) ? kind : undefined;
}

/** `field` in the SQL of an index: quoted as this backend and the catalogs write it, or bare. */
const columnPattern = (field: string): RegExp => {
  const name = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`["\`]${name}["\`]|\\b${name}\\b`);
};

/** Whether the index `sql` (`StoredIndex`) defines is over a column: not its own name, its table's, or a value in its predicate. */
const readsColumn = (sql: string, field: string): boolean =>
  columnPattern(field).test(sql.replace(/^.*?\bON\s+(?:(?:"(?:[^"]|"")*"|[^\s("]+)){0,3}/is, "").replace(/'(?:[^']|'')*'/g, "''"));

/** Whether an index guards nothing: a plain one, or a unique one that was never finished. */
const isPlain = (index: StoredIndex): boolean => !index.unique || !index.valid;

/** What a warning tells the operator to write for an index that is there as another than the declared one. */
const rebuildingMigration = (model: string, index: IndexSpec): string =>
  `The migration to write: m.dropIndex(${JSON.stringify(model)}, ${JSON.stringify(index.name)}); ` +
  `m.addIndex(${JSON.stringify(model)}, ${JSON.stringify(index)});`;

/** A definition as a message quotes it: MySQL's of a case-insensitive key runs to a kilobyte. */
const brief = (sql: string): string => (sql.length > 300 ? `${sql.slice(0, 300)}…` : sql);

/** A provisioning step's failure: what failed, with the driver's error (if there was one) as the message's end and `cause`. */
function provisionError(what: string, error: unknown): Error {
  if (error === undefined) return new Error(what);
  const wrapped = new Error(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  (wrapped as { cause?: unknown }).cause = error;
  return wrapped;
}

/**
 * How each field of an index is keyed: its column, or — for a field with none — the JSON value it is
 * held as, where a filter on it finds it too (`jsonSource`): a to-one relation's uuid or an undeclared
 * field in `_extra`, a field of an embedded subdocument in that column. `"unkeyable"` when a field has
 * neither: a path into a json()/array/scalar column, which the reference doesn't reach into either.
 * `"retired"` when a field is a column the table has and the layout no longer declares (the legacy half
 * of a closed compatibility window): its values are in that column, not `_extra`, and no longer written.
 */
function indexKeys(index: IndexSpec, types: ReadonlyMap<string, string>, physical: ReadonlySet<string>): IndexKey[] | "unkeyable" | "retired" {
  const keys: IndexKey[] = [];
  for (const { path, caseInsensitive } of index.fields) {
    if (caseInsensitive) {
      // define() takes one only over a text() field; a column of another type can't fold.
      if (types.get(path) !== "text") return "unkeyable";
      keys.push({ column: path, fold: true });
      continue;
    }
    if (path === "uuid" || types.has(path)) {
      keys.push(path);
      continue;
    }
    const head = path.split(".")[0]!;
    if (!types.has(head) && physical.has(head)) return "retired";
    const source = jsonSource(path, types);
    if (!source) return "unkeyable";
    keys.push(source);
  }
  return keys;
}

/**
 * Whether a MySQL expression key part keys on `column` — so retyping it changes the key's type. A
 * partial index's part (`case when <where> then <key> end`) keys on what follows `then`: a column in the
 * predicate only is compared, not keyed. A unique index's hash of a whole TEXT column (`sha2(col,256)`)
 * stays as it is.
 */
function keyReads(expr: string, column: string): boolean {
  // A partial part, hashed or not (`cast(unhex(sha2((case when … then col end),256)) as …)`): what
  // follows the last `then` is the key.
  const partial = /case when .* then (.*?) end/is.exec(expr);
  if (partial) return partial[1]!.includes(column);
  return expr.includes(column) && !expr.includes(`sha2(${column},256)`);
}

/** A MySQL index whose expression parts can only be rebuilt from its declaration, which isn't registered. */
function refuseRebuild(model: string, index: string, change: string): never {
  throw new Error(
    `Can't ${change} on "${model}" on MySQL: the index "${index}" has key parts over it that have to be rebuilt, and only its declaration ` +
      `says what they are — MySQL's catalog keeps such an expression in a form that can't be read back exactly. Define the model ` +
      `with its indexes on this RepositoryManager before running the migration.`
  );
}

/** A statement that changes rows rather than the schema — one a transaction can hold, even on MySQL. */
function isDataStatement(statement: Statement): boolean {
  return /^\s*(UPDATE|INSERT|DELETE)\b/i.test(statement.sql);
}

/** A table's columns after `op`, for a preview that runs nothing. */
function followColumns(columns: Set<string>, op: MigrationOp): void {
  switch (op.kind) {
    case "createModel":
      if (columns.size === 0) for (const name of ["uuid", ...op.fields.map((field) => field.name), OVERFLOW_COLUMN]) columns.add(name);
      break;
    case "dropModel":
      columns.clear();
      break;
    case "addField":
      if (columns.size > 0) columns.add(op.field);
      break;
    case "dropField":
      columns.delete(op.field);
      break;
    case "renameField":
      if (columns.has(op.from) && !columns.has(op.to)) {
        columns.delete(op.from);
        columns.add(op.to);
      }
      break;
    default:
      break;
  }
}

/** MySQL: `CREATE INDEX` (standalone, or a replayed `createModel`'s) on a name that exists (1061), `DROP INDEX` on one that doesn't (1091). */
function alreadyInTargetState(op: MigrationOp, error: unknown): boolean {
  const errno = (error as { errno?: unknown } | null)?.errno;
  return ((op.kind === "addIndex" || op.kind === "createModel") && errno === 1061) || (op.kind === "dropIndex" && errno === 1091);
}

/** MySQL's duplicate-entry error (1062) on the primary key — a uuid another writer inserted first. */
function isPrimaryKeyDuplicate(error: unknown): boolean {
  const { errno, message } = (error ?? {}) as { errno?: unknown; message?: unknown };
  // Anchored to the end: the message also quotes the duplicate *value*, which could itself contain
  // "for key 'PRIMARY'" and pass a secondary-key clash off as a uuid race.
  return errno === 1062 && /for key '(?:[^']*\.)?PRIMARY'$/.test(String(message));
}

/** `dialect` for a server without collations (pg-mem): its column types lose their `COLLATE "…"`, and it has no `= ANY`. */
function withoutCollation(dialect: SqlDialect): SqlDialect {
  return {
    ...dialect,
    columnType: (type) => dialect.columnType(type).replace(/ COLLATE "[^"]*"/g, ""),
    anyOf: undefined,
    codePoint: undefined, // it compares any text by code point
    caseFold: undefined,
    stringFn: undefined, // no `substr`: the string functions run in memory
    json: undefined, // no `jsonb_typeof`: JSON tests run in memory
    fullText: undefined, // no `tsvector`: search is the portable one
    vector: undefined, // no pgvector
    bitwise: false,
    truncate: dialect.truncate === postgresDialect.truncate ? castTruncate : dialect.truncate, // no `trunc`
    collation: undefined
  };
}

/** The most terms FTS5 is asked for at once: a longer query is searched for portably. */
const MAX_FTS5_TERMS = 5_000;

/**
 * The most words of a query a record is ranked by together. Of words that are all required, `ts_rank` compares every place
 * of each with every place of every other: 64 of them in a text of 65 KB took it three seconds, for each such record.
 * Beyond, a record is ranked by how often it has each.
 */
const MAX_RANKED_TOGETHER = 8;

/**
 * The most phrases Postgres is asked to find, each in one of several fields, of a query that requires them all: it takes the
 * words of every field apart anew for each. A query of more is searched for portably.
 */
const MAX_PHRASES = 20;

type Bound = { sql: string; params: string[] };

/** The condition and the score of a search for a parsed query. `null` where the dialect can't take it. */
function fullTextSearch(
  fullText: NonNullable<SqlDialect["fullText"]>,
  columns: readonly string[],
  config: string,
  typed: string,
  include: readonly AskedTerm[],
  exclude: readonly AskedTerm[],
  any: boolean
): { condition: Bound; score: Bound } | null {
  const parsed = fullText.parsed;
  const query = parsed?.query(config);
  const match = fullText.match(columns, config, query);
  const rank = fullText.rank(columns, config, query);
  if (!parsed || !match.includes(query!) || !rank.includes(query!)) {
    // A dialect with a match or rank of its own, from before there was `parsed`: it reads the query itself.
    if (any) return null;
    const params = [typed.replace(/\0/g, " ")];
    return { condition: { sql: fullText.match(columns, config), params }, score: { sql: fullText.rank(columns, config), params } };
  }
  const oneWord = ({ words }: AskedTerm) => words.length === 1 || columns.length === 1;
  /**
   * Whether a record holds one of `terms`. The document of the index is the fields one after the other, in which the
   * end of one and the start of the next read as a phrase: words are looked for there, a phrase in each field.
   */
  const holds = (terms: readonly AskedTerm[], name = config): Bound | null => {
    const [words, phrases] = [terms.filter(oneWord), terms.filter((term) => !oneWord(term))];
    const inDocument = words.length ? [{ sql: fullText.match(columns, name, parsed.query(name)), params: [parsed.value(words, [], true)] }] : [];
    const inFields = phrases.length
      ? columns.map((column) => ({ sql: fullText.match([column], name, parsed.query(name)), params: [parsed.value(phrases, [], true)] }))
      : [];
    const tests = [...inDocument, ...inFields];
    if (tests.some(({ params }) => params[0] === null)) return null;
    return { sql: `(${tests.map(({ sql }) => sql).join(" OR ")})`, params: tests.map(({ params }) => params[0]!) };
  };
  if (include.length === 0) {
    // Nothing to look up or to rank by: each record is read. A stop word is in no index of its language, so the
    // excluded words are looked for in no language as well.
    const held = [...new Set([config, "simple"])].map((name) => holds(exclude, name));
    if (held.some((test) => test === null)) return null;
    return { condition: { sql: held.map((test) => `NOT ${test!.sql}`).join(" AND "), params: held.flatMap((test) => test!.params) }, score: { sql: "0", params: [] } };
  }
  // Ranked by the included terms alone: `ts_rank` counts how near an excluded word is to them as well.
  const words = exclude.filter(oneWord);
  const [included, all] = [parsed.value(include, [], any), parsed.value(include, words, any)];
  const each = include.flatMap((term) => term.words.map((word): AskedTerm => ({ text: word, words: [word] })));
  const ranked = each.length > MAX_RANKED_TOGETHER ? parsed.value(each, [], true) : included;
  if (included === null || all === null || ranked === null) return null;
  const conditions: Bound[] = [{ sql: match, params: [all] }];
  // With stop words alone to look for, the exclusions would be all that is left of it.
  if (words.length) conditions.push({ sql: parsed.hasWords(query!), params: [included] });
  // What the index finds, held to its phrases. One of stop words alone is no condition, as in the query.
  const phrases = include.filter((term) => !oneWord(term));
  if (!any && phrases.length > MAX_PHRASES) return null;
  const asked = phrases.length && any ? [holds(include)] : phrases.map((phrase) => {
    const held = holds([phrase]);
    return held && { sql: `(NOT ${parsed.hasWords(query!)} OR ${held.sql})`, params: [held.params[0]!, ...held.params] };
  });
  const excluded = exclude.filter((term) => !oneWord(term));
  const kept = excluded.length ? holds(excluded) : undefined;
  if (kept === null || asked.some((test) => test === null)) return null;
  conditions.push(...(asked as Bound[]), ...(kept ? [{ sql: `NOT ${kept.sql}`, params: kept.params }] : []));
  return {
    condition: { sql: conditions.map(({ sql }) => sql).join(" AND "), params: conditions.flatMap(({ params }) => params) },
    score: { sql: rank, params: [ranked] }
  };
}

/** How many vectors of a length pgvector can't compute with an exact search reads beside its own. */
const MAX_OUTSIDE = 1000;

/** pgvector's largest `hnsw.ef_search`, and so the most rows one index scan of it returns. */
const MAX_EF_SEARCH = 1000;

/** The pgvector extension: its version (major × 1000 + minor) and the schema it is in. */
interface PgVector {
  version: number;
  schema: string;
}

/** The type an HNSW index over `dimensions` takes, or `null` where this pgvector has none (0.5 brought HNSW, 0.7 `halfvec`). */
function indexableVector(version: number, dimensions: number): VectorColumnType | null {
  if (version < 5) return null;
  if (dimensions <= 2000) return "vector";
  return version >= 7 && dimensions <= 4000 ? "halfvec" : null;
}

/** A text among a plan's value expressions, which may be compared with no text column beside it. */
const TEXT_LITERAL = /"type":"lit","value":"/;
/** A serialized plan that folds case or cuts text (`lower`/`upper`, the string functions). */
const FOLDS_CASE = /"type":"fn","fn":"(lower|upper|length|substr|replaceAll|md5)"/;

/** A serialized plan with a bitwise operator (`bitAnd`/`bitOr`/`bitXor`), or one that cuts a number's fraction off (`mod`, `toInt`). */
const BITWISE = /"type":"arith","op":"[&|^%]"|"fn":"toInt"/;

/** A serialized plan with a JSON test (`exists`/`size`/`contains`). */
const JSON_TEST = /"type":"(exists|size|contains)"/;

/** `text` as a single-quoted SQL string literal. */
function sqlText(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** The models the semi-joins of `node` read. */
function collectRelatedModels(node: ExpressionNode, into: Set<string>): void {
  if (node.type === "related") into.add(node.model);
  else if (node.type === "and" || node.type === "or") for (const child of node.expressions) collectRelatedModels(child, into);
  else if (node.type === "not") collectRelatedModels(node.expression, into);
}

/** The stored type of a join key: the uuid's is text; `undefined` for a field without a column. */
function keyType(columns: ReadonlyMap<string, string>, field: string): string | undefined {
  return field === "uuid" ? "text" : columns.get(field);
}

/** Column types whose SQL `=` is the reference's equality, and so may key a pushed-down semi-join. */
const JOIN_KEY_TYPES = new Set(["text", "integer", "bigint", "float", "date", "boolean"]);

function joinable(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && a === b && JOIN_KEY_TYPES.has(a);
}

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * A filter that matches at least what `node` matches, without value-expression comparisons (`expr`):
 * each is widened to "all", and so is a `not` or an `any` around one (narrowing it would drop rows).
 */
function withoutValueExpressions(node: ExpressionNode): ExpressionNode {
  const hasExpr = (n: ExpressionNode): boolean =>
    n.type === "expr" ||
    ((n.type === "and" || n.type === "or") && n.expressions.some(hasExpr)) ||
    ((n.type === "not") && hasExpr(n.expression)) ||
    (n.type === "any" && hasExpr(n.predicate));
  if (!hasExpr(node)) return node;
  switch (node.type) {
    case "and":
    case "or":
      return { ...node, expressions: node.expressions.map(withoutValueExpressions) };
    default:
      return { type: "all" };
  }
}

/**
 * A SQLite table in the blob layout of 3.0.0-rc.3 and earlier (`uuid`, `data` JSON), refused until it is
 * converted to columns: `orm.migrate([sqliteColumnsMigration()])`, or the SQL `sqliteColumnsSql()` prints
 * for a schema the application's own migrations own. See docs/sqlite.md.
 */
export class SqliteBlobLayoutError extends ObjectRepositoryError {
  constructor(readonly model: string) {
    super(
      `The SQLite table "${model}" is in the blob layout of object-repository 3.0.0-rc.3 and earlier (uuid, data). ` +
        "Convert it to columns before using it: open the backend with { convertBlobTables: true }, or run the SQL " +
          "sqliteColumnsSql() prints in your own migrations (docs/sqlite.md).",
      "SQLITE_BLOB_LAYOUT"
    );
    this.name = "SqliteBlobLayoutError";
  }
}

/** The stored types whose column holds the value itself, which `UPDATE … SET` can assign and compute. */
const ARITHMETIC_COLUMNS = new Set(["text", "integer", "float", "date", "boolean"]);

/** How many times a compare-and-set patch of one row is tried (`patchByCompareAndSet`). */
const PATCH_ATTEMPTS = 64;

/** Whether two records hold the same values, a null one being an absent one: a column can't tell them apart. */
function sameRecord(a: JsonObject, b: JsonObject): boolean {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((name) => sameValue(a[name] ?? null, b[name] ?? null));
}

/** Two encoded column values the same (a JSON column compares as its text). */
function sameEncoded(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  return typeof a === "bigint" || typeof b === "bigint" ? String(a) === String(b) : false;
}
