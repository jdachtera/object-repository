import type {
  AggregatingBackend,
  MigrationObservingBackend,
  MigrationTargeting,
  Backend,
  ChangeEvent,
  ChangeListener,
  CountingBackend,
  FieldSpec,
  IndexSpec,
  InsertMode,
  PersistResult,
  PersistedChange,
  MultiPatchingBackend,
  PatchOp,
  PatchingBackend,
  RawQueryable,
  SchemaAwareBackend,
  TextSearchingBackend,
  VectorSearchingBackend,
  WindowingBackend,
  UnmetRemoval,
  Unsubscribe, PendingQueue
} from "../../core/Backend.ts";
import { isAggregating, isCounting, isMultiPatching, isRawQueryable, isSchemaAware, isTextSearching, isVectorSearching, isWindowing } from "../../core/Backend.ts";
import { passOn, type FieldHiding } from "./passOn.ts";
import { applyPatch } from "../../repository/patch.ts";
import { applyDerived, compactName, derivedFields, isDerivedName, wordListName, type DerivedField } from "../../repository/derived.ts";
import { registeredIndexes } from "../util/registeredIndexes.ts";
import { unchanged } from "../util/unchanged.ts";
import { forgetFlush, isKeptFor, keepingFlush, notBegun } from "../util/keptFlush.ts";
import { StoreQueue, keepsQueue, passOn as passFlushOn } from "../../repository/storeQueue.ts";
import { authoritative, substituteNode } from "../../repository/mirror.ts";
import type { Capabilities, Context, JsonObject, Uuid } from "../../core/types.ts";
import type { ExpressionNode, QueryPlan } from "../../core/QueryPlan.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { and, eq, inList } from "../../expressions/builders.ts";
import { canonicalAggregate, canonicalFilter, canonicalOps, canonicalQuery, canonicalWindow, type Names } from "../../expressions/canonical.ts";
import { parse } from "../../expressions/parse.ts";
import { reduceAggregatePlan } from "../../expressions/aggregateReduce.ts";
import { ObjectRepositoryError } from "../../core/errors.ts";
import { copyStored } from "../../core/copy.ts";

/** Thrown when a write is denied by the access policy. */
export class PolicyError extends ObjectRepositoryError {
  constructor(message: string) {
    super(message, "FORBIDDEN");
    this.name = "PolicyError";
  }
}

/** A write held until `persist`, when the row it replaces can be read and authorized. */
interface PendingWrite {
  kind: "save" | "remove";
  model: string;
  record: JsonObject;
  ctx: Context;
  dirty?: readonly string[];
  /** Insert-only mode from `save(..., insert)`, forwarded to the inner backend at `persist`. */
  insert?: InsertMode;
  /** Queued with `resave`, and forwarded so. */
  unchanged?: true;
  /** A removal's condition (`Backend.remove`), forwarded with it. */
  where?: ExpressionNode;
  unmet?: UnmetRemoval;
}

/**
 * Per-context access rules (ARCHITECTURE.md §8).
 *
 * `read` returns an expression AND-ed into every query for a model (row-level security via query
 * rewriting — the same mechanism as relation preprocessing). `write` authorizes a save/remove.
 * Both receive the ambient `Context` established by a transport adapter.
 */
export interface AccessPolicy {
  /** Extra filter for reads of `model`; `null` means unrestricted. */
  read?(model: string, ctx: Context): Expression | null;
  /**
   * Return false (or throw) to deny a write of `record` to `model`. A save is judged twice: as sent, and as
   * the stored record it replaces. A removal names its record by uuid alone, so for one `record` is the
   * stored record; removing a record that isn't there does nothing, and asks nothing.
   */
  write?(model: string, record: JsonObject, ctx: Context): boolean;
  /**
   * Top-level fields of `model` the context may not see (a password hash, another user's email);
   * `null` or `[]` hides nothing. A hidden field is removed from every record the context reads —
   * query results and the change feed — and the context can't use it to find records: a filter or
   * sort that names it is refused, since the result would reveal its value. Nor can the context write
   * it: a save that sets it is refused, and a save without it keeps the stored value (a client that
   * never saw the field doesn't erase it by writing the rest of the record back).
   *
   * Hiding covers the model's own top-level fields: a copy embedded in another model's records
   * (`storage: "embed"`) is part of that record, so hide it there too. Not applied to `raw()`, which
   * the caller scopes itself. A field hidden from a client should be optional on the client's model
   * (or not declared there): a client that requires it or fills a default can't send the record back.
   */
  hide?(model: string, ctx: Context): readonly string[] | null;
}

