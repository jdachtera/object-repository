/**
 * The pre-flight: everything a run is going to do, and every reason it must refuse, decided before a
 * single operation touches the store.
 *
 * `runMigrations` executes exactly these decisions and `planMigrations` prints them, so a plan that
 * comes back clean is a run that won't be refused halfway through. Refusing *before* anything runs is
 * the point: a blocker discovered after an earlier migration's contract already executed is a
 * post-mortem, not a safeguard.
 */
import {
  classify,
  narrowingRetypes,
  overtaken,
  phaseReorders,
  opsHash,
  OpRecorder,
  splitPhases,
  unknownIndexFields,
  withFills,
  type Layouts
} from "./ops.ts";
import { rowId, type JournalRow } from "./journal.ts";
import type { DeferredContract, Migration, MigrationBlocker, MigrationOp } from "./types.ts";

/** What one migration's contract half will do in this run. */
export type ContractAction =
  /** Nothing is owed: already settled, or the migration has no destructive half. */
  | "none"
  /** Withheld: the gate hasn't reached this migration's version. */
  | "deferred"
  /** The gate permits it, but the caller didn't pass `applyContracts`. */
  | "releasable"
  /** Runs now. */
  | "run"
  /** Given up: recorded as done without running (`MigrateOptions.settleContracts`). */
  | "settled";

export interface MigrationDecision {
  migration: Migration;
  /** A pending contract from the journal whose migration is no longer declared. */
  orphaned: boolean;
  bodyHash: string;
  /** The expand ops to run now, or `null` when the expand was applied by an earlier run. */
  expand: MigrationOp[] | null;
  /** The expand runs both halves in one pass (see `splitPhases`), destructive ops included. */
  whole: boolean;
  /** What the contract half owes: recorded in the journal, or derived from the source. */
  owed: MigrationOp[];
  contract: ContractAction;
  /** Set when `owed` is non-empty and not yet settled. */
  outstanding: DeferredContract | null;
  /** Where an interrupted expand pass stopped, to resume rather than restart. */
  expandResume: ResumePoint | null;
  /** Where an interrupted contract pass stopped. */
  contractResume: ResumePoint | null;
  /** Why the contract can't be released as it stands: a later migration that ran since (`CONTRACT_OVERTAKEN`). */
  overtaken: string | null;
  /**
   * What is still to run once each half has: the ops of every later phase, withheld contracts among them.
   * The application's layout is the shape after all of them.
   */
  later: { expand: MigrationOp[]; contract: MigrationOp[] };
}

/** An interrupted pass: the op it was on, and the last uuid whose page was persisted. */
export interface ResumePoint {
  op: number;
  after: string | null;
  /**
   * Set while a page was being written on a store that can't commit a page together with its marker:
   * the records after `after`, up to and including `through`, may be written, partly written, or not.
   */
  inFlight?: { through: string };
}

export function encodeResume(point: ResumePoint): string {
  return JSON.stringify(point);
}

function decodeResume(cursor: string | null): ResumePoint | null {
  if (!cursor) return null;
  try {
    return resumeOf(JSON.parse(cursor));
  } catch {
    return null;
  }
}

/**
 * Where the fills of an applied phase are, kept on its row until the last is done (`runFills`). The phase is
 * applied all the same, to every build that reads the journal: one that doesn't know this note passes over it.
 */
export function encodeFills(point: ResumePoint): string {
  return JSON.stringify({ fills: point });
}

function decodeFills(cursor: string | null): ResumePoint | null {
  return decodeNote(cursor, "fills");
}

/**
 * A rollback's resume point, kept on the applied expand row it is undoing: where its `down` stopped.
 * Without it a retried rollback would run `down` from the start, over pages it already reverted.
 */
export function encodeRollback(point: ResumePoint): string {
  return JSON.stringify({ rollback: point });
}

/** The note on a contract that was recorded as applied without running (`MigrateOptions.settleContracts`). */
export const SETTLED = JSON.stringify({ settled: true });

export function decodeRollback(cursor: string | null): ResumePoint | null {
  return decodeNote(cursor, "rollback");
}

function decodeNote(cursor: string | null, note: "fills" | "rollback"): ResumePoint | null {
  if (!cursor) return null;
  try {
    return resumeOf((JSON.parse(cursor) as Record<string, unknown>)[note]);
  } catch {
    return null;
  }
}

