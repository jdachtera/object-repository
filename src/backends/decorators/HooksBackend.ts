import type {
  MigrationTargeting,
  AggregatingBackend,
  Backend,
  ChangeListener,
  CheckingBackend,
  CountingBackend,
  FieldSpec,
  IndexSpec,
  InsertMode,
  JoiningBackend,
  MigrationObservingBackend,
  PersistResult,
  RawQueryable,
  RecursingBackend,
  RelatedPushdownBackend,
  SchemaAwareBackend,
  SerialPatchingBackend,
  TextSearchingBackend,
  UnmetRemoval,
  Unsubscribe, PendingQueue,
  VectorSearchingBackend,
  WindowingBackend
} from "../../core/Backend.ts";
import { isCounting, isSchemaAware } from "../../core/Backend.ts";
import type { Capabilities, Context, JsonObject, Uuid } from "../../core/types.ts";
import type { ExpressionNode, QueryPlan } from "../../core/QueryPlan.ts";
import { copyStored } from "../../core/copy.ts";
import { applyDerived, derivedFields, isDerivedName, withDerivedDirty, withoutDerived, type DerivedField } from "../../repository/derived.ts";
import { sameValue } from "../../repository/patch.ts";
import { OPTIONAL_READS, passOn, type FieldHiding } from "./passOn.ts";

/**
 * Lifecycle hooks for the write path. `before*` run when a write is queued (`save`/`remove`) — mutate
 * the record in place to derive fields, or throw to enforce an invariant. They have to be done when they return: one
 * that answers a promise is an error, as what it refuses or sets after that would come too late. `after*` run once the
 * write is durable (after `persist`), for side effects (emit an event, cascade, write an audit row); nobody waits for
 * the promise of one, and if it is rejected, that is logged. A repository
 * queues no write for an instance in which nothing changed, and the saved instance takes what was stored.
 * `beforeRemove` runs for each record `removeWhere()` found; one that no longer matches by the time it would be
 * removed stays, and `afterRemove` doesn't run for it.
 *
 * Records are the stored JSON form (below the Repository's encode/decode), without what the library keeps
 * beside them for a `portable` index: that is computed from the record as `beforeSave` leaves it. A removal
 * names its record by uuid alone. Each handler receives the model name so one set of hooks can dispatch
 * across models.
 */
export interface Hooks {
  beforeSave?(model: string, record: JsonObject, ctx: Context): void;
  afterSave?(model: string, record: JsonObject, ctx: Context): void;
  beforeRemove?(model: string, record: JsonObject, ctx: Context): void;
  afterRemove?(model: string, record: JsonObject, ctx: Context): void;
}

/**
 * Business logic as a composable backend decorator — the non-portable companion to computed value
 * expressions (which express portable work *in* the AST). Where portable work pushes down to the
 * store, hooks are arbitrary code that runs wherever this decorator sits in the stack: place it on
 * the server side of a transport and the logic runs server-side, exactly like `PolicyBackend`.
 *
 * Reads pass straight through, the store's own aggregates, joins and searches included. Writes get `beforeSave`/`beforeRemove` at queue time and
 * `afterSave`/`afterRemove` after `persist` resolves (driven by the `PersistResult`).
 *
 * Hooks fire on the `save`/`remove` unit-of-work path. The store's own `patch`, `upsert` and `transaction`
 * would bypass them, so they aren't offered here: a patch or an upsert reads the record and saves it
 * through this decorator, and two at once can interleave (not patches over a `SyncBackend`, which has them made in
 * turn: `patchInTurn`). `raw()` reaches the store as it is.
 */
export class HooksBackend implements Backend, SchemaAwareBackend, CountingBackend, MigrationTargeting {
  readonly capabilities: Capabilities;

  /** Per model, what its portable indexes keep of its fields. */
  private readonly derived = new Map<string, DerivedField[]>();

  constructor(
    private readonly inner: Backend,
    private readonly hooks: Hooks
  ) {
    this.capabilities = inner.capabilities;
    passOn(this, inner, OPTIONAL_READS.filter((name) => name !== "count"));
    // (No hook runs for a save that changes nothing, or for a look at what is stored.)
    passOn(this, inner, ["migrationApplied", "resave", "queueCheck", "patchInTurn"]);
  }

