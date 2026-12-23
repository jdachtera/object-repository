/**
 * The runner: the version gate, the per-phase state machine, and dispatch between a backend's native
 * lowering and the portable reference executor.
 *
 * The gate is one predicate — `migration.schemaVersion === undefined || minSupported >= schemaVersion`
 * — applied to a migration's *contract* half only. Expands always run. That asymmetry is the whole
 * feature: shipping a migration and destroying the shape it replaced are two separate, deliberate acts,
 * usually separated by however long it takes every old build and every offline client to go away.
 *
 * `applyContracts` defaults to **false**, so a bare `migrate()` in a deploy script can only ever add.
 * Contracts whose gate has cleared are reported as `releasable` and wait for someone to say so.
 */
import { withDerivedFields } from "../repository/derived.ts";
import type { Backend, FieldSpec, IndexSpec, TransactionalBackend } from "../core/Backend.ts";
import { isMigrationLowering, isMigrationObserving, isModelProbing, isSchemaAware, isTransactional, migrationTarget } from "../core/Backend.ts";
import type { Context } from "../core/types.ts";
import { SYSTEM_CONTEXT } from "../core/types.ts";
import { generateUuid } from "../core/uuid.ts";
import {
  applyOp,
  assertUniqueBuildable,
  clearForField,
  clearForRename,
  isColumnar,
  liveFields,
  reappliesSafely,
  type ExecuteOptions
} from "./execute.ts";
import { MigrationBlockedError, MigrationInterruptedError, SchemaVersionError } from "./errors.ts";
import {
  acquireLock,
  BackendJournal,
  indexRows,
  MigrationLockedError,
  validateMigrationNames,
  type JournalRow,
  type Lease,
  type MigrationJournal,
  type SchemaState
} from "./journal.ts";
import { downOps, isWidening, withFills, withStoredPredicates, type Layouts } from "./ops.ts";
import { namedPaths } from "../expressions/names.ts";
import { everything, pageByUuid } from "./paging.ts";
import { isOver, renameInIndex } from "../backends/util/indexFields.ts";
import {
  decodeRollback,
  destroysInWholePass,
  encodeFills,
  encodeResume,
  encodeRollback,
  evaluateMigrations,
  SETTLED,
  type EvaluateOptions,
  type MigrationDecision,
  type ResumePoint
} from "./evaluate.ts";
import type {
  MigrationBlocker,
  MigrateOptions,
  Migration,
  MigrationOp,
  MigrationReport,
  Phase
} from "./types.ts";

export { MigrationLockedError };

export interface RunnerOptions extends MigrateOptions {
  /** Identifies this runner in the lease row. Defaults to a fresh id per call. */
  lockOwner?: string;
  /** The build's declared schema version. `0` means ungated. */
  schemaVersion?: number;
  /** Supplied for tests; defaults to the wall clock. */
  now?: () => number;

  /**
   * Called as soon as each migration's `down` has run and its journal rows are gone — so a caller can
   * react to a rollback that fails part-way, for the migrations it did revert.
   */
  onRolledBack?: (migration: Migration) => void | Promise<void>;
  /** Overrides the journal implementation (the SQL backends supply their own table-backed one). */
  journal?: MigrationJournal;
}

const DEFAULT_BATCH = 500;

export { gateOpen } from "./evaluate.ts";

/**
 * Apply every migration that hasn't run yet.
 *
 * Expands apply immediately. A contract applies only when its gate has cleared *and* the caller passed
 * `applyContracts`. Everything withheld comes back in the report, never silently skipped.
 */
export async function runMigrations(
  backend: Backend,
  migrations: Migration[],
  options: RunnerOptions = {}
): Promise<MigrationReport> {
  assertUniqueNames(migrations);
  const store = migrationTarget(backend);
  assertCanDiscard(store, "migrate()");
  const ctx = options.ctx ?? SYSTEM_CONTEXT;
  const now = options.now ?? Date.now;
  const journal = options.journal ?? new BackendJournal(store, ctx);

  const models = { ...(options.models ?? {}) }; // followed as ops run; the caller's copy is untouched
  // The backend itself (a sync layer over the store) hears about each phase applied to the store.
  const observer = backend !== store && isMigrationObserving(backend) ? backend : undefined;
  return withLease(store, ctx, now, { ...options, models }, (lease, registrations) =>
    applyAll(store, migrations, { ...options, models, columnar: isColumnar(store), ctx, now, journal, lease, ...registrations, observer })
  );
}

/** Whether a phase runs inside one of the store's own transactions (else it is flushed page by page). */
function phasesAreTransactional(store: Backend): store is Backend & TransactionalBackend {
  return isTransactional(store) && store.capabilities.transactions && store.capabilities.transactionalDdl !== false;
}

/**
 * Refuse a store that runs phases page by page but can't drop its queue (`Backend.discardPending`): a
 * page that failed half-queued would be committed by the next persist anyone issues — the lease
 * release's, or the application's — and applied again by the rerun.
 */
function assertCanDiscard(store: Backend, what: string): void {
  if (phasesAreTransactional(store) || typeof store.discardPending === "function") return;
  throw new Error(
    `${what} needs a store that can drop queued writes (\`discardPending\`) when it has no interactive \`transaction()\`: without it, a page that failed half-written would be committed by the next persist. Implement discardPending on the backend.`
  );
}

/**
 * Hold the lease for the duration of `body`.
 *
 * On failure, whatever the body left queued is discarded first: the release's own persist (on a store
 * without native leases) would otherwise commit it. And a release that fails never masks the error
 * that got us here.
 */
