/**
 * The migration contract: a portable, serializable operation IR with a version-gated expand/contract
 * split (ARCHITECTURE.md §2, §11).
 *
 * Two ideas carry the whole design.
 *
 * **Portability.** A migration is a list of classified, *serializable* operations — not per-dialect
 * DDL. One reference executor written against `Backend.query`/`save`/`persist` defines what each op
 * means, on every store; a backend may lower an op natively (SQL turns a rename into an O(1)
 * `ALTER TABLE ... RENAME COLUMN` instead of rewriting every row). A backend therefore changes a
 * migration's *cost*, never its effect on the record set. The query planner follows the same rule,
 * and it is what stops a rename silently doing nothing on a schemaless store.
 *
 * **Destructive changes are withheld.** Every op is classified `expand` (adds capability; nothing
 * pre-existing is disturbed) or `contract` (destroys the old shape). Expand ops apply immediately.
 * A contract op declared at schema version N applies only once the deployment raises
 * `minSupportedSchemaVersion` to N — i.e. once no still-supported reader depends on the old shape.
 * That buys zero-downtime deploys, a safe one-version rollback, and offline clients that keep working
 * until the developer explicitly declares them unsupported.
 *
 * Ops carry no closures: a record transform is named by id and looked up in `Migration.transforms`.
 * That is what lets an op be printed in a plan, hashed for drift detection, and journalled so a
 * deferred contract survives the migration being edited or deleted months later.
 */
import type { DecimalType } from "../core/decimal.ts";
import type { VectorType } from "../core/vector.ts";
import type { FieldSpec, IndexField, IndexSpec } from "../core/Backend.ts";
import type { ExpressionNode } from "../core/QueryPlan.ts";
import type { Context, JsonObject, JsonValue } from "../core/types.ts";
import type { Expression } from "../expressions/Expression.ts";

/** When an operation may run: `expand` immediately, `contract` only once the version gate opens. */
export type Phase = "expand" | "contract";

/**
 * The ORM's stored-type tags — the same vocabulary `define` uses, mapped to native column types per
 * dialect, so a migration never hard-codes engine types. A `vector()` field is `vector(<dimensions>)`.
 */
export type StoredType = "text" | "integer" | "bigint" | DecimalType | VectorType | "float" | "boolean" | "date" | "json" | "array" | "scalar";

/**
 * A portable per-record rewrite. Returning `null` removes the record. Receives the *stored* JSON form
 * (below the Repository's encode/decode), so it sees exactly what the backend holds. It is called again for a
 * record the application changed before the result was written, so it computes from the record alone.
 */
export type RecordTransform = (record: Readonly<JsonObject>, model: string) => JsonObject | null;

/**
 * One migration operation. Plain JSON by construction — see the module header for why that matters.
 *
 * `copyField` and `renameField` are separate because a rename decomposes across the two phases: the
 * expand half adds the new field and back-fills it without clobbering, and the contract half re-copies
 * (old writers kept writing the old field for the entire window) before dropping. `renameField` exists
 * only as the fused form emitted when no window was requested, where SQL can do it as pure metadata.
 */
export type MigrationOp =
  | { kind: "createModel"; model: string; fields: FieldSpec[]; indexes?: IndexSpec[] }
  | { kind: "dropModel"; model: string }
  | { kind: "addField"; model: string; field: string; type: StoredType; fill?: JsonValue }
  | { kind: "dropField"; model: string; field: string; closes?: { renamedTo: string } }
  | {
      kind: "copyField";
      model: string;
      from: string;
      to: string;
      type: StoredType;
      overwrite: boolean;
      /**
       * Leave the target exactly equal to the source — cleared where the source is absent. A rename's
       * closing re-copy: the legacy field is authoritative until then, and an older build clearing it
       * must not leave the canonical field holding the value it cleared.
       */
      exact?: boolean;
      /** The source's type, for a source nothing else declares (see `MigrationBuilder.copyField`). */
      fromType?: StoredType;
    }
  | { kind: "renameField"; model: string; from: string; to: string; type: StoredType }
  | { kind: "retypeField"; model: string; field: string; from: StoredType; to: StoredType }
  // `phase` is the author's claim about what the transform does. Absent means `contract`: a transform
  // can delete a record or overwrite a value, and nothing short of running it can tell which it does.
  | { kind: "transform"; model: string; transform: string; fields: string[]; where?: ExpressionNode; phase?: Phase }
  | { kind: "addIndex"; model: string; index: IndexSpec }
  /**
   * Compute what a `portable` index keeps, for the records already stored. `addIndex` records one after
   * itself (expand); a gated migration runs it again as a contract, for what older builds wrote meanwhile.
   * They run after every other op, and a phase gets one for each index whose fields it rewrote natively
   * (`withFills`).
   */
  | { kind: "fillIndex"; model: string; index: IndexSpec; phase: Phase }
  | { kind: "dropIndex"; model: string; index: string }
  | { kind: "rawSql"; dialect: "postgres" | "mysql" | "*"; statement: string; params: JsonValue[]; phase: Phase };

