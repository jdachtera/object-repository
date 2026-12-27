import type {
  AggregatingBackend,
  MigrationObservingBackend,
  MigrationTargeting,
  Backend,
  ChangeEvent,
  ChangeListener,
  CheckingBackend,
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
  SerialPatchingBackend,
  TextSearchingBackend,
  VectorSearchingBackend,
  WindowingBackend,
  UnmetRemoval,
  Unsubscribe, PendingQueue
} from "../../core/Backend.ts";
import {
  isAggregating, isChecking, isCounting, isMultiPatching, isRawQueryable, isSchemaAware, isTextSearching, isVectorSearching, isWindowing
} from "../../core/Backend.ts";
import { passOn, type FieldHiding } from "./passOn.ts";
import { applyPatch, sameValue } from "../../repository/patch.ts";
import { applyDerived, compactName, derivedFields, isDerivedName, wordListName, type DerivedField } from "../../repository/derived.ts";
import { declaredModel } from "../util/declaredModels.ts";
import { registeredIndexes } from "../util/registeredIndexes.ts";
import { hiddenNames, mayWrite, readRule } from "../util/ruleAnswers.ts";
import { unchanged } from "../util/unchanged.ts";
import { UniqueConstraintError } from "../util/unique.ts";
import { forgetFlush, isKeptFor, keepingFlush, notBegun } from "../util/keptFlush.ts";
import { StoreQueue, keepsQueue, passOn as passFlushOn, type Writer } from "../../repository/storeQueue.ts";
import type { Batch } from "../../repository/batch.ts";
import { authoritative, substituteNode } from "../../repository/mirror.ts";
import type { Capabilities, Context, JsonObject, Uuid } from "../../core/types.ts";
import type { ExpressionNode, QueryPlan } from "../../core/QueryPlan.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { and, eq, inList } from "../../expressions/builders.ts";
import { canonicalAggregate, canonicalFilter, canonicalOps, canonicalQuery, canonicalWindow, type Names } from "../../expressions/canonical.ts";
import { parse } from "../../expressions/parse.ts";
import { reduceAggregatePlan } from "../../expressions/aggregateReduce.ts";
import { ObjectRepositoryError, RemovalConditionError } from "../../core/errors.ts";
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
  kind: "save" | "remove" | "check";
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
  /** What a policy above this one has queued to look at the record by (`CheckingBackend`). */
  check?: (stored: JsonObject | undefined) => void;
  /** Who has queued it (`StoreQueue.writer`). */
  writer?: Writer;
}

/** A record a flush writes to, as it was judged; `undefined` where there is none. */
interface Replaced {
  model: string;
  uuid: string;
  as: JsonObject | undefined;
  /** The writes to it, a save with the record that is queued for it. */
  by: Array<{ change: PendingWrite; record?: JsonObject }>;
}

/** A flush's writes as the rules have let them through (`judge`). */
interface Judged {
  /** What goes to the inner backend, in the order it was queued. */
  writes: PendingWrite[];
  /** By key, the records these replace or remove, where a rule was asked about them. */
  replaced: Map<string, Replaced>;
  /** The keys of the saves that found no record, and may only insert one. */
  inserted: string[];
  /** The removals by key, for who hears of them (`removing`). */
  removals: Map<string, { ctx: Context; row?: JsonObject }>;
  /** Those of them that name no record: there is nothing to remove, which is told as if there had been. */
  gone: PersistedChange[];
}

/** A record isn't as `policy` judged it any more when the store comes to write it. */
class RecordMoved extends Error {
  constructor(readonly policy: PolicyBackend, { model, uuid }: Replaced) {
    super(`Record ${JSON.stringify(uuid)} of "${model}" changed as it was written.`);
  }
}

/**
 * Per-context access rules (ARCHITECTURE.md §8). A rule answers at once: a promise from one, a `read` that answers
 * neither a filter nor `null` (a missing `return`), or a `hide` that answers a string or a path into a field is an error, not
 * a rule.
 *
 * `read` returns an expression AND-ed into every query for a model (row-level security via query
 * rewriting — the same mechanism as relation preprocessing). `write` authorizes a save/remove.
 * Both receive the ambient `Context` established by a transport adapter.
 */