/**
 * Authorization as a composable backend decorator (ARCHITECTURE.md §8).
 *
 * Wraps any backend and enforces policy by **rewriting the query AST** (injecting a row-level
 * filter) and **gating writes** — not by special-casing the transport. The same rules therefore
 * apply over every transport and in-process. Authentication (establishing `ctx`) happens above, in
 * the adapter; this layer is pure authorization.
 *
 * The read filter is also applied to the change feed: `saved` events whose record the context
 * can't see are not forwarded (preventing cross-tenant leakage). `removed` events carry no record,
 * so for a model the context reads under a filter they pass only where this backend made the removal
 * and knows the record matched. A filter that throws denies the event.
 */
export class PolicyBackend implements Backend, SchemaAwareBackend, CountingBackend, RawQueryable, MigrationTargeting {
  readonly capabilities: Capabilities;

  private pending: PendingWrite[] = [];
  /** The conditions of the removals in `pending` as they are judged, by the one given: a store takes those that share one together. */
  private conditions = new Map<ExpressionNode, { model: string; ctx: Context; where: ExpressionNode }>();
  /** The removals being flushed, by model and uuid, each with the stored record: who hears of it (`changes`). */
  private readonly removing = new Map<string, { ctx: Context; row?: JsonObject }>();
  /** Per model, its declared fields (`registerModel`): a policed patch holds them all unchanged. */
  private readonly fields = new Map<string, string[]>();
  /** Per model, its declared indexes (`indexesOf`), and per list of indexes, what its portable ones keep. */
  private readonly indexes = new Map<string, IndexSpec[]>();
  private readonly derived = new WeakMap<IndexSpec[], DerivedField[]>();
  /** Weak, so a server minting a context per request doesn't accumulate them. */
  private readonly contextKeys = new WeakMap<Context, number>();
  private nextContextKey = 0;
  /** Per model, canonical field → the legacy field holding its value (open compatibility windows). */
  private readonly mirrors = new Map<string, Map<string, string>>();

  constructor(
    private readonly inner: Backend,
    private readonly policy: AccessPolicy
  ) {
    this.capabilities = inner.capabilities;
    keepsQueue(this, inner);
    // A patch in the store, policed — only where the store can patch at all; else the Repository reads
    // and writes it back through `save`, as before.
    if (isMultiPatching(inner)) {
      this.patchMany = (model, where, ops, ctx) => this.policedPatch(inner, model, where, ops, ctx);
      this.patch = async (model, uuid, ops, ctx) => {
        await this.policedPatch(inner, model, eq("uuid", uuid).serialize(), ops, ctx);
      };
    }
    // The store's own aggregates and windows, with the read filter in the plan. One over a hidden field is
    // reduced from the records as the context reads them, as where the store has none of its own.
    if (isAggregating(inner)) {
      this.aggregate = async (plan, ctx) => {
        const hidden = this.hidden(plan.model, ctx);
        const read: Names = [];
        const readable = this.readable(plan, ctx, (given, names) => canonicalAggregate(given, names, read), hidden);
        if (!hiddenIn(hidden, read)) return inner.aggregate(readable, ctx);
        return reduceAggregatePlan(readable, await this.query({ model: plan.model, where: plan.where, order: [], paging: { start: 0 } }, ctx));
      };
    }
    if (isWindowing(inner)) {
      this.window = async (plan, ctx) => {
        const hidden = this.hidden(plan.model, ctx);
        const read: Names = [];
        const readable = this.readable(plan, ctx, (given, names) => canonicalWindow(given, names, read), hidden);
        if (hiddenIn(hidden, read)) return null;
        const rows = await inner.window(readable, ctx);
        return rows && rows.map((row) => this.strip(row, hidden));
      };
    }
    passOn(this, inner, ["textScoresSpanTable", "textMatchesAny", "migrationApplied"]);
    // Judged as any save: where it settles a conflict, the record is written over the server's.
    if (inner.resave) {
      this.resave = (model, record, ctx) => {
        this.save(model, record, ctx);
        this.pending.at(-1)!.unchanged = true;
      };
    }
    // The store's own searches, with the read filter in the plan: never applied to finished hits, which
    // would leave fewer than asked for, or none.
    if (isTextSearching(inner)) {
      this.textSearch = async (plan, index, query, ctx, options) => {
        const hidden = this.hidden(plan.model, ctx);
        const readable = this.readable(plan, ctx, canonicalQuery, hidden);
        const spec = this.indexesOf(plan.model)?.find((candidate) => candidate.name === index);
        if (!spec && hidden) return null; // no telling what it covers
        this.refuseHidden(plan.model, spec?.fields.map((field) => field.path) ?? [], hidden);
        // Its scores would tell how common the words are among the records the filter leaves out, or may do.
        if (inner.textScoresSpanTable !== false && this.readFilter(plan.model, ctx)) return null;
        const hits = await inner.textSearch(readable, index, query, ctx, options);
        return hits && hits.map((hit) => ({ ...hit, row: this.strip(hit.row, hidden) }));
      };
    }
    if (isVectorSearching(inner)) {
      this.vectorSearch = async (plan, search, ctx) => {
        const hidden = this.hidden(plan.model, ctx);
        const readable = this.readable(plan, ctx, canonicalQuery, hidden);
        this.refuseHidden(plan.model, [search.field], hidden);
        const hits = await inner.vectorSearch(readable, search, ctx);
        return hits && hits.map((hit) => ({ ...hit, row: this.strip(hit.row, hidden) }));
      };
    }
  }