async function withLease<T>(
  backend: Backend,
  ctx: Context,
  now: () => number,
  options: RunnerOptions,
  body: (lease: Lease | null, registrations: Registrations) => Promise<T>
): Promise<T> {
  const lease = options.skipLock ? null : await acquireLock(backend, ctx, now, options.lockOwner ?? generateUuid());
  if (!options.skipLock && !lease) {
    throw new MigrationLockedError(
      "Another process is already migrating this store. Run migrations from one place — a deploy step, not application startup."
    );
  }

  let failed = false;
  const registrations: Registrations = { declared: { ...options.models }, registered: new Set(), built: new Set(), withheld: new Set() };
  // Renewed on a timer as well as between pages: one long statement must not let the lease lapse.
  const stopKeepAlive = lease?.keepAlive() ?? (() => {});
  try {
    return await body(lease, registrations);
  } catch (error) {
    failed = true;
    backend.discardPending?.();
    throw error;
  } finally {
    // On a transactional store `registered` holds only what committed phases registered: a failed
    // phase's registration was made in its rolled-back scope and never reached this backend, and
    // re-registering it here would re-provision the very columns the rollback just removed.
    await restoreRegistrations(backend, registrations, options, failed);
    stopKeepAlive();
    try {
      await lease?.release();
    } catch (releaseError) {
      if (!failed) throw releaseError; // eslint-disable-line no-unsafe-finally
    }
  }
}

/**
 * The body of a run, once the lease is held.
 *
 * Two passes. The first decides everything and collects every refusal; only if there are none does the
 * second touch the store. A refusal found halfway through would arrive after the migrations before it
 * had already run — including, possibly, the very contract it was meant to stop.
 */
async function applyAll(
  backend: Backend,
  migrations: Migration[],
  options: Running
): Promise<MigrationReport> {
  const { now, journal } = options;
  const state = await resolveVersions(journal, options);

  const rows = indexRows(await journal.load());
  const { decisions, blockers, unfilled } = await evaluateMigrations(
    migrations,
    rows,
    state.minSupportedSchemaVersion,
    options.applyContracts ?? false,
    options.models,
    isColumnar(backend),
    evaluateOptions(backend, state.stored, options)
  );
  if (blockers.length) throw new MigrationBlockedError(blockers);
  for (const index of uniqueIndexesOf(decisions.flatMap(({ owed, contract }) => (contract === "settled" ? [] : owed)))) options.withheld.add(index);

  const report: MigrationReport = {
    applied: [],
    skipped: [],
    expanded: [],
    contracted: [],
    deferred: [],
    releasable: []
  };

  // The fills to run once every phase has: an earlier run's unfinished ones, then this run's. `since`: the ops
  // applied after the phase they belong to.
  const fills = unfilled.map((entry) => ({ ...entry, since: [] as MigrationOp[] }));
  /** Run one half of a migration up to its fills, and journal it as applied together with `owed`. */
  const apply = async (
    decision: MigrationDecision,
    phase: Phase,
    ops: MigrationOp[],
    resume: ResumePoint | null,
    owed: () => JournalRow[] = () => []
  ): Promise<void> => {
    const { migration, bodyHash } = decision;
    const steps = ops.filter((op) => op.kind !== "fillIndex"); // the rest come last (`withFills`)
    const filling = steps.length < ops.length ? { op: steps.length, after: null } : null;
    let applied: JournalRow | undefined;
    await runPhase(backend, migration, steps, phase, { ...options, later: decision.later[phase] }, {
      resume,
      progress: (point) => row(migration, phase, "pending", ops, bodyHash, now(), encodeResume(point)),
      done: () => [(applied = row(migration, phase, "applied", ops, bodyHash, now(), filling && encodeFills(filling))), ...owed()]
    });
    for (const { since } of fills) since.push(...ops);
    if (filling) fills.push({ row: applied!, resume: filling, since: [] });
    await options.observer?.migrationApplied(ops, options.ctx);
  };

  for (const decision of decisions) {
    const { migration, bodyHash } = decision;

    if (decision.expand) {
      // The expand's completion and what the contract half owes are recorded together, with the
      // phase's own writes where the store allows: that debt has to outlive this source file being
      // edited, reordered or deleted, so it must never be lost between two separate writes.
      await apply(decision, "expand", decision.expand, decision.expandResume, () => [
        decision.owed.length
          ? row(migration, "contract", "pending", decision.owed, bodyHash, now())
          : row(migration, "contract", "applied", [], bodyHash, now())
      ]);
      report.expanded.push(migration.name);
      report.applied.push(migration.name);
      if (decision.whole && destroysInWholePass(decision.expand)) report.contracted.push(migration.name);
    } else if (decision.contract === "none" && !decision.orphaned) {
      report.skipped.push(migration.name);
    }

    switch (decision.contract) {
      case "none":
        break;
      case "deferred":
        report.deferred.push(decision.outstanding!);
        break;
      case "releasable":
        report.releasable.push(decision.outstanding!);
        break;
      case "run":
        await apply(decision, "contract", decision.owed, decision.contractResume);
        report.contracted.push(migration.name);
        if (!report.applied.includes(migration.name)) report.applied.push(migration.name);
        break;
      case "settled":
        await options.lease?.renew(true);
        await journal.write(row(migration, "contract", "applied", [], bodyHash, now(), SETTLED));
        (report.settled ??= []).push(decision.outstanding!);
        break;
    }
  }

  // The declared version is always recorded — it's what catches an older build being run against a
  // newer store. The *floor*, though, only rises when contracts have actually been released against
  // it, so a fat-fingered environment variable that nothing acted on leaves no trace to live with.
  const storedFloor = state.stored?.minSupportedSchemaVersion ?? 0;
  await journal.writeSchemaState({
    schemaVersion: Math.max(state.schemaVersion, state.stored?.schemaVersion ?? 0),
    minSupportedSchemaVersion: report.contracted.length
      ? Math.max(storedFloor, state.minSupportedSchemaVersion)
      : storedFloor
  });

  // Last, so that one that can't be finished holds up no migration, the one that drops its index among them.
  for (const { row: applied, resume, since } of fills) await runFills(backend, applied, resume, since, options);
  return report;
}

/** What the pre-flight needs of the options and the store: the same for a run and its plan. */
export function evaluateOptions(backend: Backend, stored: SchemaState | null, options: RunnerOptions): EvaluateOptions {
  return {
    settle: options.settleContracts ?? [],
    ...(stored ? {} : { unused: (models: string[]) => holdsNothing(backend, models, options.ctx ?? SYSTEM_CONTEXT) })
  };
}