export interface AccessPolicy {
  /** Extra filter for reads of `model`; `null` means unrestricted. */
  read?(model: string, ctx: Context): Expression | null;
  /**
   * Return false (or throw) to deny a write of `record` to `model`. A save is judged as sent; and where it replaces a
   * record, by that one too, and by what it makes of it: with the fields hidden from the caller, and with the stored
   * values of those a save of some fields only (`Backend.save`'s `dirty`) doesn't name. A removal names its record by
   * uuid alone, so for one `record` is the stored record; removing a record that isn't there does nothing, and asks
   * nothing. Asked again where another write came in between.
   */
  write?(model: string, record: JsonObject, ctx: Context): boolean;
  /**
   * Top-level fields of `model` the context may not see (a password hash, another user's email);
   * `null` or `[]` hides nothing. A hidden field is removed from every record the context reads —
   * query results and the change feed — and the context can't use it to find records: a filter or
   * sort that names it is refused, since the result would reveal its value. Nor can the context write
   * it: a save that sets it is refused, and a save without it keeps the stored value (a client that
   * never saw the field doesn't erase it by writing the rest of the record back). An edit that comes by sync goes
   * through without it instead (`SyncTargetAdapterOptions.policy`): it holds the whole record, as its device had it.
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
  /** Per model, its declared fields (`fieldsOf`), and per list of them, the renamed ones and what holds their values (`mirrorsOf`). */
  private readonly fields = new Map<string, readonly FieldSpec[]>();
  private readonly mirrors = new WeakMap<readonly FieldSpec[], ReadonlyMap<string, string>>();
  /** Per model, its declared indexes (`indexesOf`), and per list of indexes, what its portable ones keep. */
  private readonly indexes = new Map<string, IndexSpec[]>();
  private readonly derived = new WeakMap<IndexSpec[], DerivedField[]>();
  /** Weak, so a server minting a context per request doesn't accumulate them. */
  private readonly contextKeys = new WeakMap<Context, number>();
  private nextContextKey = 0;
  /** Those that listen here: the inner backend has nothing to tell of a removal that found no record. */
  private readonly listeners = new Set<ChangeListener>();