  /** Set when the wrapped store has an aggregate, window, text or vector search of its own. */
  readonly aggregate?: AggregatingBackend["aggregate"];
  readonly window?: WindowingBackend["window"];
  readonly textSearch?: TextSearchingBackend["textSearch"];
  readonly textScoresSpanTable?: boolean;
  readonly textMatchesAny?: boolean;
  readonly migrationApplied?: MigrationObservingBackend["migrationApplied"];
  readonly resave?: NonNullable<Backend["resave"]>;
  readonly vectorSearch?: VectorSearchingBackend["vectorSearch"];

  /** Set when the wrapped store patches in place (`policedPatch`). */
  readonly patchMany?: MultiPatchingBackend["patchMany"];
  readonly patch?: PatchingBackend["patch"];

  /**
   * `patchMany` under the policy: only rows the context can read are patched, it may neither filter by
   * nor write a hidden field, and with a `write` rule each row is judged as `persist` judges a save —
   * as stored, and as it would be after the patch. A row judged is written only while it is still as
   * judged: the write is a compare-and-set on its fields, tried again on the row as it now stands when
   * another write got in between.
   */
  private async policedPatch(
    inner: Backend & MultiPatchingBackend,
    model: string,
    where: ExpressionNode,
    ops: Record<string, PatchOp>,
    ctx: Context
  ): Promise<number> {
    const hidden = this.hidden(model, ctx);
    const readable = this.readable({ model, where, order: [], paging: { start: 0 } }, ctx, canonicalQuery, hidden);
    // Under another uuid a store may write the row over the one that has it, which nobody has judged.
    if ("uuid" in ops) throw new PolicyError(`Patching the uuid of "${model}" is denied.`);
    if (hidden || this.policy.write) {
      const written: Names = [];
      ops = this.rebuilt(`Patching "${model}"`, () => canonicalOps(ops, written));
      const named = hiddenIn(hidden, written);
      if (named) throw new PolicyError(`Write to "${model}.${named}" denied for the current context.`);
    }
    if (!this.policy.write) return inner.patchMany(model, readable.where, ops, ctx);
    const declared = this.fields.get(model) ?? [];
    let rows = await inner.query(readable, ctx);
    let count = 0;
    for (let attempt = 0; rows.length > 0; attempt++) {
      if (attempt === PATCH_ATTEMPTS) throw new Error(`patch on "${model}": the records kept changing under it; try again.`);
      const moved: string[] = [];
      for (const row of rows) {
        this.authorizeWrite(model, row, ctx);
        const after = copyStored(row);
        applyPatch(after, ops);
        this.authorizeWrite(model, after, ctx);
        const fields = [...declared, ...Object.keys(row)].filter((name) => name !== "uuid");
        const guard = and(parse(readable.where), eq("uuid", String(row.uuid)), unchanged(row, fields));
        if ((await inner.patchMany(model, guard.serialize(), ops, ctx)) > 0) count++;
        else moved.push(String(row.uuid));
      }
      // Moved since it was read: judged again as it now stands, if it still matches.
      rows = moved.length ? await inner.query({ ...readable, where: and(parse(readable.where), inList("uuid", moved)).serialize() }, ctx) : [];
    }
    return count;
  }