function resumeOf(value: unknown): ResumePoint | null {
  if (value === null || typeof value !== "object") return null;
  const parsed = value as Partial<ResumePoint>;
  if (typeof parsed.op !== "number") return null;
  const point: ResumePoint = { op: parsed.op, after: typeof parsed.after === "string" ? parsed.after : null };
  if (typeof parsed.inFlight?.through === "string") point.inFlight = { through: parsed.inFlight.through };
  return point;
}

export interface Evaluation {
  decisions: MigrationDecision[];
  blockers: MigrationBlocker[];
  /** Applied phases whose fills an earlier run didn't finish, oldest first, and where they stopped. */
  unfilled: Array<{ row: JournalRow; resume: ResumePoint }>;
}

/** Is this migration's contract half permitted to run? */
export function gateOpen(migration: Partial<Migration>, minSupported: number): boolean {
  return migration.schemaVersion === undefined || minSupported >= migration.schemaVersion;
}

/** What `evaluateMigrations` takes beside the migrations and the journal. */
export interface EvaluateOptions {
  /** Contracts to give up (`MigrateOptions.settleContracts`). */
  settle?: readonly string[];
  /** Whether nothing was ever stored: no run has completed on the store, and none of `models` has a record. */
  unused?: (models: string[]) => Promise<boolean>;
}

/** `columnar`: the store realizes a migration's steps itself (`SchemaAwareBackend.columnar`). */
export async function evaluateMigrations(
  migrations: Migration[],
  rows: Map<string, JournalRow>,
  minSupported: number,
  applyContracts: boolean,
  layouts: Layouts = {},
  columnar = false,
  options: EvaluateOptions = {}
): Promise<Evaluation> {
  const evaluate = (released: boolean) => evaluateAs(released, migrations, rows, minSupported, applyContracts, layouts, columnar, options);
  const evaluation = await evaluate(false);
  if (!options.unused || !evaluation.blockers.some((blocker) => blocker.code === "PHASE_REORDER")) return evaluation;
  // A new store meets the whole history at once, its releases long past among it. With no record to destroy and
  // no older build to wait for there is nothing to withhold a contract for: every migration runs whole, in order.
  // (Except beside raw SQL, which may reach tables that aren't the library's.)
  const ops = evaluation.decisions.flatMap(({ expand, owed }) => [...(expand ?? []), ...owed]);
  if (ops.some((op) => !("model" in op) && classify(op) === "contract")) return evaluation;
  const models = new Set([...Object.keys(layouts), ...ops.flatMap((op) => ("model" in op ? [op.model] : []))]);
  return (await options.unused([...models])) ? evaluate(true) : evaluation;
}

