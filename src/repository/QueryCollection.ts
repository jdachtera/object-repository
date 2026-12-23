import type { QueryPlan, AggregatePlan, WindowPlan, WindowFn, WindowFnKind, ExpressionNode, ValueNode } from "../core/QueryPlan.ts";
import type { JsonObject, JsonValue, Paging, SortKey, Uuid } from "../core/types.ts";
import type { Expression } from "../expressions/Expression.ts";
import { all, and, or, not, eq, gt, gte, lt, lte, isNull, inList, type Comparand } from "../expressions/builders.ts";
import type { IndexSpec, TextSearchOptions } from "../core/Backend.ts";
import { holdWords, parseTextQuery, scoreRecords, textSearch, typedTextQuery, type TextFields } from "../expressions/textSearch.ts";
import type { WordSearch } from "./wordSearch.ts";
import type { NearestOptions } from "./nearest.ts";
import { field, parseValue, type ValueExpr } from "../expressions/values.ts";
import { nullsFirst, orderKind, ORDER_KINDS, sortKeyReader, type OrderKind } from "../expressions/order.ts";
import { computeWindow } from "../expressions/windowReduce.ts";
import { TextKeys, TextMap } from "../expressions/textKeys.ts";
import { parseMongoFilter, type MongoFilter } from "../expressions/mongoFilter.ts";
import { liveQuery } from "./liveQuery.ts";
import { AGGREGATORS, type AggregateExpr, type Aggregators } from "./aggregate.ts";
import { projectValue, valueNodePaths, type InferSelection, type Selection } from "./projection.ts";
import type { Where } from "./where.ts";

/** Above this many rows, an in-memory aggregate is flagged (the "no silent O(n)" rule, §11). */
const IN_MEMORY_AGGREGATE_WARN_THRESHOLD = 50_000;

/** Flag an aggregate or window computed in memory over more rows than the threshold. */
export function warnIfUnbounded(model: string, rowCount: number): void {
  if (rowCount > IN_MEMORY_AGGREGATE_WARN_THRESHOLD) {
    // eslint-disable-next-line no-console
    console.warn(`[orm] aggregating ${rowCount} rows in memory on "${model}"; consider a backend that pushes the aggregate down.`);
  }
}

/** One group of an aggregate as the repository returns it: the decoded key values and the reductions. */
export interface GroupedRow {
  /** The group-key values, parallel to the plan's `groupBy` (see `groupBy` for their form). */
  key: unknown[];
  /**
   * A number; a bigint for a `sum`/`min`/`max` over a `bigint()` field, a `Decimal` over a `decimal()` one;
   * text or null for `minText`/`maxText`, an array for `collect`.
   */
  values: Record<string, number | bigint | string | null | JsonValue[]>;
}

/**
 * The type of a `groupBy` key over a field of type `V`: the field's value as an instance holds it,
 * except over a relation, whose key is the related record's uuid — `string` for a to-one (`| null`
 * where it is unset), `string[]` for a to-many. A relation is told from its instance type, which has
 * a `uuid: string` (as every model's does).
 */
export type GroupKey<V> = V extends Date
  ? V
  : V extends ReadonlyArray<infer E>
    ? E extends { uuid: string }
      ? string[]
      : V
    : V extends { uuid: string }
      ? string
      : V;

/** The names of a model's fields holding a `number[]`: what `nearest()` can search. */
export type VectorKeys<T> = { [K in keyof T & string]-?: NonNullable<T[K]> extends number[] ? K : never }[keyof T & string];

/** Per-read options that stay off the serializable `QueryPlan` (a Repository-execution concern). */
export interface ReadOptions {
  /** Include soft-deleted rows (default: excluded on a soft-delete model). */
  includeDeleted?: boolean;
}

/** What a `QueryCollection` needs from its repository to execute a plan. */
export interface Queryable<T> {
  readonly modelName: string;
  runQuery(plan: QueryPlan, options?: ReadOptions): Promise<T[]>;
  runQueryUuids(plan: QueryPlan, options?: ReadOptions): Promise<Uuid[]>;
  runCount(plan: QueryPlan, options?: ReadOptions): Promise<number>;
  /** Fetch rows projecting/loading only what `selection` references (projection-driven). */
  runProject(plan: QueryPlan, selection: Selection, options?: ReadOptions): Promise<unknown[]>;
  /**
   * Run a grouped aggregate: pushed down where the backend can, else reduced over the stored rows —
   * the same numbers either way — with each key decoded as `groupBy` describes.
   */
  runAggregate(plan: AggregatePlan, options?: ReadOptions): Promise<GroupedRow[]>;
  /** Push a ranking window down to the backend (rows + window columns); `null` if it can't. */
  runWindow(plan: WindowPlan, options?: ReadOptions): Promise<unknown[] | null>;
  /** `join` in one query of the store, or `null` where it has none for it. */
  runJoin?(
    plan: QueryPlan,
    other: unknown,
    otherPlan: QueryPlan,
    on: { local: string; remote: string },
    left: boolean,
    options?: ReadOptions,
    otherOptions?: ReadOptions
  ): Promise<Array<[T, unknown]> | null>;
  /** `recurse` in one query of the store, or `null` where it has none for it. */
  runRecurse?(
    plan: QueryPlan,
    step: { local: string; remote: string; where: ExpressionNode; maxDepth?: number },
    options?: ReadOptions
  ): Promise<Array<{ record: T; depth: number }> | null>;
  /** Whether one of these fields is being renamed: what an index keeps of it may be out of date (`mirror.ts`). */
  renaming?(paths: readonly string[]): Promise<boolean>;
  /** The engine's own full-text search of a declared `text` index, or `null` where it has none. */
  runTextSearch?(plan: QueryPlan, index: string, query: string, options?: ReadOptions, search?: TextSearchOptions): Promise<Array<{ record: T; score: number }> | null>;
  /** The portable search by the word lists of a `portable` text index. */
  runWordSearch?(plan: QueryPlan, search: WordSearch, options?: ReadOptions): Promise<Array<{ record: T; score: number }>>;
  /** The records whose vector is nearest to a given one (`nearest`), best first. */
  runNearest?(plan: QueryPlan, property: string, vector: readonly number[], options: NearestOptions, read?: ReadOptions): Promise<Array<{ record: T; score: number }>>;
  /** The model's indexes, for what a `portable` one keeps. */
  readonly indexes?: readonly IndexSpec[];
  /** A sort key's value as every engine and the reference compute it alike. */
  foldSortValue?(value: ValueNode): ValueNode;
  /** Encode a scalar property's runtime value to its stored (comparable) form. */
  encodeKey(property: string, value: unknown): JsonValue;
  /**
   * The record of an instance that has just been read, as it is stored: for keyset cursors. The instance can show less (a
   * relation whose record is gone, a field the model doesn't declare), or an edit.
   */
  readForm?(instance: T): Readonly<JsonObject> | undefined;
  /** The one kind of value a sort key has in every record, where there is one. */
  keyKind?(key: SortKey): OrderKind | undefined;
  /** Whether the model has a field of that name. */
  declares?(property: string): boolean;
  /** Whether a cursor can go on from a value of a sort key: not from an array or object, nor from one its field doesn't take. */
  isCursorValue?(key: SortKey, value: JsonValue): boolean;
  /**
   * Register a listener fired after a committed change to this model. `options.where` scopes it: the
   * listener fires only when the changed record matches that filter before or after the write (omit to
   * fire on every change). The hook `liveQuery`/`subscribe` re-run on. Returns an unsubscribe.
   */
  subscribeChanges(listener: () => void, options?: { where?: ExpressionNode }): () => void;
}

