/**
 * Observability as a composable, capability-preserving backend decorator (ARCHITECTURE.md §2–3).
 *
 * `observe(backend, options)` wraps any backend so every asynchronous operation it performs — reads,
 * counts, aggregates, the persist flush, patches/upserts, raw queries, transactions, migrations —
 * reports its duration and outcome to `onOperation` (and to `onSlowQuery` when it crosses a
 * threshold). It is the tracing companion to `PolicyBackend`/`HooksBackend`: drop it anywhere in the
 * stack and it observes exactly the operations that cross that seam.
 *
 * Unlike a fixed decorator class, this **mirrors the inner backend's capabilities exactly** — it only
 * exposes `count`/`aggregate`/`patch`/`upsert`/`raw`/`transaction` when the inner does, so
 * wrapping never downgrades push-down (the `isCounting`/`isAggregating`/… probes still see the truth).
 * Synchronous queue ops (`save`/`remove`) and the change feed pass straight through untimed; the write
 * cost surfaces on `persist`.
 */
import type {
  MigrationTargeting,
  AggregatingBackend,
  WindowingBackend,
  Backend,
  CountingBackend,
  IndexSpec,
  MultiPatchingBackend,
  PatchOp,
  PatchingBackend,
  PersistResult,
  RawQueryable,
  RelatedPushdownBackend,
  RecursingBackend,
  JoiningBackend,
  SchemaAwareBackend,
  TextSearchingBackend,
  TextSearchOptions,
  VectorSearch,
  VectorSearchingBackend,
  TransactionalBackend,
  UpsertingBackend
} from "../../core/Backend.ts";
import {
  isWindowing,
  isAggregating,
  isCounting,
  isMultiPatching,
  isPatching,
  isRawQueryable,
  isRelatedPushdown,
  isRecursing,
  isJoining,
  isSchemaAware,
  isTextSearching,
  isVectorSearching,
  isTransactional,
  isUpserting
} from "../../core/Backend.ts";
import type { Context, JsonObject, Uuid } from "../../core/types.ts";
import type { AggregatePlan, ExpressionNode, QueryPlan, WindowPlan } from "../../core/QueryPlan.ts";

/** The backend operation an `OperationEvent` describes. */
export type Operation =
  | "query"
  | "queryUuids"
  | "count"
  | "aggregate"
  | "window"
  | "persist"
  | "patch"
  | "patchMany"
  | "upsert"
  | "raw"
  | "transaction";

/** One observed operation: what ran, how long it took, and whether it succeeded. */
export interface OperationEvent {
  operation: Operation;
  /** The model touched, when the operation names one (absent for `raw`/`transaction`). */
  model?: string;
  /** Wall-clock duration in milliseconds. */
  durationMs: number;
  /** False if the operation threw (the error is then in `error`, and it is re-thrown). */
  ok: boolean;
  error?: unknown;
  /** A rough result magnitude: row count for reads, changed-record count for `persist`, etc. */
  rows?: number;
}

export interface ObservabilityOptions {
  /** Called after every instrumented operation (success or failure). */
  onOperation?(event: OperationEvent): void;
  /** Operations at or beyond this many milliseconds also fire `onSlowQuery`. */
  slowThresholdMs?: number;
  /** Called for operations that reach `slowThresholdMs` (in addition to `onOperation`). */
  onSlowQuery?(event: OperationEvent): void;
  /** Monotonic clock in ms; injected for tests. Defaults to `performance.now()` when available. */
  now?(): number;
}

const defaultNow: () => number =
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? () => performance.now()
    : () => Date.now();