/** `released`: every migration's contract runs with it, whatever the gate and `applyContracts` say. */
async function evaluateAs(
  released: boolean,
  migrations: Migration[],
  rows: Map<string, JournalRow>,
  minSupported: number,
  applyContracts: boolean,
  layouts: Layouts,
  columnar: boolean,
  options: EvaluateOptions
): Promise<Evaluation> {
  applyContracts ||= released;
  const decisions: MigrationDecision[] = [];
  const blockers: MigrationBlocker[] = [];
  const declared = new Set(migrations.map((migration) => migration.name));
  const recorders = new Map<Migration, OpRecorder>();
  for (const migration of migrations) {
    const recorder = new OpRecorder();
    await migration.up(recorder);
    recorders.set(migration, recorder);
  }
  const named = [...recorders.values()].flatMap((recorder) => recorder.ops);

  for (const [migration, recorder] of recorders) {
    blockers.push(...narrowingRetypes(migration.name, recorder.ops));
    if (migration.schemaVersion !== undefined) blockers.push(...phaseReorders(migration.name, recorder.ops));
    const bodyHash = opsHash(recorder.ops);
    const open = released || gateOpen(migration, minSupported);

    const expandRow = rows.get(rowId(migration.name, "expand"));
    const contractRow = rows.get(rowId(migration.name, "contract"));
    const expandApplied = expandRow?.status === "applied";

    if (!expandApplied && contractRow?.status === "applied") {
      blockers.push({
        code: "JOURNAL_INCONSISTENT",
        migration: migration.name,
        message: `The journal records a contract for "${migration.name}" but no expand. The store's migration log is inconsistent; repair it before migrating.`
      });
      continue;
    }

    let expand: MigrationOp[] | null = null;
    let whole = false;
    let owed: MigrationOp[];
    let expandResume: ResumePoint | null = null;
    let contractResume: ResumePoint | null = null;

    if (expandRow?.status === "pending") {
      // An expand that was interrupted part-way. Finish exactly the ops it started — the gate or
      // `applyContracts` may have moved since, and re-deciding would re-run ops it already did.
      if (expandRow.opsHash !== bodyHash) {
        blockers.push({
          code: "CHECKSUM_DRIFT",
          migration: migration.name,
          message: `"${migration.name}" was interrupted part-way, and its operations have changed since. Restore the version that started, let it finish, then add a new migration.`
        });
      }
      expand = expandRow.ops;
      whole = ranWhole(migration, expandRow);
      owed = whole ? [] : splitPhases(recorder.ops, false).contract;
      expandResume = decodeResume(expandRow.cursor);
    } else if (!expandApplied) {
      blockers.push(...unknownIndexFields(migration.name, recorder.ops, named, layouts, columnar));
      whole = migration.schemaVersion === undefined || (open && applyContracts);
      const phases = splitPhases(recorder.ops, whole);
      expand = phases.expand;
      owed = phases.contract;
    } else {
      if (decodeRollback(expandRow.cursor)) {
        blockers.push({
          code: "ROLLBACK_INTERRUPTED",
          migration: migration.name,
          message: `A rollback of "${migration.name}" was interrupted part-way, so the store is neither migrated nor reverted. Run the rollback again to finish it, then migrate.`
        });
        continue;
      }
      const drifted = expandRow.opsHash !== bodyHash;
      if (drifted) {
        blockers.push({
          code: "CHECKSUM_DRIFT",
          migration: migration.name,
          message: `"${migration.name}" has already been applied, but its operations have changed since. Add a new migration instead of editing an applied one.`
        });
      }
      if (contractRow?.status === "applied") {
        owed = [];
      } else if (contractRow?.status === "pending" && contractRow.ops.length) {
        // The journal's record wins: the source may have been edited or reordered since.
        owed = contractRow.ops;
        contractResume = decodeResume(contractRow.cursor);
      } else if (drifted) {
        owed = []; // already blocked; the edited source is no guide to what is owed
      } else {
        // No usable record — a crash between the two row writes, or a corrupt ops payload. The
        // source is unchanged (the hash matches), so re-derive the debt from it rather than drop it.
        owed = ranWhole(migration, expandRow) ? [] : splitPhases(recorder.ops, false).contract;
      }
    }

    decisions.push({
      ...decide(migration, false, bodyHash, expand, whole, owed, open, applyContracts, minSupported, options.settle),
      expandResume,
      contractResume
    });
  }

  /** When a migration's expand ran, to order those the array doesn't: not at all is last, a tie goes by name. */
  const ranAt = (name: string) => {
    const [expand, contract] = [rows.get(rowId(name, "expand")), rows.get(rowId(name, "contract"))];
    return expand?.status === "applied" ? expand.appliedAt : (contract?.appliedAt ?? Infinity);
  };
  const ranBefore = (a: string, b: string) => ranAt(a) < ranAt(b) || (ranAt(a) === ranAt(b) && a < b);

  // Debts whose migration has since been deleted from the array. The journal recorded what they owe
  // precisely so that deleting the source can't quietly cancel them.
  for (const row of rows.values()) {
    // A rollback interrupted part-way, by a build that declared the migration, leaves the store
    // half-reverted whether or not this build declares it — and this one couldn't finish it.
    if (row.phase === "expand" && !declared.has(row.name) && decodeRollback(row.cursor)) {
      blockers.push({
        code: "ROLLBACK_INTERRUPTED",
        migration: row.name,
        message: `A rollback of "${row.name}" was interrupted part-way, so the store is neither migrated nor reverted. Run the rollback again, with "${row.name}" declared, to finish it.`
      });
      continue;
    }
    if (row.phase !== "contract" || row.status !== "pending" || declared.has(row.name)) continue;
    const migration: Migration = { name: row.name, schemaVersion: row.version, up: () => {} };
    const open = released || gateOpen(migration, minSupported);
    const decision = {
      ...decide(migration, true, row.opsHash, null, false, row.ops, open, applyContracts, minSupported, options.settle),
      contractResume: decodeResume(row.cursor)
    };
    const unrecoverable = !row.ops.length || row.ops.some((op) => op.kind === "transform");
    if (unrecoverable && decision.contract !== "settled" && (decision.contract === "run" || !row.ops.length)) {
      blockers.push({
        code: "UNRECOVERABLE_CONTRACT",
        migration: row.name,
        message: row.ops.length
          ? `"${row.name}" still owes a contract that runs a record transform, but the migration is no longer declared, so the transform's code is gone. Restore the migration to the array to release it.`
          : `"${row.name}" still owes a contract, but the migration is no longer declared and the journal's record of it is unreadable. Restore the migration to the array so the debt can be re-derived.`
      });
    }
    // Among the declared ones where it ran: released after a migration that has come since, it would undo that one.
    const next = decisions.findIndex((other) => ranBefore(row.name, other.migration.name));
    decisions.splice(next < 0 ? decisions.length : next, 0, decision);
  }
  blockers.push(...overtaking(decisions, rows, ranBefore));

  const left = decisions.map(({ expand, owed, contract }) => ({ expand: expand ?? [], contract: contract === "settled" ? [] : owed }));
  const later = () => left.flatMap(({ expand, contract }) => [...expand, ...contract]);
  decisions.forEach((decision, i) => {
    // An interrupted phase goes on with exactly the ops it was journalled with: its resume point counts them.
    left[i]!.expand = [];
    decision.later.expand = later();
    if (decision.expand && !decision.expandResume) {
      decision.expand = withFills(decision.expand, "expand", decision.later.expand, layouts, columnar);
    }
    if (decision.contract !== "run") return;
    left[i]!.contract = [];
    decision.later.contract = later();
    if (!decision.contractResume) decision.owed = withFills(decision.owed, "contract", decision.later.contract, layouts, columnar);
  });
  for (const { name, status, cursor, ops } of rows.values()) {
    const fills = status === "applied" ? decodeFills(cursor) : null;
    const strange = fills && ops.slice(fills.op).find((op) => op.kind !== "fillIndex");
    if (!strange) continue;
    blockers.push({
      code: "JOURNAL_INCONSISTENT",
      migration: name,
      message:
        `The journal says "${name}" has been applied, and that ${strange.kind} is still to be run for it. The library leaves only the filling of indexes for later, ` +
        "so it didn't write that: find out who changed the table of the journal, and clear the row's cursor."
    });
  }
  // Of a table this application doesn't define nothing can be filled: left to a build that does.
  const fillable = (op: MigrationOp) => !columnar || !("model" in op) || layouts[op.model] !== undefined;
  const unfilled = [...rows.values()]
    .flatMap((row) => {
      const resume = row.status === "applied" ? decodeFills(row.cursor) : null;
      return resume && row.ops.slice(resume.op).every(fillable) ? [{ row, resume }] : [];
    })
    .sort((a, b) => a.row.appliedAt - b.row.appliedAt);
  return { decisions, blockers, unfilled };
}