/** One ranking window column descriptor (from the `windowed` builder). */
export interface WindowFnDescriptor {
  kind: WindowFnKind;
}

/** The factory handed to `windowed` — `w => ({ rank: w.rank(), n: w.rowNumber() })`. */
export interface WindowFunctions {
  /** Sequential 1,2,3… within the partition (ties broken by input order). */
  rowNumber(): WindowFnDescriptor;
  /** 1,1,3 — tied rows share a rank, then a gap. */
  rank(): WindowFnDescriptor;
  /** 1,1,2 — tied rows share a rank, no gap. */
  denseRank(): WindowFnDescriptor;
}

const WINDOW_FNS: WindowFunctions = {
  rowNumber: () => ({ kind: "rowNumber" }),
  rank: () => ({ kind: "rank" }),
  denseRank: () => ({ kind: "denseRank" })
};

/** One page of a keyset (cursor) traversal. `nextCursor` is null once the end is reached. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

/**
 * An immutable, chainable query builder (ARCHITECTURE.md §3). Each method returns a new
 * collection, so a base query can be branched without shared mutation. `list()`/`listUuids()`
 * build a `QueryPlan` and hand it to the repository.
 */
export class QueryCollection<T> {
  constructor(
    private readonly source: Queryable<T>,
    private readonly expression: Expression = all(),
    private readonly order: readonly SortKey[] = [],
    private readonly paging: Paging = { start: 0 },
    private readonly includeDeletedFlag = false
  ) {}

  /** The per-read options this collection carries (currently just the soft-delete inclusion flag). */
  private opts(): ReadOptions {
    return { includeDeleted: this.includeDeletedFlag };
  }

  /** Narrow with an additional filter (AND-combined with any existing filter). */
  filter(expression: Expression): QueryCollection<T> {
    const combined =
      this.expression.serialize().type === "all" ? expression : and(this.expression, expression);
    return new QueryCollection(this.source, combined, this.order, this.paging, this.includeDeletedFlag);
  }

  /** Include soft-deleted rows in the results (a no-op on a model without soft-delete). */
  includeDeleted(): QueryCollection<T> {
    return new QueryCollection(this.source, this.expression, this.order, this.paging, true);
  }

  /**
   * Narrow with a **typed** Mongo-shaped filter — `where({ age: { $gte: 18 }, "sub.tier": "gold" })`.
   * Field names and operator value types are checked against the model (top-level *and* dotted paths
   * into `embedded()` subdocuments), the type-safe alternative to the stringly-typed `filter(eq(…))`.
   * Compiles to the same AST as the Mongo compat facade.
   */
  where(filter: Where<T>): QueryCollection<T> {
    return this.filter(parseMongoFilter(filter as MongoFilter));
  }

  /**
   * Append a sort key: a field, or a computed value — `sort(lower(field("name")))`, `sort(toNumber(field("v")),
   * { descending: true })`. `nulls` places the records without a value; by default they come first
   * ascending and last descending. `sort(field, true)` is `sort(field, { descending: true })`.
   */
  sort(property: keyof T & string, options?: boolean | SortOptions): QueryCollection<T>;
  sort(expr: ValueExpr, options?: boolean | SortOptions): QueryCollection<T>;
  sort(key: (keyof T & string) | ValueExpr, options: boolean | SortOptions = false): QueryCollection<T> {
    const { descending = false, nulls } = typeof options === "boolean" ? { descending: options } : options;
    const folded = (expr: ValueNode): ValueNode => this.source.foldSortValue?.(expr) ?? expr;
    const sortKey: SortKey =
      typeof key === "string"
        ? { property: key, descending, ...(nulls ? { nulls } : {}) }
        : { property: "", descending, ...(nulls ? { nulls } : {}), expr: folded(key.serialize()) };
    return new QueryCollection(this.source, this.expression, [...this.order, sortKey], this.paging, this.includeDeletedFlag);
  }

  /** Restrict to a `[start, end)` window. */
  slice(start: number, end?: number): QueryCollection<T> {
    // `start`/`end` become a SQL OFFSET/LIMIT that is inlined (not a bound param), so reject a
    // non-integer window here — the friendly early error for an untrusted/stringly-typed offset.
    if (!Number.isInteger(start) || start < 0) {
      throw new Error(`slice(start) must be a non-negative integer, got ${JSON.stringify(start)}`);
    }
    if (end !== undefined && (!Number.isInteger(end) || end < start)) {
      throw new Error(`slice(end) must be an integer >= start, got ${JSON.stringify(end)}`);
    }
    return new QueryCollection(this.source, this.expression, this.order, { start, end }, this.includeDeletedFlag);
  }