async function holdsNothing(backend: Backend, models: string[], ctx: Context): Promise<boolean> {
  for (const model of models) {
    if (isModelProbing(backend) && !(await backend.hasModel(model))) continue;
    try {
      for await (const page of pageByUuid(backend, model, everything(), 1, ctx, null, ["uuid"])) if (page.rows.length) return false;
    } catch {
      return false; // a table by that name which isn't the library's: not to be called empty
    }
  }
  return true;
}

/** Revert the most recently applied migrations that declare a `down`. */
export async function rollbackMigrations(
  backend: Backend,
  migrations: Migration[],
  count = 1,
  options: RunnerOptions = {}
): Promise<MigrationReport> {
  assertUniqueNames(migrations);
  const store = migrationTarget(backend);
  assertCanDiscard(store, "rollback()");
  const ctx = options.ctx ?? SYSTEM_CONTEXT;
  const now = options.now ?? Date.now;
  const journal = options.journal ?? new BackendJournal(store, ctx);
  // A rollback rewrites the store exactly as a run does, so it takes the same lease: a rollback racing
  // a deploy's migrate would otherwise interleave with it.
  const models = { ...(options.models ?? {}) };
  return withLease(store, ctx, now, { ...options, models }, (lease, registrations) =>
    rollbackAll(store, migrations, count, { ...options, models, columnar: isColumnar(store), ctx, now, journal, lease, ...registrations })
  );
}

/**
 * The body of a rollback, once the lease is held.
 *
 * The targets are the `count` most recently applied migrations — exactly those, in that order. One
 * that can't be reverted safely refuses the whole rollback before anything runs. Skipping past it
 * would revert an *older* migration instead, underneath a newer one that may depend on it.
 */
async function rollbackAll(backend: Backend, migrations: Migration[], count: number, options: Running): Promise<MigrationReport> {
  const rows = await options.journal.load();
  const report: MigrationReport = { applied: [], skipped: [], expanded: [], contracted: [], deferred: [], releasable: [] };
  const byName = new Map(migrations.map((migration) => [migration.name, migration]));
  const position = new Map(migrations.map((migration, index) => [migration.name, index]));

  // Newest first, by the store's own history: declaration order can have been reshuffled since. Rows
  // written within the same millisecond tie on `appliedAt`, so declaration order breaks the tie —
  // never the reverse, which would pick the oldest of a batch applied together.
  const targets = rows
    .filter((row) => row.status === "applied" && row.phase === "expand")
    .sort((a, b) => b.appliedAt - a.appliedAt || (position.get(b.name) ?? -1) - (position.get(a.name) ?? -1))
    .slice(0, count);

  const blockers: MigrationBlocker[] = [];
  for (const target of targets) {
    const refusal = rollbackRefusal(target, byName.get(target.name), rows) ?? (await narrowedByDown(target, byName.get(target.name)!));
    if (refusal) blockers.push({ code: "ROLLBACK_REFUSED", migration: target.name, message: refusal });
  }
  if (blockers.length) throw new MigrationBlockedError(blockers);

  // What each `down` leaves still to run, as in a run: those after it, and the contracts other migrations owe.
  // (One that throws does so again in its turn, once the ones before it are reverted.)
  const downs = await Promise.all(targets.map((target) => downOps(byName.get(target.name)!).catch(() => [])));
  const owed = rows.filter((row) => row.phase === "contract" && row.status === "pending").flatMap((row) => row.ops);
  for (const index of uniqueIndexesOf(owed)) options.withheld.add(index);
  for (const [index, target] of targets.entries()) {
    const migration = byName.get(target.name)!;
    const later = [...downs.slice(index + 1).flat(), ...owed];
    const ops = withFills(await downOps(migration), "expand", later, options.models ?? {}, isColumnar(backend));
    // The resume point lives on the expand row being undone, so an interrupted rollback continues where
    // it stopped instead of reverting reverted pages again — and a run meanwhile refuses to treat the
    // half-reverted migration as applied.
    await runPhase(backend, migration, ops, "expand", { ...options, later }, {
      resume: decodeRollback(target.cursor),
      progress: (point) => ({ ...target, cursor: encodeRollback(point) }),
      done: () => [],
      // Contract first: interrupted between the two, the journal still reads as a valid state (an
      // expand whose contract is owed) rather than a contract with no expand, which is refused.
      forget: [
        { name: migration.name, phase: "contract" },
        { name: migration.name, phase: "expand" }
      ]
    });
    report.applied.push(migration.name);
    await options.onRolledBack?.(migration);
  }

  return report;
}

/** Why rolling back this applied migration would be unsafe, or `null` if it can be. */
function rollbackRefusal(
  expand: JournalRow,
  migration: Migration | undefined,
  rows: JournalRow[]
): string | null {
  const name = JSON.stringify(expand.name);
  if (!migration) return `${name} is the most recently applied migration but is not declared, so its \`down\` is unknown.`;
  if (!migration.down) return `${name} declares no \`down\`.`;
  const contract = rows.find((row) => row.name === expand.name && row.phase === "contract");
  if (contract?.status === "pending" && contract.ops.length) {
    // Mid-window, the legacy field is the authoritative copy: a `down` reversing the rename would
    // copy the new build's stale mirror over what older builds have been writing.
    return `${name} is mid-window — its contract hasn't run, and the legacy field still holds the authoritative values. Roll forward instead, or release the contract first.`;
  }
  if (contract?.cursor === SETTLED) {
    // For a rename that means the same; and `down` was written to undo steps that never ran.
    return `${name} had its contract given up (settleContracts), so its \`down\` would undo steps that never ran. Roll forward instead.`;
  }
  // If what ran destroyed data, `down` can restore the schema but not the values: it would hand back
  // an empty column. (A rename's drop is exempt — its values live on under the new name.)
  if (rows.some((row) => row.name === expand.name && row.status === "applied" && destroysData(row.ops))) {
    return `${name} destroyed data its \`down\` can't restore.`;
  }
  return null;
}