/** Wrap `backend`, reporting the timing/outcome of every async operation, preserving its capabilities. */
export function observe(backend: Backend, options: ObservabilityOptions = {}): Backend {
  const now = options.now ?? defaultNow;

  const report = (operation: Operation, model: string | undefined, start: number, ok: boolean, rows?: number, error?: unknown): void => {
    const event: OperationEvent = { operation, model, durationMs: now() - start, ok, rows, error };
    options.onOperation?.(event);
    if (options.slowThresholdMs !== undefined && event.durationMs >= options.slowThresholdMs) {
      options.onSlowQuery?.(event);
    }
  };

  /** Time an async operation, emit its event (with a derived row count), and re-throw on failure. */
  const timed = async <T>(operation: Operation, model: string | undefined, rowsOf: (result: T) => number | undefined, run: () => Promise<T>): Promise<T> => {
    const start = now();
    try {
      const result = await run();
      report(operation, model, start, true, rowsOf(result));
      return result;
    } catch (error) {
      report(operation, model, start, false, undefined, error);
      throw error;
    }
  };

  const len = (value: unknown): number | undefined => (Array.isArray(value) ? value.length : undefined);

  // Core surface — always present.
  const wrapped: Backend & Partial<
    CountingBackend & AggregatingBackend & WindowingBackend & PatchingBackend & MultiPatchingBackend & UpsertingBackend & RawQueryable & TransactionalBackend & SchemaAwareBackend
  > = {
    capabilities: backend.capabilities,
    query: (plan, ctx) => timed("query", plan.model, len, () => backend.query(plan, ctx)),
    queryUuids: (plan, ctx) => timed("queryUuids", plan.model, len, () => backend.queryUuids(plan, ctx)),
    save: (model, record, ctx, dirty, insert) => backend.save(model, record, ctx, dirty, insert),
    remove: (model, record, ctx) => backend.remove(model, record, ctx),
    persist: (ctx) => timed("persist", undefined, (r: PersistResult) => r.saved.length + r.removed.length, () => backend.persist(ctx)),
    changes: (listener, ctx) => backend.changes(listener, ctx)
  };

  if (backend.discardPending) wrapped.discardPending = () => backend.discardPending!();
  if (backend.takePending && backend.restorePending) {
    wrapped.takePending = () => backend.takePending!();
    wrapped.restorePending = (taken) => backend.restorePending!(taken);
  }
  (wrapped as Backend & MigrationTargeting).migrationTarget = () => backend;

  // The fields an access policy beneath hides, for a `BackendAdapter` above (see `PolicyBackend.hiddenFields`).
  const hidden = (backend as { hiddenFields?: (model: string, ctx: Context) => ReadonlySet<string> | null }).hiddenFields;
  if (typeof hidden === "function") {
    (wrapped as { hiddenFields?: unknown }).hiddenFields = (model: string, ctx: Context) => hidden.call(backend, model, ctx);
  }
  // Optional capabilities: expose each only when the inner backend has it, so push-down is preserved.
  if (isSchemaAware(backend)) {
    const inner = backend;
    wrapped.registerModel = (model: string, indexes: IndexSpec[], fields) => inner.registerModel(model, indexes, fields);
  }
  if (isCounting(backend)) {
    const inner = backend;
    wrapped.count = (plan: QueryPlan, ctx: Context) => timed("count", plan.model, (n: number) => n, () => inner.count(plan, ctx));
  }
  if (isRelatedPushdown(backend)) {
    // Timing changes no result: a semi-join may still run inside the store.
    const inner = backend;
    (wrapped as Partial<RelatedPushdownBackend>).compilesRelated = (plan: QueryPlan, kind: "query" | "count") => inner.compilesRelated(plan, kind);
  }
  if (isJoining(backend)) {
    const inner = backend;
    (wrapped as Partial<JoiningBackend>).join = (left: QueryPlan, right: QueryPlan, on: { local: string; remote: string }, kind: "inner" | "left", ctx: Context) =>
      timed("query", left.model, (hits: unknown[] | null) => hits?.length ?? 0, () => inner.join(left, right, on, kind, ctx));
  }
  if (isRecursing(backend)) {
    const inner = backend;
    (wrapped as Partial<RecursingBackend>).recurse = (plan: QueryPlan, step: Parameters<RecursingBackend["recurse"]>[1], ctx: Context) =>
      timed("query", plan.model, (hits: unknown[] | null) => hits?.length ?? 0, () => inner.recurse(plan, step, ctx));
  }
  if (isTextSearching(backend)) {
    const inner = backend;
    (wrapped as Partial<TextSearchingBackend>).textSearch = (plan: QueryPlan, index: string, query: string, ctx: Context, options?: TextSearchOptions) =>
      timed("query", plan.model, (hits: unknown[] | null) => hits?.length ?? 0, () => inner.textSearch(plan, index, query, ctx, options));
  }
  if (isTextSearching(backend) && backend.textScoresSpanTable) {
    Object.defineProperty(wrapped, "textScoresSpanTable", { value: true, enumerable: true });
  }
  if (isVectorSearching(backend)) {
    const inner = backend;
    (wrapped as Partial<VectorSearchingBackend>).vectorSearch = (plan: QueryPlan, search: VectorSearch, ctx: Context) =>
      timed("query", plan.model, (hits: unknown[] | null) => hits?.length ?? 0, () => inner.vectorSearch(plan, search, ctx));
  }
  if (isAggregating(backend)) {
    const inner = backend;
    wrapped.aggregate = (plan: AggregatePlan, ctx: Context) => timed("aggregate", plan.model, len, () => inner.aggregate(plan, ctx));
  }
  if (isWindowing(backend)) {
    const inner = backend;
    wrapped.window = (plan: WindowPlan, ctx: Context) => timed("window", plan.model, (rows: JsonObject[] | null) => rows?.length ?? 0, () => inner.window(plan, ctx));
  }
  if (isPatching(backend)) {
    const inner = backend;
    wrapped.patch = (model: string, uuid: Uuid, ops: Record<string, PatchOp>, ctx: Context) =>
      timed("patch", model, () => undefined, () => inner.patch(model, uuid, ops, ctx));
  }
  if (isMultiPatching(backend)) {
    const inner = backend;
    wrapped.patchMany = (model: string, where: ExpressionNode, ops: Record<string, PatchOp>, ctx: Context) =>
      timed("patchMany", model, (n: number) => n, () => inner.patchMany(model, where, ops, ctx));
  }
  if (isUpserting(backend)) {
    const inner = backend;
    wrapped.upsert = (model: string, where: ExpressionNode, set: JsonObject, setOnInsert: JsonObject, ctx: Context) =>
      timed("upsert", model, () => undefined, () => inner.upsert(model, where, set, setOnInsert, ctx));
  }
  if (isRawQueryable(backend)) {
    const inner = backend;
    wrapped.raw = (query: unknown, ctx: Context) => timed("raw", undefined, len, () => inner.raw(query, ctx));
  }
  if (isTransactional(backend)) {
    const inner = backend;
    wrapped.transaction = <T>(fn: (tx: Backend) => Promise<T>, ctx: Context) =>
      timed("transaction", undefined, () => undefined, () => inner.transaction(fn, ctx));
  }

  return wrapped;
}