  registerModel(model: string, indexes: IndexSpec[], fields?: FieldSpec[]): void | Promise<void> {
    if (fields) this.fields.set(model, fields.map((field) => field.name));
    this.indexes.set(model, indexes);
    const mirrors = new Map<string, string>();
    for (const field of fields ?? []) if (field.mirroredBy) mirrors.set(field.name, field.mirroredBy);
    if (mirrors.size) this.mirrors.set(model, mirrors);
    else this.mirrors.delete(model);
    if (isSchemaAware(this.inner)) return this.inner.registerModel(model, indexes, fields);
  }

  /** `model`'s indexes as registered here, or with the store beneath: a manager may be defined over that alone. */
  private indexesOf(model: string): IndexSpec[] | undefined {
    return this.indexes.get(model) ?? registeredIndexes(this.inner, model);
  }

  /** What `model`'s portable indexes keep. */
  private derivedOf(model: string): readonly DerivedField[] {
    const indexes = this.indexesOf(model);
    if (!indexes?.length) return [];
    let fields = this.derived.get(indexes);
    if (!fields) this.derived.set(indexes, (fields = derivedFields(indexes)));
    return fields;
  }

  /**
   * The fields `ctx` may not see on `model`, as the store names them: a hidden field's legacy copy in
   * an open compatibility window is hidden with it, and so is what a policy beneath this one hides.
   */
  hiddenFields(model: string, ctx: Context): ReadonlySet<string> | null {
    const own = this.hidden(model, ctx);
    const beneath = (this.inner as Partial<FieldHiding>).hiddenFields?.(model, ctx);
    return own && beneath ? new Set([...own, ...beneath]) : (own ?? beneath ?? null);
  }

  private hidden(model: string, ctx: Context): ReadonlySet<string> | null {
    requireName(model);
    const names = this.policy.hide?.(model, ctx);
    if (!names || names.length === 0) return null;
    const hidden = new Set(names);
    for (const [canonical, legacy] of this.mirrors.get(model) ?? []) {
      if (hidden.has(canonical) || hidden.has(legacy)) {
        hidden.add(canonical);
        hidden.add(legacy);
      }
    }
    // What an index keeps of a hidden field tells its words, or its vector: by name, too, where nothing here
    // knows the index.
    const kept = [...hidden].flatMap((name) => [wordListName(name), compactName(name)]);
    for (const field of this.derivedOf(model)) if (hidden.has(field.source.split(".")[0]!)) kept.push(field.name);
    for (const name of [...kept, ...STORE_COPIES]) hidden.add(name);
    hidden.delete("uuid");
    return hidden;
  }

  /** `record` without the hidden fields (the same object when none of them is in it). */
  private strip(record: JsonObject, hidden: ReadonlySet<string> | null): JsonObject {
    if (!hidden || !Object.keys(record).some((key) => hidden.has(key))) return record;
    const copy: JsonObject = {};
    for (const [key, value] of Object.entries(record)) if (!hidden.has(key)) copy[key] = value;
    return copy;
  }

  /**
   * `plan` as the store may run it for `ctx`: with the context's read filter in it, and refused where it
   * filters or sorts by a hidden field, since its result would tell the field's value.
   *
   * What is checked is what the store gets: the plan as `rebuild` makes it from its known keys, reporting the
   * names it reads on the way (`expressions/canonical.ts`). The plan may come from outside, and one that is
   * read here one way and by the store another would pass the check and still read the field. A plan no rule
   * applies to is left as it is.
   */
  private readable<P extends { model: string; where: ExpressionNode }>(
    plan: P,
    ctx: Context,
    rebuild: (plan: P, names: Names) => P,
    hidden = this.hidden(plan.model, ctx)
  ): P {
    const filter = this.readFilter(plan.model, ctx);
    const own = this.judged(plan, ctx, rebuild, hidden, filter);
    return filter ? { ...own, where: narrowed(own.where, filter) } : own;
  }

  /** `readable`, without the read filter in it. */
  private judged<P extends { model: string; where: ExpressionNode }>(
    plan: P,
    ctx: Context,
    rebuild: (plan: P, names: Names) => P,
    hidden = this.hidden(plan.model, ctx),
    filter = this.readFilter(plan.model, ctx)
  ): P {
    const { model } = plan;
    if (!hidden && !filter) {
      if (joinsAnotherModel(plan.where)) throw new PolicyError(`Reading "${model}" by another model's records is denied: read that model first.`);
      return plan;
    }
    const names: Names = [];
    const own = this.rebuilt(`Reading "${model}"`, () => rebuild(plan, names));
    const named = hiddenIn(hidden, names);
    if (named) throw new PolicyError(`Reading "${model}" by "${named}" is denied for the current context.`);
    return own;
  }