  /**
   * Keyset (cursor) pagination — the O(1)-seek alternative to `slice()`'s `OFFSET`. Instead of
   * skipping rows, it seeks past the last row of the previous page with a `WHERE (sortKeys, uuid) >
   * cursor` predicate that pushes down like any other filter (so it uses an index rather than
   * counting past the offset). `uuid` is appended as a tiebreaker for a total, stable order.
   *
   *   let page = await users.sort("age").page({ limit: 20 });
   *   while (page.hasMore) page = await users.sort("age").page({ limit: 20, after: page.nextCursor! });
   *
   * The cursor is an opaque token bound to this query's ordering; reusing it under a different `sort`
   * throws. Ignores any prior `slice()`. A sort key may be null: the seek follows the key's null placement.
   * A computed key (`sort(lower(field("name")))`) seeks by its value too.
   */
  async page(options: { limit: number; after?: string | null }): Promise<Page<T>> {
    const { limit } = options;
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("page(): `limit` must be a positive integer");
    if (this.order.some((key) => key.expr && JSON.stringify(key.expr).includes('"type":"relatedAggregate"'))) {
      // The cursor would hold another model's aggregate, which moves as that model is written.
      throw new Error("page(): keyset paging can't follow a sort by another model's aggregate (relatedCount, …); use offset paging (`.slice(start, end)`), or sort by a stored counter.");
    }

    // Effective order = the declared keys plus a uuid tiebreaker, so the traversal is deterministic.
    const keys: SortKey[] = [...this.order, { property: "uuid", descending: false }];
    const signature = keys
      .map((k) => `${k.expr ? JSON.stringify(k.expr) : k.property}:${k.descending ? "desc" : "asc"}${k.nulls ? `:nulls-${k.nulls}` : ""}`)
      .join(",");

    // After the record whose keys are `v` (the first there is, without), and `s` more that no cursor can name.
    const cursor = options.after ? (JSON.parse(options.after) as { o: string; v: JsonValue[] | null; s?: number }) : null;
    const start = cursor?.s ?? 0;
    let where = this.expression;
    if (cursor && (cursor.o !== signature || !Number.isSafeInteger(start) || start < 0)) throw new Error("page(): cursor does not match this query's ordering");
    if (cursor?.v) {
      const kinds = keys.map((key) => (key.property === "uuid" && !key.expr ? "string" : this.source.keyKind?.(key)));
      const seek = keysetAfter(keys, cursor.v, kinds, (property) => property === "uuid" || (this.source.declares?.(property) ?? true));
      where = where.serialize().type === "all" ? seek : and(where, seek);
    }

    // Fetch one extra row to detect a further page without a separate count.
    const fetched = await this.source.runQuery({
      model: this.source.modelName,
      where: where.serialize(),
      order: keys,
      paging: { start, end: start + limit + 1 }
    }, this.opts());
    const hasMore = fetched.length > limit;
    const items = hasMore ? fetched.slice(0, limit) : fetched;
    const last = items[items.length - 1];
    if (!hasMore || last === undefined) return { items, nextCursor: null, hasMore };
    const values = keys.map((key) => this.keyValue(last, key));
    // One record can hold anything under a name that its model didn't declare when it was stored. Where a store sorts that, no
    // filter could tell, and everybody's pages would go round, or end there: they go on by counting instead.
    const isNamed = keys.every((key, i) => values[i] === null || (this.source.isCursorValue?.(key, values[i]!) ?? true));
    const next = isNamed ? { o: signature, v: values } : { o: signature, v: cursor?.v ?? null, s: start + items.length };
    return { items, nextCursor: JSON.stringify(next), hasMore };
  }

  /**
   * A sort key's value on `row`, as stored: a field's through its codec (uuid passes through), a
   * computed key's evaluated over the stored values of the fields it reads. `null` for no value.
   */
  private keyValue(row: T, key: SortKey): JsonValue {
    const read = this.source.readForm?.(row);
    if (read) return sortKeyReader(key)(read) ?? null;
    const fields = row as Record<string, unknown>;
    const stored = (property: string): JsonValue => {
      const value = fields[property];
      if (value === null || value === undefined) return null;
      return property === "uuid" ? String(value) : this.source.encodeKey(property, value);
    };
    if (!key.expr) return stored(key.property);
    const record: JsonObject = {};
    for (const head of storedHeads([key.expr])) {
      const value = stored(head);
      if (value !== null) record[head] = value;
    }
    return parseValue(key.expr).evaluate(record) ?? null;
  }

  /** The fields `heads` of `row` as the store holds them, without those that have no value. */
  private storedPart(row: T, heads: ReadonlySet<string>): JsonObject {
    const read = this.source.readForm?.(row);
    if (read) return Object.fromEntries(Object.entries(read).filter(([name]) => heads.has(name)));
    const part: JsonObject = {};
    for (const head of heads) {
      const value = (row as Record<string, unknown>)[head];
      if (value === null || value === undefined) continue;
      try {
        part[head] = head === "uuid" ? String(value) : this.source.encodeKey(head, value);
      } catch {
        part[head] = value as JsonValue; // stored before its schema refused it
      }
    }
    return part;
  }

  toPlan(): QueryPlan {
    return {
      model: this.source.modelName,
      where: this.expression.serialize(),
      order: [...this.order],
      paging: this.paging
    };
  }

  list(): Promise<T[]> {
    return this.source.runQuery(this.toPlan(), this.opts());
  }

  listUuids(): Promise<Uuid[]> {
    return this.source.runQueryUuids(this.toPlan(), this.opts());
  }

  async each(callback: (item: T, index: number) => void): Promise<T[]> {
    const items = await this.list();
    items.forEach(callback);
    return items;
  }

  /**
   * Subscribe to this query's results *reactively*: `onResult` fires with the current rows once loaded,
   * then again after every committed change to the model (a local write, or one over the change feed).
   * Returns an unsubscribe. Ergonomic sugar over {@link liveQuery} — for framework binding
   * (`useSyncExternalStore` / Solid `from`), prefer `liveQuery(collection)` directly.
   */
  subscribe(onResult: (rows: T[]) => void, onError?: (error: unknown) => void): () => void {
    const live = liveQuery(this);
    return live.subscribe(() => {
      const snapshot = live.getSnapshot();
      if (snapshot.error !== undefined) onError?.(snapshot.error);
      else if (snapshot.data !== undefined) onResult(snapshot.data);
    });
  }

  /**
   * Register a listener fired after a committed change to this query's model that can actually affect
   * this query — the low-level hook {@link liveQuery} re-runs on. It forwards this query's own filter as
   * the relevance scope, so a write to a row outside the filter (before and after) doesn't wake it.
   * Returns an unsubscribe. Most code should use `liveQuery`/`subscribe` instead of wiring this directly.
   */
  subscribeChanges(listener: () => void): () => void {
    return this.source.subscribeChanges(listener, { where: this.toPlan().where });
  }