/** What a run did to the store's registrations, for `restoreRegistrations`. Indexes are named `model\0name`. */
interface Registrations {
  /** The models a pass registered with a reduced index set. */
  registered: Set<string>;
  /** Unique indexes an op of this run has built: see `ExecuteOptions.built`. */
  built: Set<string>;
  /** Unique indexes a contract owes, which are that contract's to build (`WindowState.isWithheld`). */
  withheld: Set<string>;
  /** The models as the application declares them, before the run's steps change `options.models` (`followLayout`). */
  declared: Readonly<Layouts>;
}

/**
 * The indexes of `indexes` that can be built on `model` as the run has left it: not one that reads a field a step has
 * dropped. A SQL store would build that over the value it keeps in JSON of a field without a column, and the index would
 * stay, under the declared one's name, once a later step has added the field again.
 */
function withoutDropped(model: string, indexes: readonly IndexSpec[], { declared }: Registrations, models: Layouts | undefined): IndexSpec[] {
  const now = new Set((models?.[model]?.fields ?? []).map(({ name }) => name));
  const dropped = new Set((declared[model]?.fields ?? []).map(({ name }) => name).filter((name) => !now.has(name)));
  const read = (index: IndexSpec) => [...index.fields.map(({ path }) => path), ...namedPaths(index.where)];
  return dropped.size ? indexes.filter((index) => !read(index).some((path) => dropped.has(path.split(".")[0]!))) : [...indexes];
}

const uniqueIndexesOf = (ops: MigrationOp[]): string[] =>
  ops.flatMap((op) => (op.kind === "addIndex" && op.index.unique ? [`${op.model}\0${op.index.name}`] : []));

/**
 * Why this `down` can't undo a retype, or `null`: the narrower type may not hold what has been written since, a
 * retype back from `json` isn't what `text` was, and a SQL column would stay as wide as it is. (One an earlier
 * release began is left to finish: nothing else could.)
 */
async function narrowedByDown(expand: JournalRow, migration: Migration): Promise<string | null> {
  if (decodeRollback(expand.cursor)) return null;
  const ops = await downOps(migration).catch((): MigrationOp[] => []); // one that throws fails in its turn
  const narrowed = ops.find((op): op is Extract<MigrationOp, { kind: "retypeField" }> => op.kind === "retypeField" && !isWidening(op.from, op.to));
  return narrowed
    ? `The \`down\` of ${JSON.stringify(expand.name)} narrows ${narrowed.model}.${narrowed.field} from ${narrowed.from} to ${narrowed.to}, which loses values. Roll forward instead: add a new field of the new type and convert the values with a transform.`
    : null;
}

/** The runner's options once resolved, plus the lease it holds. */
type Running = RunnerOptions & Registrations & {
  ctx: Context;
  now: () => number;
  journal: MigrationJournal;
  lease: Lease | null;
  /** Whether an index goes and is renamed with its column (`isColumnar`). */
  columnar: boolean;
  /** The ops of the phases still to run after this one (`MigrationDecision.later`). */
  later?: readonly MigrationOp[];
  /** Told of each phase once it is applied (`MigrationObservingBackend`). */
  observer?: { migrationApplied(ops: MigrationOp[], ctx: Context): Promise<void> };
};

/**
 * Give every model a pass registered with a reduced index set its full registration back, so the
 * store enforces its unique constraints again. As when a build is provisioned, a unique index its contract
 * still owes is left out: an older build may write what it would refuse, and one that can't be built over
 * the duplicates it is waiting for would leave this process without the model. The run's outcome stands
 * whatever comes of it.
 *
 * After a failed run the store stands part-way, short of the layout the run was heading for. Only the
 * fields it already has a column for are registered then: provisioning the rest would create a column
 * a step that hasn't run yet is meant to create (a rename's target), and the retry would find it there
 * and take a different path than the uninterrupted run.
 */
async function restoreRegistrations(backend: Backend, registrations: Registrations, options: RunnerOptions, failed = false): Promise<void> {
  if (!isSchemaAware(backend)) return;
  const { registered, built, withheld } = registrations;
  for (const model of registered) {
    const schema = options.models?.[model];
    if (!schema) continue;
    try {
      let { fields, indexes } = schema;
      if (failed && backend.columnar) {
        const live = await liveFields(backend, model);
        if (!live) continue; // can't tell what exists: leave the registration as the run left it
        const present = new Set(live.map((field) => field.name));
        const declared = registrations.declared[model];
        const missing = [...fields, ...(declared?.fields ?? [])].filter((field) => !present.has(field.name));
        fields = fields.filter((field) => present.has(field.name));
        // Nor an index over a field without a column: a unique one would be built over the overflow, and be in the
        // way of the one that is meant. (The application's own may be over what is kept there, a relation.)
        const onColumns = (index: IndexSpec) => index.fields.every(({ path }) => path === "uuid" || present.has(path.split(".")[0]!));
        indexes = indexes.filter((index) =>
          declared?.indexes.includes(index) ? !missing.some(({ name }) => isOver(index, name)) : onColumns(index)
        );
      }
      const waits = ({ name }: IndexSpec) => withheld.has(`${model}\0${name}`) && !built.has(`${model}\0${name}`);
      // A plain index a step added under the name of one the application declares unique by now: that one is in force.
      const unique = new Map((registrations.declared[model]?.indexes ?? []).filter((index) => index.unique && !waits(index)).map((index) => [index.name, index]));
      indexes = withoutDropped(model, indexes.map((index) => (index.unique ? index : (unique.get(index.name) ?? index))), registrations, options.models);
      await backend.registerModel(model, indexes.filter((index) => !(index.unique && waits(index))), fields);
    } catch {
      // see above
    }
  }
}

/** How a phase is journalled. */
interface PhaseRecord {
  /** Where an interrupted attempt stopped. */
  resume: ResumePoint | null;
  /** The journal row marking a resume point. */
  progress: (point: ResumePoint) => JournalRow;
  /** The rows recording the phase as complete. */
  done: () => JournalRow[];
  /** Rows to delete on completion (a rollback un-applies them). */
  forget?: Array<{ name: string; phase: Phase }>;
}