  /** What `rebuild` makes of what a caller sent; one it can't rebuild can't be judged, and is refused. */
  private rebuilt<T>(what: string, rebuild: () => T): T {
    try {
      return rebuild();
    } catch (error) {
      throw new PolicyError(`${what} is denied: ${(error as Error).message}`);
    }
  }

  /** Refuse a search through fields hidden from the context: its hits would tell their values. */
  private refuseHidden(model: string, paths: readonly string[], hidden: ReadonlySet<string> | null): void {
    paths.forEach(requireName);
    const head = hiddenIn(hidden, paths);
    if (head) throw new PolicyError(`Searching "${model}" by "${head}" is denied for the current context.`);
  }

  /**
   * The context's read filter for `model`, naming fields as the store holds them. A policy written
   * against the canonical half of an open compatibility window would otherwise test the stale copy:
   * after an older build hands a record to someone else, the previous owner could still read it and
   * the new one couldn't.
   */
  private readFilter(model: string, ctx: Context): Expression | null {
    const filter = this.policy.read?.(model, ctx) ?? null;
    const mirrors = this.mirrors.get(model);
    if (!filter || !mirrors) return filter;
    return parse(substituteNode(filter.serialize(), mirrors));
  }

  /**
   * Migrations run on the store beneath the policy. Row policy is per-request authorization; applied
   * to a migration it would rewrite only the rows the context can see and journal the migration as
   * applied — a silent partial migration — or hide the migration lease and block every run.
   */
  migrationTarget(): Backend {
    return this.inner;
  }

  /**
   * Forward a raw query to the inner store. The query is opaque, so row-level `read` policy can't be
   * woven into it — the caller owns what it selects. Throws if the inner backend has no raw hatch.
   */
  async raw(query: unknown, ctx: Context): Promise<Record<string, unknown>[]> {
    if (!isRawQueryable(this.inner)) throw new Error("The wrapped backend does not support raw queries.");
    return this.inner.raw(query, ctx);
  }

  async query(plan: QueryPlan, ctx: Context): Promise<JsonObject[]> {
    const hidden = this.hidden(plan.model, ctx);
    const readable = this.readable(plan, ctx, canonicalQuery, hidden);
    if (hidden && readable.project) readable.project = readable.project.filter((path) => !hiddenIn(hidden, [path]));
    const rows = await this.inner.query(readable, ctx);
    return hidden ? rows.map((row) => this.strip(row, hidden)) : rows;
  }

  async queryUuids(plan: QueryPlan, ctx: Context): Promise<Uuid[]> {
    return this.inner.queryUuids(this.readable(plan, ctx, canonicalQuery), ctx);
  }

  // Count push-down survives the policy: rewrite first, then count natively if the inner store can.
  async count(plan: QueryPlan, ctx: Context): Promise<number> {
    const readable = this.readable(plan, ctx, canonicalQuery);
    if (isCounting(this.inner)) return this.inner.count(readable, ctx);
    return (await this.inner.query(readable, ctx)).length;
  }

  /**
   * Queue a write. The record as sent is checked now, so a plainly forbidden write fails where it is
   * made; the stored row it would replace is checked at `persist`, which is where the store can be read.
   */
  save(model: string, record: JsonObject, ctx: Context, dirty?: readonly string[], insert?: InsertMode): void {
    // No uuid (or an empty one) is a fresh insert, which the store gives a new uuid; any other
    // non-string would skip the stored-row check below yet still name a row once a store stringifies it.
    const uuid = record.uuid;
    if (uuid !== undefined && uuid !== null && typeof uuid !== "string") {
      throw new PolicyError(`Write to "${model}" denied: a record's uuid must be a string.`);
    }
    const hidden = this.hidden(model, ctx);
    // What a portable index keeps of a hidden field: the context's own value was computed without that
    // field, so it is dropped here and computed again once the hidden values are back (`keepHidden`).
    const derived = (key: string) => isDerivedName(key) && !!hiddenIn(hidden, [key]);
    if (Object.keys(record).some(derived)) record = Object.fromEntries(Object.entries(record).filter(([key]) => !derived(key)));
    const written = hiddenIn(hidden, Object.keys(record));
    if (dirty && hidden) {
      // A store removes a field that is listed as changed and that the record doesn't hold.
      dirty.forEach(requireName);
      dirty = dirty.filter((path) => !hiddenIn(hidden, [path]));
    }
    if (written) throw new PolicyError(`Write to "${model}.${written}" denied for the current context.`);
    this.authorizeWrite(model, record, ctx);
    this.pending.push({ kind: "save", model, record, ctx, dirty, insert });
  }

