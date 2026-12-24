import type { IndexSpec, PersistedChange } from "../../core/Backend.ts";
import type { ExpressionNode } from "../../core/QueryPlan.ts";
import type { JsonObject, JsonValue } from "../../core/types.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { parse } from "../../expressions/parse.ts";
import { getPath } from "../../expressions/path.ts";
import { asciiLower } from "../../expressions/nodes.ts";
import { TextMap } from "../../expressions/textKeys.ts";
import { ObjectRepositoryError } from "../../core/errors.ts";

/**
 * Thrown when a write would duplicate a `unique` field's value. Raised by the in-memory reference and
 * by the SQL/Mongo pre-write check (opt-in) so a uniqueness violation surfaces as the same friendly,
 * driver-agnostic error on every backend, instead of a raw DB index error (or, on MySQL, a silently
 * absorbed upsert).
 */
export class UniqueConstraintError extends ObjectRepositoryError {
  constructor(
    readonly model: string,
    readonly fields: string[]
  ) {
    super(`Unique constraint violated on "${model}" (${fields.join(", ")}).`, "UNIQUE_CONSTRAINT");
    this.name = "UniqueConstraintError";
  }
}

/**
 * One unique key a store enforces: the ordered field paths of a `unique` index (single-field or
 * compound), and, for a partial index, its predicate. Only a record the predicate matches holds the
 * key; a record outside it holds none, so any number of those may share the key's value.
 */
export interface UniqueKeySpec {
  readonly fields: string[];
  /** The index's `where` (`IndexSpec.where`), when it is a partial index. */
  readonly where?: ExpressionNode;
  /** The fields keyed on their ASCII-folded value (`IndexField.caseInsensitive`). */
  readonly folded?: readonly string[];
}

/** One `unique` index's key: its fields, its predicate, and which fields fold case. */
export function uniqueKeySpec(index: IndexSpec): UniqueKeySpec {
  const fields = index.fields.map((f) => f.path);
  const where = uniqueScope(index);
  const folded = index.fields.filter((f) => f.caseInsensitive).map((f) => f.path);
  return { fields, ...(where ? { where } : {}), ...(folded.length ? { folded } : {}) };
}

/**
 * The predicate deciding which records hold a unique index's key — its `where`, simplified — or
 * `undefined` where every record holding a full key does (a plain unique index).
 *
 * A record holds a key only with every key field non-null, so a test of a key field's presence is
 * already settled there: `exists(f)` and `isNotNull(f)` hold, `exists(f, false)` and `isNull(f)` don't.
 * Folding those in makes `unique` + `where: exists(x)` or `isNotNull(x)` over `x` — the common port of
 * SQL's `UNIQUE … WHERE x IS NOT NULL` — the plain unique index it means, which every store builds,
 * rather than a partial one some can't express. A predicate that can't hold is `or()`: no key at all.
 */
export function uniqueScope(index: IndexSpec): ExpressionNode | undefined {
  if (!index.where) return undefined;
  const keys = new Set(index.fields.map((f) => f.path));
  const scope = settle(index.where, keys);
  return scope === true ? undefined : scope === false ? { type: "or", expressions: [] } : scope;
}

/** `node` with the presence tests of `keys` folded to true/false, simplified; true/false if it is settled. */
function settle(node: ExpressionNode, keys: ReadonlySet<string>): ExpressionNode | boolean {
  switch (node.type) {
    case "all":
      return true;
    case "exists":
      return keys.has(node.property) ? node.shouldExist : node;
    case "isNull":
      return keys.has(node.property) ? node.negated : node;
    case "not": {
      const inner = settle(node.expression, keys);
      return typeof inner === "boolean" ? !inner : { type: "not", expression: inner };
    }
    case "and":
    case "or": {
      const decisive = node.type === "or"; // the value that settles the whole: true for or, false for and
      const rest: ExpressionNode[] = [];
      for (const child of node.expressions) {
        const settled = settle(child, keys);
        if (settled === decisive) return decisive;
        if (typeof settled !== "boolean") rest.push(settled);
      }
      if (rest.length === 0) return !decisive;
      return rest.length === 1 ? rest[0]! : { type: node.type, expressions: rest };
    }
    default:
      return node;
  }
}