/**
 * Run one phase's ops and journal it.
 *
 * On a store with real transactions the ops and the journal rows commit together, so a crash leaves
 * either the whole phase recorded or none of it — never a column added with no record of why, which
 * the retry would then trip over. Statements issued inside the transaction run on its own connection,
 * outside the executor's per-statement timeout, so a long backfill can't time out client-side while
 * it quietly commits server-side. (The fills a phase ends with come after it: `runFills`.)
 *
 * Elsewhere, each page of a record pass is persisted together with a resume marker, so an interrupted
 * pass continues from where it stopped rather than re-applying a non-idempotent transform to pages
 * that already had it.
 */
async function runPhase(
  backend: Backend,
  migration: Migration,
  ops: MigrationOp[],
  phase: Phase,
  options: Running,
  record: PhaseRecord
): Promise<void> {
  const { journal, lease } = options;
  // Always prove the lease before a contract: that is the step that must never run twice.
  await lease?.renew(phase === "contract");

  // MySQL commits on DDL — the phase's own, or a re-registration's — taking whatever is queued with it
  // and running the rest outside any transaction. There, journal page by page like any other store.
  if (phasesAreTransactional(backend)) {
    // What this phase registers, and how it moves the run's layouts, count only once it commits. Each
    // phase commits on its own, so an earlier phase's registration stands even when a later one fails,
    // and must still be restored when the run ends.
    const registered = new Set<string>();
    const built = new Set(options.built);
    const layouts = options.models ? { ...options.models } : undefined;
    const startOver = () => {
      built.clear();
      for (const index of options.built) built.add(index);
      if (!options.models || !layouts) return;
      for (const model of Object.keys(options.models)) delete options.models[model];
      Object.assign(options.models, layouts);
    };
    let journalled = false;
    let attempts = 0;
    try {
      await backend.transaction(async (tx) => {
        const scoped = journal.within?.(tx);
        // Called again by a store that repeats a transaction whose connection broke (`resilience`), which can't
        // tell whether it had committed. The journal can: if so, only what this process knows is left to follow.
        if (attempts++ > 0) {
          if (scoped && (await settled(scoped, record))) {
            for (const op of ops) if ("model" in op) registered.add(op.model);
            journalled = true;
            return;
          }
          startOver();
        }
        await executeOps(tx, migration, ops, phase, { ...options, registered, built }, null, {
          heartbeat: async () => lease?.renew(false, tx)
        });
        if (scoped) {
          await settle(scoped, record);
          journalled = true;
        }
      }, options.ctx);
    } catch (error) {
      startOver();
      throw error;
    }
    for (const model of registered) options.registered.add(model);
    for (const index of built) options.built.add(index);
    if (!journalled) await settle(journal, record);
    return;
  }
  // The ops before the resume point ran in an earlier attempt: this run's layouts must still follow
  // them, or a re-registration would re-provision a field one of them dropped.
  for (const op of ops.slice(0, record.resume?.op ?? 0)) followOp(options, op);
  await runPaged(backend, migration, ops, phase, options, record);
}

/**
 * Run the fills an applied phase ends with, from `resume` on. The phase already counts as applied:
 * a fill only brings copies up to date, while a rename's window, say, closed when its field was dropped, and
 * a process that starts meanwhile has to be told so. The resume point is a note on the applied row, taken
 * off at the end.
 *
 * Page by page on every store. In the phase's own transaction, where it has one, a fill would hold up every
 * writer of a record already filled until the last one is, and start over after a crash.
 *
 * `since`: what has been applied after the phase. An index that dropped has nothing left to fill, and one it
 * fills again is filled then.
 */
async function runFills(backend: Backend, applied: JournalRow, resume: ResumePoint, since: MigrationOp[], options: Running): Promise<void> {
  // Nothing but fills: the row comes from the database, and anything else in it was put there by somebody else (`evaluate`).
  const wanted = (op: MigrationOp) => op.kind === "fillIndex" && withFills([op, ...since], applied.phase, [], {}, false).includes(op);
  const next = applied.ops[resume.op];
  const row = { ...applied, ops: [...applied.ops.slice(0, resume.op), ...applied.ops.slice(resume.op).filter(wanted)] };
  await runPaged(backend, { name: row.name, up: () => {} }, row.ops, row.phase, options, {
    resume: { op: resume.op, after: next && wanted(next) ? resume.after : null },
    progress: (point) => ({ ...row, cursor: encodeFills(point) }),
    done: () => [{ ...row, cursor: null }]
  });
}

/** Run `ops` from the resume point on, a page and its resume marker at a time. */
async function runPaged(
  backend: Backend,
  migration: Migration,
  ops: MigrationOp[],
  phase: Phase,
  options: Running,
  record: PhaseRecord
): Promise<void> {
  const { journal, lease } = options;
  const progress = record.progress;
  const at = (op: number) => (cursor: string) => progress({ op, after: cursor });
  // A marker staged with its page shares the page's flush — atomic only where that flush is (not a
  // Mongo bulkWrite per collection, say).
  const sharedFlush = !!journal.stage && backend.capabilities.transactions;
  // A natively lowered op is journalled as done in the transaction that holds its data changes, so a
  // retry resumes after it rather than running a JSON-quoting UPDATE twice.
  const recordLowered = (index: number) => {
    let attempts = 0;
    return async (tx: Backend) => {
      const scoped = journal.within?.(tx) ?? journal;
      const row = progress({ op: index + 1, after: null });
      // The transaction again, after its connection broke (`runPhase`): had it committed, its statements have just
      // run a second time, and go with the error.
      if (attempts++ > 0 && (await scoped.load()).some((at) => at.name === row.name && at.phase === row.phase && at.cursor === row.cursor)) throw new AlreadyJournalled();
      await scoped.write(row);
    };
  };
  // A finished op is recorded before the next one starts. The next may change the schema outside any
  // transaction (MySQL's DDL), and a resume that replayed this op over it would act on the wrong
  // layout — a copy into a field just renamed away would find it empty and fill it again.
  const done = (index: number) => async () => {
    if (index < ops.length - 1) await journal.write(progress({ op: index + 1, after: null }));
  };
  await executeOps(backend, migration, ops, phase, options, record.resume, (index) =>
    sharedFlush
      ? {
          // Queued now, persisted with the page it describes.
          checkpoint: async (cursor) => journal.stage!(at(index)(cursor)),
          heartbeat: async () => lease?.renew(),
          holdLease: async () => lease?.renew(),
          recordLowered: recordLowered(index),
          completed: done(index)
        }
      : {
          recordLowered: recordLowered(index),
          completed: done(index),
          // The marker can't share the page's flush. Record it after the page lands; and for an op
          // that must not run twice, mark the page in flight first, so a resume knows which records
          // it can't vouch for instead of silently applying them again.
          ...(reappliesSafely(ops[index]!)
            ? {}
            : {
                beforePage: async (after: string | null, through: string) =>
                  journal.write(progress({ op: index, after, inFlight: { through } }))
              }),
          heartbeat: async (cursor) => {
            await lease?.renew();
            await journal.write(at(index)(cursor));
          },
          holdLease: async () => lease?.renew()
        }
  );
  await settle(journal, record);
}