  remove(model: string, record: JsonObject, ctx: Context, where?: ExpressionNode, unmet?: UnmetRemoval): void {
    requireName(model);
    // A remove always names a stored row, so it is always checked against it: a uuid that isn't a
    // non-empty string (`["<uuid>"]`, which every store stringifies to the real one) is refused.
    if (typeof record.uuid !== "string" || !record.uuid) {
      throw new PolicyError(`Remove from "${model}" denied: a record's uuid must be a non-empty string.`);
    }
    // Whether the record goes tells whether it matches, as a read by the same filter would.
    if (where) where = this.condition(model, where, ctx);
    this.pending.push({ kind: "remove", model, record, ctx, where, unmet });
  }

  /** A removal's condition as the store may judge it (`judged`): the same one for all the removals of a flush it was given for. */
  private condition(model: string, given: ExpressionNode, ctx: Context): ExpressionNode {
    const known = this.conditions.get(given);
    if (known && known.model === model && known.ctx === ctx) return known.where;
    const { where } = this.judged({ model, where: given }, ctx, (plan, names) => ({ ...plan, where: canonicalFilter(plan.where, names) }));
    this.conditions.set(given, { model, ctx, where });
    return where;
  }

  /** Take the queue, and forget the conditions in it. */
  private taken(): PendingWrite[] {
    const { pending } = this;
    this.pending = [];
    this.conditions = new Map();
    return pending;
  }

  /**
   * Authorize every queued write against the row it would replace, then forward them all.
   *
   * Checking only the record a client sends is not authorization: over a transport, a client names
   * any uuid it likes, so it could overwrite or delete another tenant's row just by writing a record
   * that claims to be its own. So the stored row behind each uuid must be one this context can see —
   * under the read filter — and may write. A row it can't see is refused, and nothing is forwarded
   * unless every write passes. A uuid that names no row is an insert, or a removal with nothing to do
   * (two callers removing one record, say). As with any check before a write, a row another writer
   * creates or changes between the two is written, or removed, as it was judged.
   */
  async persist(ctx: Context): Promise<PersistResult> {
    const pending = this.taken();
    const { alone } = StoreQueue.of(this);
    const isKept = isKeptFor(this);
    const removals = new Map<string, { ctx: Context; row?: JsonObject }>();
    let result: PersistResult;
    try {
      const stored = await this.authorizeExisting(pending); // refused: the whole batch is dropped, none of it reaches the store
      result = await passFlushOn(this.inner, alone, () => this.forward(pending, stored, removals), ctx);
    } catch (error) {
      if (!forgetFlush(error)) throw error;
      if (isKept) throw notBegun(error);
      // The store couldn't be opened: the next persist writes them (`keptFlush.ts`).
      this.pending = [...pending, ...this.pending];
      const batch = new Set(pending);
      throw keepingFlush(error, () => void (this.pending = this.pending.filter((change) => !batch.has(change))));
    } finally {
      for (const [key, removal] of removals) if (this.removing.get(key) === removal) this.removing.delete(key);
    }
    // The saves were written with their hidden values put back: hand the caller what it may see. What a hook has written
    // along with its writes may be of a record it can't read.
    const own = new Set(pending.filter((change) => change.ctx === ctx).map(keyOfWrite));
    const seen = (kind: ChangeEvent["kind"]) => (change: PersistedChange): PersistedChange[] => {
      const { model, record } = change;
      if (!own.has(keyOfWrite(change)) && !this.mayHear({ kind, model, uuid: String(record.uuid), record }, ctx)) return [];
      const hidden = this.hidden(model, ctx);
      return [hidden ? { ...change, record: this.strip(record, hidden) } : change];
    };
    return { saved: result.saved.flatMap(seen("saved")), removed: result.removed.flatMap(seen("removed")) };
  }