  // --- advanced query stages (ARCHITECTURE.md §11) -------------------------------------------
  //
  // These have the reference (in-memory) semantics over the filtered set. `select` is row-shaped so
  // it honours order + paging; `count`/`aggregate`/`groupBy`/`distinct` operate on the whole
  // filtered set (paging applies to listings, not aggregates). Each pushes down to a capable backend
  // — the result is identical either way.

  /**
   * Project rows through a nestable selection object (typed). Respects order + paging.
   * `select({ ref: true, total: mul(field("price"), field("qty")), customer: { name: true } })`
   * yields `{ ref; total; customer: { name } | null }[]`.
   */
  async select<S extends Selection>(spec: S): Promise<InferSelection<T, S>[]> {
    // Projection-driven: only the fields/relations the selection references are fetched/loaded.
    const rows = await this.source.runProject(this.toPlan(), spec, this.opts());
    return rows.map((row) => projectValue(row, spec) as InferSelection<T, S>);
  }

  /** Count matching rows (pushed down to the backend when it supports a native count). */
  count(): Promise<number> {
    return this.source.runCount({
      model: this.source.modelName,
      where: this.expression.serialize(),
      order: [],
      paging: { start: 0 }
    }, this.opts());
  }

  /** Distinct values of a field, in first-seen order. */
  async distinct<K extends keyof T>(key: K): Promise<T[K][]> {
    const seen = new Set<unknown>();
    const keys = new TextKeys();
    const values: T[K][] = [];
    for (const row of await this.fetchAll()) {
      const value = row[key];
      // A Date, an array or an object is an instance of its own in each record: told apart by what it holds.
      const same = isValueObject(value) ? `\0${keys.of(JSON.stringify(value))}` : typeof value === "string" ? keys.of(value) : value;
      if (!seen.has(same)) {
        seen.add(same);
        values.push(value);
      }
    }
    return values;
  }

  /**
   * Compute named aggregates over the filtered set: `aggregate(a => ({ n: a.count(), avg: a.avg("age") }))`.
   * Pushed down to a capable backend (`$group` / `GROUP BY`); otherwise reduced in memory over the
   * stored rows — identical result either way (ARCHITECTURE.md §11). Values reduce in their stored
   * form, as the store holds them: `max(field("createdAt"))` of a `date()` is epoch ms, a codec'd field
   * sums its stored values. A computed (virtual) field can't be reduced (no store holds it).
   */
  async aggregate<A extends Record<string, AggregateExpr<T, AggregateValue>>>(
    build: (aggregators: Aggregators<T>) => A
  ): Promise<AggregateResults<A>> {
    const spec = build(AGGREGATORS as Aggregators<T>);
    // A global aggregate is one row; a store with no rows may return none → zeros.
    const [row] = await this.source.runAggregate(this.aggregatePlan([], spec), this.opts());
    return pickValues(spec, row?.values ?? {});
  }

  /**
   * Group rows by a field and compute named aggregates per group. Pushed down to a capable backend,
   * else grouped + reduced in memory over the stored rows (the reference semantics) — the same result,
   * keys included (ARCHITECTURE.md §11).
   *
   * The key is the field's value as an instance holds it (`T[K]`) on every engine: a `date()` key is a
   * `Date`, a `boolean()` a boolean, an `integer()` a number, a codec'd field its decoded value, an
   * absent value `null`. A key over a relation is the related record's **uuid** — a string for a
   * to-one (`null` where it is unset), the array of uuids for a to-many — not a loaded instance: load
   * the records you need with `getMany(keys)`. (`GroupKey` types it.)
   */
  async groupBy<K extends keyof T, A extends Record<string, AggregateExpr<T, AggregateValue>>>(
    key: K,
    build: (aggregators: Aggregators<T>) => A,
    options?: GroupOptions
  ): Promise<Array<{ key: GroupKey<T[K]> } & AggregateResults<A>>> {
    const groups = await this.groupByKeys([field(String(key))], build);
    return having(groups.map(({ key: keyValues, values }) => ({ key: keyValues[0] as GroupKey<T[K]>, ...values })), options);
  }

  /**
   * Group by a computed value expression — `groupByExpr(year(field("createdAt")), a => ({ n: a.count() }))`
   * for time buckets. Same push-down / in-memory-reference contract as `groupBy`. The key is the JSON
   * value the expression yields over the stored record (a date reads as epoch ms), of the expression's
   * result type on every engine: a comparison or `allOf` a boolean, arithmetic or a date part a number.
   * A bare `field(…)` key is decoded as `groupBy`'s is (so a `date()` field gives a `Date`).
   */
  async groupByExpr<A extends Record<string, AggregateExpr<T, AggregateValue>>>(
    keyExpr: ValueExpr,
    build: (aggregators: Aggregators<T>) => A,
    options?: GroupOptions
  ): Promise<Array<{ key: JsonValue | Date } & AggregateResults<A>>> {
    const groups = await this.groupByKeys([keyExpr], build);
    return having(groups.map(({ key, values }) => ({ key: (key[0] ?? null) as JsonValue | Date, ...values })), options);
  }

  /**
   * Group by several keys at once (fields or value expressions) — `groupByMany([field("provider"),
   * field("plan")], …)` or `[year(field("ts")), month(field("ts"))]` for month buckets. The `key` of
   * each group is the array of key values, parallel to the inputs, each as `groupByExpr` gives it.
   */
  async groupByMany<A extends Record<string, AggregateExpr<T, AggregateValue>>>(
    keys: ValueExpr[],
    build: (aggregators: Aggregators<T>) => A,
    options?: GroupOptions
  ): Promise<Array<{ key: Array<JsonValue | Date> } & AggregateResults<A>>> {
    const groups = await this.groupByKeys(keys, build);
    return having(groups.map(({ key, values }) => ({ key: key as Array<JsonValue | Date>, ...values })), options);
  }

