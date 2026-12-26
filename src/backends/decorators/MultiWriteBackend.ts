/**
 * Fan-out (dual-write) backend — the runtime half of a zero-downtime store migration.
 *
 * `multiWriteBackend({ primary, secondaries })` reads from `primary` but applies every write to
 * `primary` *and* each secondary. Point your app at it during a cutover so live traffic keeps the new
 * store in lock-step with the old one while `copyBackend` backfills the history; once the secondary is
 * verified, flip `primary` to it (and optionally drop the old one). It's a composable decorator like
 * `observe`/`PolicyBackend`: it mirrors the *primary's* read capabilities (its counts, aggregates, joins,
 * text and vector searches, `raw`), and exposes a fan-out write capability (patch/patchMany/upsert) only when *every*
 * backend supports it, so a fanned write is always consistent across stores.
 *
 * Consistency model: this is not a two-phase commit. `persist` flushes the primary first (the source
 * of truth for reads and the change feed), then each secondary. Under the default `"strict"` policy a
 * failing secondary rejects the operation — but the primary has already committed, so a secondary can
 * lag; re-run `copyBackend` (or a custom `onSecondaryError`) to reconcile. Interactive transactions
 * are intentionally not exposed (no cross-store 2PC); the manager falls back to write-batching, which
 * still fans out. Schema/DDL (`migrate`) and the raw escape hatch are per-store concerns — `raw` is
 * served by the primary only; provision each store through its own manager.
 */
import type {
  MigrationTargeting,
  Backend,
  FieldSpec,
  IndexSpec,
  MultiPatchingBackend,
  PatchOp,
  PatchingBackend,
  PendingQueue,
  PersistResult,
  SchemaAwareBackend,
  UpsertingBackend
} from "../../core/Backend.ts";
import { ProvisionWarning, isMultiPatching, isPatching, isProvisionWarning, isSchemaAware, isUpserting } from "../../core/Backend.ts";
import type { Context, JsonObject, Uuid } from "../../core/types.ts";
import type { ExpressionNode } from "../../core/QueryPlan.ts";
import { generateUuid } from "../../core/uuid.ts";
import { queueHolder } from "../../repository/storeQueue.ts";
import { isKeptFor, keepAlong, keptFor } from "../util/keptFlush.ts";
import { OPTIONAL_READS, passOn } from "./passOn.ts";

/** What `takePending` takes: each store's queue, the primary's first, and what the secondaries are owed. */
interface TakenQueues {
  queues: PendingQueue[];
  owed: Array<Array<PendingQueue | undefined>>;
}

/** Called for a secondary write that failed, when the policy isn't `"strict"`. */
export type SecondaryErrorHandler = (error: unknown, backend: Backend) => void;

export interface MultiWriteOptions {
  /** Reads, the change feed, and `raw` are served from here; writes go here first. */
  primary: Backend;
  /** Every write is also applied to these, in order, after the primary. */
  secondaries: Backend[];
  /**
   * How to treat a secondary write that throws. `"strict"` (default) re-throws, failing the operation
   * (the primary has already committed). A function is called per failure and the fan-out continues —
   * use it to log-and-tolerate a lagging secondary during a migration.
   */
  onSecondaryError?: "strict" | SecondaryErrorHandler;
}

/**
 * Build a dual-write backend over a `primary` and one or more `secondaries`. See the module doc for the
 * consistency model. Returns a plain `Backend` (plus the optional capabilities the set jointly supports).
 */