  constructor(
    private readonly inner: Backend,
    private readonly policy: AccessPolicy
  ) {
    this.capabilities = inner.capabilities;
    keepsQueue(this, inner, {
      split: (queue, isOwn) => {
        const [own, others]: [PendingWrite[], PendingWrite[]] = [[], []];
        for (const change of queue as unknown as PendingWrite[]) (isOwn(change.writer) ? own : others).push(change);
        return [own, others] as unknown as [PendingQueue, PendingQueue];
      }
    });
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
    passOn(this, inner, ["textScoresSpanTable", "textMatchesAny", "migrationApplied", "patchInTurn"]);
    // Judged as any save: where it settles a conflict, the record is written over the server's.
    if (inner.resave) {
      this.resave = (model, record, ctx) => {
        this.save(model, record, ctx);
        this.pending.at(-1)!.unchanged = true;
      };
    }
    if (isChecking(inner)) {
      this.queueCheck = (model, uuid, check, ctx) => void this.pending.push({ kind: "check", model, record: { uuid }, ctx, check });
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
  readonly queueCheck?: CheckingBackend["queueCheck"];
  readonly patchInTurn?: SerialPatchingBackend["patchInTurn"];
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
    const declared = this.fieldsOf(model).map((field) => field.name);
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
    if (fields) this.fields.set(model, fields);
    this.indexes.set(model, indexes);
    if (isSchemaAware(this.inner)) return this.inner.registerModel(model, indexes, fields);
  }

  /** `model`'s fields as registered here, or as declared by a manager over the store beneath alone, or one yet to register it. */
  private fieldsOf(model: string): readonly FieldSpec[] {
    return this.fields.get(model) ?? declaredModel(this.inner, model)?.fields ?? NO_FIELDS;
  }

  /** `model`'s renamed fields whose compatibility window is open → the legacy field that holds the value of each. */
  private mirrorsOf(model: string): ReadonlyMap<string, string> {
    const fields = this.fieldsOf(model);
    let mirrors = this.mirrors.get(fields);
    if (!mirrors) {
      mirrors = new Map(fields.flatMap(({ name, mirroredBy }) => (mirroredBy ? [[name, mirroredBy] as const] : [])));
      this.mirrors.set(fields, mirrors);
    }
    return mirrors;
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
    const names = hiddenNames(this.policy, model, ctx);
    if (!names) return null;
    const hidden = new Set(names);
    for (const [canonical, legacy] of this.mirrorsOf(model)) {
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
    const filter = readRule(this.policy, model, ctx);
    const mirrors = this.mirrorsOf(model);
    if (!filter || !mirrors.size) return filter;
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
    // field, so it is dropped here and computed again once the hidden values are back (`merged`).
    const derived = (key: string) => isDerivedName(key) && !!hiddenIn(hidden, [key]);
    if (Object.keys(record).some(derived)) record = Object.fromEntries(Object.entries(record).filter(([key]) => !derived(key)));
    const written = hiddenIn(hidden, Object.keys(record));
    if (dirty) {
      // A store removes a field that is listed as changed and that the record doesn't hold. Listed by a path into it, a
      // store may write a part of it by itself: the record holds the field whole, which is what the rules are asked about.
      dirty.forEach(requireName);
      dirty = [...new Set(dirty.map((path) => path.split(".")[0]!))].filter((name) => !hidden?.has(name));
    }
    if (written) throw new PolicyError(`Write to "${model}.${written}" denied for the current context.`);
    this.authorizeWrite(model, record, ctx);
    this.pending.push({ kind: "save", model, record, ctx, dirty, insert, writer: StoreQueue.of(this).writer });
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
    this.pending.push({ kind: "remove", model, record, ctx, where, unmet, writer: StoreQueue.of(this).writer });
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
   * (two callers removing one record, say).
   *
   * What was judged is what is written over: the inner backend looks at each row again as it writes (`queueCheck`), and
   * a save that found none may only insert. A write of someone else's in between has all of it judged again, on the
   * rows as they are then. (An inner backend without `queueCheck` writes over what came in between.)
   */
  async persist(ctx: Context): Promise<PersistResult> {
    const pending = this.taken();
    const { alone } = StoreQueue.of(this);
    const isKept = isKeptFor(this);
    let result: PersistResult;
    try {
      result = await this.write(pending, alone, ctx);
    } catch (error) {
      if (!forgetFlush(error)) throw error;
      if (isKept) throw notBegun(error);
      // The store couldn't be opened: the next persist judges them anew, and writes them (`keptFlush.ts`).
      this.pending = [...pending, ...this.pending];
      const batch = new Set(pending);
      throw keepingFlush(error, () => void (this.pending = this.pending.filter((change) => !batch.has(change))));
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

  /** Judge `pending` and store it, all of it or nothing, until no other write has come in between. (`alone`: see `passOn`.) */
  private async write(pending: readonly PendingWrite[], alone: Batch | null, ctx: Context): Promise<PersistResult> {
    let judged = this.judge(pending, await this.authorizeExisting(pending)); // refused: none of it reaches the store
    let attempt = 1;
    const again = async (error: unknown) => {
      const { inserted } = judged;
      const beaten = error instanceof UniqueConstraintError && inserted.length > 0;
      if (!beaten && !(error instanceof RecordMoved && error.policy === this)) return undefined;
      if (attempt++ === PATCH_ATTEMPTS) throw new Error("persist: the records kept changing under it; try again.");
      this.told(judged);
      const stored = await this.authorizeExisting(pending);
      // The uuid that was taken isn't one of a save that was to insert here for want of a record: the caller's own `create`,
      // or another unique key.
      if (beaten && !inserted.some((key) => stored.has(key))) throw error;
      judged = this.judge(pending, stored);
      return () => this.forward(judged, ctx);
    };
    try {
      const { saved, removed } = await passFlushOn(this.inner, alone, () => this.forward(judged, ctx), ctx, again);
      const { gone } = judged;
      for (const { model, record } of gone) {
        for (const listener of this.listeners) listener({ model, uuid: String(record.uuid), kind: "removed" });
      }
      return { saved, removed: [...removed, ...gone] };
    } finally {
      this.told(judged);
    }
  }

  /** The flush of `judged` is over, and who hears of its removals has heard (`removing`). */
  private told({ removals }: Judged): void {
    for (const [key, removal] of removals) if (this.removing.get(key) === removal) this.removing.delete(key);
  }

  /** Queue the writes on the store beneath, each held to the record it was judged by where the store can do that. */
  private forward({ writes, replaced, removals }: Judged, ctx: Context): void {
    const { inner } = this;
    if (isChecking(inner)) {
      for (const each of replaced.values()) {
        inner.queueCheck(each.model, each.uuid, (now) => {
          if (!this.holds(each, now)) throw new RecordMoved(this, each);
        }, ctx);
      }
    }
    for (const [key, removal] of removals) this.removing.set(key, removal);
    for (const { kind, model, record, ctx, unchanged, dirty, insert, where, unmet, check } of writes) {
      if (kind === "check") {
        const seen = (now: JsonObject | undefined) => now && this.strip(now, this.hidden(model, ctx));
        (inner as Backend & CheckingBackend).queueCheck(model, String(record.uuid), (now) => check!(seen(now)), ctx);
      } else if (kind === "remove") inner.remove(model, record, ctx, where, unmet);
      else if (unchanged) inner.resave!(model, record, ctx);
      else inner.save(model, record, ctx, dirty, insert);
    }
  }

  /**
   * Whether the writes to a record may be made on it as it is `now`. Where it has changed since it was read, they are judged
   * once more here, and what was queued for them is brought up to it: someone who saves a record over and over can't
   * keep another's save from ever finding it as it was read.
   */
  private holds(each: Replaced, now: JsonObject | undefined): boolean {
    const { model, as, by } = each;
    if (!as || !now) return as === now;
    const moved = differing(as, now);
    if (!moved.length) return true;
    const { ctx } = by[0]!.change;
    const hidden = this.hidden(model, ctx);
    // Of a whole record, a store may have its write ready by now, with the hidden values as they were.
    const ready = by.some(({ change }) => change.kind === "save" && !change.dirty) && moved.some((name) => hidden?.has(name));
    if (ready || by.some(({ change }) => change.ctx !== ctx)) return false;
    try {
      const filter = this.readFilter(model, ctx);
      if (filter && !filter.match(now)) return false;
      this.authorizeWrite(model, now, ctx);
      let [was, is] = [as, now];
      const updates: Array<() => void> = [];
      for (const { change, record } of by) {
        if (!record) continue;
        [was, is] = [this.merged(change, was), this.merged(change, is)];
        this.authorizeWrite(model, is, ctx);
        // (What a hook below has made of a field stays.)
        const stale = differing(was, is).filter((name) => sameValue(record[name] ?? null, was[name] ?? null));
        const values = is;
        updates.push(() => {
          for (const name of stale) {
            if (values[name] === undefined) delete record[name];
            else record[name] = values[name]!;
          }
        });
      }
      for (const update of updates) update();
      each.as = now;
      return true;
    } catch {
      return false; // refused, or not to be told here: it is read and judged again
    }
  }

  /** `pending` as it is to be written, given the rows it replaces (`authorizeExisting`); throws `PolicyError` to refuse it. */
  private judge(pending: readonly PendingWrite[], stored: ReadonlyMap<string, JsonObject>): Judged {
    const judged: Judged = { writes: [], replaced: new Map(), inserted: [], removals: new Map(), gone: [] };
    const { write, read, hide } = this.policy;
    const ruled = !!(write || read || hide); // else there is nothing to hold a write to
    const { insertOnly } = this.inner.capabilities;
    const made = new Map<string, JsonObject>(); // by row, what the writes before have made of it
    const keyOf = ({ model, record }: PendingWrite) => `${model}\0${String(record.uuid)}`;
    const gives = ({ insert }: PendingWrite) => !!insert && insertOnly; // way to a record that is there
    const saves = new Set(pending.filter((change) => change.kind === "save").map(keyOf));
    const counted = new Set(pending.filter((change) => !gives(change)).map(keyOf));
    for (const change of pending) {
      const { model, ctx } = change;
      if (change.kind === "check") {
        judged.writes.push(change);
        continue;
      }
      const uuid = typeof change.record.uuid === "string" ? change.record.uuid : "";
      const key = keyOf(change);
      const row = uuid ? stored.get(key) : undefined;
      // Two spellings of a uuid that a store takes for one name one row.
      const at = row ? `${model}\0${String(row.uuid)}` : key;
      const before = made.get(at) ?? row;
      const note = (record?: JsonObject) => {
        if (!ruled || !(row || (uuid && !insertOnly)) || (gives(change) && before)) return;
        const replaced = judged.replaced.get(at);
        if (replaced) replaced.by.push({ change, record });
        else judged.replaced.set(at, { model, uuid: row ? String(row.uuid) : uuid, as: row, by: [{ change, record }] });
      };
      if (change.kind === "remove") {
        note();
        // (What the batch saves of the record is written first, and stays if the removal's condition isn't met.)
        if (before || saves.has(key)) judged.writes.push(change);
        else if (change.where && change.unmet === "fail") throw new RemovalConditionError(model, uuid);
        else if (!change.where) judged.gone.push({ model, record: change.record });
        judged.removals.set(key, { ctx, row: before });
        continue;
      }
      const record = this.merged(change, gives(change) ? undefined : before);
      note(record);
      if (before && !gives(change)) this.authorizeWrite(model, record, ctx);
      let { insert } = change;
      if (uuid && !before && ruled && !change.unchanged) {
        // It may only insert, then. So may one that would give way, where another write of the batch counts on its record.
        if (insertOnly && (!insert || counted.has(key))) insert = "fail";
        if (insert !== change.insert) judged.inserted.push(key);
      }
      if (uuid && !(before && gives(change))) made.set(at, record);
      judged.writes.push({ ...change, record, insert });
    }
    return judged;
  }

  /**
   * What a save makes of the record it replaces (`before`), whole: a store may write all of it or only the fields named as
   * changed. The fields hidden from its context (which `save` made sure it doesn't set) take their stored values, so
   * writing back a record read without them keeps them. A copy: a layer below may change the one it is given, and the
   * save may have to be made again.
   */
  private merged(change: PendingWrite, before: JsonObject | undefined): JsonObject {
    const { model, dirty } = change;
    const hidden = this.hidden(model, change.ctx);
    const sent = new Map(Object.entries(change.record));
    let fields = sent;
    if (before && dirty) {
      fields = new Map([...Object.entries(before), ["uuid", change.record.uuid!]]);
      for (const name of dirty) {
        if (sent.get(name) === undefined) fields.delete(name);
        else fields.set(name, sent.get(name)!);
      }
    } else if (before && hidden) {
      for (const name of hidden) if (before[name] !== undefined) fields.set(name, before[name]!);
    }
    const record = copyStored(Object.fromEntries(fields) as JsonObject);
    if (hidden) for (const field of this.derivedOf(model)) if (hidden.has(field.name)) applyDerived(record, field);
    return record;
  }

  /** Authorize the writes against the rows they replace; returns those rows, keyed `model\0uuid`, the uuid as the write has it. */
  private async authorizeExisting(pending: readonly PendingWrite[]): Promise<Map<string, JsonObject>> {
    const rows = new Map<string, JsonObject>();
    // One lookup per (model, context): the rows these uuids name, as the store holds them.
    const groups = new Map<string, PendingWrite[]>();
    for (const change of pending) {
      if (change.kind === "check" || typeof change.record.uuid !== "string" || !change.record.uuid) continue; // a fresh insert
      // An insert-only write never replaces a stored row (the inner backend refuses or skips it), so
      // there is no stored row to authorize — but only when the inner backend actually honours `insert`.
      if (change.insert && this.inner.capabilities.insertOnly) continue;
      const key = `${change.model}\0${this.contextKey(change.ctx)}`;
      const group = groups.get(key);
      if (group) group.push(change);
      else groups.set(key, [change]);
    }
    for (const changes of groups.values()) {
      const { model, ctx } = changes[0]!;
      const read = (uuids: Iterable<string>, seen: Expression | null) => {
        const where = inList("uuid", [...uuids]).serialize();
        return this.inner.query({ model, where: seen ? narrowed(where, seen) : where, order: [], paging: { start: 0 } }, ctx);
      };
      const uuids = new Set(changes.map((change) => String(change.record.uuid)));
      const there = await read(uuids, null);
      if (!there.length) continue; // none exist yet: all inserts, checked as sent
      const filter = this.readFilter(model, ctx);
      const visible = filter ? await read(uuids, filter) : there;
      const seen = new Set(visible.map((row) => String(row.uuid)));
      const unseen = there.map((row) => String(row.uuid)).filter((uuid) => !seen.has(uuid));
      const [other] = unseen.length ? await read(unseen, null) : []; // (unless it is gone by now)
      if (other) {
        const uuid = JSON.stringify(String(other.uuid));
        throw new PolicyError(`Write to "${model}" denied for the current context: record ${uuid} is not visible to it.`);
      }
      const found = new Set<string>();
      const keep = (uuid: string, row: JsonObject) => {
        found.add(uuid);
        rows.set(`${model}\0${uuid}`, row);
      };
      for (const row of visible) keep(String(row.uuid), row);
      // A store may take two spellings for one uuid (an ObjectId in capitals). Whether one that wasn't found names a row all
      // the same, and which, it is asked.
      const pair = async (spelled: string[]): Promise<void> => {
        const [row] = spelled.length ? await read(spelled, filter) : [];
        if (!row) return;
        if (spelled.length === 1) return keep(spelled[0]!, row);
        const half = spelled.length >> 1;
        await pair(spelled.slice(0, half));
        await pair(spelled.slice(half));
      };
      await pair([...uuids].filter((uuid) => !found.has(uuid)));
      for (const row of visible) this.authorizeWrite(model, row, ctx); // the row being replaced must be writable, too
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

  /** The writes queued here, already checked as sent (they aren't checked again when put back). */
  takePending(): PendingQueue {
    return this.taken() as unknown as PendingQueue;
  }

  restorePending(taken: PendingQueue): void {
    this.pending = [...(taken as unknown as PendingWrite[]), ...this.pending];
  }

  changes(listener: ChangeListener, ctx: Context): Unsubscribe {
    const deliver = (event: ChangeEvent): void => {
      const visible = this.mayHear(event, ctx);
      if (visible) listener(visible);
    };
    this.listeners.add(deliver);
    const unsubscribe = this.inner.changes(deliver, ctx);
    return () => {
      this.listeners.delete(deliver);
      unsubscribe();
    };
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
      return this.without(event, event.record, this.hidden(event.model, ctx));
    }
    if (!filter) return event; // model fully readable → every event passes
    // A `removed` event carries only model+uuid. Of a removal made through here the record is known: it
    // is told to whoever could read it, and to the caller that asked for it. Of any other we can't prove
    // the record was visible to this context, so drop it rather than leak the uuid of another's record.
    const removal = this.removing.get(`${event.model}\0${event.uuid}`);
    return removal && (removal.ctx === ctx || (removal.row && filter.match(removal.row))) ? event : null;
  }

  /** The events of saves without what is hidden from a reader (`without`), by the names of that. */
  private readonly stripped = new WeakMap<ChangeEvent, Map<string, ChangeEvent>>();

  /**
   * The event of a save without the hidden fields, one for all from whom the same are hidden: a save is told to everybody
   * who listens at once, there may be thousands of them, and to copy a record of very many fields for each takes seconds.
   */
  private without(event: ChangeEvent, record: JsonObject, hidden: ReadonlySet<string> | null): ChangeEvent {
    if (!hidden) return event;
    let copies = this.stripped.get(event);
    if (!copies) this.stripped.set(event, (copies = new Map()));
    const names = JSON.stringify([...hidden].sort());
    let copy = copies.get(names);
    if (!copy) {
      const stripped = this.strip(record, hidden);
      copies.set(names, (copy = stripped === record ? event : { ...event, record: stripped }));
    }
    return copy;
  }

  private authorizeWrite(model: string, record: JsonObject, ctx: Context): void {
    // During an open window the legacy field is the authoritative copy (an older build may have handed the record to
    // someone else through it alone), for this rule as for the read filter.
    if (!mayWrite(this.policy, model, authoritative(record, this.mirrorsOf(model)), ctx)) {
      throw new PolicyError(`Write to "${model}" denied for the current context.`);
    }
  }
}

const NO_FIELDS: readonly FieldSpec[] = [];

/** The fields in which two records differ, a null one being an absent one: a column can't tell them apart. */
const differing = (a: JsonObject, b: JsonObject): string[] =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((name) => !sameValue(a[name] ?? null, b[name] ?? null));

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

/** How often a policed patch or persist tries a row that keeps changing under it before giving up. */
const PATCH_ATTEMPTS = 64;

/** Whether a filter holds a semi-join (`related`), which a store answers by reading another model. */
export function joinsAnotherModel(node: ExpressionNode): boolean {
  if (node.type === "and" || node.type === "or") return node.expressions.some(joinsAnotherModel);
  if (node.type === "not") return joinsAnotherModel(node.expression);
  if (node.type === "any") return joinsAnotherModel(node.predicate);
  return node.type === "related";
}