  /**
   * Ranking window functions over a partition — the portable `$setWindowFields` / SQL `OVER (…)`. The
   * collection's `.sort(…)` is the ranking order; `partitionBy` names the field(s) that reset the
   * ranking. Each row comes back with the named window columns merged in:
   *
   *   // the user's rank by practice count (their first payment, top-per-group, running position…)
   *   const ranked = await events.all().sort("practiceCount", true)
   *     .windowed({ partitionBy: "day" }, (w) => ({ rank: w.rank(), n: w.rowNumber() }));
   *   // ranked: Array<Event & { rank: number; n: number }>
   *
   * Pushes down to `ROW_NUMBER()/RANK()/DENSE_RANK() OVER (PARTITION BY … ORDER BY …)` on capable SQL
   * backends; otherwise the filtered set is fetched and ranked in memory (identical result).
   */
  async windowed<W extends Record<string, WindowFnDescriptor>>(
    spec: { partitionBy?: string | readonly string[] },
    build: (fns: WindowFunctions) => W
  ): Promise<Array<T & { [N in keyof W]: number }>> {
    const built = build(WINDOW_FNS);
    const functions: WindowFn[] = Object.entries(built).map(([name, d]) => ({ name, kind: d.kind }));
    const partitionFields = spec.partitionBy === undefined ? [] : Array.isArray(spec.partitionBy) ? [...spec.partitionBy] : [spec.partitionBy as string];
    const plan: WindowPlan = {
      model: this.source.modelName,
      where: this.expression.serialize(),
      partitionBy: partitionFields.map((f) => field(f).serialize()),
      order: [...this.order],
      functions
    };

    const pushed = await this.source.runWindow(plan, this.opts());
    if (pushed) return pushed as Array<T & { [N in keyof W]: number }>;

    const rows = await this.fetchAll();
    warnIfUnbounded(this.source.modelName, rows.length);
    return this.ranked(plan, rows) as Array<T & { [N in keyof W]: number }>;
  }

  /**
   * `rows` with the plan's window columns, computed here. Over the values as stored, as every store ranks and tells
   * them apart: the text of a `decimal()` doesn't sort as its amount, and a relation is the related record's uuid.
   */
  private ranked(plan: WindowPlan, rows: readonly T[]): T[] {
    const heads = storedHeads([...plan.partitionBy, ...plan.order.map((key) => key.expr ?? field(key.property).serialize())]);
    const ranks = computeWindow({ ...plan, keep: undefined }, rows.map((row) => this.storedPart(row, heads)));
    const out = rows.map((row, i) => ({ ...row, ...Object.fromEntries(plan.functions.map(({ name }) => [name, ranks[i]![name]])) }));
    const { keep } = plan;
    return keep ? out.filter((row) => ((row as Record<string, unknown>)[keep.name] as number) <= keep.max) : out;
  }

  /**
   * The first `count` records of each group, in the collection's order — the three newest posts per
   * author: `posts.all().sort("createdAt", true).topPerGroup(3, { partitionBy: "author" })`. A tie in that
   * order is broken by uuid, so the cut is the same on every engine. Pushed down as `ROW_NUMBER() OVER
   * (PARTITION BY … ORDER BY …)` under a filter on SQL, so the records past the cut never leave the
   * store; elsewhere the filtered set is ranked in memory. The result is in no particular order: sort it
   * if you need one.
   */
  async topPerGroup(count: number, spec: { partitionBy: string | readonly string[] }): Promise<T[]> {
    if (!Number.isSafeInteger(count) || count < 1) throw new RangeError(`topPerGroup(${count}): count must be a positive integer.`);
    const partitionFields = Array.isArray(spec.partitionBy) ? [...spec.partitionBy] : [spec.partitionBy as string];
    const name = "__topPerGroup";
    const order: SortKey[] = this.order.some((key) => key.property === "uuid" && !key.expr) ? [...this.order] : [...this.order, { property: "uuid", descending: false }];
    const plan: WindowPlan = {
      model: this.source.modelName,
      where: this.expression.serialize(),
      partitionBy: partitionFields.map((f) => field(f).serialize()),
      order,
      functions: [{ name, kind: "rowNumber" }],
      keep: { name, max: count }
    };
    const pushed = await this.source.runWindow(plan, this.opts());
    const rows = pushed ?? this.ranked(plan, await this.fetchAll());
    for (const row of rows) delete (row as Record<string, unknown>)[name];
    return rows as T[];
  }

  /**
   * Pairs of this collection's records and `other`'s, joined on one pair of fields —
   * `orders.all().join(lines.all(), { uuid: "order" })` gives each order with each of its lines, `[order,
   * line]`, in this collection's order and, within one record, in `other`'s. `{ left: true }` keeps a
   * record no record of `other` matches, paired with `null`. An array field matches on any element, a
   * relation on the related record's uuid. Each side is read through its own repository (its filters,
   * soft-delete and read rules apply): on SQL, keys that are columns of one type make it one `JOIN`
   * statement; otherwise this collection, then `other` narrowed to the keys found, in batches. `other`
   * takes no `slice`.
   */
  join<U>(other: QueryCollection<U>, on: Record<string, string>): Promise<Array<[T, U]>>;
  join<U>(other: QueryCollection<U>, on: Record<string, string>, options: { left: true }): Promise<Array<[T, U | null]>>;
  async join<U>(other: QueryCollection<U>, on: Record<string, string>, options: { left?: boolean } = {}): Promise<Array<[T, U | null]>> {
    const pairs = Object.entries(on);
    if (pairs.length !== 1) throw new Error(`join("${other.source.modelName}"): \`on\` names exactly one pair of fields, { thisField: otherField }.`);
    if (other.paging.start !== 0 || other.paging.end !== undefined) throw new Error(`join("${other.source.modelName}"): the other collection takes no slice — slice the joined pairs instead.`);
    const [local, remote] = pairs[0]!;
    if (this.source.runJoin) {
      const joined = await this.source.runJoin(this.toPlan(), other.source, other.toPlan(), { local, remote }, !!options.left, this.opts(), other.opts());
      if (joined) return joined as Array<[T, U | null]>;
    }
    const left = await this.list();
    const byKey = await other.matching(remote, left.flatMap((row) => joinKeys(this.source, row, local)));
    const out: Array<[T, U | null]> = [];
    for (const row of left) {
      const seen = new Set<U>();
      for (const key of joinKeys(this.source, row, local)) {
        for (const match of byKey.get(key.id) ?? []) {
          if (seen.has(match)) continue;
          seen.add(match);
          out.push([row, match]);
        }
      }
      if (seen.size === 0 && options.left) out.push([row, null]);
    }
    return out;
  }