export function multiWriteBackend(options: MultiWriteOptions): Backend {
  const primary = options.primary;
  const secondaries = options.secondaries;
  const targets = [primary, ...secondaries];
  const strict = options.onSecondaryError === undefined || options.onSecondaryError === "strict";
  const onError = typeof options.onSecondaryError === "function" ? options.onSecondaryError : undefined;

  // Apply `run` to every secondary in order, honouring the error policy.
  const fanSecondary = async (run: (backend: Backend) => Promise<unknown>): Promise<void> => {
    for (const backend of secondaries) {
      try {
        await run(backend);
      } catch (error) {
        if (strict) throw error;
        onError?.(error, backend);
      }
    }
  };

  /** The secondaries' copies of flushes the primary couldn't begin and keeps on its own queue, for the next `persist()`. */
  let owed: Array<Array<PendingQueue | undefined>> = [];

  const wrapped: Backend & Partial<PatchingBackend & MultiPatchingBackend & UpsertingBackend & SchemaAwareBackend> = {
    // Reads mirror the primary; `transactions` is off — cross-store 2PC isn't offered.
    capabilities: { ...primary.capabilities, transactions: false, insertOnly: false }, // fan-out has no single "was it inserted" answer
    query: (plan, ctx) => primary.query(plan, ctx),
    queryUuids: (plan, ctx) => primary.queryUuids(plan, ctx),

    save: (model, record, ctx, dirty) => {
      // Fix the uuid once, up front, so every store keys the row identically; hand each secondary its
      // own shallow copy so one store's in-place stamping (e.g. a sync version) can't leak to another.
      // (The primary gets the record itself, which a check may still bring up to date: `queueCheck`.)
      // Every target gets the same `dirty` hint, so a scoped write on one store never diverges from
      // a full write on another.
      if (typeof record.uuid !== "string" || record.uuid.length === 0) record.uuid = generateUuid();
      const copies = secondaries.map(() => ({ ...record }));
      primary.save(model, record, ctx, dirty);
      secondaries.forEach((backend, i) => backend.save(model, copies[i]!, ctx, dirty));
    },
    // Each store judges a condition on its own copy, as it does a patch's filter. Where the flush depends on it,
    // the primary has judged for all: if it isn't met there, nothing reaches a secondary.
    remove: (model, record, ctx, where, unmet) => {
      primary.remove(model, { ...record }, ctx, where, unmet);
      for (const backend of secondaries) backend.remove(model, { ...record }, ctx, unmet === "fail" ? undefined : where);
    },
    persist: async (ctx): Promise<PersistResult> => {
      // Every store's queue is claimed now, in the call's first step, as the primary's is: a write queued
      // while the primary flushes (or put back by a transaction's commit) waits for the next persist
      // instead of reaching a secondary ahead of the primary. If the primary refuses the batch, the
      // secondaries' copies of it are dropped with it, unless the primary keeps it (`keptFlush.ts`).
      const claimed = [...owed, secondaries.map((backend) => backend.takePending?.())];
      owed = [];
      let result: PersistResult;
      const isKept = isKeptFor(wrapped); // (with the secondaries' copies: all of it was taken off the queue here)
      const flush = () => primary.persist(ctx);
      try {
        result = await (isKept ? keptFor(queueHolder(primary), flush) : flush()); // source of truth for the change feed
      } catch (error) {
        if (isKept) throw error;
        const forget = () => void (owed = owed.filter((batch) => !claimed.includes(batch)));
        if (keepAlong(error, forget)) owed = [...claimed, ...owed];
        throw error;
      }
      await fanSecondary((backend) => {
        const own = claimed.flatMap((batch) => batch[secondaries.indexOf(backend)] ?? []);
        if (own.length === 0 || !backend.restorePending) return backend.persist(ctx);
        // Flush exactly what was claimed: whatever was queued since goes back after the flush took it.
        const later = backend.takePending!();
        for (const queue of own.reverse()) backend.restorePending(queue); // each goes ahead of what is there
        const flushing = backend.persist(ctx);
        if (later !== undefined) backend.restorePending(later);
        return flushing;
      });
      return result;
    },

    // The change feed comes from the primary only — no double-emits from the secondaries.
    changes: (listener, ctx) => primary.changes(listener, ctx)
  };

  // Roll back a buffered unit of work across every store that batches one.
  if (targets.some((backend) => backend.discardPending)) {
    wrapped.discardPending = () => {
      owed = [];
      for (const backend of targets) backend.discardPending?.();
    };
  }

  // Move the queues out and back (`Backend.takePending`) only where every store can.
  if (targets.every((backend) => backend.takePending && backend.restorePending)) {
    wrapped.takePending = () => {
      const taken = targets.map((backend) => backend.takePending!());
      if (taken.every((queue) => queue !== undefined)) {
        const all: TakenQueues = { queues: taken as PendingQueue[], owed };
        owed = []; // the primary's part of it is among what was taken
        return all as unknown as PendingQueue;
      }
      // One store (a decorator over one that can't) couldn't: put back what the others gave.
      targets.forEach((backend, i) => {
        if (taken[i] !== undefined) backend.restorePending!(taken[i]);
      });
      return undefined;
    };
    wrapped.restorePending = (taken) => {
      const all = taken as unknown as TakenQueues;
      targets.forEach((backend, i) => backend.restorePending!(all.queues[i]!));
      owed = [...all.owed, ...owed];
    };
  }

  // Provision every schema-aware store (so a fresh secondary gets the tables/indexes before backfill).
  if (targets.some(isSchemaAware)) {
    wrapped.registerModel = (model: string, indexes: IndexSpec[], fields?: FieldSpec[]) => {
      const pending: Array<void | Promise<void>> = [];
      for (const backend of targets) if (isSchemaAware(backend)) pending.push(backend.registerModel(model, indexes, fields));
      return Promise.allSettled(pending).then((settled) => {
        const errors = settled.flatMap((each) => (each.status === "rejected" ? [each.reason as unknown] : []));
        // One store's warning (its model works) must not hide that another couldn't provision the model at all.
        const failed = errors.find((error) => !isProvisionWarning(error));
        if (failed !== undefined) throw failed;
        if (errors.length === 1) throw errors[0];
        if (errors.length) throw new ProvisionWarning(model, errors.map((error) => (error as Error).message).join("\n"));
      });
    };
  }

  // Read capabilities follow the primary (that's where reads resolve). `raw` is opaque and
  // backend-native: it can't be fanned to a differently-shaped secondary, so the primary serves it.
  passOn(wrapped, primary, OPTIONAL_READS);
  // What a `resave` changes, if anything, is between the primary and its server; and a flush the primary refuses for a check
  // reaches no secondary.
  passOn(wrapped, primary, ["resave", "queueCheck", "patchInTurn"]);

  // Write capabilities fan out — expose each only when *all* stores support it, so a fanned write can
  // never leave one store patched and another untouched (the Repository otherwise falls back to
  // save/remove, which already fan).
  // `every(isPatching)` guarantees every store has the method at runtime, but the guard's type doesn't
  // extend `Backend`, so it can't narrow the array — the `as` casts below are sound under that check.
  if (targets.every(isPatching)) {
    wrapped.patch = async (model: string, uuid: Uuid, ops: Record<string, PatchOp>, ctx: Context) => {
      const patched = await (primary as unknown as PatchingBackend).patch(model, uuid, ops, ctx);
      await fanSecondary((backend) => (backend as unknown as PatchingBackend).patch(model, uuid, ops, ctx));
      return patched;
    };
  }
  if (targets.every(isMultiPatching)) {
    wrapped.patchMany = async (model: string, where: ExpressionNode, ops: Record<string, PatchOp>, ctx: Context) => {
      const modified = await (primary as unknown as MultiPatchingBackend).patchMany(model, where, ops, ctx);
      await fanSecondary((backend) => (backend as unknown as MultiPatchingBackend).patchMany(model, where, ops, ctx));
      return modified; // the primary's count is authoritative
    };
  }
  if (targets.every(isUpserting)) {
    wrapped.upsert = async (model: string, where: ExpressionNode, set: JsonObject, setOnInsert: JsonObject, ctx: Context) => {
      const uuid = await (primary as unknown as UpsertingBackend).upsert(model, where, set, setOnInsert, ctx);
      await fanSecondary((backend) => (backend as unknown as UpsertingBackend).upsert(model, where, set, setOnInsert, ctx));
      return uuid;
    };
  }

  // A migration has to run on each store, through its own manager: running it here would migrate the
  // primary alone and leave every secondary on the old shape, silently diverging.
  (wrapped as Backend & MigrationTargeting).migrationTarget = () => {
    throw new Error(
      "Migrations can't run through a multi-write backend: they would reach the primary only. Migrate each store through its own manager."
    );
  };
  return wrapped;
}
