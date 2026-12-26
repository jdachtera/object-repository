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
import type { Backend, IndexSpec, MigrationTargeting, PersistResult, SchemaAwareBackend } from "../../core/Backend.ts";
import { isSchemaAware } from "../../core/Backend.ts";
import { notify } from "../../core/notify.ts";
import { passOn } from "./passOn.ts";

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
    notify(() => options.onOperation?.(event));
    if (options.slowThresholdMs !== undefined && event.durationMs >= options.slowThresholdMs) {
      notify(() => options.onSlowQuery?.(event));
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

  /** A result's magnitude: rows read, or records counted or patched; none where the store couldn't (`null`). */
  const magnitude = (value: unknown): number | undefined =>
    Array.isArray(value) ? value.length : typeof value === "number" ? value : value === null ? 0 : undefined;

  // Core surface — always present.
  const wrapped: Backend & Partial<SchemaAwareBackend> & MigrationTargeting = {
    capabilities: backend.capabilities,
    query: (plan, ctx) => timed("query", plan.model, magnitude, () => backend.query(plan, ctx)),
    queryUuids: (plan, ctx) => timed("queryUuids", plan.model, magnitude, () => backend.queryUuids(plan, ctx)),
    save: (model, record, ctx, dirty, insert) => backend.save(model, record, ctx, dirty, insert),
    remove: (model, record, ctx, where, unmet) => backend.remove(model, record, ctx, where, unmet),
    persist: (ctx) => timed("persist", undefined, (r: PersistResult) => r.saved.length + r.removed.length, () => backend.persist(ctx)),
    changes: (listener, ctx) => backend.changes(listener, ctx),
    migrationTarget: () => backend
  };

  if (backend.discardPending) wrapped.discardPending = () => backend.discardPending!();
  if (backend.takePending && backend.restorePending) {
    wrapped.takePending = () => backend.takePending!();
    wrapped.restorePending = (taken) => backend.restorePending!(taken);
  }
  if (isSchemaAware(backend)) {
    const inner = backend;
    wrapped.registerModel = (model: string, indexes: IndexSpec[], fields) => inner.registerModel(model, indexes, fields);
  }
  // Optional capabilities: each is there exactly while the inner backend has it, so push-down is preserved.
  passOn(wrapped, backend, [
    "resave", "queueCheck", "patchInTurn", "queueRewrite", "rewritesPerPersist", "rewritesApart", "compilesRelated", "textScoresSpanTable",
    "textMatchesAny", "hiddenFields", "migrationApplied"
  ]);
  passOn(wrapped, backend, Object.keys(TIMED) as (keyof typeof TIMED)[], (name, method) => (...args: unknown[]) => {
    const { operation, model } = TIMED[name];
    const rows = name === "transaction" ? () => undefined : magnitude; // its callback's own result
    return timed(operation, model(args[0]), rows, () => (method as (...args: unknown[]) => Promise<unknown>)(...args));
  });

  return wrapped;
}

const ofPlan = (plan: unknown) => (plan as { model: string }).model;
const named = (model: unknown) => model as string;
const none = () => undefined;

/** The optional methods that are timed: as which operation, and which model its first argument names. */
const TIMED = {
  count: { operation: "count", model: ofPlan },
  aggregate: { operation: "aggregate", model: ofPlan },
  window: { operation: "window", model: ofPlan },
  join: { operation: "query", model: ofPlan },
  recurse: { operation: "query", model: ofPlan },
  textSearch: { operation: "query", model: ofPlan },
  vectorSearch: { operation: "query", model: ofPlan },
  patch: { operation: "patch", model: named },
  patchMany: { operation: "patchMany", model: named },
  upsert: { operation: "upsert", model: named },
  raw: { operation: "raw", model: none },
  transaction: { operation: "transaction", model: none }
} as const satisfies Record<string, { operation: Operation; model: (first: unknown) => string | undefined }>;
