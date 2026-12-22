/**
 * The dry run: what `migrate` would do, and what `applyContracts` would destroy right now.
 *
 * Reads the journal and the declared migrations, executes nothing, and writes nothing. Safe to run
 * against production, and cheap enough to belong in CI as the "what does this deploy touch?" gate.
 */
import type { Backend } from "../core/Backend.ts";
import { isMigrationLowering, migrationTarget } from "../core/Backend.ts";
import { SYSTEM_CONTEXT } from "../core/types.ts";
import { BackendJournal, indexRows, rowId } from "./journal.ts";
import { evaluateMigrations } from "./evaluate.ts";
import { isColumnar } from "./execute.ts";
import { assertUniqueNames, checkVersions, evaluateOptions, type RunnerOptions } from "./run.ts";
import type { Layouts } from "./ops.ts";
import type {
  DeferredContract,
  Migration,
  MigrationBlocker,
  MigrationOp,
  MigrationPlan,
  MigrationWarning,
  PlanStep
} from "./types.ts";

export async function planMigrations(
  backend: Backend,
  migrations: Migration[],
  options: RunnerOptions = {}
): Promise<MigrationPlan> {
  assertUniqueNames(migrations);
  backend = migrationTarget(backend);
  const ctx = options.ctx ?? SYSTEM_CONTEXT;
  const journal = options.journal ?? new BackendJournal(backend, ctx, { readOnly: true });
  const stored = await journal.readSchemaState();
  const versions = checkVersions(stored, options);
  const minSupported = versions.minSupportedSchemaVersion;
  const rows = await journal.load();

  // The very evaluation a run performs, so a clean plan is a run that won't be refused.
  const release = options.applyContracts ?? false;
  const evaluation = await evaluateMigrations(
    migrations,
    indexRows(rows),
    minSupported,
    release,
    options.models,
    isColumnar(backend),
    evaluateOptions(backend, stored, { ...options, ctx })
  );
  const blockers: MigrationBlocker[] = [...evaluation.blockers];
  if (versions.error) blockers.unshift({ code: versions.code!, message: versions.error.message });

  const steps: PlanStep[] = [];
  const deferred: DeferredContract[] = [];
  const releasable: DeferredContract[] = [];
  const settled: DeferredContract[] = [];
  const warnings: MigrationWarning[] = [];

  for (const decision of evaluation.decisions) {
    const name = decision.migration.name;
    const expandRow = indexRows(rows).get(rowId(name, "expand"));
    const expandOps = decision.expand ?? (decision.orphaned ? [] : (expandRow?.ops ?? []));
    for (const op of expandOps) {
      steps.push({
        migration: name,
        phase: "expand",
        op,
        status: decision.expand ? "pending" : "applied",
        lowering: "generic",
        preview: []
      });
    }

    if (decision.contract === "settled") {
      settled.push(decision.outstanding!);
      continue; // none of it runs
    }
    for (const op of decision.owed) {
      steps.push({
        migration: name,
        phase: "contract",
        op,
        status: decision.contract === "run" ? "pending" : "deferred",
        lowering: "generic",
        preview: []
      });
    }

    if (decision.contract === "deferred") deferred.push(decision.outstanding!);
    if (decision.contract === "releasable" || decision.contract === "run") releasable.push(decision.outstanding!);

    // (One about to run is a blocker.)
    if (decision.overtaken && decision.contract !== "run") {
      warnings.push({ code: "CONTRACT_OVERTAKEN", migration: name, message: decision.overtaken });
    }

    for (const op of decision.owed) {
      if (decision.overtaken || !stillDeclared(op, options.models ?? {}, decision.later.contract)) continue;
      warnings.push({
        code: "SCHEMA_STILL_DECLARED",
        migration: name,
        message: `"${name}" owes "${describeOp(op)}", which this build still declares: the release deletes what the application keeps there. If it is in use again, pass settleContracts: ${JSON.stringify([name])}; if not, take it out of the model.`
      });
    }

    if (decision.contract === "deferred" && !decision.expand) {
      warnings.push({
        code: "COMPAT_WINDOW_OPEN",
        migration: name,
        message: `"${name}" is mid-window: both the old and new shapes are live. Raise minSupportedSchemaVersion to ${decision.migration.schemaVersion ?? 0} once no older reader remains.`
      });
    }
    // The expand half too: `m.sql()` runs in the expand phase by default.
    if ([...(decision.expand ?? []), ...decision.owed].some((op) => op.kind === "rawSql")) {
      warnings.push({
        code: "RAW_SQL_NOT_PORTABLE",
        migration: name,
        message: `"${name}" contains raw SQL, which only runs on a SQL backend.`
      });
    }
  }

  for (const { row, resume } of evaluation.unfilled) {
    for (const op of row.ops.slice(resume.op)) {
      steps.push({ migration: row.name, phase: row.phase, op, status: "pending", lowering: "generic", preview: [] });
    }
  }

  await describeLowering(backend, steps);

  return {
    schema: { schemaVersion: versions.schemaVersion, minSupportedSchemaVersion: minSupported },
    stored,
    steps,
    deferred,
    releasable,
    ...(settled.length ? { settled } : {}),
    warnings,
    blockers
  };
}