function decide(
  migration: Migration,
  orphaned: boolean,
  bodyHash: string,
  expand: MigrationOp[] | null,
  whole: boolean,
  owed: MigrationOp[],
  open: boolean,
  applyContracts: boolean,
  minSupported: number,
  settle: readonly string[] = []
): MigrationDecision {
  // Only what an earlier run left owed: on a store the migration is new to, it is still to be released in turn.
  const settled = expand === null && (orphaned || owed.length > 0) && settle.includes(migration.name);
  const contract: ContractAction = settled ? "settled" : !owed.length ? "none" : !open ? "deferred" : applyContracts ? "run" : "releasable";
  const outstanding: DeferredContract | null = owed.length || settled
    ? {
        migration: migration.name,
        gate: migration.schemaVersion ?? 0,
        minSupported,
        ops: owed,
        reason: describe(migration, owed, minSupported),
        ...(orphaned ? { orphaned: true } : {})
      }
    : null;
  return {
    migration,
    orphaned,
    bodyHash,
    expand,
    whole,
    owed,
    contract,
    outstanding,
    expandResume: null,
    contractResume: null,
    overtaken: null,
    later: { expand: [], contract: [] }
  };
}

/**
 * What a contract still owed and the migrations after its own do to each other. Declared order is what a
 * migration means; a contract that waits runs after steps written behind it. Where that changes the outcome
 * (`overtaken`: a field dropped by one and added again by the next, a field's old values copied over what
 * became of it since), the later step waits for the release; and a contract the later step has already
 * overtaken, on a store migrated before this was refused, isn't released.
 */