/** An index as a migration declares it: a field by its name, as `define()` takes one, or as `{ path }`. */
export type IndexInput = Omit<IndexSpec, "fields"> & { fields: Array<string | IndexField> };

/** A migration's ops split by phase. The contract half is what the version gate withholds. */
export interface PhasedOps {
  expand: MigrationOp[];
  contract: MigrationOp[];
}

/**
 * Records a migration's operations. `up`/`down` receive one and call methods on it; nothing executes
 * until the runner has the full op list, classified and phased.
 */
export interface MigrationBuilder {
  createModel(model: string, fields: FieldSpec[], indexes?: IndexInput[]): void;
  dropModel(model: string): void;
  addField(model: string, field: string, type: StoredType, options?: { fill?: JsonValue }): void;
  dropField(model: string, field: string): void;
  /**
   * Sugar for the four-op expand/contract decomposition — see `MigrationOp`. Both halves are emitted
   * structurally; the contract-side re-copy is never optional, because skipping it destroys every
   * value an old writer wrote during the window.
   */
  renameField(model: string, from: string, to: string, type: StoredType): void;
  /** Widening only (e.g. integer → float, anything → json/scalar). Narrowing is refused at plan time. */
  retypeField(model: string, field: string, from: StoredType, to: StoredType): void;
  /**
   * Copy `from` into `to` (of `type`). `fromType` names the source's type when nothing else does — a
   * source the application no longer declares and that no later step names (one the migration drops).
   * A SQL store can't tell its text-backed types apart, so without it such a source is read as plain
   * text: an `array`, `scalar` or `json` value arrives as its JSON text.
   */
  copyField(model: string, from: string, to: string, type: StoredType, options?: { overwrite?: boolean; fromType?: StoredType }): void;
  /**
   * Add an index. For a `portable` one this also creates the fields it keeps (`addField`) and computes them
   * for the stored records (`fillIndex`), page by page.
   */
  addIndex(model: string, index: IndexInput): void;
  /**
   * Compute again what a `portable` index keeps, for the stored records whose copy isn't their value's. Only
   * needed after something the library can't follow has rewritten an indexed field, such as `sql()`: every
   * other operation leaves the copies right.
   */
  fillIndex(model: string, index: IndexInput): void;
  dropIndex(model: string, name: string): void;
  /**
   * Portable record rewrite. `transformId` keys into `Migration.transforms`; `fields` is the dirty hint.
   *
   * A transform is a **contract** unless declared `{ phase: "expand" }`, since it can delete records or
   * overwrite values. Declare `expand` only for a pure backfill that fills in new fields; an expand
   * transform that returns `null` (delete) fails the run instead of deleting.
   */
  transform(model: string, transformId: string, fields: string[], where?: Expression, options?: { phase?: Phase }): void;
  /** Engine-specific escape hatch. Runs where it can, throws elsewhere. Defaults to the expand phase. */
  sql(statement: string, params?: JsonValue[], options?: { phase?: Phase }): void;
}

/** One ordered schema change. `name` is unique; array position is the order. */
export interface Migration {
  name: string;
  /**
   * The schema version this migration belongs to. **Optional**: absent means ungated — every op
   * applies immediately. Present means its contract ops are
   * withheld until `minSupportedSchemaVersion >= schemaVersion`.
   */
  schemaVersion?: number;
  /** Record transforms referenced by id from `transform` ops, keeping the ops themselves JSON. */
  transforms?: Record<string, RecordTransform>;
  up(builder: MigrationBuilder): void | Promise<void>;
  /** Inverse of `up`, for `rollback`. A migration without one can't be rolled back. */
  down?(builder: MigrationBuilder): void | Promise<void>;
}