/** Whether the journal has the phase as complete already. */
async function settled(journal: MigrationJournal, record: PhaseRecord): Promise<boolean> {
  const rows = await journal.load();
  const at = (entry: { name: string; phase: Phase }) => rows.find((row) => row.name === entry.name && row.phase === entry.phase);
  return record.done().every((entry) => at(entry)?.status === entry.status) && (record.forget ?? []).every((entry) => !at(entry));
}

/** A native step's transaction is run again after it had committed: the journal has it as done. */
class AlreadyJournalled extends Error {}

async function settle(journal: MigrationJournal, record: PhaseRecord): Promise<void> {
  for (const entry of record.done()) await journal.write(entry);
  for (const entry of record.forget ?? []) await journal.remove(entry.name, entry.phase);
}

type PageHooks = Pick<ExecuteOptions, "checkpoint" | "beforePage" | "holdLease"> & {
  heartbeat?: (cursor: string) => Promise<void>;
  /** Journal a natively lowered op as done, inside the transaction that commits its data changes. */
  recordLowered?: (tx: Backend) => Promise<void>;
  /** Record a record-by-record op as finished. */
  completed?: () => Promise<void>;
};

/** Run `ops` in order, preferring a backend's native lowering and falling back to the reference. */
async function executeOps(
  backend: Backend,
  migration: Migration,
  ops: MigrationOp[],
  phase: Phase,
  options: Running,
  resume: ResumePoint | null,
  hooks: PageHooks | ((index: number) => PageHooks)
): Promise<void> {
  for (let index = resume?.op ?? 0; index < ops.length; index++) {
    const declared = ops[index]!;
    const types = "model" in declared ? typesAfter(options, ops, index, declared.model) : new Map<string, string>();
    const op = withStoredPredicates(declared, types);
    const { checkpoint, heartbeat, beforePage, holdLease, recordLowered, completed } = typeof hooks === "function" ? hooks(index) : hooks;
    let after = resume && index === resume.op ? resume.after : null;
    let cursor = "";
    const executing: ExecuteOptions = {
      ctx: options.ctx,
      batchSize: options.batchSize ?? DEFAULT_BATCH,
      migration: migration.name,
      phase,
      models: options.models ?? {},
      transforms: migration.transforms ?? {},
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      backendName: backend.constructor?.name ?? "this backend",
      after,
      ...("model" in op
        ? {
            typesAfter: types,
            indexesNow: indexesNow(options, ops, index, op.model)
          }
        : {}),
      ...(beforePage ? { beforePage } : {}),
      ...(holdLease ? { holdLease } : {}),
      ...(checkpoint
        ? {
            checkpoint: async (at: string) => {
              cursor = at;
              await checkpoint(at);
            }
          }
        : { checkpoint: (at: string) => void (cursor = at) }),
      ...(heartbeat ? { heartbeat: () => heartbeat(cursor) } : {}),
      registered: options.registered,
      built: options.built
    };
    // A natively lowered op writes too (MySQL's DDL commits at once): prove the lease before it.
    await holdLease?.();
    if (op.kind === "addIndex" && op.index.unique) await assertUniqueBuildable(backend, op, executing);
    if (op.kind === "addField") await clearForField(backend, op, executing);
    if (op.kind === "renameField") {
      const others = ofLaterField(options, op, remaining(options, ops, index));
      if (await clearForRename(backend, op.model, op.from, others)) options.registered.add(op.model);
    }
    // Ahead of the step: were it to fail with the index gone already, the model would be registered with it again, and
    // a run that goes on from here find it built.
    if (op.kind === "dropIndex") followLayout(options, op);
    const lower = async () => {
      if (!isMigrationLowering(backend)) return null;
      return recordLowered && backend.lowerMigrationOpRecorded
        ? backend.lowerMigrationOpRecorded(op, options.ctx, recordLowered)
        : backend.lowerMigrationOp(op, options.ctx);
    };
    const lowered = await lower().catch((error: unknown) => {
      if (error instanceof AlreadyJournalled) return { rows: 0, restore: true };
      const conflict = (error as { code?: unknown } | null)?.code === "INDEX_CONFLICT";
      if (conflict && isChangedLater(op, remaining(options, ops, index), options.columnar)) return { rows: 0 };
      throw error;
    });
    if (lowered) {
      // The store left out what the application declares under a renamed field's old name: registered again at the end.
      if ("restore" in lowered && lowered.restore && "model" in op) options.registered.add(op.model);
      // Nor does it know a model whose table has gone, if a later step makes it anew.
      if (op.kind === "dropModel") options.registered.add(op.model);
      followOp(options, op);
      continue; // the backend did it natively — same effect, lower cost
    }

    if (resume?.inFlight && index === resume.op && !reappliesSafely(op)) {
      // The interrupted run may have written some, all or none of this page: only the operator can say.
      if (!options.interruptedPage) throw new MigrationInterruptedError(migration.name, op, resume.after, resume.inFlight.through);
      if (options.interruptedPage === "skip") after = resume.inFlight.through;
    }
    await applyOp(backend, op, { ...executing, after });
    followOp(options, op);
    await completed?.();
  }
}

/** What is still to run after `ops[index]`: the rest of its phase, then every later phase of the run. */
const remaining = (options: Running, ops: MigrationOp[], index: number): MigrationOp[] => [...ops.slice(index + 1), ...(options.later ?? [])];