  /** The store's optional reads, each set while the wrapped backend has it. */
  readonly aggregate?: AggregatingBackend["aggregate"];
  readonly window?: WindowingBackend["window"];
  readonly compilesRelated?: RelatedPushdownBackend["compilesRelated"];
  readonly join?: JoiningBackend["join"];
  readonly recurse?: RecursingBackend["recurse"];
  readonly textSearch?: TextSearchingBackend["textSearch"];
  readonly textScoresSpanTable?: boolean;
  readonly textMatchesAny?: boolean;
  readonly vectorSearch?: VectorSearchingBackend["vectorSearch"];
  readonly raw?: RawQueryable["raw"];
  readonly hiddenFields?: FieldHiding["hiddenFields"];
  readonly migrationApplied?: MigrationObservingBackend["migrationApplied"];
  readonly resave?: NonNullable<Backend["resave"]>;
  readonly queueCheck?: CheckingBackend["queueCheck"];
  readonly patchInTurn?: SerialPatchingBackend["patchInTurn"];

  registerModel(model: string, indexes: IndexSpec[], fields?: FieldSpec[]): void | Promise<void> {
    this.derived.set(model, derivedFields(indexes));
    if (isSchemaAware(this.inner)) return this.inner.registerModel(model, indexes, fields);
  }

  /** Migrations run beneath the hooks: they are store maintenance, not application writes. */
  migrationTarget(): Backend {
    return this.inner;
  }

  query(plan: QueryPlan, ctx: Context): Promise<JsonObject[]> {
    return this.inner.query(plan, ctx);
  }

  queryUuids(plan: QueryPlan, ctx: Context): Promise<Uuid[]> {
    return this.inner.queryUuids(plan, ctx);
  }

  // Count push-down survives the decorator (read path is untouched).
  async count(plan: QueryPlan, ctx: Context): Promise<number> {
    if (isCounting(this.inner)) return this.inner.count(plan, ctx);
    return (await this.inner.query(plan, ctx)).length;
  }

  save(model: string, record: JsonObject, ctx: Context, dirty?: readonly string[], insert?: InsertMode): void {
    if (this.hooks.beforeSave) {
      const derived = this.derived.get(model) ?? [];
      for (const { name } of derived) delete record[name];
      const before = dirty && copyStored(record);
      doneAtOnce("beforeSave", model, this.hooks.beforeSave(model, record, ctx));
      for (const field of derived) applyDerived(record, field);
      // What the hook changed is written too, by a store that writes only the fields named.
      if (dirty && before) {
        const changed = Object.keys({ ...before, ...record }).filter((name) => !isDerivedName(name) && !sameValue(before[name], record[name]));
        dirty = withDerivedDirty(derived, [...dirty, ...changed]);
      }
    }
    this.inner.save(model, record, ctx, dirty, insert);
  }

  remove(model: string, record: JsonObject, ctx: Context, where?: ExpressionNode, unmet?: UnmetRemoval): void {
    if (this.hooks.beforeRemove) doneAtOnce("beforeRemove", model, this.hooks.beforeRemove(model, record, ctx));
    this.inner.remove(model, record, ctx, where, unmet);
  }

  async persist(ctx: Context): Promise<PersistResult> {
    const result = await this.inner.persist(ctx);
    const { afterSave, afterRemove } = this.hooks;
    if (afterSave) for (const { model, record } of result.saved) goesOn("afterSave", model, afterSave.call(this.hooks, model, withoutDerived(record), ctx));
    if (afterRemove) for (const { model, record } of result.removed) goesOn("afterRemove", model, afterRemove.call(this.hooks, model, record, ctx));
    return result;
  }

  /** Forward transaction rollback to the inner queue — without this, a rolled-back write would commit. */
  discardPending(): void {
    this.inner.discardPending?.();
  }

  /** The inner queue, as is: hooks don't run again when it is put back. */
  takePending(): PendingQueue | undefined {
    return this.inner.takePending?.();
  }

  restorePending(taken: PendingQueue): void {
    this.inner.restorePending?.(taken);
  }

  changes(listener: ChangeListener, ctx: Context): Unsubscribe {
    return this.inner.changes(listener, ctx);
  }
}

const isPromise = (answer: unknown): boolean => typeof (answer as { then?: unknown } | null | undefined)?.then === "function";

/**
 * Refuse a hook that isn't done when it returns, an `async` one: the write it runs before would be made whatever it
 * comes to, and its refusal, which nobody hears, ends a Node process.
 */
function doneAtOnce(hook: string, model: string, answer: unknown): void {
  if (!isPromise(answer)) return;
  Promise.resolve(answer).catch(() => {}); // it has nobody else to tell
  const how = "It has to be done when it returns: look up what it needs before the write is made.";
  throw new Error(`Hooks.${hook} answered a promise for "${model}". ${how}`);
}

/** The write is stored, and its caller waits for no hook: what becomes of one that goes on is logged, not the end of the process. */
function goesOn(hook: string, model: string, answer: unknown): void {
  if (!isPromise(answer)) return;
  Promise.resolve(answer).catch((error: unknown) => console.error(`[object-repository] ${hook} of "${model}" failed`, error));
}