  /**
   * A tree or thread walked from this collection's records: each record with its depth (0 for the
   * collection's own), breadth first, each level in the collection's order, then by uuid (per
   * 1000 keys of the level before). `on` names the step, as in
   * `join`: `{ uuid: "parent" }` goes down to the children (records whose `parent` is a record of the
   * level before), `{ parent: "uuid" }` up to the ancestors. A record is visited once, so a cycle ends
   * the walk. `maxDepth` bounds it; `where` narrows the records a step may reach (the start is this
   * collection, whatever its filter). One read per level, through the repository.
   */
  async recurse(on: Record<string, string>, options: { maxDepth?: number; where?: Expression } = {}): Promise<Array<{ record: T; depth: number }>> {
    const pairs = Object.entries(on);
    if (pairs.length !== 1) throw new Error(`recurse(): \`on\` names exactly one pair of fields, { thisField: nextField }.`);
    const maxDepth = options.maxDepth ?? Infinity;
    if (!(maxDepth >= 0)) throw new RangeError(`recurse(): maxDepth must be 0 or more.`);
    const [local, remote] = pairs[0]!;
    if (this.source.runRecurse) {
      const step = { local, remote, where: (options.where ?? all()).serialize(), ...(Number.isFinite(maxDepth) ? { maxDepth } : {}) };
      const walked = await this.source.runRecurse(this.toPlan(), step, this.opts());
      if (walked) return walked;
    }
    const order = [...this.order, { property: "uuid", descending: false }]; // as the store's own walk has it
    const start = new QueryCollection(this.source, this.expression, order, this.paging, this.includeDeletedFlag);
    const step = new QueryCollection(this.source, options.where ?? all(), order, { start: 0 }, this.includeDeletedFlag);
    const out: Array<{ record: T; depth: number }> = [];
    const visited = new Set<string>();
    const uuidOf = (row: T) => String((row as { uuid?: unknown }).uuid);
    let frontier = (await start.list()).filter((row) => !visited.has(uuidOf(row)) && visited.add(uuidOf(row)));
    for (let depth = 0; frontier.length > 0; depth++) {
      for (const record of frontier) out.push({ record, depth });
      if (depth >= maxDepth) break;
      const { values } = byId<T>(frontier.flatMap((row) => joinKeys(this.source, row, local)));
      const next: T[] = [];
      for (let at = 0; at < values.length; at += JOIN_BATCH) {
        for (const row of await step.filter(inList(remote, values.slice(at, at + JOIN_BATCH) as Comparand[])).list()) {
          if (visited.has(uuidOf(row))) continue;
          visited.add(uuidOf(row));
          next.push(row);
        }
      }
      frontier = next;
    }
    return out;
  }

  /**
   * The records matching a search-box `query` over `fields` (`textSearch`), best first by `textScore`,
   * ties in this collection's order; `limit` keeps the best ones. Every match is read and scored in
   * memory: narrow the collection first where the set is large. (By a `portable` index only its text is, and
   * whole records for the hits.)
   *
   * Every word and phrase of the query is required. With `match: "any"` one is enough, for a question typed
   * in full or for one half of a retrieval (`mergeRanked`): records are then ranked by the words they hold,
   * a rare one weighing more than a common one.
   *
   * With `index`, the name of a declared `text` index over those fields, an engine with full-text search
   * (Postgres, Mongo, SQLite) runs it instead, through the index, under this collection's filter: then matching
   * and ranking are the engine's (stemming and stop words by the index's `language`, its own score), not
   * the portable ones. The engine searches the index as a whole, so with only some of its fields in
   * `fields` it isn't asked. Elsewhere it is the portable search, over the records holding the words of
   * the query where the index is `portable`: that one matches whole words, and takes only its fields. While
   * one of the fields is being renamed (its window is open), the index is left out, and all is read.
   *
   * An empty query matches every record, in this collection's order. One of punctuation alone matches none through
   * an index, which holds words.
   *
   * The query is parsed here (`parseTextQuery`), whatever searches: `or`, `&`, `*` or a hyphen by itself are no
   * operators on any engine, and a word reaches the engine as it was typed, accents and all.
   */
  async search(query: string, options: { fields: TextFields; index?: string; limit?: number; match?: "all" | "any" }): Promise<Array<{ record: T; score: number }>> {
    const { fields, limit, match } = options;
    const names: readonly string[] = Array.isArray(fields) ? fields : Object.keys(fields);
    const typed = typedTextQuery(query);
    const indexName = options.index !== undefined && !(await this.source.renaming?.(names)) ? options.index : undefined;
    const index = indexName === undefined ? undefined : this.source.indexes?.find((spec) => spec.name === indexName && spec.text);
    if (index && typed.include.length > 0 && !holdWords(typed.include)) return [];
    const askable = typed.include.length > 0 || holdWords(typed.exclude);
    if (indexName !== undefined && askable && this.source.runTextSearch && (index?.fields.every((field) => names.includes(field.path)) ?? true)) {
      const paging: Paging = limit === undefined ? { start: 0 } : { start: 0, end: limit };
      const native = await this.source.runTextSearch({ ...this.toPlan(), order: [], paging }, indexName, query, this.opts(), { match });
      if (native) return native;
    }
    if (index?.portable && this.source.runWordSearch && typed.include.length + typed.exclude.length > 0) {
      const outside = names.find((name) => !index.fields.some((field) => field.path === name));
      if (outside !== undefined) throw new Error(`search(): "${outside}" is not covered by the index "${index.name}".`);
      return this.source.runWordSearch(this.toPlan(), { fields, query: typed, match, limit }, this.opts());
    }
    const parsed = parseTextQuery(query, { match });
    let matching = this.filter(textSearch(fields, query, { match }));
    if (parsed.include.length === 0 && limit !== undefined && Number.isInteger(limit) && limit >= 0) {
      // Nothing to rank them by: the first ones are the best, which the store can cut to.
      const { start, end = Infinity } = this.paging;
      matching = matching.slice(start, Math.min(end, start + limit));
    }
    const records = await matching.list();
    const scores = scoreRecords(records as object[], fields, parsed, { match, matching: "parts" });
    const hits = records.map((record, at) => ({ record, score: scores[at] ?? 0, at }));
    hits.sort((a, b) => b.score - a.score || a.at - b.at);
    return (limit === undefined ? hits : hits.slice(0, limit)).map(({ record, score }) => ({ record, score }));
  }