/**
 * `model`'s field types right after `ops[index]`: the run's layout (the shape once every remaining op has
 * run, those of the migrations after this one too) with each remaining op undone, back to front. A field a
 * later step renames away gets the type it has now, and one a later step retypes its current type, rather
 * than being read as whatever the catalog says (plain text, for every text-backed type) or as its later type.
 */
function typesAfter(options: Running, ops: MigrationOp[], index: number, model: string): Map<string, string> {
  const types = new Map((options.models?.[model]?.fields ?? []).map((field) => [field.name, field.type as string]));
  const ahead = remaining(options, ops, index);
  const inPhase = ops.length - index - 1;
  let created = false;
  for (let at = ahead.length - 1; at >= 0; at--) {
    const op = ahead[at]!;
    if (!("model" in op) || op.model !== model) continue;
    if (op.kind === "renameField") {
      types.delete(op.to);
      types.set(op.from, op.type);
    } else if (op.kind === "retypeField" && op.from !== undefined) {
      types.set(op.field, op.from);
    } else if (op.kind === "copyField") {
      // The only thing to say what a field dropped after the copy holds.
      if (op.fromType !== undefined && !types.has(op.from)) types.set(op.from, op.fromType);
      if (!types.has(op.to)) types.set(op.to, op.type);
    } else if (op.kind === "addField") {
      types.delete(op.field); // not there yet, or there from before a drop, in a type not known here
    } else if (op.kind === "dropField" && at < inPhase) {
      types.delete(op.field); // its type isn't known here
      // (A later phase's drop leaves it: a window's legacy field is declared until its contract runs.)
    } else if (op.kind === "createModel") {
      created = true;
    } else if (op.kind === "dropModel" && created) {
      types.clear(); // the layout is that of the model created in its place
    }
  }
  return types;
}

/**
 * Whether a later step drops or replaces the index `op` adds, or changes what it is over: on a table it goes with a
 * column and is renamed with it. On a new database `define()` has built it as it is in the end by now, ahead of the
 * migrations that lead there, so one of its name that is in the way isn't left over.
 */
function isChangedLater(op: MigrationOp, later: readonly MigrationOp[], columnar: boolean): boolean {
  if (op.kind !== "addIndex") return false;
  return later.some((step) => {
    if (!("model" in step) || step.model !== op.model) return false;
    if (step.kind === "dropIndex") return step.index === op.index.name;
    if (step.kind === "addIndex") return step.index.name === op.index.name; // a unique one, in the place of a plain one
    if (step.kind === "dropModel") return true;
    const moved = step.kind === "dropField" ? step.field : step.kind === "renameField" ? step.from : undefined;
    return columnar && moved !== undefined && isOver(op.index, moved);
  });
}

/** The indexes the application declares over the name a rename frees, where a later step gives it to another field: that one's. */
function ofLaterField(options: Running, op: Extract<MigrationOp, { kind: "renameField" }>, later: readonly MigrationOp[]): IndexSpec[] {
  const taken = later.some((step) => {
    if (!("model" in step) || step.model !== op.model) return false;
    if (step.kind === "addField") return step.field === op.from;
    return (step.kind === "renameField" || step.kind === "copyField") && step.to === op.from;
  });
  const own = options.declared[op.model]?.indexes ?? [];
  return taken ? (options.models?.[op.model]?.indexes ?? []).filter((index) => own.includes(index) && isOver(index, op.from)) : [];
}

/**
 * The model's indexes as they stand at op `index`: the layout's, less every index a later op of this
 * run adds or drops. The layout is the application's (the shape after the whole migration, followed
 * as ops apply), so mid-run it names indexes a later step creates: registered from it, a store builds
 * that index early, and the step that adds an index of the same name (a unique one, dropped and
 * replaced) then finds it in the way. An index a later step drops already stands, so leaving it out
 * changes nothing.
 */
function indexesNow(options: Running, ops: MigrationOp[], index: number, model: string): IndexSpec[] {
  const later = new Set<string>();
  for (const op of remaining(options, ops, index)) {
    if (op.kind === "addIndex" && op.model === model) later.add(op.index.name);
    if (op.kind === "dropIndex" && op.model === model) later.add(op.index);
  }
  return withoutDropped(model, options.models?.[model]?.indexes ?? [], options, options.models).filter((spec) => !later.has(spec.name));
}

/** Take an op that has been applied, in this run or an interrupted one before it, into account for those after it. */
function followOp(options: Running, op: MigrationOp): void {
  followLayout(options, op);
  if (op.kind === "addIndex" && op.index.unique) options.built.add(`${op.model}\0${op.index.name}`);
}

/**
 * Keep the run's model layouts in step with the ops it has applied. The layouts come from the
 * application's model definitions, which still declare a field a contract has just dropped; handed
 * to a later registration unchanged, the additive provisioner would re-create that column, empty.
 */