  /** Queue these writes, authorized against the `stored` rows, on the store. */
  private forward(
    pending: readonly PendingWrite[],
    stored: Map<string, JsonObject>,
    removals: Map<string, { ctx: Context; row?: JsonObject }>
  ): void {
    for (const change of pending) {
      if (change.kind === "save") {
        const record = this.keepHidden(change, stored);
        // A later save of the same record in this batch keeps what this one wrote, not the stored row.
        if (typeof record.uuid === "string") stored.set(`${change.model}\0${record.uuid}`, record);
        if (change.unchanged) this.inner.resave!(change.model, record, change.ctx);
        else this.inner.save(change.model, record, change.ctx, change.dirty, change.insert);
      } else {
        const key = `${change.model}\0${String(change.record.uuid)}`;
        // (What is saved of the record beside it is written first, and stays if the removal's condition isn't met.)
        const removal = { ctx: change.ctx, row: stored.get(key) };
        removals.set(key, removal);
        this.removing.set(key, removal);
        this.inner.remove(change.model, change.record, change.ctx, change.where, change.unmet);
      }
    }
  }

  /**
   * A save as it reaches the store: the fields hidden from its context (which `save` made sure it
   * doesn't set) take their stored values, so writing back a record read without them keeps them.
   */
  private keepHidden(change: PendingWrite, stored: Map<string, JsonObject>): JsonObject {
    const hidden = this.hidden(change.model, change.ctx);
    const row = hidden && typeof change.record.uuid === "string" ? stored.get(`${change.model}\0${change.record.uuid}`) : undefined;
    const recomputed = hidden ? this.derivedOf(change.model).filter((field) => hidden.has(field.name)) : [];
    if (!hidden || (!row && !recomputed.length)) return change.record;
    const record = { ...change.record };
    if (row) for (const name of hidden) if (row[name] !== undefined) record[name] = row[name]!;
    for (const field of recomputed) applyDerived(record, field);
    return record;
  }

  /** Authorize the writes against the rows they replace; returns those rows, keyed `model\0uuid`. */
  private async authorizeExisting(pending: PendingWrite[]): Promise<Map<string, JsonObject>> {
    const rows = new Map<string, JsonObject>();
    // One lookup per (model, context): the rows these uuids name, as the store holds them.
    const groups = new Map<string, PendingWrite[]>();
    for (const change of pending) {
      if (typeof change.record.uuid !== "string" || !change.record.uuid) continue; // a fresh insert
      // An insert-only write never replaces a stored row (the inner backend refuses or skips it), so
      // there is no stored row to authorize — but only when the inner backend actually honours `insert`.
      if (change.insert && this.inner.capabilities.insertOnly) continue;
      const key = `${change.model}\0${this.contextKey(change.ctx)}`;
      groups.set(key, [...(groups.get(key) ?? []), change]);
    }
    for (const changes of groups.values()) {
      const { model, ctx } = changes[0]!;
      const uuids = [...new Set(changes.map((change) => String(change.record.uuid)))];
      const byUuid = { model, where: inList("uuid", uuids).serialize(), order: [], paging: { start: 0 } };
      const stored = await this.inner.query(byUuid, ctx);
      for (const row of stored) rows.set(`${model}\0${String(row.uuid)}`, row);
      if (!stored.length) continue; // none exist yet: all inserts, checked as sent
      const filter = this.readFilter(model, ctx);
      const readable = filter ? await this.inner.query({ ...byUuid, where: narrowed(byUuid.where, filter) }, ctx) : stored;
      const visible = new Set(readable.map((row) => String(row.uuid)));
      const named = new Set(uuids);
      for (const row of stored) {
        const uuid = String(row.uuid);
        if (!visible.has(uuid)) {
          throw new PolicyError(`Write to "${model}" denied for the current context: record ${JSON.stringify(uuid)} is not visible to it.`);
        }
        this.authorizeWrite(model, row, ctx); // and the row being replaced must be writable, too
        // A store may take two spellings for one uuid (an ObjectId in capitals). Under the other one the save would
        // not be known to replace this row, whose hidden values it is without.
        const isNew = (change: PendingWrite) => change.kind === "save" && !rows.has(`${model}\0${String(change.record.uuid)}`);
        if (!named.has(uuid) && this.hidden(model, ctx) && changes.some(isNew)) {
          throw new PolicyError(`Write to "${model}" denied: record ${JSON.stringify(uuid)} has to be saved under its uuid as it is stored.`);
        }
      }
    }
    return rows;
  }

  /** Contexts are compared by identity object; the same context queued twice shares one lookup. */
  private contextKey(ctx: Context): number {
    let key = this.contextKeys.get(ctx);
    if (key === undefined) {
      key = this.nextContextKey++;
      this.contextKeys.set(ctx, key);
    }
    return key;
  }