  /**
   * This collection's records whose vector in `property`, a `vector()` field, is closest to `vector`, best
   * first: `chunks.all().filter(eq("doc", id)).nearest("embedding", queryVector, { limit: 10 })`. A higher score is
   * better: cosine similarity, the dot product, or the negated euclidean distance; ties go by uuid. Records
   * without a vector don't match. The collection's order doesn't apply, and it can't have a page.
   *
   * On Postgres with pgvector the database searches, through a declared vector index where there is one.
   * Elsewhere matching records are compared here: by the compact copies a `portable: "compact"` index keeps,
   * then in full for the best of them, or all in full. Past `maxScan` records that fails (`ScanLimitError`).
   * An index makes the result approximate: `exact: true` compares every matching vector.
   */
  async nearest(property: VectorKeys<T>, vector: readonly number[] | Float32Array, options: NearestOptions = {}): Promise<Array<{ record: T; score: number }>> {
    const plan = this.toPlan();
    if (plan.paging.start !== 0 || plan.paging.end !== undefined) throw new Error("nearest(): the collection has a page; use the `limit` option instead.");
    if (!this.source.runNearest) throw new Error("nearest(): this collection's source has no vector search.");
    return this.source.runNearest(plan, property, vector as readonly number[], options, this.opts());
  }

  /** This collection's records whose `property` is one of `keys` (deduplicated), by key id, in batches. */
  private async matching(property: string, keys: readonly JoinKey[]): Promise<TextMap<string, T[]>> {
    const { found, values } = byId<T>(keys);
    for (let at = 0; at < values.length; at += JOIN_BATCH) {
      const rows = await this.filter(inList(property, values.slice(at, at + JOIN_BATCH) as Comparand[])).list();
      for (const row of rows) {
        for (const key of joinKeys(this.source, row, property)) {
          const list = found.get(key.id);
          if (list && list[list.length - 1] !== row) list.push(row);
        }
      }
    }
    return found;
  }

  /** Shared engine for all the group-by variants (the repository pushes down or reduces stored rows). */
  private async groupByKeys<A extends Record<string, AggregateExpr<T, AggregateValue>>>(
    keys: ValueExpr[],
    build: (aggregators: Aggregators<T>) => A
  ): Promise<Array<{ key: unknown[]; values: AggregateResults<A> }>> {
    const spec = build(AGGREGATORS as Aggregators<T>);
    const rows = await this.source.runAggregate(this.aggregatePlan(keys, spec), this.opts());
    return rows.map((row) => ({ key: row.key, values: pickValues(spec, row.values) }));
  }

  /** Build the push-down plan from this collection's filter + group keys + an aggregate spec. */
  private aggregatePlan(groupBy: ValueExpr[], spec: Record<string, AggregateExpr<T, AggregateValue>>): AggregatePlan {
    const entries = Object.entries(spec);
    return {
      model: this.source.modelName,
      where: this.expression.serialize(),
      groupBy: groupBy.map((keyExpr) => keyExpr.serialize()),
      aggregates: [
        ...entries.map(([name, expr]) => ({ name, op: expr.op, value: expr.value?.serialize() })),
        // `{ ifEmpty: null }`: a companion counting the rows with a numeric value (`emptyCount`).
        ...entries.flatMap(([, expr], i) => (expr.ifEmpty === null && expr.value ? [emptyCount(emptyCountName(i), expr.value.serialize())] : []))
      ]
    };
  }

  /** Fetch the full filtered set (filter + order, no paging) for `distinct` and an in-memory window. */
  private fetchAll(): Promise<T[]> {
    return this.source.runQuery({
      model: this.source.modelName,
      where: this.expression.serialize(),
      order: [...this.order],
      paging: { start: 0 }
    }, this.opts());
  }
}

/** A `Date`, or a plain array or object that isn't a record: one with a uuid is the same instance wherever it is. */
function isValueObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (value instanceof Date) return true;
  if (Array.isArray(value)) return !value.some((item) => isRecordLike(item));
  const proto: unknown = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && !isRecordLike(value);
}

const isRecordLike = (value: unknown): boolean => typeof (value as { uuid?: unknown } | null)?.uuid === "string";

/** The fields that these values read. */
const storedHeads = (nodes: readonly ValueNode[]): Set<string> => new Set(nodes.flatMap(valueNodePaths).map((path) => path.split(".")[0]!));

/** The kinds of values that come after `kind` in a sort (`compareForOrder`). */
function afterKind(kind: OrderKind, descending: boolean): readonly OrderKind[] {
  const at = ORDER_KINDS.indexOf(kind);
  return descending ? ORDER_KINDS.slice(0, at) : ORDER_KINDS.slice(at + 1);
}

/** Whether a sort key's value is of a kind; `isNullKey`: whether it has none. */
function isOfKind(subject: string | ValueExpr, isNullKey: Expression, kind: OrderKind): Expression {
  const of = subject as string;
  switch (kind) {
    case "number":
      return or(lt(of, 0), gte(of, 0));
    case "string":
      return gte(of, "");
    case "boolean":
      return or(lt(of, true), gte(of, true));
    default:
      return not(or(isNullKey, ...ORDER_KINDS.filter((other) => other !== kind).map((other) => isOfKind(subject, isNullKey, other))));
  }
}

/**
 * The strict "row is after the cursor" predicate for a lexicographic keyset order — expands
 * `(k1, k2, …) > (v1, v2, …)` to `k1 ▷ v1 OR (k1 = v1 AND (k2 ▷ v2 OR …))`, where `▷` is `>` for an
 * ascending key and `<` for a descending one. Built from plain comparators, so it pushes down.
 *
 * A key's nulls sit together at one end (`nullsFirst`). After a null bound come the key's non-null values
 * when nulls are first, and nothing when they are last; after a value come the further values, and the
 * nulls too when they are last. A comparison never matches a null, so `▷` alone leaves them out. Nor does it match a
 * value of another kind: a key that isn't of one kind (`kinds`) in every record names those that follow, or a single
 * record with a text among the numbers would end everybody's list.
 */