/** Whether an index carries a unique constraint the stores enforce (not a Mongo-only text/TTL index). */
function enforcedUnique(index: IndexSpec): boolean {
  return !!index.unique && !index.text && index.ttlSeconds === undefined && index.fields.length > 0;
}

/**
 * The unique keys the reference and the SQL/Mongo pre-checks enforce — every `unique` index that is not
 * a Mongo-only text/TTL index and has at least one field — each with its partial-index predicate
 * (`uniqueScope`).
 */
export function uniqueKeySpecs(indexes: IndexSpec[]): UniqueKeySpec[] {
  return indexes.filter(enforcedUnique).map(uniqueKeySpec);
}

/** Parsed predicates, per AST node: a key is tested on every write, the AST never changes. */
const matchers = new WeakMap<ExpressionNode, Expression>();

/**
 * Whether `record` falls under a unique key's partial-index predicate — evaluated as the reference
 * evaluates a filter, so a record is in scope exactly when a query with that `where` would return it.
 * Always true for a key with no predicate.
 */
export function inUniqueScope(record: JsonObject, key: string[] | UniqueKeySpec): boolean {
  const where = Array.isArray(key) ? undefined : key.where;
  if (!where) return true;
  let matcher = matchers.get(where);
  if (!matcher) {
    matcher = parse(where);
    matchers.set(where, matcher);
  }
  return matcher.match(record);
}

/**
 * A record's value on one key field. A field is a path: a dotted one (`billing.customerId`) reaches into
 * an embedded value, as a filter on that path reads it (`getPath`), and as every store's index does.
 */
export function uniqueKeyValue(record: JsonObject, field: string, key?: string[] | UniqueKeySpec): JsonValue | undefined {
  const value = getPath(record, field);
  const folded = key && !Array.isArray(key) ? key.folded : undefined;
  return typeof value === "string" && folded?.includes(field) ? asciiLower(value) : value;
}

/**
 * A stable key for a record's values on a unique key's fields, or `null` when the record holds no key:
 * any component is null/absent (NULLs distinct, like a plain SQL unique index), or the record is outside
 * the key's partial-index predicate. `key` is the spec, or a bare field list (no predicate). A dotted
 * field is read through the embedded value it names (`uniqueKeyValue`).
 */
export function uniqueKey(record: JsonObject, key: string[] | UniqueKeySpec): string | null {
  const fields = Array.isArray(key) ? key : key.fields;
  const values: JsonValue[] = [];
  for (const field of fields) {
    const value = uniqueKeyValue(record, field, key);
    if (value === null || value === undefined) return null;
    values.push(value);
  }
  if (!inUniqueScope(record, key)) return null;
  return JSON.stringify(values);
}

/**
 * The first unique key on which two *different* records in one batch share a value — the same-batch
 * half of the check (the store can't see the batch's own rows yet). Returns the offending field tuple,
 * or `null` if the batch is internally consistent. A record re-saved under the same uuid is not a
 * self-conflict, and a record outside a key's partial-index predicate holds no key.
 */
export function sameBatchConflict(changes: PersistedChange[], keys: ReadonlyArray<string[] | UniqueKeySpec>): string[] | null {
  for (const key of keys) {
    const seen = new TextMap<string, string>(); // key → uuid
    for (const change of changes) {
      const value = uniqueKey(change.record, key);
      if (value === null) continue;
      const uuid = String(change.record.uuid);
      const owner = seen.get(value);
      if (owner !== undefined && owner !== uuid) return Array.isArray(key) ? key : key.fields;
      seen.set(value, uuid);
    }
  }
  return null;
}