function followLayout(options: Running, op: MigrationOp): void {
  // A model the migration itself creates has no definition to come from: its layout is the one it
  // was created with, so later ops on it in the same run can register and write it.
  // (One made anew after it was dropped is again what the application declares.)
  if (op.kind === "createModel" && options.models && !options.models[op.model]) {
    options.models[op.model] = options.declared[op.model] ?? { fields: [...op.fields], indexes: [...(op.indexes ?? [])] };
    return;
  }
  if (!("model" in op) || !options.models?.[op.model]) return;
  const layout = options.models[op.model]!;
  const own = options.declared[op.model]?.indexes ?? [];
  if (op.kind === "retypeField") {
    // The field now holds the new type: a later registration under the old one would encode and decode
    // it wrongly against a column that has already changed.
    options.models[op.model] = { ...layout, fields: layout.fields.map((field) => (field.name === op.field ? { ...field, type: op.to } : field)) };
  } else if (op.kind === "addField" && !layout.fields.some((field) => field.name === op.field)) {
    options.models[op.model] = { ...layout, fields: [...layout.fields, { name: op.field, type: op.type }] };
  } else if (op.kind === "dropModel") {
    delete options.models[op.model];
  } else if (op.kind === "dropField") {
    // An index an earlier step of the run has added goes with its column. (Registered again at the end, a unique one
    // would be built over the overflow, or fail the model.) The application's own of that name is for what is there by then.
    const goes = (index: IndexSpec) => options.columnar && !own.includes(index) && isOver(index, op.field);
    const indexes = layout.indexes.flatMap((index) => (goes(index) ? own.filter(({ name }) => name === index.name) : [index]));
    options.models[op.model] = { fields: layout.fields.filter((field) => field.name !== op.field), indexes };
  } else if (op.kind === "addIndex") {
    options.models[op.model] = { ...layout, fields: withDerivedFields(layout.fields, [op.index]), indexes: [...layout.indexes.filter((i) => i.name !== op.index.name), op.index] };
  } else if (op.kind === "dropIndex") {
    options.models[op.model] = { ...layout, indexes: layout.indexes.filter((i) => i.name !== op.index) };
  } else if (op.kind === "renameField") {
    // The field ends up as `to`, of the rename's type. The application usually declares `to` already
    // (it defines the model as it is after the migration): keep that entry rather than drop it.
    // Neither name in the layout, nor declared: the field lives in the JSON overflow (a relation, or never declared),
    // and a column for it would stand empty beside the values the overflow still holds.
    const application = (name: string) => options.declared[op.model]?.fields.find((field) => field.name === name);
    const at = layout.fields.findIndex((field) => field.name === op.to || field.name === op.from);
    let { fields } = layout;
    if (at >= 0 || application(op.to)) {
      const renamed = { name: op.to, type: op.type };
      // Declared beside it, the old name is another field's by now, unless it is the older half of a window. (Not one
      // an earlier step of the run has added: that is the field itself.)
      const target = layout.fields.find((field) => field.name === op.to);
      const reused = target !== undefined && target.mirroredBy !== op.from ? application(op.from) : undefined;
      fields = layout.fields.flatMap((field) => (field.name === op.from ? (reused ?? []) : field.name === op.to ? [] : [field]));
      fields.splice(at < 0 ? fields.length : Math.min(at, fields.length), 0, renamed);
    }
    // Whether or not the application declares the field any more.
    const follows = (index: IndexSpec) => options.columnar && !own.includes(index) && isOver(index, op.from);
    const indexes = layout.indexes.map((index) => (follows(index) ? renameInIndex(index, op.from, op.to) : index));
    options.models[op.model] = { fields: withDerivedFields(fields, indexes), indexes };
  }
}

interface ResolvedVersions extends SchemaState {
  stored: SchemaState | null;
}

/**
 * Reconcile the declared versions against what the store records.
 *
 * `minSupportedSchemaVersion` defaults to `schemaVersion - 1`, so merely bumping the version never
 * destroys anything on the same deploy — releasing a contract always takes a second, explicit step.
 */
async function resolveVersions(journal: MigrationJournal, options: RunnerOptions): Promise<ResolvedVersions> {
  const resolved = checkVersions(await journal.readSchemaState(), options);
  if (resolved.error) throw resolved.error;
  return resolved;
}

/** The declared versions, reconciled against the store's; `error` says why a run must refuse them. */
export function checkVersions(
  stored: SchemaState | null,
  options: Pick<RunnerOptions, "schemaVersion" | "minSupportedSchemaVersion">
): ResolvedVersions & { error: SchemaVersionError | null; code: "INVALID_SCHEMA_VERSION" | "VERSION_REGRESSION" | null } {
  const schemaVersion = options.schemaVersion ?? 0;
  const minSupported = options.minSupportedSchemaVersion ?? Math.max(0, schemaVersion - 1);
  const resolved = { schemaVersion, minSupportedSchemaVersion: minSupported, stored };
  const fail = (code: "INVALID_SCHEMA_VERSION" | "VERSION_REGRESSION", message: string) => ({
    ...resolved,
    error: new SchemaVersionError(schemaVersion, minSupported, message),
    code
  });

  if (!Number.isInteger(schemaVersion) || !Number.isInteger(minSupported)) {
    return fail("INVALID_SCHEMA_VERSION", "Schema versions must be integers.");
  }
  if (minSupported > schemaVersion) {
    return fail(
      "INVALID_SCHEMA_VERSION",
      `minSupportedSchemaVersion (${minSupported}) cannot exceed schemaVersion (${schemaVersion}).`
    );
  }
  if (stored && schemaVersion < stored.schemaVersion) {
    return fail(
      "VERSION_REGRESSION",
      `This build declares schema version ${schemaVersion} but the store is already at ${stored.schemaVersion}. Running an older build against a newer store would re-apply migrations it has no record of.`
    );
  }
  return { ...resolved, error: null, code: null };
}

/**
 * A journal row.
 *
 * `ops` records what actually ran (or, on a pending contract, what is still owed). `opsHash` covers
 * the migration's **authored body**, deliberately *not* the phase-split result: the split depends on
 * where the gate stood at the time, so hashing it would report a false edit the moment the gate moved.
 */
function row(
  migration: Migration,
  phase: Phase,
  status: "applied" | "pending",
  ops: MigrationOp[],
  bodyHash: string,
  at: number,
  cursor: string | null = null
): JournalRow {
  return {
    name: migration.name,
    phase,
    status,
    version: migration.schemaVersion ?? 0,
    ops,
    opsHash: bodyHash,
    cursor,
    appliedAt: at
  };
}

/**
 * Did these ops destroy data a `down` cannot bring back?
 *
 * A rename's drop doesn't count: the values live on under the new name, so reversing it restores them.
 * A bare drop does — `down` can re-create the column, but not what was in it.
 */
function destroysData(ops: MigrationOp[]): boolean {
  return ops.some((op) => (op.kind === "dropField" && !op.closes) || op.kind === "dropModel");
}

export function assertUniqueNames(migrations: Migration[]): void {
  validateMigrationNames(migrations.map((migration) => migration.name));
  const seen = new Set<string>();
  for (const migration of migrations) {
    if (seen.has(migration.name)) throw new Error(`Duplicate migration name: ${JSON.stringify(migration.name)}`);
    seen.add(migration.name);
  }
}