function keysetAfter(
  keys: readonly SortKey[],
  bounds: readonly JsonValue[],
  kinds: ReadonlyArray<OrderKind | undefined>,
  isDeclared: (property: string) => boolean
): Expression {
  const build = (i: number): Expression => {
    const key = keys[i]!;
    const bound = bounds[i] ?? null;
    const path = key.expr?.type === "field" ? key.expr.path : key.expr ? undefined : key.property;
    const subject = path ?? parseValue(key.expr!);
    // "No value": `isNull` on a field (null or absent, whatever its type); a computed value compared with null, and so one
    // the model doesn't declare, where `isNull` looks into an array on Mongo.
    const isAsked = path !== undefined && (isDeclared(path) || path.includes("."));
    const isNullKey = isAsked ? isNull(path) : eq((path === undefined ? subject : field(path)) as string, null);
    const first = nullsFirst(key);
    let strict: Expression;
    let tie: Expression;
    if (bound === null) {
      strict = first ? not(isNullKey) : or(); // `or()` matches nothing
      tie = isNullKey;
    } else {
      const further: Expression[] = [key.descending ? lt(subject as string, bound) : gt(subject as string, bound)];
      // A comparison holds between two values of one kind. Where the records may have others, those that come after it follow.
      if (!kinds[i]) further.push(...afterKind(orderKind(bound), key.descending).map((other) => isOfKind(subject, isNullKey, other)));
      if (!first) further.push(isNullKey);
      strict = or(...further);
      // (Of a field that can hold a list, `eq` would ask for an element.)
      tie = kinds[i] ? eq(subject as string, bound) : and(gte(subject as string, bound), lte(subject as string, bound));
    }
    if (i === keys.length - 1) return strict;
    return or(strict, and(tie, build(i + 1)));
  };
  return build(0);
}

/**
 * Options of `groupBy`/`groupByExpr`/`groupByMany`. `having` keeps the groups it matches, as SQL's `HAVING`:
 * a filter over the aggregates by their names (and the group's `key`) —
 * `groupBy("author", (a) => ({ n: a.count() }), { having: gte("n", 3) })`.
 */
export interface GroupOptions {
  having?: Expression;
}

/** The groups `options.having` matches (all without one). */
function having<G extends Record<string, unknown>>(groups: G[], options: GroupOptions | undefined): G[] {
  const filter = options?.having;
  if (!filter) return groups;
  return groups.filter((group) => {
    // Matched as JSON: a bigint aggregate as a number (precise to 2^53), a Date key as epoch ms.
    const row = Object.fromEntries(
      Object.entries(group).map(([name, value]) => [name, typeof value === "bigint" ? Number(value) : value instanceof Date ? value.getTime() : value])
    );
    return filter.match(row as JsonObject);
  });
}

/** The name of the companion aggregate of the `i`th spec entry (`aggregatePlan`). */
function emptyCountName(i: number): string {
  return `_ifempty_${i}`;
}

/**
 * How many rows a numeric aggregate over `value` reduces over, as a companion aggregate named `name`. A
 * declared field holds its type's values only (its schema saw to that), so the count of its present
 * values (`countDistinct`, which skips null) — the one form that also counts a `bigint()`/`decimal()`
 * field's stored keys. A computed value counts the rows where it is a number (`numericCount`).
 */
function emptyCount(name: string, value: ValueNode): AggregatePlan["aggregates"][number] {
  return value.type === "field" ? { name, op: "countDistinct", value } : { name, op: "sum", value: numericCount(value) };
}

/**
 * 1 for a row whose `value` is a number, else 0 — summed, how many rows a numeric aggregate reduces over.
 * A number compares with 0 one way or the other; text, a boolean and null compare neither way (on every
 * engine: mistyped comparisons fold as the reference's do).
 */
function numericCount(value: ValueNode): ValueNode {
  const zero: ValueNode = { type: "lit", value: 0 };
  return {
    type: "cond",
    test: { type: "vor", operands: [{ type: "vcompare", op: ">=", left: value, right: zero }, { type: "vcompare", op: "<", left: value, right: zero }] },
    then: { type: "lit", value: 1 },
    otherwise: zero
  };
}

/** Shape a result row's values into the typed results the spec promises. */
function pickValues<A extends Record<string, unknown>>(spec: A, values: GroupedRow["values"]): AggregateResults<A> {
  const result = {} as Record<keyof A, GroupedRow["values"][string]>;
  (Object.keys(spec) as Array<keyof A>).forEach((name, i) => {
    const expr = spec[name] as AggregateExpr<unknown, unknown>;
    // `{ ifEmpty: null }`: nothing numeric to reduce (no row at all for a store with none).
    if (expr.ifEmpty === null && expr.value && Number(values[emptyCountName(i)] ?? 0) === 0) result[name] = null;
    else {
      const value = values[name as string];
      // No row at all (a store with none): what an empty group reduces to.
      result[name] = value !== undefined ? value : expr.op === "minText" || expr.op === "maxText" ? null : expr.op === "collect" ? [] : 0;
    }
  });
  return result as AggregateResults<A>;
}

/** What an aggregate reduces to: a number, bigint or `Decimal`, text (or null), or `collect`'s array. */
export type AggregateValue = number | bigint | string | null | Array<string | number | boolean>;

/** What each named aggregate of a spec reduces to: a number, or a bigint over a `bigint()` field. */
export type AggregateResults<A> = { [K in keyof A]: A[K] extends AggregateExpr<unknown, infer R> ? R : number };

/** How `sort()` orders by a key: its direction, and where records without a value go. */
export interface SortOptions {
  descending?: boolean;
  /** Default: first ascending, last descending. */
  nulls?: "first" | "last";
}

/** How many keys one read of a join's other side takes. */
const JOIN_BATCH = 1000;

/** A join key: the value to look it up by, and its identity across the two models. */
interface JoinKey {
  value: unknown;
  id: string;
}

/** The values of `keys`, each once, and a list for what is found of each, by its id. */
function byId<T>(keys: readonly JoinKey[]): { values: unknown[]; found: TextMap<string, T[]> } {
  const values: unknown[] = [];
  const found = new TextMap<string, T[]>();
  for (const { id, value } of keys) {
    if (found.has(id)) continue;
    found.set(id, []);
    values.push(value);
  }
  return { values, found };
}

/**
 * The keys `row` joins on at `property`: its value, an array's elements each, a related record's uuid;
 * none for a missing or null one. The id is the stored form, so a Date or a bigint matches its equal.
 */
function joinKeys<T>(source: Queryable<T>, row: T, property: string): JoinKey[] {
  const raw = property.split(".").reduce<unknown>((at, key) => (at !== null && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined), row);
  const items = Array.isArray(raw) ? raw : [raw];
  return items.flatMap((item): JoinKey[] => {
    if (item === null || item === undefined) return [];
    if (typeof item === "object" && !(item instanceof Date) && typeof (item as { uuid?: unknown }).uuid === "string") {
      const uuid = (item as { uuid: string }).uuid;
      return [{ value: uuid, id: JSON.stringify(uuid) }];
    }
    const stored = Array.isArray(raw) ? (item as JsonValue) : source.encodeKey(property, item);
    return [{ value: item, id: JSON.stringify(stored) }];
  });
}