export interface MigrateOptions {
  /**
   * Release contracts whose gate has cleared. **Defaults to false** — a bare `migrate()` only ever
   * expands, so a deploy never destroys data unless the operator asks for it.
   */
  applyContracts?: boolean;
  /**
   * Skip the migration lease that stops two replicas migrating at once. Only for a caller that
   * already guarantees a single runner (a dedicated deploy step); leaving it on is the safe default.
   */
  skipLock?: boolean;
  /** Page size for the generic executor's keyset scan. */
  batchSize?: number;
  ctx?: Context;
  onProgress?: (progress: MigrationProgress) => void;
  /**
   * Model schemas the generic executor needs to write correctly through a schema-aware backend.
   * `RepositoryManager.migrate` fills this from its own definitions.
   */
  models?: Record<string, { fields: FieldSpec[]; indexes: IndexSpec[] }>;
  /** Overrides the manager's declared value, for a migration run with no model definitions loaded. */
  minSupportedSchemaVersion?: number;
  /**
   * Contracts to give up, by migration name: what an earlier run left owed is recorded as done, and none of
   * its steps runs, now or later. For one that a later migration has overtaken (`CONTRACT_OVERTAKEN`), or
   * that is no longer wanted and holds a later one up (`PHASE_REORDER`). What is still wanted of it goes into
   * a new migration. A name that owes nothing is passed over, so the option can stay in a deploy script.
   */
  settleContracts?: readonly string[];
  /**
   * How to resume a page an earlier run was interrupted writing, when its op is not safe to apply
   * twice and the store couldn't commit the page with its resume marker (see `MigrationInterruptedError`).
   * `"reapply"` runs the page again; `"skip"` treats it as done. Unset, such a resume refuses.
   */
  interruptedPage?: "reapply" | "skip";
}

export interface MigrationProgress {
  migration: string;
  phase: Phase;
  op: MigrationOp;
  /** Records rewritten so far by this op (generic passes only; a native lowering reports its total). */
  rows: number;
}

/**
 * What a run did: `applied` and `skipped` list migration names; the other fields give the phase detail.
 */
export interface MigrationReport {
  applied: string[];
  skipped: string[];
  /** Migrations whose expand phase ran in this call. */
  expanded: string[];
  /** Migrations whose contract phase ran in this call. */
  contracted: string[];
  /** Contracts still withheld by the gate: reported here, never skipped silently. */
  deferred: DeferredContract[];
  /** Contracts the gate now permits, which `applyContracts` would run. Empty once they have run. */
  releasable: DeferredContract[];
  /** Contracts given up in this call (`MigrateOptions.settleContracts`), when there were any. */
  settled?: DeferredContract[];
}

/** A destructive change the gate is holding back, and exactly why. */
export interface DeferredContract {
  migration: string;
  /** The `schemaVersion` that must be reached — i.e. `migration.schemaVersion`. */
  gate: number;
  minSupported: number;
  ops: MigrationOp[];
  /** Human-readable, e.g. `"0012_fullname" drops User.name at schema version 7; minSupported is 5.` */
  reason: string;
  /**
   * The migration that owes this is no longer in the array passed to `migrate()`. What is owed comes
   * from the journal, which recorded it when the expand ran.
   */
  orphaned?: boolean;
}

export type MigrationWarningCode =
  | "CONTRACT_OVERTAKEN"
  | "COMPAT_WINDOW_OPEN"
  | "LEGACY_COLUMN_AUTHORITATIVE"
  | "RAW_SQL_NOT_PORTABLE"
  | "DEFERRED_CONTRACT_AGING"
  | "SCHEMA_STILL_DECLARED";

export type MigrationBlockerCode =
  | "STILL_DECLARED"
  | "CHECKSUM_DRIFT"
  | "VERSION_REGRESSION"
  | "SCHEMA_UNKNOWN"
  | "NARROWING_RETYPE"
  | "PHASE_REORDER"
  | "CONTRACT_OVERTAKEN"
  | "INVALID_SCHEMA_VERSION"
  | "JOURNAL_INCONSISTENT"
  | "UNRECOVERABLE_CONTRACT"
  | "ROLLBACK_REFUSED"
  | "ROLLBACK_INTERRUPTED";

export interface MigrationWarning {
  code: MigrationWarningCode;
  migration?: string;
  message: string;
}

export interface MigrationBlocker {
  code: MigrationBlockerCode;
  migration?: string;
  message: string;
}

/** One step a run would take, as reported by `plan()`. Reading only — nothing is executed. */
export interface PlanStep {
  migration: string;
  phase: Phase;
  op: MigrationOp;
  status: "pending" | "applied" | "deferred";
  lowering: "native" | "generic";
  /** The rendered native form (e.g. the SQL), for an operator to read. Never executed. */
  preview: string[];
}

/** The dry-run answer to "what will this deploy do, and what would it destroy?". */
export interface MigrationPlan {
  schema: { schemaVersion: number; minSupportedSchemaVersion: number };
  /** What the store currently records, or `null` on a greenfield database. */
  stored: { schemaVersion: number; minSupportedSchemaVersion: number } | null;
  steps: PlanStep[];
  deferred: DeferredContract[];
  /** What `applyContracts: true` would destroy right now. */
  releasable: DeferredContract[];
  /** What `settleContracts` would give up, when it names a contract that is owed. */
  settled?: DeferredContract[];
  warnings: MigrationWarning[];
  blockers: MigrationBlocker[];
}