/**
 * Whether an owed drop is of something the application's models declare, and no migration to run after it adds
 * again. A field can come back by being declared, without a step the runner could tell it by. (The legacy
 * field of a window is declared until its release.)
 */
function stillDeclared(op: MigrationOp, models: Layouts, later: readonly MigrationOp[]): boolean {
  if (op.kind === "dropModel") return models[op.model] !== undefined && !later.some((next) => next.kind === "createModel" && next.model === op.model);
  if (op.kind !== "dropField" || op.closes || !models[op.model]?.fields.some((field) => field.name === op.field)) return false;
  return !later.some(
    (next) => (next.kind === "addField" && next.model === op.model && next.field === op.field) || (next.kind === "renameField" && next.model === op.model && next.to === op.field)
  );
}

/**
 * Which steps would be realized natively, and what that would look like. Only the steps this run
 * will execute are previewed, in order, against the store's current shape: a withheld contract
 * changes nothing, so its effect must not reach the steps after it.
 */
async function describeLowering(backend: Backend, steps: PlanStep[]): Promise<void> {
  if (!isMigrationLowering(backend) || !backend.previewMigrationOps) return;
  const toRun = steps.filter((step) => step.status === "pending");
  const previews = await backend.previewMigrationOps(toRun.map((step) => step.op));
  toRun.forEach((step, index) => {
    const preview = previews[index] ?? [];
    if (preview.length) {
      step.lowering = "native";
      step.preview = preview;
    }
  });
}

/** Render a plan for a human — what runs, what is withheld, and what a release would destroy. */
export function formatPlan(plan: MigrationPlan): string {
  const lines: string[] = [];
  lines.push(
    `schema version ${plan.schema.schemaVersion}, minSupported ${plan.schema.minSupportedSchemaVersion}` +
      (plan.stored ? ` (store: ${plan.stored.schemaVersion} / ${plan.stored.minSupportedSchemaVersion})` : " (store: empty)")
  );

  const pending = plan.steps.filter((step) => step.status === "pending");
  lines.push("", pending.length ? `Will run ${pending.length} operation(s):` : "Nothing to run.");
  for (const step of pending) {
    lines.push(`  ${step.migration} [${step.phase}] ${describeOp(step.op)}  (${step.lowering})`);
    for (const sql of step.preview) lines.push(`      ${sql}`);
  }

  if (plan.deferred.length) {
    lines.push("", `Withheld by the version gate (${plan.deferred.length}):`);
    for (const item of plan.deferred) lines.push(`  ${item.reason}`);
  }

  if (plan.releasable.length) {
    lines.push("", `DESTRUCTIVE — would run with applyContracts (${plan.releasable.length}):`);
    for (const item of plan.releasable) {
      lines.push(`  ${item.migration}:`);
      for (const op of item.ops) lines.push(`      ${describeOp(op)}`);
    }
  }

  if (plan.settled) {
    lines.push("", `Given up, to be recorded as done without running (${plan.settled.length}):`);
    for (const item of plan.settled) lines.push(`  ${item.reason}`);
  }

  for (const warning of plan.warnings) lines.push("", `warning [${warning.code}] ${warning.message}`);
  for (const blocker of plan.blockers) lines.push("", `BLOCKED [${blocker.code}] ${blocker.message}`);

  return lines.join("\n");
}

function describeOp(op: PlanStep["op"]): string {
  switch (op.kind) {
    case "createModel":
      return `create ${op.model}`;
    case "dropModel":
      return `drop ${op.model}`;
    case "addField":
      return `add ${op.model}.${op.field}: ${op.type}${op.fill === undefined ? "" : ` fill=${JSON.stringify(op.fill)}`}`;
    case "dropField":
      return `drop ${op.model}.${op.field}`;
    case "copyField":
      return `copy ${op.model}.${op.from} → ${op.to}${op.overwrite ? " (overwrite)" : ""}`;
    case "renameField":
      return `rename ${op.model}.${op.from} → ${op.to}`;
    case "retypeField":
      return `retype ${op.model}.${op.field}: ${op.from} → ${op.to}`;
    case "transform":
      return `transform ${op.model} via "${op.transform}"`;
    case "addIndex":
      return `add index ${op.index.name} on ${op.model}${op.index.unique ? " (unique)" : ""}`;
    case "fillIndex":
      return `fill index ${op.index.name} on ${op.model}`;
    case "dropIndex":
      return `drop index ${op.index} on ${op.model}`;
    case "rawSql":
      return `raw sql (${op.dialect}): ${op.statement.slice(0, 60)}`;
  }
}