  /**
   * Drop the queued writes — without this, a rolled-back write would commit. Those here: what is on the queue of the store
   * beneath was queued by others (`persist`).
   */
  discardPending(): void {
    this.taken();
  }

  /**
   * The writes queued here, already checked as sent (they aren't checked again when put back). Writes
   * reach the inner backend only from `persist`, which queues and flushes them in one step.
   */
  takePending(): PendingQueue {
    return this.taken() as unknown as PendingQueue;
  }

  restorePending(taken: PendingQueue): void {
    this.pending = [...(taken as unknown as PendingWrite[]), ...this.pending];
  }

  changes(listener: ChangeListener, ctx: Context): Unsubscribe {
    return this.inner.changes((event) => {
      const visible = this.mayHear(event, ctx);
      if (visible) listener(visible);
    }, ctx);
  }

  /** `visible`, where a rule that denies `ctx` by throwing is no reason to fail the write it would hear of. */
  private mayHear(event: ChangeEvent, ctx: Context): ChangeEvent | null {
    try {
      return this.visible(event, ctx);
    } catch {
      return null;
    }
  }

  /** `event` as `ctx` may see it, or `null`. */
  private visible(event: ChangeEvent, ctx: Context): ChangeEvent | null {
    const filter = this.readFilter(event.model, ctx);
    if (event.kind === "saved") {
      if (!event.record) return filter ? null : event;
      if (filter && !filter.match(event.record)) return null;
      const record = this.strip(event.record, this.hidden(event.model, ctx));
      return record === event.record ? event : { ...event, record };
    }
    if (!filter) return event; // model fully readable → every event passes
    // A `removed` event carries only model+uuid. Of a removal made through here the record is known: it
    // is told to whoever could read it, and to the caller that asked for it. Of any other we can't prove
    // the record was visible to this context, so drop it rather than leak the uuid of another's record.
    const removal = this.removing.get(`${event.model}\0${event.uuid}`);
    return removal && (removal.ctx === ctx || (removal.row && filter.match(removal.row))) ? event : null;
  }

  private authorizeWrite(model: string, record: JsonObject, ctx: Context): void {
    // During an open window the legacy field is the authoritative copy (an older build may have handed the record to
    // someone else through it alone), for this rule as for the read filter.
    const mirrors = this.mirrors.get(model);
    if (this.policy.write && !this.policy.write(model, mirrors ? authoritative(record, mirrors) : record, ctx)) {
      throw new PolicyError(`Write to "${model}" denied for the current context.`);
    }
  }
}

/**
 * Where a store keeps copies of fields for its own indexes, by path beneath (Mongo: the dates of a TTL index, the
 * folded text of a case-insensitive key). No read returns them, so no one has a use for naming them.
 */
const STORE_COPIES = ["__ttl", "__ci"];

/** The first field of `hidden` that one of `paths` names, or reaches into. */
const hiddenIn = (hidden: ReadonlySet<string> | null, paths: readonly string[]): string | undefined =>
  hidden ? paths.map((path) => path.split(".")[0]!).find((head) => hidden.has(head)) : undefined;

/**
 * `where` under the read filter. The filter comes first: a condition is not evaluated on a record an earlier
 * one leaves out, and one that fails on a value would otherwise tell of a record the context can't see.
 */
const narrowed = (where: ExpressionNode, filter: Expression): ExpressionNode => (where.type === "all" ? filter : and(filter, parse(where))).serialize();

/** The rules are asked by name. A name that is none (`["User"]`) isn't the one they know, while a store may read it as that. */
function requireName(name: unknown): void {
  if (typeof name !== "string") throw new PolicyError(`${JSON.stringify(name)} isn't the name of a model or a field.`);
}

/** The record a write is of. */
const keyOfWrite = ({ model, record }: { model: string; record: JsonObject }): string => `${model}\0${String(record.uuid)}`;

/** How often a policed patch tries a row that keeps changing under it before giving up. */
const PATCH_ATTEMPTS = 64;

/** Whether a filter holds a semi-join (`related`), which a store answers by reading another model. */
export function joinsAnotherModel(node: ExpressionNode): boolean {
  if (node.type === "and" || node.type === "or") return node.expressions.some(joinsAnotherModel);
  if (node.type === "not") return joinsAnotherModel(node.expression);
  if (node.type === "any") return joinsAnotherModel(node.predicate);
  return node.type === "related";
}