function overtaking(decisions: MigrationDecision[], rows: Map<string, JournalRow>, ranBefore: (a: string, b: string) => boolean): MigrationBlocker[] {
  const blockers: MigrationBlocker[] = [];
  /** A rename's re-copy, which its contract makes again: its expand half depends on both fields until then. */
  const recopies = (owed: MigrationOp[]) => owed.filter((op) => op.kind === "copyField" && op.exact);
  decisions.forEach((debtor, position) => {
    const { owed, contract } = debtor;
    const name = debtor.migration.name;
    if (!owed.length || contract === "settled") return;
    const follows = (other: string) => {
      const at = decisions.findIndex(({ migration }) => migration.name === other);
      return at < 0 ? ranBefore(name, other) : at > position;
    };
    const giveUp = `settleContracts: ${JSON.stringify([name])}`;
    for (const row of rows.values()) {
      if (row.name === name || !follows(row.name)) continue;
      const met = overtaken(owed, row.phase === "contract" && row.status === "pending" ? recopies(row.ops) : row.ops);
      if (!met) continue;
      debtor.overtaken =
        `"${name}" still owes ${met.owed}, but "${row.name}", which comes after it, has already run ${met.op}. ` +
        `Released now, the contract would undo or misread that. Pass ${giveUp} to record the contract as done without running any of it, and put what is still wanted of it into a new migration.`;
      if (contract === "run") blockers.push({ code: "CONTRACT_OVERTAKEN", migration: name, message: debtor.overtaken });
      break;
    }
    if (contract === "run") return; // before everything below
    for (const later of decisions.slice(position + 1)) {
      // One that was interrupted finishes what it started, and has overtaken the contract already.
      const starts = later.expand && !rows.has(rowId(later.migration.name, "expand")) ? [...later.expand, ...recopies(later.owed)] : [];
      const met = overtaken(owed, later.contract === "run" ? [...starts, ...later.owed] : starts);
      if (!met) continue;
      const release = `Release "${name}" first, by a run with applyContracts: true and minSupportedSchemaVersion ${debtor.migration.schemaVersion ?? 0} or higher (the same run may then go on to "${later.migration.name}")`;
      const settle = `pass ${giveUp} to give its contract up`;
      blockers.push({
        code: "PHASE_REORDER",
        migration: later.migration.name,
        message:
          `"${name}" still owes ${met.owed}, and "${later.migration.name}" comes after it with ${met.op}. The contract is withheld until released, so it would run after that step rather than before, and undo or misread it. ` +
          (debtor.overtaken ? `It can't be released any more: ${settle}.` : debtor.expand ? `${release}.` : `${release}; or, if it is no longer wanted, ${settle}.`)
      });
    }
  });
  return blockers;
}

/** Did an earlier run take this migration's expand as a single, whole pass? Then nothing is owed. */
function ranWhole(migration: Migration, expandRow: JournalRow): boolean {
  return migration.schemaVersion === undefined || expandRow.ops.some((op) => classify(op) === "contract");
}

/** Does a whole pass include anything destructive, so the run should report it as a contract too? */
export function destroysInWholePass(ops: MigrationOp[]): boolean {
  return ops.some((op) => classify(op) === "contract");
}

function describe(migration: Migration, ops: MigrationOp[], minSupported: number): string {
  const what = ops
    .map((op) => {
      if (op.kind === "dropField") return `drops ${op.model}.${op.field}`;
      if (op.kind === "dropModel") return `drops ${op.model}`;
      if (op.kind === "dropIndex") return `drops index ${op.index} on ${op.model}`;
      if (op.kind === "fillIndex") return `fills index ${op.index.name} on ${op.model} again`;
      if (op.kind === "addIndex") return `adds unique index ${op.index.name} on ${op.model}`;
      if (op.kind === "copyField") return `overwrites ${op.model}.${op.to} from ${op.from}`;
      if (op.kind === "transform") return `rewrites ${op.model} via "${op.transform}"`;
      return op.kind;
    })
    .join(", ");
  const gate = migration.schemaVersion ?? 0;
  return `"${migration.name}" ${what} at schema version ${gate}; minSupportedSchemaVersion is ${minSupported}.`;
}
