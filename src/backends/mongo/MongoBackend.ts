import type {
  AggregatingBackend,
  LeasingBackend,
  Backend,
  ChangeEvent,
  ChangeListener,
  CheckingBackend,
  CountingBackend,
  FieldSpec,
  IndexSpec,
  MultiPatchingBackend,
  RawQueryable,
  RewritingBackend,
  Rewritten,
  SchemaAwareBackend,
  PatchOp,
  PatchingBackend,
  PersistResult,
  TextSearchOptions,
  PersistedChange,
  Unsubscribe,
  UpsertingBackend,
  PendingQueue,
  InsertMode,
  UnmetRemoval
} from "../../core/Backend.ts";
import { askedTerms, holdWords, scoreRecords, textWords, type AskedTerm, type TextQuery } from "../../expressions/textSearch.ts";
import { ProvisionWarning, isReservedModel } from "../../core/Backend.ts";
import type { Capabilities, Context, JsonObject, JsonValue, Uuid } from "../../core/types.ts";
import type { QueryPlan, Comparator, AggregatePlan, AggregateResultRow, AggregateStage, ExpressionNode, DatePart, ValueNode, TextMode } from "../../core/QueryPlan.ts";
import { generateUuid } from "../../core/uuid.ts";
import type { Expression } from "../../expressions/Expression.ts";
import type { ExpressionVisitor } from "../../expressions/visitor.ts";
import type { ValueExpr, ValueVisitor } from "../../expressions/values.ts";
import type { ArithOp } from "../../core/QueryPlan.ts";
import { parse } from "../../expressions/parse.ts";
import { MAX_DATE, NUMERIC_TEXT_SOURCE, add, applyFn, concat, nodeOf, parseValue, timezoneName } from "../../expressions/values.ts";
import { asciiLower, foldText } from "../../expressions/nodes.ts";
import { nullsFirst } from "../../expressions/order.ts";
import { LONGEST_FOUND_BY_STORE } from "../../expressions/findText.ts";
import { swells } from "../../expressions/textGrowth.ts";
import { bigintKeyOf, bigintOfKey, isBigintKey } from "../../core/bigint.ts";
import { decimalKeyOf, decimalKeyText, decimalSpec, isDecimalKey, ownDecimalKey } from "../../core/decimal.ts";
import { vectorDimensions } from "../../core/vector.ts";
import { collectValues, reduceAggregatePlan } from "../../expressions/aggregateReduce.ts";
import { conjuncts, fieldsNamed, scan, scanPage } from "../util/scan.ts";
import { PatchContentionError } from "../../repository/returning.ts";
import { RemovalConditions, unmet } from "../util/removals.ts";
import { DuplicateTries } from "../util/duplicateTries.ts";
import { asStored, eventsOf } from "../util/ontoStored.ts";
import {
  queuedCheck, queuedRewrite, resolveRewrites, splitQueue, type QueuedCheck, type QueuedRewrite, type Resolved
} from "../util/rewrites.ts";
import { batches, bytesOf } from "../util/batches.ts";
import { UniqueConstraintError, uniqueKey, uniqueKeySpecs, uniqueKeyValue, sameBatchConflict, type UniqueKeySpec } from "../util/unique.ts";
import { IndexConflictError, MigrationNotSupportedError } from "../../migrations/errors.ts";
import type { MigrationOp } from "../../migrations/types.ts";
import { all } from "../../expressions/builders.ts";
import { hasNode } from "../../expressions/names.ts";
import { getPath } from "../../expressions/path.ts";
import { nullability, valueKind, type ValueKind } from "../sql/valueSql.ts";
import { ObjectRepositoryError } from "../../core/errors.ts";
import { DocumentTurns } from "./documentTurns.ts";

/** The unfiltered predicate, for a migration operation that touches every record. */
const ALL_RECORDS: ExpressionNode = all().serialize();

/**
 * A condition or value Mongo has no operator to compute as the reference does (`fold`). Compiling one
 * throws this, and the backend answers the query in memory over the documents the rest of its filter
 * matches (`split`), with the reference's own evaluation.
 */
class NotPushable extends Error {}

/** Backend-level options for `MongoBackend`. */
export interface MongoBackendOptions {
  /**
   * Run a pre-emptive `find` before a write to raise a friendly `UniqueConstraintError` (matching the
   * in-memory reference) instead of relying on the collection's unique index to throw. Off by default —
   * it costs one round-trip per model per unique key. Not a lock (Mongo has no transaction here), so a
   * concurrent inserter is still only caught by the unique index.
   */
  uniquePreCheck?: boolean;
  /**
   * Whether a persist writing more than one record runs as one multi-document transaction. Left out, the
   * backend asks the server once (`hello`): a replica set or a sharded cluster runs one, a standalone
   * server can't. `false` never opens one; `true` always does. Either way a persist that fails leaves
   * nothing persisted — without a transaction, the backend puts back what it had written (see `persist`).
   * Needs the driver's `Db` (its `client` starts the session).
   */
  transactions?: boolean;
  /**
   * The driver's `Decimal128` class (`import { Decimal128 } from "mongodb"`), which a model with a
   * `decimal()` field needs: the library carries no `mongodb` dependency, and such a field is stored as a
   * Decimal128 — exact, and ordered and compared as a number by the server. Registering one without it is
   * refused.
   */
  decimal128?: Decimal128Class;
}

/**
 * Minimal structural view of the `mongodb` driver, so the library carries no `mongodb` dependency;
 * the caller injects a `Db`. The real driver's `Collection`/`Db` match these shapes.
 */
export interface MongoFindOptions {
  sort?: Record<string, 1 | -1>;
  skip?: number;
  limit?: number;
  projection?: Record<string, 0 | 1>;
  session?: MongoSession;
}
export interface MongoCursor {
  toArray(): Promise<Record<string, unknown>[]>;
}
/** The driver's `ClientSession`, as far as a persist's transaction uses it. */
export interface MongoSession {
  withTransaction<T>(fn: () => Promise<T>): Promise<unknown>;
  endSession(): Promise<void>;
}
export interface MongoWriteOptions {
  ordered?: boolean;
  session?: MongoSession;
}
export interface MongoCollection {
  find(filter: MongoFilter, options?: MongoFindOptions): MongoCursor;
  countDocuments(filter: MongoFilter): Promise<number>;
  aggregate(pipeline: object[]): MongoCursor;
  createIndex(keys: Record<string, any>, options?: object): Promise<unknown>;
  bulkWrite(operations: readonly object[], options?: MongoWriteOptions): Promise<unknown>;
  updateOne(filter: MongoFilter, update: object, options?: { upsert?: boolean }): Promise<unknown>;
  updateMany(filter: MongoFilter, update: object): Promise<unknown>;
  /** Tells an `upsert` which document it has written; the real driver's `Collection` has it. Without it, that is the one found before. */
  findOneAndUpdate?(filter: MongoFilter, update: object, options: object): Promise<unknown>;
  /** Needed only by a migration's `dropIndex`; the real driver's `Collection` has it. */
  dropIndex?(name: string): Promise<unknown>;
  /**
   * The indexes the collection has (the driver's `listIndexes`). Registration reads them to check that
   * every index it built is there, and to find what an earlier deploy left — a TTL index the model no
   * longer declares, an index redefined under the same name. Without it those go unnoticed.
   */
  listIndexes?(options?: { readPreference?: "primary" }): MongoCursor;
}
export interface MongoDatabase {
  collection(name: string): MongoCollection;
  /** The driver's `Db.command`: asked once (`hello`) whether the deployment runs transactions. */
  command?(command: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The driver's `Db.client`: its sessions run a persist that writes several records as one transaction. */
  readonly client?: { startSession(): MongoSession };
}

export type MongoFilter = Record<string, unknown>;

/**
 * How the ORM's string identity (`uuid`) maps to the document's stored key and to foreign-key fields
 * — the bridge for adopting an existing Mongo collection keyed on `ObjectId _id` (ARCHITECTURE.md §5).
 * The default keys on a plain `uuid` field (string identity, no `_id`). `objectIdIdentity` keys on
 * `_id` and maps designated reference fields, so model code sees hex strings while Mongo sees ObjectIds.
 */
export interface MongoIdentity {
  /** The Mongo field used as the document key — `"uuid"` (default) or `"_id"`. */
  field: string;
  /** Model id string → the stored key value (identity for `uuid`; an `ObjectId` for `_id`). */
  encode(id: string): unknown;
  /** Stored key value → model id string. */
  decode(stored: unknown): string;
  /** Per-model foreign-key fields whose stored values are ids, mapped like the key on read/write/filter. */
  references?: Record<string, readonly string[]>;
  /**
   * `encode`/`decode` as aggregation expressions, for value expressions (`field("uuid")`, a reference
   * field, a computed write into one), which run on the server where no JavaScript can: `read` turns a
   * stored key (an aggregation expression) into the model's id, `write` the model's id into the stored
   * value. `objectIdIdentity` has them; a custom identity without them is refused in a value expression
   * over its key or reference fields, rather than compared in its stored form.
   */
  expressions?: { read(stored: unknown): unknown; write(id: unknown): unknown };
}

const UUID_IDENTITY: MongoIdentity = {
  field: "uuid",
  encode: (id) => id,
  decode: (stored) => String(stored)
};

/**
 * Adopt an existing `ObjectId`-keyed collection: `_id` and the named foreign-key fields cross the
 * boundary as 24-hex strings (the model's `uuid`) and are stored as driver `ObjectId`s. Pass your
 * driver's `ObjectId` constructor (no `mongodb` dependency in the library). Pair with a matching
 * `generateId` on the `RepositoryManager` so new records mint `ObjectId`-shaped ids.
 */
export function objectIdIdentity(
  ObjectId: new (hex: string) => unknown,
  references?: Record<string, readonly string[]>
): MongoIdentity {
  return {
    field: "_id",
    encode: (id) => new ObjectId(id),
    decode: (stored) => String(stored),
    references,
    expressions: {
      read: (stored) => ({ $toString: stored }),
      // A computed id (a hex string) as the `ObjectId` a reference field holds; null stays null.
      write: (id) => bound({ v: id }, { $cond: [{ $eq: [{ $type: "$$v" }, "string"] }, { $toObjectId: "$$v" }, "$$v"] })
    }
  };
}

/**
 * The stored key `read` makes of what a document holds in a bigint() or decimal() field. A newer build may have
 * written the type a migration has yet to give the field: an amount is the key it has at its own scale then, and
 * anything else stays what it is, as in the in-memory store: a client may have stored it there before the field was
 * declared (`decodeStored`). Refusing them would stop every query and every pass over the model's records.
 */
function heldKey(value: unknown, read: (value: unknown) => string | null): unknown {
  try {
    return read(value);
  } catch {
    return ((value as { _bsontype?: unknown })._bsontype === "Decimal128" ? ownDecimalKey(String(value)) : null) ?? value;
  }
}

/** Map a stored document to an ORM record: extract `uuid` from the key, decode FK ids, drop `_id`. */
function fromStored(doc: Record<string, unknown>, model: string, identity: MongoIdentity, natives: NativeFields = NO_NATIVES): JsonObject {
  const record: Record<string, unknown> = { ...doc, uuid: identity.decode(doc[identity.field]) };
  // A bigint() field holds a NumberLong (a number where the driver promotes a small one): its stored key.
  for (const name of natives.bigints) if (record[name] !== undefined && record[name] !== null) record[name] = heldKey(record[name], bigintKeyOf);
  // A decimal() field holds a Decimal128: its stored key, from the amount it prints.
  for (const [name, { precision, scale }] of natives.decimals) {
    if (record[name] != null) record[name] = heldKey(record[name], (value) => decimalKeyOf(value, precision, scale));
  }
  if (identity.field !== "uuid") delete record[identity.field];
  delete record._id; // BSON internal: the key for _id-identity (already extracted), or Mongo's auto id
  delete record[TTL_FIELD]; // the backend's own copy of the TTL fields' dates
  delete record[CI_FIELD]; // and of the case-insensitive keys' folded text
  for (const ref of identity.references?.[model] ?? []) {
    if (record[ref] != null) record[ref] = identity.decode(record[ref]);
  }
  return record as JsonObject;
}

/** Map ORM-side fields to stored form: encode `uuid` into the key field and encode FK ids (partial-safe). */
function toStoredFields(
  fields: Record<string, unknown>,
  model: string,
  identity: MongoIdentity,
  natives: NativeFields = NO_NATIVES
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...fields };
  // A bigint() field's stored key as the 64-bit integer itself (the driver writes a bigint as a NumberLong).
  for (const name of [...natives.bigints, ...natives.decimals.keys()]) if (name in out) out[name] = natives.native(name, out[name]);
  if ("uuid" in out) {
    out[identity.field] = identity.encode(String(out.uuid));
    if (identity.field !== "uuid") delete out.uuid;
  }
  for (const ref of identity.references?.[model] ?? []) {
    if (out[ref] != null) out[ref] = identity.encode(String(out[ref]));
  }
  return out;
}

const NO_FIELDS: ReadonlySet<string> = new Set();

/** The `Decimal128` class of the `mongodb` driver (its BSON), as `MongoBackendOptions.decimal128` takes it. */
export interface Decimal128Class {
  fromString(text: string): unknown;
}

/**
 * A model's fields the store holds as native numbers rather than as their stored keys: `bigint()` as a
 * NumberLong, `decimal(p,s)` as a Decimal128 (written through the driver's class, read back by its text).
 */
class NativeFields {
  constructor(
    readonly bigints: ReadonlySet<string> = NO_FIELDS,
    readonly decimals: ReadonlyMap<string, { precision: number; scale: number }> = new Map(),
    private readonly decimal128?: Decimal128Class,
    /** The declared types; left out where the model isn't known (`compileMongoFilter` called alone). */
    private readonly types?: ReadonlyMap<string, string>,
    /** The paths the declared indexes name. */
    private readonly indexed: ReadonlySet<string> = NO_FIELDS
  ) {}
  /** Whether a stored value at `path` may be an array, or be inside one: unless its field is declared as a single value. */
  maybeArray(path: string): boolean {
    return this.types !== undefined && !isSingleValue(this.types.get(path.split(".")[0]!));
  }
  /** Whether the declared types are known. */
  get declared(): boolean {
    return this.types !== undefined;
  }
  type(path: string): string | undefined {
    return this.types?.get(path);
  }
  /**
   * The kind of value `node` has, as far as the declared types tell; `known` for all where they aren't given. A
   * bigint() or a decimal() is read as its stored key, a text.
   */
  kind(node: ValueNode, known?: ValueKind): ValueKind | undefined {
    if (!this.types) return known;
    return valueKind(node, (path) => (this.bigints.has(path) || this.decimals.has(path) ? "text" : this.types!.get(path)));
  }
  /** Whether `path` is declared as a field of whole numbers. */
  whole(path: string): boolean {
    return ["integer", "date"].includes(this.types?.get(path) ?? "");
  }
  /**
   * Whether a test for null at `path` can see to arrays: Mongo reads no index for one with `$type` beside it, so not
   * where a declared index names the path, nor on an undeclared field, which may be a to-one relation.
   */
  nullsApartFromArrays(path: string): boolean {
    return this.array(path) || (!this.indexed.has(path) && (path.includes(".") || this.types?.has(path) === true));
  }
  /**
   * Whether a sort by `path` has to see to arrays itself: Mongo orders one by its least or greatest element, among the
   * records that hold that alone. Not where a declared index names the path, which Mongo sorts by.
   */
  sortsApart(path: string): boolean {
    return path !== "uuid" && this.maybeArray(path) && !this.indexed.has(path);
  }
  /** Whether `path` is an `array()` field. */
  array(path: string): boolean {
    return this.types?.get(path) === "array";
  }
  bigint(name: string): boolean {
    return this.bigints.has(name);
  }
  decimal(name: string): { precision: number; scale: number } | undefined {
    return this.decimals.get(name);
  }
  /** A stored value as the store holds it: a bigint key as the integer, a decimal key as a Decimal128. */
  native(name: string, value: unknown): unknown {
    if (this.bigints.has(name) && isBigintKey(value)) return bigintOfKey(value as string);
    if (this.decimals.has(name) && isDecimalKey(value)) return this.decimal128!.fromString(decimalKeyText(value as string));
    return value;
  }
}

const NO_NATIVES = new NativeFields();
/** The fields of a value whose own types nobody declared: an element of an array. */
const UNDECLARED = new NativeFields(undefined, undefined, undefined, new Map());

/**
 * A `bigint()` field's stored key (`core/bigint.ts`) computed from the NumberLong a document holds, inside
 * an aggregation: the value plus 2^63, in Decimal128 (exact), as 20 digits after U+0000. So a value
 * expression over the field compares as the reference's does, against the keys comparands are.
 */
/**
 * A `decimal(p,s)` field's stored key (`core/decimal.ts`) computed from the Decimal128 a document holds,
 * inside an aggregation: its units (the amount × 10^s) plus 10^p, as p+1 digits after U+0000, "d" and the
 * scale. A non-negative amount's digits are "1" then its units; a negative one's are 10^p less its
 * magnitude, which fits Decimal128's 34 digits for every precision a decimal() takes.
 */
function decimalKeyExpr(stored: string, { precision, scale }: { precision: number; scale: number }): MongoExpr {
  const pad = (digits: MongoExpr, width: number): MongoExpr => ({
    $let: {
      vars: { d: digits },
      in: { $concat: [{ $substrCP: ["0".repeat(width), 0, { $max: [0, { $subtract: [width, { $strLenCP: "$$d" }] }] }] }, "$$d"] }
    }
  });
  const units = { $round: [{ $multiply: [{ $toDecimal: stored }, { $toDecimal: `1E${scale}` }] }, 0] };
  const head = `\u0000d${String(scale).padStart(2, "0")}`;
  return {
    $cond: [
      { $in: [{ $type: stored }, ["int", "long", "double", "decimal"]] },
      {
        $let: {
          vars: { u: units },
          in: {
            $cond: [
              { $gte: ["$$u", 0] },
              { $concat: [head, "1", pad({ $toString: "$$u" }, precision)] },
              { $concat: [head, pad({ $toString: { $round: [{ $add: [{ $toDecimal: `1E${precision}` }, "$$u"] }, 0] } }, precision + 1)] }
            ]
          }
        }
      },
      null
    ]
  };
}

function bigintKeyExpr(stored: string): MongoExpr {
  const digits = { $toString: { $add: [{ $toDecimal: stored }, { $toDecimal: "9223372036854775808" }] } };
  const key = { $concat: ["\u0000", { $substrCP: ["00000000000000000000", 0, { $subtract: [20, { $strLenCP: "$$d" }] }] }, "$$d"] };
  // A number that is none of the field's (`heldKey`): a fraction, or one out of the range.
  const isWhole = { $and: [{ $gte: [stored, -(2 ** 63)] }, { $lt: [stored, 2 ** 63] }, { $eq: [{ $trunc: [stored, 0] }, stored] }] };
  return {
    $cond: [
      { $in: [{ $type: stored }, ["int", "long", "double", "decimal"]] },
      { $cond: [isWhole, bound({ d: digits }, key), null] },
      null
    ]
  };
}

/**
 * `createIndex`, asked again where Mongo gave it up for the collection's sake: where two processes make a new one at once, by
 * an index each, the second can find it gone (NamespaceNotFound). It may also answer that it has built the index and not
 * have: see `MongoBackend.buildIndexes`.
 */
async function buildIndex(collection: MongoCollection, keys: Record<string, unknown>, options: object): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await collection.createIndex(keys, options);
      return;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 26 || attempt === 5) throw error;
    }
  }
}

/** Every BSON type a stored value can have but `null`: what a unique index's key fields must hold. */
const NON_NULL_TYPES = ["double", "string", "object", "array", "binData", "objectId", "bool", "date", "int", "long", "decimal"];

/** How many keys one `$in` holds when `patchMany` updates and reads back the documents it matched. */
const KEY_CHUNK = 10_000;

/** The most terms a `$text` search is asked for, and the most of them searched for one by one (a pipeline has 1,000 stages). */
const MAX_TEXT_TERMS = 5_000;
const MAX_TEXT_SEARCHES = 500;
/** How many documents a text search reads at a time to look for a phrase in. */
const ROWS_CHUNK = 500;

/**
 * `items` in the runs whose keys one `$in` holds: `KEY_CHUNK` at most, and well inside the 16 MB of a Mongo
 * command, two such lists too.
 */
const keyChunks = <T,>(items: readonly T[], keyOf: (item: T) => unknown = (item) => item): T[][] =>
  batches(items, KEY_CHUNK, 6_000_000, (item) => bytesOf(keyOf(item)));

/**
 * The top-level field where the backend keeps, for each field a TTL index is declared over, a BSON date
 * copy of its value (`__ttl.<path>`). A `date()` is stored as epoch-ms, and Mongo's TTL monitor expires a
 * document only by a BSON date, so the TTL index is built over the copy. query/get/select/aggregate and
 * change events never return it; `raw()` returns stored documents as they are, `__ttl` included.
 */
const TTL_FIELD = "__ttl";

/** Where the BSON date copy of the TTL field `path` is kept. */
const ttlShadow = (path: string): string => `${TTL_FIELD}.${path}`;

/** A stored `date()` (epoch ms) as the BSON date the TTL monitor reads; `null` for anything else. */
function ttlDate(value: unknown): Date | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * An update-pipeline stage that recomputes the TTL copies of `paths` from the fields as written — for a
 * value the server computes (`inc`, `setExpr`). `$toLong` first: a small epoch-ms number is stored as a
 * 32-bit int, which `$toDate` refuses. A field that holds no number leaves no copy (`$$REMOVE`).
 */
function ttlStage(paths: readonly string[]): object {
  return {
    $set: Object.fromEntries(
      paths.map((path) => [ttlShadow(path), { $cond: [{ $in: [{ $type: `$${path}` }, BSON_NUMBERS] }, { $toDate: { $toLong: `$${path}` } }, "$$REMOVE"] }])
    )
  };
}

/**
 * The top-level field where the backend keeps, for each field a case-insensitive index is declared over
 * (`IndexField.caseInsensitive`), a copy of its text with A–Z folded to a–z (`__ci.<path>`). The index is
 * built over the copy: `$toLower` and a collation both reach beyond ASCII, the copy folds exactly what
 * the reference folds. Never returned by a read, like `__ttl`.
 */
const CI_FIELD = "__ci";

/** A field the backend keeps a copy of beside it: a TTL field's BSON date, a case-insensitive key's folded text. */
interface Copy {
  readonly path: string;
  readonly kind: "ttl" | "ci";
}

const copyShadow = (copy: Copy): string => (copy.kind === "ttl" ? ttlShadow(copy.path) : `${CI_FIELD}.${copy.path}`);

/** Set the value at a dotted `path` of `doc`, as `$set` would: a replacement document takes no paths. */
function setPath(doc: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".");
  const last = segments.pop()!;
  let at = doc;
  for (const segment of segments) at = (at[segment] ??= {}) as Record<string, unknown>;
  at[last] = value;
}

/** The copy of `value` a write stores, or `null` where the field holds nothing to copy (it is unset). */
function copyValue(copy: Copy, value: unknown): unknown {
  if (copy.kind === "ttl") return ttlDate(value);
  return typeof value === "string" ? asciiLower(value) : null;
}

/** An update-pipeline stage recomputing `copies` from the fields as written (a value the server computes). */
function copyStage(copies: readonly Copy[]): object {
  return {
    $set: Object.fromEntries(
      copies.map((copy) => {
        if (copy.kind === "ttl") return [copyShadow(copy), (ttlStage([copy.path]) as { $set: Record<string, unknown> }).$set[ttlShadow(copy.path)]];
        // `$toLower` folds ASCII only, as `asciiLower` does.
        return [copyShadow(copy), { $cond: [{ $eq: [{ $type: `$${copy.path}` }, "string"] }, { $toLower: `$${copy.path}` }, "$$REMOVE"] }];
      })
    )
  };
}

/** One index as the driver's `listIndexes` describes it. */
interface ListedIndex {
  name?: string;
  key?: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: Record<string, unknown>;
  /** A text index's: its fields, and the options that name a language. */
  weights?: Record<string, unknown>;
  default_language?: string;
  language_override?: string;
}

/**
 * The field a text index takes a document's own language from. Mongo's default is `language`, a name an
 * application's model may well have: it refused a record with "de-DE" there, and stemmed one with "german" in
 * German. No record has this one (a name that starts with `__` is the library's).
 */
const LANGUAGE_FIELD = "__language";

/** The unique index on a key kept in `field`, as `createIndex` takes it. */
const keyIndexOn = (field: string) => ({ keys: { [field]: 1 }, options: { unique: true, sparse: true } });

/** One index to build: as `createIndex` takes it, and what becomes of it. */
interface IndexBuild {
  readonly keys: Record<string, unknown>;
  readonly options: Record<string, unknown>;
  /** Mongo says that it is built. */
  readonly built?: () => void;
  /** Resolves when the index is done without (reported, or another one serves); throws to fail the build. */
  readonly refused: (error: unknown) => Promise<void>;
}

/** How often missing indexes are built before provisioning fails, and the pause (times the attempt) between. */
const INDEX_ATTEMPTS = 5;
const INDEX_RETRY_MS = 50;

const errorCode = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

/** The name of the index `build` makes: its own, else the one Mongo derives from the key (`uuid_1`). */
const indexName = ({ keys, options }: IndexBuild): string =>
  typeof options.name === "string" ? options.name : Object.entries(keys).map(([path, direction]) => `${path}_${String(direction)}`).join("_");

/** The index a unique one is built as while a plain one holds its name (`MongoBackend.replaceIndex`). */
const besideName = (name: string): string => `${name}__new`;

/** What building or dropping an index fails with while another process does the same: gone, aborted, or there again otherwise. */
const INDEX_RACES = new Set<unknown>([27, 85, 86, 276]);

/** The field `path` whose TTL copy an index is keyed on, when it is keyed on one copy alone. */
function ttlCopyPath(index: ListedIndex): string | undefined {
  const keys = Object.keys(index.key ?? {});
  return keys.length === 1 && keys[0]!.startsWith(`${TTL_FIELD}.`) ? keys[0]!.slice(TTL_FIELD.length + 1) : undefined;
}

/**
 * The index among `listed` that is the one `keys` and `options` describe, whatever its name: Mongo builds no second one.
 * (`sameValue` leaves out the order of an index's fields, which makes another index.)
 */
function sameIndex(listed: readonly ListedIndex[], keys: Record<string, unknown>, options: Record<string, unknown>): ListedIndex | undefined {
  const order = Object.keys(keys).join("\0");
  return listed.find(
    (index) =>
      sameValue(index.key, keys) &&
      Object.keys(index.key ?? {}).join("\0") === order &&
      Boolean(index.unique) === Boolean(options.unique) &&
      Boolean(index.sparse) === Boolean(options.sparse) &&
      index.expireAfterSeconds === options.expireAfterSeconds &&
      sameValue(index.partialFilterExpression ?? null, options.partialFilterExpression ?? null)
  );
}

/**
 * Whether an index's partial filter matches no document of the model, so that a unique one guards nothing: a list of
 * nothing, or an amount or a 64-bit integer compared with text, which is what a release before 3.0.0 made of
 * `where: gte("price", "10")`.
 */
function matchesNothing(filter: unknown, natives: NativeFields): boolean {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
  if (!isObject(filter)) return false;
  return Object.entries(filter).some(([key, condition]) => {
    if (key === "$and" || key === "$or") return Array.isArray(condition) && condition[key === "$and" ? "some" : "every"]((part) => matchesNothing(part, natives));
    if (!isObject(condition)) return false;
    if (Array.isArray(condition.$in) && condition.$in.length === 0) return true;
    return (natives.bigint(key) || natives.decimal(key) !== undefined) && ["$eq", "$gt", "$gte", "$lt", "$lte"].some((operator) => typeof condition[operator] === "string");
  });
}

/** Structural equality of two BSON values as the driver reads them back (key order aside). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  const plain = (value: object) => Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
  if (!plain(a) || !plain(b)) return a.constructor === b.constructor && String(a) === String(b); // ObjectId, Long, Decimal128, …
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  return ak.length === bk.length && ak.every((key) => key in b && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/** True when writing `field` writes `path` too, or the other way round (one is the other or holds it). */
const overlaps = (field: string, path: string): boolean => field === path || path.startsWith(`${field}.`) || field.startsWith(`${path}.`);

/** Whether a path overlaps one of `paths`, told without comparing it with each: a client may write thousands of fields at once. */
function overlapping(paths: readonly string[]): (path: string) => boolean {
  const headsOf = (path: string): string[] => path.split(".").flatMap((_, at, names) => (at ? [names.slice(0, at).join(".")] : []));
  const [whole, within] = [new Set(paths), new Set(paths.flatMap(headsOf))];
  return (path) => whole.has(path) || within.has(path) || headsOf(path).some((head) => whole.has(head));
}

/** The writes one persist sends to one collection, and the id of the record each touches. */
interface CollectionWrites {
  ops: object[];
  ids: string[];
  /** Set for removals the flush depends on (`Backend.remove`, `unmet: "fail"`): these, one per op. */
  depended?: PersistedChange[];
  /** The inserts that give way to a document of their key (`InsertMode`), by the place of their op. */
  yielding?: Map<number, PersistedChange>;
}

/** The insert-only saves at these places of `collection`'s writes. */
const insertsAt = ({ yielding }: CollectionWrites, places: readonly number[]): PersistedChange[] =>
  places.map((place) => yielding!.get(place)!);

/**
 * The places of the inserts that gave way, by what the driver says of the bulk write (`answer`: its result, or the error it
 * stopped with): those of which it names no document they made. None where it doesn't say.
 */
function gaveWay({ yielding }: CollectionWrites, answer: unknown): number[] {
  const made = (answer as { upsertedIds?: Record<number, unknown> } | null | undefined)?.upsertedIds;
  return yielding && made ? [...yielding.keys()].filter((place) => !(place in made)) : [];
}

/**
 * How many writes of an ordered `bulkWrite` were applied before the one that failed (the driver's
 * `MongoBulkWriteError` names it), or `undefined` when the error doesn't say (a lost connection).
 */
function appliedBefore(error: unknown): number | undefined {
  const writeErrors = (error as { writeErrors?: unknown } | null)?.writeErrors;
  const first = (Array.isArray(writeErrors) ? writeErrors[0] : writeErrors) as { index?: unknown } | undefined;
  return typeof first?.index === "number" ? first.index : undefined;
}

/**
 * A filter for `doc` that fails its write, and with it the rest of an ordered `bulkWrite`, once the document isn't
 * as it was read: a conversion that can't succeed is the one way a filter raises an error (`CONVERSION_FAILURE`).
 * One that only didn't match would go unnoticed, since a bulk write tells how many documents matched, not which.
 * A document removed meanwhile matches nothing, and there is nothing to write to.
 */
function unlessChanged(doc: Record<string, unknown>): MongoFilter {
  return { _id: doc._id, $expr: { $cond: [{ $eq: ["$$ROOT", { $literal: doc }] }, true, CHANGED] } };
}
const CHANGED = { $toInt: { $concat: ["changed since it was read: ", { $toString: "$_id" }] } };
const CONVERSION_FAILURE = 241;

/**
 * `unlessChanged` for a document that isn't equal to itself as it was read: its fields come from the driver in another
 * order than they are stored in (numeric names), or an integer past 2^53 rounded. It is told by the names of its fields,
 * and by those that hold a text, a boolean, a safe integer or null.
 */
function unlessPlainlyChanged(doc: Record<string, unknown>): MongoFilter {
  const plain = ([name, value]: [string, unknown]) =>
    !/[.$]/.test(name) && (value === null || typeof value === "string" || typeof value === "boolean" || Number.isSafeInteger(value));
  const names = { $map: { input: { $objectToArray: "$$ROOT" }, in: "$$this.k" } };
  const same = Object.entries(doc).filter(plain).map(([name, value]) => ({ $eq: [`$${name}`, { $literal: value }] }));
  return { _id: doc._id, $expr: { $cond: [{ $and: [{ $setEquals: [names, { $literal: Object.keys(doc) }] }, ...same] }, true, CHANGED] } };
}

/** A write held to a document as it was read (`heldAsRead`) found it changed. */
class DocumentChanged extends Error {
  constructor(readonly model: string, readonly id: string, readonly doc: Record<string, unknown>) {
    super(`A document of "${model}" changed since it was read.`);
  }
}

/**
 * `batches`, the first write of each document in `found` (by `model\0id`) held to it as it was read. None of them creates
 * it again: one that has been removed by then stays removed.
 */
function heldAsRead(
  batches: ReadonlyArray<[model: string, writes: CollectionWrites]>,
  found: ReadonlyMap<string, Record<string, unknown>>,
  untold: ReadonlySet<string>
): Array<[model: string, writes: CollectionWrites]> {
  const left = new Map(found);
  return batches.map(([model, writes]) => {
    const ops = writes.ops.map((op, i) => {
      const key = `${model}\0${writes.ids[i]}`;
      const [[kind, write]] = Object.entries(op) as [[string, { filter?: MongoFilter; upsert?: boolean }]];
      if (!found.has(key) || !write.filter) return op;
      const doc = left.get(key);
      left.delete(key);
      const held = doc && (untold.has(key) ? unlessPlainlyChanged(doc) : unlessChanged(doc));
      const filter = held ? { $and: [held, write.filter] } : write.filter;
      return { [kind]: { ...write, ...(write.upsert ? { upsert: false } : {}), filter } };
    });
    return [model, { ...writes, ops }];
  });
}

/** How many times in a row the write of one document may find it changed since it was read (`rewriteInPlace`, `flush`). */
const REWRITE_ATTEMPTS = 64;

/** Two documents as the driver returns them, the same. */
function sameDocument(a: unknown, b: unknown): boolean {
  const text = (doc: unknown) => JSON.stringify(doc, (_key, value: unknown) => (typeof value === "bigint" ? `${value}n` : value));
  return text(a) === text(b);
}

/**
 * A persist failed, and putting back what it had already written failed too, so the store may hold part
 * of it. `cause` is the write's error, `restoreError` the restore's.
 */
export class MongoRestoreError extends ObjectRepositoryError {
  readonly restoreError: unknown;
  constructor(cause: unknown, restoreError: unknown) {
    super(
      `A persist failed (${errorMessage(cause)}), and putting back what it had already written failed too (${errorMessage(restoreError)}): ` +
        "the store may hold part of that persist."
    , "MONGO_RESTORE_FAILED");
    this.name = "MongoRestoreError";
    (this as { cause?: unknown }).cause = cause;
    this.restoreError = restoreError;
  }
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Whether an array lies anywhere along `path` in `value` (`self`: `value` itself counts): at the end, or
 * at a segment on the way, which Mongo indexes element by element too (`doc.k` over `doc: [{k: 1}]`).
 */
function arrayOnPath(value: JsonValue | undefined, path: string, self = false): boolean {
  if (self && Array.isArray(value)) return true;
  let current: JsonValue | undefined = value;
  for (const segment of path.split(".")) {
    if (current === null || current === undefined || typeof current !== "object" || Array.isArray(current)) return false;
    current = (current as JsonObject)[segment];
    if (Array.isArray(current)) return true;
  }
  return false;
}

/** A write that would put an array in a field a unique index covers (see `arrayUniqueError`). */
function arrayKeyError(model: string, index: string, path: string): Error {
  return new Error(
    `MongoBackend can't store an array in "${path}" on "${model}": the unique index "${index}" covers it, and Mongo indexes an ` +
      "array element by element, so it would refuse two records sharing any one element where every other store compares the " +
      "whole value. Keep the key in a text() field instead (the elements joined in a fixed order, say) and declare the unique index over that."
  );
}

const SINGLE_VALUES = new Set(["text", "integer", "float", "boolean", "date", "json", "bigint"]);

/** Whether a field of the stored-type tag `type` holds one value, never an array (a `json()` is stored as its text). */
function isSingleValue(type: string | undefined): boolean {
  return type !== undefined && (SINGLE_VALUES.has(type) || decimalSpec(type) !== null || vectorDimensions(type) !== null);
}

/**
 * The refusal of a unique index over an `array()` field. Mongo indexes an array element by element
 * (a multikey index), so uniqueness would hold per element: two records sharing any one element would
 * collide, and so would the same elements in another order — where the reference and every other store
 * compare the whole array, in order. Mongo has no index over a whole array, so this backend refuses it.
 */
function arrayUniqueError(model: string, index: string, fields: readonly string[]): Error {
  const named = fields.map((field) => `"${field}"`).join(", ");
  return new Error(
    `MongoBackend can't build the unique index "${index}" on "${model}": ${named} ${fields.length === 1 ? "holds" : "hold"} an array, or a path through one. ` +
      "Mongo indexes an array element by element, so the index would refuse two records sharing any one element, where every other " +
      "store compares the whole array. Keep the key in a text() field instead (the elements joined in a fixed order, say) and declare " +
      "the unique index over that."
  );
}

/**
 * The documents an `updateMany` matched — `matchedCount` first: a conditional patch that matched but
 * rewrote identical values still passed its guard.
 */
function matchedCount(result: unknown): number {
  const counts = result as { matchedCount?: number; modifiedCount?: number };
  return Number(counts.matchedCount ?? counts.modifiedCount ?? 0);
}

/** The `{ key: encodedId }` filter selecting one record by its model id. */
function keyFilter(id: string, identity: MongoIdentity): MongoFilter {
  // (An object would be a condition: `{ $ne: "" }` finds any record.)
  return { [identity.field]: identity.encode(String(id)) };
}

/** A `$text` query as the server reads it: the `parsedTextQuery` of its `explain`. */
type SearchedTerms = Record<"terms" | "negatedTerms", string[]>;

/** The `parsedTextQuery` in an `explain`, wherever this version and kind of deployment puts it. */
function parsedTextQuery(explained: unknown): SearchedTerms | null {
  if (typeof explained !== "object" || explained === null) return null;
  const parsed = (explained as { parsedTextQuery?: Partial<SearchedTerms> }).parsedTextQuery;
  if (Array.isArray(parsed?.terms)) {
    return { terms: [...new Set(parsed.terms)], negatedTerms: parsed.negatedTerms ?? [] };
  }
  for (const value of Object.values(explained)) {
    const found = parsedTextQuery(value);
    if (found) return found;
  }
  return null;
}

const CAPABILITIES: Capabilities = {
  indexes: true,
  ranges: true,
  sortPushdown: true,
  joins: false, // relations decompose-and-stitch; no $lookup push-down
  // No interactive (tx-scoped) transactions. A persist is all or nothing on its own: one transaction on a
  // replica set or a sharded cluster, its writes put back on failure elsewhere (see `persist`).
  transactions: false,
  changeFeed: true,
  // A database server: other app instances write to it too, and nothing here hears of their writes.
  sharedStore: true,
  insertOnly: true
};

/**
 * A raw Mongo query the compiler can't express: an aggregation pipeline over one collection, run
 * as-is. This is the Mongo shape of `RawQueryable`'s `Q`.
 */
export interface MongoRawQuery {
  collection: string;
  pipeline: object[];
}

/**
 * A compiling backend over MongoDB (ARCHITECTURE.md §3, §11). The expression AST compiles almost
 * 1:1 to a Mongo query filter, with sort/skip/limit and `countDocuments` pushed down to the server.
 *
 * The change feed is process-local: it carries the writes made through this backend, not Mongo change
 * streams, so writes by other processes are not heard.
 */
export class MongoBackend
  implements
    Backend,
    SchemaAwareBackend,
    CountingBackend,
    PatchingBackend,
    MultiPatchingBackend,
    UpsertingBackend,
    AggregatingBackend,
    RawQueryable<MongoRawQuery>,
    RewritingBackend,
    CheckingBackend,
    LeasingBackend
{
  readonly capabilities = CAPABILITIES;

  private readonly db: MongoDatabase;
  private readonly identity: MongoIdentity;
  private readonly uniquePreCheck: boolean;
  private readonly transactions: boolean | undefined;
  private readonly uniqueKeys = new Map<string, UniqueKeySpec[]>();
  private readonly indexSpecs = new Map<string, IndexSpec[]>();
  /** Each registered model's declared field types (`FieldSpec.type`), by field name. */
  private readonly fieldTypes = new Map<string, ReadonlyMap<string, string>>();
  /** Each model's TTL fields: the ones whose BSON date copy every write keeps (`TTL_FIELD`). */
  private readonly ttlFields = new Map<string, readonly string[]>();
  /** Each model's case-insensitive key fields: the ones whose folded copy every write keeps (`CI_FIELD`). */
  private readonly ciFields = new Map<string, readonly string[]>();
  /** Each model's index build, which every write to it waits for (`ensure`). */
  private readonly provisioned = new Map<string, Promise<void>>();
  /** Where a unique index found duplicates: what it failed with, and when it is tried for again. */
  private readonly duplicates = new DuplicateTries();
  private readonly duplicateErrors = new Map<string, unknown>();
  /** Each model's declared text index that is the collection's: `$text` searches that one, whichever is meant. */
  private readonly textIndexes = new Map<string, string>();
  /** The declared indexes that are in the database under another name, by model and that name (`provisionIndexes`). */
  private readonly renamedIndexes = new Map<string, IndexSpec>();
  /** What each model's last index build found for the operator (`ProvisionWarning`), by model. */
  private readonly provisionNotices = new Map<string, string[]>();
  /** Models `registerModel` is registering: it reports their notices itself, as a `ProvisionWarning`. */
  private readonly registering = new Set<string>();
  /** Whether the deployment runs multi-document transactions, once the server has said. */
  private canTransact: Promise<boolean> | undefined;
  private saveQueue: PersistedChange[] = [];
  private removeQueue: PersistedChange[] = [];
  private readonly listeners = new Set<ChangeListener>();

  /**
   * The identity for `model`. The library's own bookkeeping (the migration journal, schema state and
   * lease) is keyed by fixed strings like `__lock__`, which an ObjectId identity cannot encode, so those
   * models always use plain string keys whatever identity the application's models use.
   */
  private identityFor(model: string): MongoIdentity {
    return isReservedModel(model) ? UUID_IDENTITY : this.identity;
  }

  private readonly decimal128?: Decimal128Class;
  /** `$text` scores a document by itself. */
  readonly textScoresSpanTable = false;
  readonly textMatchesAny = true;

  constructor(database: MongoDatabase, identity: MongoIdentity = UUID_IDENTITY, options: MongoBackendOptions = {}) {
    this.db = database;
    this.identity = identity;
    this.uniquePreCheck = options.uniquePreCheck ?? false;
    this.transactions = options.transactions;
    this.decimal128 = options.decimal128;
  }

  private filter(model: string, where: ExpressionNode): MongoFilter {
    return compileFilter(where, this.identityFor(model), model, this.natives(model), LONGEST_FOUND_BY_STORE);
  }

  /**
   * `where` as the filter Mongo runs (from `pushed`, the part of it Mongo can compute) and what it leaves to
   * memory: the conditions of an `and` Mongo can't compute (`NotPushable`) become the `residual`, with the computed
   * ones, and the rest still narrows the read.
   */
  private split(model: string, where: ExpressionNode): { filter: MongoFilter; pushed: ExpressionNode; residual: ExpressionNode | null } {
    try {
      return { filter: this.filter(model, where), pushed: where, residual: null };
    } catch (error) {
      if (!(error instanceof NotPushable)) throw error;
    }
    const pushed: ExpressionNode[] = [];
    const rest: ExpressionNode[] = [];
    for (const part of conjuncts(where)) {
      try {
        this.filter(model, part);
        // A computation fails the whole query over a value it can't take. Mongo would come to it on the documents that
        // what is left to memory leaves out, an access policy's rule say, and the failure tell of them.
        (hasNode(part, "expr") ? rest : pushed).push(part);
      } catch (error) {
        if (!(error instanceof NotPushable)) throw error;
        rest.push(part);
      }
    }
    const run: ExpressionNode = pushed.length ? { type: "and", expressions: pushed } : ALL_RECORDS;
    return { filter: this.filter(model, run), pushed: run, residual: rest.length === 1 ? rest[0]! : { type: "and", expressions: rest } };
  }

  /** The records a plan matches, filtered, sorted and paged in memory over what Mongo can narrow them to. */
  private async inMemory(plan: QueryPlan, filter: MongoFilter, residual: ExpressionNode | null): Promise<JsonObject[]> {
    const identity = this.identityFor(plan.model);
    const natives = this.natives(plan.model);
    const docs = await this.db.collection(plan.model).find(filter).toArray();
    return scan(docs.map((doc) => fromStored(doc, plan.model, identity, natives)), { ...plan, where: residual ?? ALL_RECORDS });
  }

  /** The model's fields stored as native numbers: `bigint()` as NumberLong, `decimal(p,s)` as Decimal128. */
  private natives(model: string): NativeFields {
    const types = this.fieldTypes.get(model) ?? new Map<string, string>();
    const decimals = new Map([...types].flatMap(([name, type]) => (decimalSpec(type) ? [[name, decimalSpec(type)!] as const] : [])));
    return new NativeFields(new Set([...types].filter(([, type]) => type === "bigint").map(([name]) => name)), decimals, this.decimal128, types, new Set(this.indexSpecs.get(model)?.flatMap((index) => index.fields.map((field) => field.path))));
  }

  registeredIndexes(model: string): IndexSpec[] | undefined {
    return this.indexSpecs.get(model);
  }

  /**
   * The field types the model is registered with. A migration adds those its step names to them, for a model or a
   * field this process doesn't declare: a bigint() or decimal() is read and written in the driver's own types.
   */
  registeredFields(model: string): FieldSpec[] {
    return [...(this.fieldTypes.get(model) ?? [])].map(([name, type]) => ({ name, type }));
  }

  /**
   * Register a model and build its indexes. Its writes wait for the build (`ensure`), and an index this
   * backend can't build as declared is refused by name rather than built otherwise: a unique index over
   * an `array()` field (Mongo would enforce it per element), a TTL index over anything but one `date()`
   * field, a partial index whose `where` a `partialFilterExpression` can't hold.
   */
  async registerModel(model: string, indexes: IndexSpec[], fields: FieldSpec[] = []): Promise<void> {
    const decimal = fields.find((field) => decimalSpec(field.type));
    if (decimal && !this.decimal128) {
      throw new TypeError(
        `${model}.${decimal.name} is a decimal(), stored as a Decimal128: pass the driver's class — new MongoBackend(db, identity, { decimal128: Decimal128 }), ` +
          `with Decimal128 imported from "mongodb".`
      );
    }
    if (JSON.stringify(this.indexSpecs.get(model)) !== JSON.stringify(indexes)) this.duplicates.forget(model); // others may be built
    this.indexSpecs.set(model, indexes);
    // A registration without a layout (a migration changing one index of a model this process doesn't
    // define) keeps the field types already known.
    if (fields.length) this.fieldTypes.set(model, new Map(fields.map((field) => [field.name, field.type])));
    this.ttlFields.set(
      model,
      indexes.filter((index) => index.ttlSeconds !== undefined && !index.text && index.fields.length === 1).map((index) => index.fields[0]!.path)
    );
    this.ciFields.set(model, [...new Set(indexes.filter((index) => !index.text).flatMap((index) => index.fields.filter((f) => f.caseInsensitive).map((f) => f.path)))]);
    if (this.uniquePreCheck) this.uniqueKeys.set(model, uniqueKeySpecs(indexes));
    this.provisioned.delete(model);
    this.provisionNotices.delete(model);
    this.registering.add(model);
    try {
      await this.ensure(model);
    } finally {
      this.registering.delete(model);
    }
    // Provisioned, and its writes go on; what an earlier deploy left is the operator's to drop.
    const notices = this.provisionNotices.get(model);
    if (notices?.length) throw new ProvisionWarning(model, notices.join("\n"));
  }

  /**
   * Build a model's indexes once: every write to it — `persist`, `patch`, `patchMany`, `upsert` — waits
   * for this, as every operation of the SQL backends waits for their table. Without the wait a write made
   * right after `define()` would race the build, and a unique index that found the duplicates it exists
   * to refuse already stored would fail to build, for good. A build that fails is not kept: the model's next
   * write builds it again, so a passing failure heals on its own and a lasting one (duplicates already
   * stored, an index refused as declared) fails every write with its cause, rather than letting one land
   * in a collection without a declared unique index. One attempt runs at a time; writes meanwhile share it, and for
   * duplicates, which take a read of the whole collection to find, they are spaced (`DuplicateTries`).
   */
  private ensure(model: string): Promise<void> {
    const indexes = this.indexSpecs.get(model);
    if (!indexes) return Promise.resolve();
    let pending = this.provisioned.get(model);
    if (!pending) {
      if (this.duplicates.areKnown(model)) return Promise.reject(this.duplicateErrors.get(model));
      const began = Date.now();
      const attempt = this.provisionModel(model, indexes);
      pending = attempt;
      this.provisioned.set(model, attempt);
      attempt.then(
        () => this.duplicates.forget(model),
        (error: unknown) => {
          if (this.provisioned.get(model) !== attempt) return;
          this.provisioned.delete(model);
          this.duplicateErrors.set(model, error);
          this.duplicates.settle(model, began, (error as { code?: unknown } | null)?.code === 11000);
        }
      );
    }
    return pending;
  }

  private async ensureAll(models: Iterable<string>): Promise<void> {
    await Promise.all([...new Set(models)].map((model) => this.ensure(model)));
  }

  /**
   * A model's whole index build (`ensure`): the key's index and the declared ones (`provisionIndexes`), then
   * what the collection has besides them.
   *
   * A TTL index over `__ttl.<path>` that the model no longer declares — taken out of define(), or left by
   * a rename — is still in the database, and Mongo's TTL monitor still deletes by it. No write would keep
   * that copy in step any more, so a document whose field moved far into the future would still be deleted
   * by the copy's old date. Its path stays in the model's TTL fields instead, so every write keeps the copy
   * in step and the index expires by the field's current value, as when it was declared; and the index is
   * reported (`ProvisionWarning`) with the `dropIndex` that stops it. Writes go on: nothing here fails closed.
   */
  private async provisionModel(model: string, indexes: IndexSpec[]): Promise<void> {
    const notices: string[] = [];
    // A unique index over a field whose declared type can hold an array (an `embedded()`, a custom
    // `scalar()`): one a stored document already holds an array in can't be enforced as declared.
    const types = this.fieldTypes.get(model) ?? new Map<string, string>();
    for (const index of indexes) {
      if (!index.unique || index.text) continue;
      const canHoldArray = (path: string) => {
        const type = types.get(path.split(".")[0]!);
        return type !== "array" && !isSingleValue(type); // an `array()` is refused outright (`planIndex`)
      };
      const fields = index.fields.filter((field) => field.path !== "uuid" && canHoldArray(field.path));
      if (fields.length) await this.refuseStoredArrays(model, { ...index, fields }, new Map());
    }
    const folding = indexes.filter((index) => index.unique && !index.text && index.fields.some((field) => field.caseInsensitive));
    if (folding.length) await this.foldForNew(model, folding, this.listIndexes(model));
    const existing = await this.provisionIndexes(model, indexes, types, notices, { first: this.keyIndexBuild(model, notices) });
    const declared = new Set(this.declaredTtlPaths(indexes));
    const stale = existing.flatMap((index) => {
      const path = ttlCopyPath(index);
      return path !== undefined && !declared.has(path) ? [{ name: String(index.name), path }] : [];
    });
    if (stale.length) this.ttlFields.set(model, [...new Set([...declared, ...stale.map(({ path }) => path)])]);
    for (const { name, path } of stale) {
      notices.push(
        `The TTL index "${name}" on "${model}" over "${ttlShadow(path)}" is no longer declared by the model, but it is still in the database ` +
          `and Mongo still deletes documents by it. Writes keep that copy of "${path}" in step, so it expires documents by the field's current value. ` +
          `To stop expiring by it, drop it: db.${model}.dropIndex("${name}") (a migration's dropIndex also removes the copy).`
      );
    }
    this.provisionNotices.set(model, notices);
    // A build a write started (an earlier one failed: duplicates under a unique index, say) has no
    // registration to report what it found; say it here rather than drop it.
    if (notices.length && !this.registering.has(model)) console.warn(`[object-repository] ${new ProvisionWarning(model, notices.join("\n")).message}`);
  }

  /**
   * The unique index on the key field, unless the key is `_id` (which has one already). Every `get`,
   * write and delete looks a record up by it; without it each one reads the whole collection, so a
   * batched persist of n records costs n collection scans.
   *
   * Sparse, so documents without the field (another application's, in a shared collection) don't
   * collide as `null`. A unique index on the field that is already there (the lease code's, built
   * without `sparse`) serves as well. Duplicate keys already stored stop the build: then writes go on
   * without it, as before, and the operator is told (`ProvisionWarning`).
   */
  private keyIndexBuild(model: string, notices: string[]): IndexBuild[] {
    const { field } = this.identityFor(model);
    if (field === "_id") return [];
    const refused = async (error: unknown): Promise<void> => {
      const code = errorCode(error);
      if (code === 85 || code === 86) return; // one on the key under other options serves
      if (code !== 11000) throw error;
      notices.push(
        `"${model}" holds documents with the same ${field}, so the unique index on it can't be built, and every lookup by key reads the ` +
          `whole collection. Remove the duplicates, then register the model again.`
      );
    };
    return [{ ...keyIndexOn(field), refused }];
  }

  /** Build the key's unique index; one on the key that is already there under other options serves. */
  private async keyIndex(model: string): Promise<void> {
    const { field } = this.identityFor(model);
    if (field === "_id") return;
    const { keys, options } = keyIndexOn(field);
    await buildIndex(this.db.collection(model), keys, options).catch((error: unknown) => {
      const code = errorCode(error);
      if (code !== 85 && code !== 86) throw error;
    });
  }

  /**
   * Before these unique indexes over case-insensitive fields are built: the records that are there get their folded copies,
   * which is all it covers. Without them it would take a second "ann@x" beside the "Ann@x" stored before it was
   * declared. That reads the whole collection, so only while the database has no such index yet: from then on
   * every write keeps the copy. Processes that start together may each do it, and write what the other wrote.
   */
  private async foldForNew(model: string, indexes: readonly IndexSpec[], listing: Promise<ListedIndex[]>): Promise<void> {
    const existing = (await listing).filter((index) => index.unique);
    const shadows = (index: IndexSpec) => index.fields.filter((field) => field.caseInsensitive).map(({ path }) => copyShadow({ path, kind: "ci" }));
    const fresh = indexes.filter((index) => !existing.some(({ name, key = {} }) => name === index.name || shadows(index).every((shadow) => shadow in key)));
    if (fresh.length) await this.fold(model, fresh.flatMap((index) => index.fields.filter((field) => field.caseInsensitive).map((field) => field.path)));
  }

  /** Bring the folded copies of `paths` in the documents of `model` to what the fields hold: one may lack its copy, or have been changed by a build that knows nothing of it. */
  private async fold(model: string, paths: readonly string[]): Promise<void> {
    const copies = [...new Set(paths)].map((path): Copy => ({ path, kind: "ci" }));
    const stale = copies.map((copy) => {
      const folded = { $cond: [{ $eq: [{ $type: `$${copy.path}` }, "string"] }, { $toLower: `$${copy.path}` }, null] };
      return { $expr: { $ne: [{ $ifNull: [`$${copyShadow(copy)}`, null] }, folded] } };
    });
    await this.db.collection(model).updateMany(stale.length === 1 ? stale[0]! : { $or: stale }, [copyStage(copies)]);
  }

  /** The fields of `model` the backend keeps a copy of on every write: TTL dates, case-insensitive keys. */
  private copies(model: string): Copy[] {
    return [
      ...(this.ttlFields.get(model) ?? []).map((path): Copy => ({ path, kind: "ttl" })),
      ...(this.ciFields.get(model) ?? []).map((path): Copy => ({ path, kind: "ci" }))
    ];
  }

  /** The fields `indexes` declare a TTL index over. */
  private declaredTtlPaths(indexes: readonly IndexSpec[]): string[] {
    return indexes.filter((index) => index.ttlSeconds !== undefined && !index.text && index.fields.length === 1).map((index) => index.fields[0]!.path);
  }

  /** The collection's indexes; none for one that doesn't exist yet, or a driver view without `listIndexes`. */
  private async listIndexes(model: string): Promise<ListedIndex[]> {
    const collection = this.db.collection(model);
    if (typeof collection.listIndexes !== "function") return [];
    try {
      // From the primary, whatever the client reads from: a secondary may not have an index just built.
      return (await collection.listIndexes({ readPreference: "primary" }).toArray()) as ListedIndex[];
    } catch (error) {
      if (errorCode(error) === 26) return []; // NamespaceNotFound
      throw error;
    }
  }

  /**
   * Build indexes, and check that they are there: resolves with the collection's indexes. Awaited rather
   * than fire-and-forget: a `createIndex` that fails — a unique index over already-duplicate data, most
   * often — would otherwise surface as an unhandled rejection with nothing tying it back to the model.
   *
   * A `createIndex` that answers success is not enough. On a collection that doesn't exist yet each one
   * creates it, and one that sees the collection just before another's creation of it commits builds
   * nothing ("Index build: failed because collection dropped" in the server's log) and still answers ok.
   * A unique index lost that way would let duplicates in without any error. `issue` doesn't start that
   * race, but another process provisioning the same empty database can: so what was built is looked up
   * afterwards, and built again when it is missing. Still missing after `INDEX_ATTEMPTS`, it fails the
   * build. A driver view without `listIndexes` can't be asked, and is taken at its word. (An index that another
   * process drops on purpose in the moment between is put back too, as by any older build that starts after that.)
   */
  private async buildIndexes(model: string, builds: readonly IndexBuild[]): Promise<ListedIndex[]> {
    const canList = typeof this.db.collection(model).listIndexes === "function";
    const built = new Set<IndexBuild>();
    let missing = builds;
    for (let attempt = 1; ; attempt++) {
      await this.issue(model, missing, built);
      const listed = await this.listIndexes(model);
      // (Under another name, the same index counts: a server that is no Mongo may answer that it is there already.)
      // Nor is a plain one of the name, which an older build beside this one has made meanwhile, the unique one asked for.
      const isNamed = (build: IndexBuild) => listed.some(({ name, unique }) => name === indexName(build) && (unique || !build.options.unique));
      const isThere = (build: IndexBuild) => isNamed(build) || sameIndex(listed, build.keys, build.options) !== undefined;
      missing = canList ? [...built].filter((build) => !isThere(build)) : [];
      if (!missing.length) return listed;
      if (attempt === INDEX_ATTEMPTS) {
        const names = missing.map((build) => `"${indexName(build)}"`).join(", ");
        const them = missing.length === 1 ? "it" : "them";
        throw new Error(
          `MongoBackend can't provision "${model}": Mongo reported ${names} as built ${INDEX_ATTEMPTS} times, but the collection doesn't list ${them}. ` +
            `The model's next write builds ${them} again.`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, INDEX_RETRY_MS * attempt));
    }
  }

  /**
   * Send the `createIndex` requests: the first alone, so that the collection exists before several run at
   * once (see `buildIndexes`), then the rest together. `built` is left holding the ones Mongo reported as built.
   *
   * What it refused is dealt with once no build is under way, for Mongo changes no index (`collMod`) while it builds
   * another. All of that is done even when one fails. Then a failure is thrown: of several, one that documents with the
   * same value are the cause of, since the next tries are spaced out after that one (`DuplicateTries`).
   */
  private async issue(model: string, builds: readonly IndexBuild[], built: Set<IndexBuild>): Promise<void> {
    const collection = this.db.collection(model);
    const refused = new Map<IndexBuild, unknown>();
    const send = async (build: IndexBuild): Promise<void> => {
      built.delete(build);
      try {
        await buildIndex(collection, build.keys, build.options);
      } catch (error) {
        refused.set(build, error);
        return;
      }
      built.add(build);
      build.built?.();
    };
    await Promise.all(builds.slice(0, 1).map(send));
    await Promise.all(builds.slice(1).map(send));
    const failures: unknown[] = [];
    for (const build of builds) {
      if (refused.has(build)) await build.refused(refused.get(build)).catch((error: unknown) => failures.push(error));
    }
    if (failures.length) throw failures.find((error) => errorCode(error) === 11000) ?? failures[0];
  }

  /**
   * Build the indexes for a model (`buildIndexes`), `first` before them: resolves with the collection's indexes. Every index
   * is checked before any is built, so one this backend refuses fails the model's registration whole.
   *
   * Mongo builds no index under a name that another has. A plain one gives way to a declared unique one
   * (`replaceIndex`): until then a constraint is missing, and none is lost. Otherwise a declared unique index
   * fails the model, and any other is reported (`notices`, `ProvisionWarning`). A unique one is never dropped for
   * another: a build of the application that runs beside this one may rely on it, and would build it again at its
   * next start. A migration's `addIndex` (`migrating`) fails in every case (`IndexConflictError`), rather than count
   * as applied.
   */
  private async provisionIndexes(
    model: string,
    indexes: IndexSpec[],
    types: ReadonlyMap<string, string>,
    notices: string[],
    { first = [], migrating = false }: { first?: readonly IndexBuild[]; migrating?: boolean }
  ): Promise<ListedIndex[]> {
    const planned = indexes.filter((index) => !index.vector).map((index) => ({ index, ...this.planIndex(model, index, types) }));
    // A collection takes one text index: the first declared. Asked for all at once, it would be whichever came first.
    const [, ...unbuilt] = planned.filter(({ index }) => index.text).map(({ index }) => index);
    const collection = this.db.collection(model);
    const canList = typeof collection.listIndexes === "function";
    if (!migrating) this.textIndexes.delete(model);
    const serves = (index: IndexSpec) => void (index.text && this.textIndexes.set(model, index.name));
    const covers = (index: IndexSpec, { weights }: ListedIndex) =>
      weights !== undefined && sameValue(Object.keys(weights).sort(), index.fields.map((field) => field.path).sort());
    const portable = (index: IndexSpec, why: string) =>
      `The text index "${index.name}" on "${model}" isn't built: Mongo keeps one text index to a collection, and ${why}. ` +
      `Writes go on, and a search through "${index.name}" reads the records.`;
    const builds = planned
      .filter(({ index }) => !unbuilt.includes(index))
      .map(({ index, keys, options }): IndexBuild => ({
        keys,
        options,
        built: () => serves(index),
        refused: async (error) => {
          const code = errorCode(error);
          if (code !== 85 && code !== 86) throw error;
          const existing = await this.listIndexes(model);
          const found = existing.find((candidate) => candidate.name === index.name);
          /** Asks for it once more, where what is there has changed since the refusal: whether it is built. */
          const isBuiltNow = async (): Promise<boolean> => {
            try {
              await buildIndex(collection, keys, options);
              return true;
            } catch (again) {
              if (errorCode(again) !== 85 && errorCode(again) !== 86) throw again;
              return false;
            }
          };
          // Another process that starts beside this one has changed it. It is there as declared by now (asked, for Mongo
          // compares more than is looked at here, a collation say), or on its way (`replaceIndex`).
          if (found && !index.text && sameIndex([found], keys, options) && (await isBuiltNow())) return;
          const canReplace = index.unique && !index.text && !options.sparse && canList && typeof collection.dropIndex === "function";
          const isPlain = ({ name, unique }: ListedIndex) => name === index.name && !unique;
          if (!found && code === 86 && canReplace) return this.replaceIndex(model, keys, options, isPlain);
          // Whatever else is said of it below, the text index that is there answers where it covers the same fields.
          if (index.text && (migrating ? found && covers(index, found) : existing.some((there) => covers(index, there)))) serves(index);
          const sameKey = sameValue(found?.key, keys);
          const filter = options.partialFilterExpression as Record<string, unknown> | undefined;
          const sameFilter = sameValue(found?.partialFilterExpression ?? null, filter ?? null);
          const sameUnique = Boolean(found?.unique) === Boolean(options.unique);
          // Only the TTL changed (same key, same uniqueness and filter): Mongo applies a new
          // expireAfterSeconds in place, for a unique index as for a plain one.
          const otherTtl = index.ttlSeconds !== undefined && found?.expireAfterSeconds !== undefined && sameKey && sameUnique && sameFilter;
          if (code === 85 && otherTtl && typeof this.db.command === "function") {
            // (Refused while another process builds an index of the collection: BackgroundOperationInProgressForNamespace.)
            for (let attempt = 1; attempt <= 10; attempt++) {
              try {
                await this.db.command({ collMod: model, index: { name: index.name, expireAfterSeconds: index.ttlSeconds } });
                return;
              } catch (refusal) {
                if (errorCode(refusal) !== 12587) break; // reported or rethrown below
                await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
              }
            }
          }
          // Renamed in the declaration: the one that is there holds what is declared, and can't be built twice. It
          // keeps its name, by which the build of the application before this one knows it, until a migration drops it.
          // (Listed again, for one of the model's own that has been built since.)
          const twin = found || index.text ? undefined : (sameIndex(existing, keys, options) ?? sameIndex(await this.listIndexes(model), keys, options));
          if (twin) {
            const [asked, there] = [JSON.stringify(index.name), JSON.stringify(twin.name)];
            if (migrating) throw new IndexConflictError(model, String(twin.name), `is the one asked for as ${asked}, which Mongo doesn't build twice`);
            this.renamedIndexes.set(`${model}\0${twin.name}`, index);
            if (indexes.some(({ name }) => name === twin.name)) return;
            notices.push(
              `The index ${asked} on "${model}" is in the database as ${there}, and serves as declared under that name. ` +
                `To rename it, drop that one in a migration: m.dropIndex(${JSON.stringify(model)}, ${there}).`
            );
            return;
          }
          if (!found) {
            // What was in its way has gone: a plain index on its key that the model's own unique one has replaced, say.
            if (canList && !index.text && (await isBuiltNow())) return;
            // A driver view that lists none, or a text index beside another: Mongo says which.
            if (index.unique || migrating) throw error;
            const other = index.text && existing.find(({ weights }) => weights);
            if (other && !covers(index, other)) {
              const instead = `m.dropIndex(${JSON.stringify(model)}, ${JSON.stringify(other.name)}); m.addIndex(${JSON.stringify(model)}, ${JSON.stringify(index)});`;
              notices.push(`${portable(index, `"${other.name}" is there already`)} The migration to write to have it instead: ${instead}`);
              return;
            }
            notices.push(`The index "${index.name}" on "${model}" can't be built as declared: ${errorMessage(error)}. Writes go on.`);
            return;
          }
          // (Not a TTL index, by which documents are deleted, nor a text one, without which `$text` fails.)
          const plain = !found.unique && found.expireAfterSeconds === undefined && !("_fts" in (found.key ?? {}));
          if (plain && canReplace) return this.replaceIndex(model, keys, options, isPlain);
          const migration =
            `m.dropIndex(${JSON.stringify(model)}, ${JSON.stringify(index.name)}); ` +
            `m.addIndex(${JSON.stringify(model)}, ${JSON.stringify(index)});`;
          const sameText =
            index.text &&
            covers(index, found) &&
            (found.default_language ?? "english") === (index.language ?? "english");
          if (sameText) {
            // As 3.0.0-rc.9 and earlier built it, which is as good unless the records have the field it reads.
            if (!types.has("language")) return;
            const reads =
              `takes a record's "language" for the language to index it in: ` +
              `Mongo refuses one it doesn't know ("de-DE"), and reads the text by one it does`;
            if (migrating) throw new IndexConflictError(model, index.name, `was built by an earlier release and ${reads}`);
            notices.push(
              `The text index "${index.name}" on "${model}" was built by an earlier release and ${reads}. ` +
                `Writes go on. The migration to write: ${migration}`
            );
            return;
          }
          const definition =
            JSON.stringify(index.text ? (found.weights ?? found.key ?? {}) : (found.key ?? {})) +
            (found.expireAfterSeconds !== undefined ? `, expireAfterSeconds ${found.expireAfterSeconds}` : "") +
            (found.unique ? ", unique" : "") +
            (found.partialFilterExpression ? `, partialFilterExpression ${JSON.stringify(found.partialFilterExpression)}` : "");
          if (migrating) {
            // A unique index that is otherwise the plain one asked for serves as that.
            if (!index.unique && found.unique && sameKey) {
              const asUnique = this.planIndex(model, { ...index, unique: true }, types).options.partialFilterExpression ?? null;
              if (sameValue(found.partialFilterExpression ?? null, asUnique)) return;
            }
            const differences = [
              ...(sameUnique ? [] : [found.unique ? "is unique" : "isn't unique"]),
              ...(sameKey ? [] : ["has another key"]),
              ...(sameFilter ? [] : ["has another filter"])
            ];
            throw new IndexConflictError(model, index.name, `${differences.join(" and ") || "has other options"} (${definition})`);
          }
          // An index without a constraint (a plain or TTL index) whose definition changed under the same
          // name: nothing it holds back is a write's correctness, so writes go on, and the operator is told
          // how to rebuild it (`ProvisionWarning`). Failing closed here would stop every write to the model
          // after an ordinary edit, a new `ttlSeconds` say.
          const message = `can't be built as declared: an index of that name is already there with another definition (${definition}).`;
          if (index.unique && matchesNothing(found.partialFilterExpression, this.natives(model))) {
            // The application has run without the constraint until now, and an older build beside this one, whose writes
            // would fail without the index it knows, goes on doing so.
            notices.push(`The unique index "${index.name}" on "${model}" ${message} That one matches no record, and refuses none. The migration to write: ${migration}`);
            return;
          }
          if (index.unique) {
            const refused = new Error(
              `The unique index "${index.name}" on "${model}" ${message} The model's writes fail until that one is dropped. ` +
                `The migration to write: ${migration}`
            );
            throw Object.assign(refused, { cause: error, code });
          }
          notices.push(
            `The index "${index.name}" on "${model}" ${message} Writes go on; the old index stays until it is dropped: ` +
              `db.${model}.dropIndex("${index.name}"), then register the model again. Or in a migration: ${migration}`
          );
        }
      }));
    // (One that the model declares itself, unique on the key and sparse, is the key's index as well: Mongo builds one of them.)
    const isDeclared = ({ keys, options }: IndexBuild) => builds.some((build) => sameIndex([{ ...build.options, key: build.keys }], keys, options) !== undefined);
    const listed = await this.buildIndexes(model, [...first.filter((build) => !isDeclared(build)), ...builds]);
    for (const { index, keys, options } of migrating || typeof collection.dropIndex !== "function" ? [] : planned) {
      // One that a process left which died while it replaced the plain index: this one is there now, as declared.
      const beside = besideName(index.name);
      if (!index.unique || indexes.some(({ name }) => name === beside) || !listed.some(({ name }) => name === beside)) continue;
      if (sameIndex(listed.filter(({ name }) => name === index.name), keys, options)) await this.dropIndexNamed(model, beside);
    }
    for (const index of unbuilt) {
      // One that is there, for an earlier release or deploy built it, keeps the first from being built, and serves.
      if (!this.textIndexes.has(model) && listed.some((there) => covers(index, there))) serves(index);
      else if (this.textIndexes.get(model) !== index.name) notices.push(portable(index, "another is declared before it"));
    }
    return listed;
  }

  /**
   * Put the unique index `options` names in the place of the plain one that has its name. Mongo renames no index, so
   * the unique one is built under another name first: where documents share a value that fails, and the plain one is
   * still there. Then that is dropped, the unique one built again in its place, and the first one dropped. A
   * process that dies on the way leaves the constraint in force, and the next start goes on from there. So does
   * one that meets another doing the same: it looks again at what is there. (`isOld` tells the one to replace, which may
   * also be the same index under the name it had.)
   */
  private async replaceIndex(
    model: string,
    keys: Record<string, unknown>,
    options: Record<string, unknown>,
    isOld: (index: ListedIndex) => boolean
  ): Promise<void> {
    const collection = this.db.collection(model);
    const name = String(options.name);
    const old = async () => (await this.listIndexes(model)).find(isOld)?.name;
    // Two unique indexes on one key have to differ in their filter; this one matches the same documents.
    const beside = {
      ...options,
      name: besideName(name),
      partialFilterExpression: {
        $and: [...(options.partialFilterExpression ? [options.partialFilterExpression] : []), { _id: { $exists: true } }]
      }
    };
    for (let attempt = 1; ; attempt++) {
      try {
        if (await old()) {
          await collection.createIndex(keys, beside);
          const replaced = await old();
          if (replaced) await this.dropIndexNamed(model, replaced);
        }
        await collection.createIndex(keys, options);
        await this.dropIndexNamed(model, besideName(name));
        return;
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === 11000) {
          const refused = new Error(
            `The unique index "${name}" on "${model}" can't take the place of the plain one there: ` +
              `documents share a value of it (${errorMessage(error)}). Remove the duplicates.`
          );
          throw Object.assign(refused, { cause: error, code });
        }
        if (attempt === 10 || !INDEX_RACES.has(code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
      }
    }
  }

  /** The declared index that `found` serves as under a name of its own (`provisionIndexes`), as `createIndex` takes it. */
  private servedBy(model: string, found: ListedIndex, listed: readonly ListedIndex[]): ReturnType<MongoBackend["planIndex"]> | undefined {
    for (const index of this.indexSpecs.get(model) ?? []) {
      if (index.text || index.vector || listed.some(({ name }) => name === index.name)) continue;
      try {
        const planned = this.planIndex(model, index, this.fieldTypes.get(model) ?? new Map());
        if (sameIndex([found], planned.keys, planned.options)) return planned;
      } catch {
        // one this backend refuses, as the model's registration has said
      }
    }
    return undefined;
  }

  /** Drop an index, unless it has gone already, or there is no collection yet. */
  private async dropIndexNamed(model: string, name: string): Promise<void> {
    try {
      await this.db.collection(model).dropIndex!(name);
    } catch (error) {
      const { code, codeName } = (error ?? {}) as { code?: unknown; codeName?: unknown };
      if (codeName !== "IndexNotFound" && code !== 26) throw error;
    }
  }

  /** One index as `createIndex` takes it, or the reason this backend refuses it. */
  private planIndex(
    model: string,
    index: IndexSpec,
    types: ReadonlyMap<string, string>
  ): { keys: Record<string, unknown>; options: Record<string, unknown> } {
    const identity = this.identityFor(model);
    if (index.ttlSeconds !== undefined) {
      const type = index.fields.length === 1 ? types.get(index.fields[0]!.path) : undefined;
      if (index.fields.length !== 1 || index.text || (type !== undefined && type !== "date")) {
        throw new Error(
          `MongoBackend can't build the TTL index "${index.name}" on "${model}": a TTL index expires a document by the date in one date() field` +
            (type !== undefined && type !== "date" ? `, and "${index.fields[0]!.path}" is declared ${type}().` : ".")
        );
      }
    }
    if (index.unique && !index.text) {
      // An array() field, or a path through one (`items.k`, `xs.0`).
      const arrays = index.fields.filter((field) => types.get(field.path.split(".")[0]!) === "array").map((field) => field.path);
      if (arrays.length) throw arrayUniqueError(model, index.name, arrays);
    }
    const keys = Object.fromEntries(
      index.fields.map((f) => [
        index.ttlSeconds !== undefined
          ? ttlShadow(f.path)
          : f.caseInsensitive
            ? copyShadow({ path: f.path, kind: "ci" })
            : f.path === "uuid"
              ? identity.field
              : f.path,
        index.text ? "text" : f.descending ? -1 : 1
      ])
    );
    const options: Record<string, unknown> = { name: index.name };
    if (index.unique) options.unique = true;
    if (index.sparse) options.sparse = true;
    if (index.ttlSeconds !== undefined) options.expireAfterSeconds = index.ttlSeconds;
    // Only when asked: a text index built before kept Mongo's default (english), and another option would
    // be another index under the same name.
    if (index.text && index.language !== undefined) options.default_language = index.language;
    if (index.text) options.language_override = LANGUAGE_FIELD;
    const where = index.where ? compilePartialFilter(index.where, identity, model, index.name, this.natives(model)) : undefined;
    // Mongo indexes a missing or null field as `null`, and two nulls collide: a second record leaving an
    // optional unique field out would be refused. Every other store (and the migration runner's check)
    // follows SQL, where a key with a null part isn't enforced. Index only documents holding a value in
    // every key field — under a `where` too: `exists(x)` keeps an explicit null.
    const present =
      index.unique && !index.sparse && !index.text
        ? Object.fromEntries(Object.keys(keys).filter((field) => field !== identity.field).map((field) => [field, { $type: NON_NULL_TYPES }]))
        : undefined;
    const keyed = present !== undefined && Object.keys(present).length > 0;
    if (where && keyed) options.partialFilterExpression = { $and: [where, present] };
    else if (where) options.partialFilterExpression = where;
    else if (present) options.partialFilterExpression = present;
    return { keys, options };
  }

  async query(plan: QueryPlan, _ctx: Context): Promise<JsonObject[]> {
    // An empty or inverted window has no rows. Mongo reads `limit: 0` as "no limit", so it can't be
    // passed through — that would return the whole collection, past any page-size cap.
    if (plan.paging.end !== undefined && plan.paging.end <= plan.paging.start) return [];
    const identity = this.identityFor(plan.model);
    const options = findOptions(plan, identity);
    const { filter, residual, pushed } = this.split(plan.model, plan.where);
    if (residual) return (await scanPage(plan, pushed, residual, (part) => this.query(part, _ctx))) ?? this.inMemory(plan, filter, residual);
    let pipeline: unknown[] | undefined;
    try {
      const natives = this.natives(plan.model);
      // (Of a model nobody has registered, no index is known, and none given up for it.)
      const isRegistered = this.fieldTypes.has(plan.model);
      const isComputed = plan.order.some((key) => key.expr || key.nulls !== undefined || (isRegistered && natives.sortsApart(key.property)));
      pipeline = isComputed ? computedSortPipeline(plan, filter, options, this.valuesFor(plan.model), identity, natives) : undefined;
    } catch (error) {
      if (!(error instanceof NotPushable)) throw error;
      return this.inMemory(plan, filter, null); // a sort key Mongo can't compute
    }
    const docs = pipeline
      ? await this.db.collection(plan.model).aggregate(pipeline as never).toArray()
      : await this.db.collection(plan.model).find(filter, options).toArray();
    const natives = this.natives(plan.model);
    return docs.map((doc) => fromStored(doc, plan.model, identity, natives));
  }

  /**
   * Search a declared `text` index with `$text` (`TextSearchingBackend`), under the plan's filter, best
   * `textScore` first, ties by uuid, cut to the plan's page. Every word and phrase of the query is required, a
   * word in any form the index's language gives it; with `match: "any"` one of the words is enough. A `-` one
   * excludes. `$text` compares a phrase with the text letter by letter ("cream soup" isn't in "cream, soup"), so
   * it is asked for the words of one, and what it finds is looked through here. `null` where it can't: no such
   * index, a query with nothing to look for or of too many words, a phrase among several terms any of which may
   * match (the words of one, found apart, would be hits too), a filter with a condition Mongo can't compute.
   */
  async textSearch(plan: QueryPlan, indexName: string, query: string, _ctx: Context, asked: TextSearchOptions = {}): Promise<Array<{ row: JsonObject; score: number }> | null> {
    const any = asked.match === "any";
    if (!any && (asked.match ?? "all") !== "all") return null;
    const index = this.indexSpecs.get(plan.model)?.find((candidate) => candidate.name === indexName && candidate.text);
    if (!index) return null;
    const { include, exclude, matchesNone } = askedTerms(query);
    if ((include.length === 0 && !matchesNone) || include.length + exclude.length > MAX_TEXT_TERMS) return null;
    const { filter, residual } = this.split(plan.model, plan.where);
    if (residual) return null;
    const oneWord = ({ words }: AskedTerm) => words.length === 1;
    if (any && include.length > 1 && !include.every(oneWord)) return null;
    const { start, end } = plan.paging;
    if (matchesNone || (end !== undefined && end <= start)) return []; // Mongo reads a limit of 0 as none
    await this.ensureAll([plan.model]);
    // A collection has one text index. Another one than was asked for (a second one declared, or the fields an
    // earlier deploy declared) would find words in fields this one doesn't cover.
    if (this.textIndexes.get(plan.model) !== indexName) return null;

    // Without the two characters that are operators to `$text`. A sign beside a word can be part of it in the index
    // ("5€"): the word is looked for with it as well.
    const typed = ({ text }: AskedTerm) => text.replace(/["-]/g, " ").split(/\s+/).filter((word) => holdWords([word]));
    const forms = (term: AskedTerm) => [...new Set([...term.words, ...typed(term)])];
    const excluded = exclude.filter(oneWord).flatMap(forms).map((word) => `-${word}`);
    const inRow = (terms: readonly AskedTerm[]) => terms.filter((term) => !oneWord(term)).map(({ text }) => text);
    // "chef's" is one word to the English stemmer, and no phrase.
    const rows = { include: inRow(include).filter((text) => textWords(text.replace(/['’]/g, "")).length > 1), exclude: inRow(exclude) };

    if (include.every(oneWord) && (any || include.length === 1)) {
      const search = [...include.flatMap(forms), ...excluded].join(" ");
      if (rows.exclude.length) return this.searchAll(plan, filter, index, [{ $search: search }], rows);
      const score = { $meta: "textScore" };
      const options: Record<string, unknown> = { projection: { __score: score }, sort: { __score: score, [this.identityFor(plan.model).field]: 1 } };
      if (start) options.skip = start;
      if (end !== undefined) options.limit = end - start;
      const docs = await this.db.collection(plan.model).find({ $and: [filter, { $text: { $search: search } }] }, options as never).toArray();
      return docs.map(({ __score, ...doc }) => this.hit(plan.model, doc, __score));
    }
    const wanted = include.flatMap((term) => (oneWord(term) ? term.words : typed(term)));
    const stems = await this.searchedTerms(plan.model, [...wanted, ...excluded].join(" "));
    if (!stems) {
      // Left to `$text` alone, which matches any of several words but requires each phrase, a required word goes
      // as a phrase: unstemmed, and found inside another word too.
      const required = include.flatMap(({ words }) => words.map((word) => `"${word}"`));
      return this.searchAll(plan, filter, index, [{ $search: [...required, ...excluded].join(" ") }], rows);
    }
    if (stems.terms.length === 0) return []; // stop words alone
    if (stems.terms.length > MAX_TEXT_SEARCHES) return null;
    const searches = new Map(stems.terms.map((stem) => [stem, [stem]]));
    for (const term of include.filter(oneWord)) {
      const word = foldText(term.words[0]!);
      const stem = stems.terms.filter((candidate) => word.startsWith(candidate)).sort((a, b) => b.length - a.length)[0];
      if (stem !== undefined) searches.get(stem)!.push(...typed(term));
    }
    searches.get(stems.terms[0]!)!.push(...stems.negatedTerms.map((stem) => `-${stem}`));
    // In no language, for the terms are stemmed already, but for "o'clock": one word in English alone.
    const inNone = (search: string) => ({ $search: search, ...(search.includes("'") ? {} : { $language: "none" }) });
    return this.searchAll(plan, filter, index, [...searches.values()].map((words) => inNone(words.join(" "))), rows);
  }

  private hit(model: string, doc: Record<string, unknown>, score: unknown): { row: JsonObject; score: number } {
    return { row: fromStored(doc, model, this.identityFor(model), this.natives(model)), score: Number(score) };
  }

  /**
   * What the server looks for with the `$text` query `search`: its words as the index of `model` has them, stemmed
   * and without the language's stop words. `null` where it doesn't say (a service compatible with Mongo only in
   * part).
   */
  private async searchedTerms(model: string, search: string): Promise<SearchedTerms | null> {
    const explain = { find: model, filter: { $text: { $search: search } } };
    const answer = await this.db.command?.({ explain, verbosity: "queryPlanner" }).catch(() => null);
    return parsedTextQuery(answer);
  }

  /**
   * The documents that each of `searches` finds, best first by the sum of their scores. `$text` requires no more
   * than one word, and a query takes one `$text`: so each term is searched for by itself. `rows` are the terms of
   * several words in a row, required and excluded: the documents found are read in turn and compared with those
   * here, until the page is full.
   */
  private async searchAll(
    plan: QueryPlan,
    filter: MongoFilter,
    index: IndexSpec,
    searches: ReadonlyArray<{ $search: string }>,
    rows: TextQuery
  ): Promise<Array<{ row: JsonObject; score: number }>> {
    const [first, ...others] = searches.map((search) => [
      { $match: { $and: [filter, { $text: search }] } },
      { $project: { key: `$${this.identityFor(plan.model).field}`, score: { $meta: "textScore" } } }
    ]);
    const { start, end } = plan.paging;
    const inRow = rows.include.length + rows.exclude.length > 0;
    const collection = this.db.collection(plan.model);
    let hits = await collection
      .aggregate([
        ...first!,
        ...others.map((pipeline) => ({ $unionWith: { coll: plan.model, pipeline } })),
        { $group: { _id: "$_id", key: { $first: "$key" }, score: { $sum: "$score" }, searches: { $sum: 1 } } },
        { $match: { searches: searches.length } },
        { $sort: { score: -1, key: 1 } },
        ...(start && !inRow ? [{ $skip: start }] : []),
        ...(end === undefined || inRow ? [] : [{ $limit: end - start }]),
        { $project: { score: 1 } }
      ])
      .toArray();
    if (inRow) {
      const fields = index.fields.map(({ path }) => path);
      const projection = Object.fromEntries(fields.map((path) => [path, 1 as const]));
      const found = hits;
      hits = [];
      for (let i = 0; i < found.length && hits.length < (end ?? Infinity); i += ROWS_CHUNK) {
        const chunk = found.slice(i, i + ROWS_CHUNK);
        const docs = await collection.find({ _id: { $in: chunk.map((hit) => hit._id) } }, { projection }).toArray();
        const scores = scoreRecords(docs, fields, rows, { matching: "words" });
        const holding = new Set(docs.filter((_, at) => scores[at] !== null).map((doc) => String(doc._id)));
        hits.push(...chunk.filter((hit) => holding.has(String(hit._id))));
      }
      hits = hits.slice(start, end);
    }
    // Read under the filter again: a document may have been changed out of it since.
    const docs = new Map<string, Record<string, unknown>>();
    for (const ids of keyChunks(hits.map((hit) => hit._id))) {
      for (const doc of await collection.find({ $and: [filter, { _id: { $in: ids } }] }).toArray()) docs.set(String(doc._id), doc);
    }
    return hits.flatMap(({ _id, score }) => {
      const doc = docs.get(String(_id));
      return doc ? [this.hit(plan.model, doc, score)] : [];
    });
  }

  /**
   * Escape hatch for an aggregation pipeline the compiler can't express (`$lookup`, `$facet`,
   * `$graphLookup`, …). Runs on the injected `Db` and returns the pipeline's output documents
   * untouched — no identity mapping, since the shape is the caller's.
   */
  async raw<R extends Record<string, unknown> = Record<string, unknown>>(
    query: MongoRawQuery,
    _ctx: Context
  ): Promise<R[]> {
    return (await this.db.collection(query.collection).aggregate(query.pipeline).toArray()) as R[];
  }

  async queryUuids(plan: QueryPlan, ctx: Context): Promise<Uuid[]> {
    return (await this.query(plan, ctx)).map((doc) => String(doc.uuid));
  }

  /** `model`'s reference fields, which a computed write stores through the identity's `expressions.write`. */
  private idFieldsFor(model: string): IdFields {
    const identity = this.identityFor(model);
    const fields = new Set(identity.references?.[model] ?? []);
    if (!fields.size || keepsIds(identity)) return NO_ID_FIELDS;
    return {
      fields,
      write: (field, value) => {
        if (!identity.expressions) {
          throw new Error(
            `A computed write into "${field}" needs this MongoIdentity's mapping as aggregation expressions: its encode is JavaScript, ` +
              "which the server can't run. Give the identity `expressions: { read, write }` (objectIdIdentity has them), or set the field to a value."
          );
        }
        return identity.expressions.write(value);
      }
    };
  }

  /** The value-expression compiler for `model`'s identity and reference fields. */
  private valuesFor(model: string): ValueVisitor<MongoExpr> {
    const identity = this.identityFor(model);
    return mongoValues(identity, new Set(identity.references?.[model] ?? []), this.natives(model));
  }

  count(plan: QueryPlan, _ctx: Context): Promise<number> {
    const { filter, residual } = this.split(plan.model, plan.where);
    if (residual) return this.inMemory({ ...plan, order: [], paging: { start: 0 } }, filter, residual).then((rows) => rows.length);
    return this.db.collection(plan.model).countDocuments(filter);
  }

  async aggregate(plan: AggregatePlan, ctx: Context): Promise<AggregateResultRow[]> {
    try {
      return await this.nativeAggregate(plan);
    } catch (error) {
      if (!(error instanceof NotPushable)) throw error;
      // A filter, key or value Mongo can't compute: the reference's reduction over the matching records.
      const { filter, residual } = this.split(plan.model, plan.where);
      return reduceAggregatePlan(plan, await this.inMemory({ model: plan.model, where: plan.where, order: [], paging: { start: 0 } }, filter, residual));
    }
  }

  private async nativeAggregate(plan: AggregatePlan): Promise<AggregateResultRow[]> {
    const values = this.valuesFor(plan.model);
    const natives = this.natives(plan.model);
    // Over a decimal() field the reference's exact reduction, on the matching documents: a Decimal128
    // `$sum` rounds once a total passes 34 digits, where the reference's sum stays exact.
    if (plan.aggregates.some((agg) => agg.value && valueFields(agg.value).some((path) => natives.decimal(path)))) {
      const identity = this.identityFor(plan.model);
      const docs = await this.db.collection(plan.model).find(this.filter(plan.model, plan.where)).toArray();
      return reduceAggregatePlan(
        plan,
        docs.map((doc) => fromStored(doc, plan.model, identity, natives))
      );
    }
    // Each accumulator gets a positional name (`a0`, `a1`, …): the caller's names never become keys of
    // the stage, so one named `_id` (the group key) or `$x` means what it does on every other engine.
    const held = plan.aggregates.flatMap(({ op, value }) => (value && TEXT_REDUCTIONS.has(op) ? [value] : []));
    refuseSwelling([...plan.groupBy, ...held], natives);
    const group = Object.fromEntries([
      ["_id", groupId(plan.groupBy, values)],
      ...plan.aggregates.map((agg, i) => [`a${i}`, aggregateAccumulator(agg, values, natives)] as const)
    ]);
    const pipeline: object[] = [{ $match: this.filter(plan.model, plan.where) }, { $group: group }];
    if (plan.limit !== undefined) pipeline.push({ $limit: plan.limit });
    const docs = await this.db.collection(plan.model).aggregate(pipeline).toArray();
    return docs.map((doc) => ({
      key: keyOf(doc._id, plan.groupBy),
      values: Object.fromEntries(
        plan.aggregates.map((agg, i) => {
          const result = doc[`a${i}`];
          // countDistinct returned the `$addToSet` array — size it, skipping null (matches COUNT(DISTINCT)).
          if (agg.op === "countDistinct") {
            const set = (result as unknown[] | undefined) ?? [];
            return [agg.name, set.filter((v) => v !== null && v !== undefined).length];
          }
          if (agg.op === "collect") return [agg.name, collectValues(((result as unknown[] | undefined) ?? []).map((v) => (typeof v === "object" && v !== null && typeof (v as { toNumber?: unknown }).toNumber === "function" ? (v as { toNumber(): number }).toNumber() : v)))];
          if (agg.op === "minText" || agg.op === "maxText") return [agg.name, typeof result === "string" ? result : null];
          // A sum/min/max over a bigint() field is the exact integer, as decimal digits (`AggregateResultRow`).
          if (bigintReduction(agg, natives)) return [agg.name, reducedBigint(result)];
          // A null/absent accumulator (empty group via $min/$max/$avg) coalesces to 0, matching the reference.
          return [agg.name, Number(result ?? 0)];
        })
      )
    }));
  }

  /**
   * The native writes — `patch`, `patchMany` and `upsert` — announce what they wrote on the change feed,
   * as `persist()` does: a `saved` event per document, carrying the document as stored after the write
   * (read back by its key, `emitWritten`), so live queries re-run and every other repository on this
   * backend drops its cached results and refreshes its write baseline. Like `persist`, each waits for the
   * model's indexes first (`ensure`), and keeps the TTL fields' date copies in step (`compileMongoUpdate`).
   */
  async patch(model: string, uuid: string, ops: Record<string, PatchOp>, _ctx: Context): Promise<number> {
    await this.ensure(model);
    this.refuseArrayOps(model, ops);
    const collection = this.db.collection(model);
    const key = keyFilter(uuid, this.identityFor(model));
    const { update, after } = compileMongoUpdate(this.storedOps(model, ops), this.copies(model), this.valuesFor(model), this.idFieldsFor(model));
    const result = await this.turns.atomic(this.named(model, [uuid]), () => collection.updateOne(key, update)).catch((error: unknown) => {
      throw this.uniqueViolation(error) ?? error;
    });
    const matched = result ? matchedCount(result) : 1; // (an acknowledged one always tells)
    if (!matched) return 0;
    if (after) await collection.updateOne(key, after);
    await this.emitWritten(model, key);
    return matched;
  }

  /**
   * `ops` with each `set` value in the form a save stores it in (`toStoredFields`): a bigint() or decimal()
   * key as the native number, a reference as the identity's id.
   */
  private storedOps(model: string, ops: Record<string, PatchOp>): Record<string, PatchOp> {
    const [identity, natives] = [this.identityFor(model), this.natives(model)];
    return Object.fromEntries(
      Object.entries(ops).map(([name, op]): [string, PatchOp] => {
        if (op.kind !== "set" || name === "uuid") return [name, op];
        return [name, { kind: "set", value: toStoredFields({ [name]: op.value }, model, identity, natives)[name] as JsonValue }];
      })
    );
  }

  /**
   * Realize a migration operation server-side where Mongo can do better than rewriting every record
   * (ARCHITECTURE.md §11); resolve `null` to let the portable executor handle the rest.
   *
   * `dropField` is the one that matters: as a single `updateMany` with `$unset` it costs one round-trip
   * instead of paging the whole collection through the client.
   *
   * `addIndex` is refused as registration refuses it (`planIndex`). Here the model's field types may not be
   * known (a migration-only process), so a unique index over a field that holds an array in any stored
   * document is refused too. A TTL index also fills in the date copy of every stored document — the one
   * place existing documents get one: registration never rewrites data.
   */
  async lowerMigrationOp(op: MigrationOp, _ctx: Context): Promise<{ rows: number } | null> {
    if (op.kind === "dropField") {
      // Store maintenance, not an application write: one `updateMany`, with no document read back or
      // announced (`patchMany` would read every document of the collection back for the change feed).
      // A TTL field's date copy goes with it.
      const unset: Record<string, PatchOp> = { [op.field]: { kind: "unset" } };
      for (const copy of this.copies(op.model)) if (overlaps(op.field, copy.path)) unset[copyShadow(copy)] = { kind: "unset" };
      const result = await this.db.collection(op.model).updateMany(this.filter(op.model, ALL_RECORDS), compileMongoUpdate(unset).update);
      return { rows: matchedCount(result) };
    }
    if (op.kind === "addIndex") {
      const types = this.fieldTypes.get(op.model) ?? new Map<string, string>();
      if (op.index.unique && !op.index.text) await this.refuseStoredArrays(op.model, op.index, types);
      // A migration asked for this index: one that can't be built as declared fails it, rather than be
      // journalled as applied with the old index left in place.
      // A case-insensitive key is built over the folded copies: existing documents get theirs first, or
      // the index would see none of them (and refuse no duplicate among them).
      const folded = op.index.text ? [] : op.index.fields.filter((field) => field.caseInsensitive).map((field) => field.path);
      if (folded.length) {
        this.ciFields.set(op.model, [...new Set([...(this.ciFields.get(op.model) ?? []), ...folded])]);
        await this.fold(op.model, folded);
      }
      await this.provisionIndexes(op.model, [op.index], types, [], { migrating: true });
      if (op.index.ttlSeconds === undefined) return { rows: 0 };
      const path = op.index.fields[0]!.path;
      this.ttlFields.set(op.model, [...new Set([...(this.ttlFields.get(op.model) ?? []), path])]);
      const result = await this.db.collection(op.model).updateMany({ [path]: { $type: BSON_NUMBERS } }, [ttlStage([path])]);
      return { rows: matchedCount(result) };
    }
    if (op.kind === "dropIndex") {
      // Registration only ever creates indexes, so the reference executor can't drop one here: without
      // the driver's `dropIndex` this refuses rather than journal a drop that left the index in place.
      const collection = this.db.collection(op.model);
      if (typeof collection.dropIndex !== "function") throw new MigrationNotSupportedError(op, "MongoBackend (the injected collection has no dropIndex)");
      // A TTL index's date copy goes with it, unless another index still expires by that copy: left in
      // place, it would be read again by a TTL index built over it later, at whatever date it froze at.
      const listed = await this.listIndexes(op.model);
      const declared = (this.indexSpecs.get(op.model) ?? []).find((index) => index.name === op.index);
      const found = listed.find((index) => index.name === op.index);
      const path = found ? ttlCopyPath(found) : declared && this.declaredTtlPaths([declared])[0];
      const renamed = found && this.servedBy(op.model, found, listed);
      if (renamed?.options.unique) await this.replaceIndex(op.model, renamed.keys, renamed.options, ({ name }) => name === op.index);
      else await this.dropIndexNamed(op.model, op.index);
      if (renamed && !renamed.options.unique) await this.db.collection(op.model).createIndex(renamed.keys, renamed.options);
      if (this.textIndexes.get(op.model) === op.index) this.textIndexes.delete(op.model);
      if (path === undefined) return { rows: 0 };
      const stillRead =
        listed.some((index) => index.name !== op.index && ttlCopyPath(index) === path) ||
        this.declaredTtlPaths((this.indexSpecs.get(op.model) ?? []).filter((index) => index.name !== op.index)).includes(path);
      if (stillRead) return { rows: 0 };
      this.ttlFields.set(op.model, (this.ttlFields.get(op.model) ?? []).filter((field) => field !== path));
      await collection.updateMany({ [ttlShadow(path)]: { $exists: true } }, { $unset: { [ttlShadow(path)]: "" } });
      return { rows: 0 };
    }
    if (op.kind === "renameField") {
      // The portable executor moves the values, and each write keeps the TTL copies of the model's TTL
      // fields in step. A TTL index still keyed on the old field's copy (one an earlier deploy left, in a
      // process that never registered the model) would otherwise keep reading a copy nothing clears: make
      // that field one whose copy the writes keep, so moving the value away clears it.
      const paths = (await this.listIndexes(op.model)).flatMap((index) => {
        const path = ttlCopyPath(index);
        return path !== undefined && overlaps(op.from, path) ? [path] : [];
      });
      if (paths.length) this.ttlFields.set(op.model, [...new Set([...(this.ttlFields.get(op.model) ?? []), ...paths])]);
      return null;
    }
    // Everything else — including `dropModel`, which would need `drop` on the injected driver
    // interface that callers are not required to provide — falls to the reference.
    return null;
  }

  /**
   * One `updateMany` over the documents `where` matches. Their keys are read first, and the update is
   * held to them: the filter may no longer match a document once it is written (`patchWhere(eq("seen",
   * false), { seen: true })`), so the documents are read back — and announced — by key. A document that
   * comes to match the filter between the two is left alone, as if the patch had run first; the guard of
   * a conditional patch is still checked by the update itself. The keys go `KEY_CHUNK` at a time, so a
   * command stays well inside Mongo's 16 MB.
   */
  async patchMany(model: string, where: ExpressionNode, ops: Record<string, PatchOp>, _ctx: Context): Promise<number> {
    await this.ensure(model);
    this.refuseArrayOps(model, ops);
    const collection = this.db.collection(model);
    const field = this.identityFor(model).field;
    const { filter, residual } = this.split(model, where);
    const matching: QueryPlan = { model, where, order: [], paging: { start: 0 } };
    const { update, after } = compileMongoUpdate(this.storedOps(model, ops), this.copies(model), this.valuesFor(model), this.idFieldsFor(model));
    // What Mongo can't compute of `where` is matched in memory, and not checked again by the update: a write in
    // between can still move a record out of that part. The rest still guards the write.
    const keys = residual
      ? (await this.inMemory(matching, filter, residual)).map((row) => this.identityFor(model).encode(String(row.uuid)))
      : (await collection.find(filter, { projection: { [field]: 1 } }).toArray()).map((doc) => doc[field]);
    let matched = 0;
    for (const chunk of keyChunks(keys)) {
      const byKey = { [field]: { $in: chunk } };
      const documents = this.named(model, chunk.map((key) => this.identityFor(model).decode(key)));
      matched += matchedCount(
        await this.turns.atomic(documents, () => collection.updateMany({ $and: [filter, byKey] }, update)).catch((error: unknown) => {
          throw this.uniqueViolation(error) ?? error;
        })
      );
      if (after) await collection.updateMany(byKey, after);
      await this.emitWritten(model, byKey);
    }
    return matched;
  }

  /**
   * One `updateOne` with `upsert: true`: `set` goes to `$set`, `setOnInsert` to `$setOnInsert`. An insert
   * creates `{ ...setOnInsert, ...set }` and an update applies `set` alone (`UpsertingBackend`), so a field
   * in both halves is written by `set`. `setOnInsert` may be the whole record an insert creates — its
   * `uuid` (stored under the identity field) and the match's equality fields included; Mongo seeds an
   * upserted document from the filter's equality fields too, and `$setOnInsert` writes over them.
   */
  async upsert(model: string, where: ExpressionNode, set: JsonObject, setOnInsert: JsonObject, _ctx: Context): Promise<Uuid | undefined> {
    await this.ensure(model);
    this.refuseArrayKeys(model, set, true);
    this.refuseArrayKeys(model, setOnInsert, true);
    const update: Record<string, object> = {};
    const mappedSet = toStoredFields(set, model, this.identityFor(model), this.natives(model));
    const mappedInsert = toStoredFields(setOnInsert, model, this.identityFor(model), this.natives(model));
    // The TTL fields' date copies: from `set` on every write, from `setOnInsert` on an insert.
    const unsetCopies: Record<string, string> = {};
    for (const copy of this.copies(model)) {
      const path = copy.path;
      const from = Object.keys(set).some((name) => overlaps(name, path)) ? set : Object.keys(setOnInsert).some((name) => overlaps(name, path)) ? setOnInsert : null;
      if (!from) continue;
      const value = copyValue(copy, path in from ? from[path] : getPath(from, path));
      if (value !== null) (from === set ? mappedSet : mappedInsert)[copyShadow(copy)] = value;
      else if (from === set) unsetCopies[copyShadow(copy)] = "";
    }
    // `set` wins: the server refuses an update naming one path — or a path and one inside it — under two
    // operators ("Updating the path 'x' would create a conflict at 'x'"), and checks that before it looks
    // for a match, so an update failed as well as an insert. `$setOnInsert` keeps only the fields `$set` and
    // `$unset` don't write, compared by stored name (`uuid` is the identity field by then).
    const written = [...Object.keys(mappedSet), ...Object.keys(unsetCopies)];
    for (const key of Object.keys(mappedInsert)) if (written.some((path) => overlaps(path, key))) delete mappedInsert[key];
    if (Object.keys(mappedSet).length) update.$set = mappedSet;
    if (Object.keys(mappedInsert).length) update.$setOnInsert = mappedInsert;
    if (Object.keys(unsetCopies).length) update.$unset = unsetCopies;
    const collection = this.db.collection(model);
    // Whole, as one operation of the server's: a long text it has to look for, too.
    const filter = compileFilter(where, this.identityFor(model), model, this.natives(model));
    // The key of the document an update is likely to land on, read first: a flush of this process that writes it goes before.
    const field = this.identityFor(model).field;
    const [found] = await collection.find(filter, { limit: 1, projection: { [field]: 1 } }).toArray();
    // The server seeds an inserted document from the filter's equalities — `contains(tags, "x")` as
    // `tags: "x"`, `isNull(nick)` as `nick: null`, a dotted path or an undeclared field — where the
    // reference's insert holds only what the record is created with (`setOnInsert`), and a seeded
    // path under a unique index could collide. Where the filter names a path the insert doesn't
    // write, it goes beside a clause that never matches (no stored `_id` is the BSON MinKey; one the
    // optimizer can't drop, as it drops `$in: []`): the server seeds from an `$or` only of one clause, so
    // it means the same and seeds nothing. The server retries a duplicate key between two concurrent upserts
    // only for a filter of plain equalities, so any other is tried again here, once: the other upsert's insert
    // is now there to update.
    const insertWrites = [...Object.keys(mappedSet), ...Object.keys(mappedInsert), field];
    const seeds = filterPaths(filter).some((path) => !insertWrites.some((key) => overlaps(key, path)));
    const sent = seeds ? { $or: [filter, { _id: { $type: "minKey" } }] } : filter;
    const documents = found ? this.named(model, [this.identityFor(model).decode(found[field])]) : [];
    /** Resolves to what names the document it has written: `set` may change the fields that `where` matches, and others may match, too. */
    const upsertOnce = () =>
      this.turns.atomic(documents, async (): Promise<MongoFilter | undefined> => {
        if (collection.findOneAndUpdate) {
          const options = { upsert: true, returnDocument: "after", projection: { [field]: 1 } };
          const answer = (await collection.findOneAndUpdate(sent, update, options)) as Record<string, unknown> | null;
          // (A driver before 6 answers with more than the document.)
          const doc = (answer && "lastErrorObject" in answer ? answer.value : answer) as Record<string, unknown> | null;
          return doc ? { [field]: doc[field] } : undefined;
        }
        const { upsertedId } = ((await collection.updateOne(sent, update, { upsert: true })) ?? {}) as { upsertedId?: unknown };
        return upsertedId != null ? { _id: upsertedId } : found && { [field]: found[field] };
      });
    let its: MongoFilter | undefined;
    try {
      its = await upsertOnce().catch((error: unknown) => {
        if ((error as { code?: unknown }).code !== 11000) throw error;
        return upsertOnce();
      });
    } catch (error) {
      throw this.uniqueViolation(error) ?? error;
    }
    // (Nothing of a record that was there is written without a `set`: there is nothing to tell of.)
    const uuid = found && its && field in its ? this.identityFor(model).decode(found[field]) : undefined;
    if (uuid !== undefined && !update.$set && !update.$unset && this.identityFor(model).decode(its![field]) === uuid) return uuid;
    return its && (await this.emitWritten(model, its))[0];
  }

  /** Read back the documents `filter` selects and announce each as `saved`, in its stored state. Resolves to their uuids. */
  private async emitWritten(model: string, filter: MongoFilter): Promise<Uuid[]> {
    const docs = await this.db.collection(model).find(filter).toArray();
    return docs.map((doc) => {
      const record = fromStored(doc, model, this.identityFor(model), this.natives(model));
      const uuid = String(record.uuid);
      this.emit({ model, uuid, kind: "saved", record: asStored(record) });
      return uuid;
    });
  }

  save(model: string, record: JsonObject, _ctx: Context, dirty?: readonly string[], insert?: InsertMode): void {
    this.saveQueue.push({ model, record, dirty, insert });
  }

  remove(model: string, record: JsonObject, _ctx: Context, where?: ExpressionNode, unmet?: UnmetRemoval): void {
    this.removeQueue.push(where ? { model, record, where, unmet } : { model, record });
  }

  readonly rewritesApart = true;

  /** Flushed ahead of the persist's other writes and apart from them (`flushRewrites`): a persist of both is two steps. */
  queueRewrite(model: string, uuid: string, change: (stored: JsonObject) => Rewritten, _ctx: Context): void {
    this.saveQueue.push(queuedRewrite(model, uuid, change));
  }

  queueCheck(model: string, uuid: string, check: (stored: JsonObject | undefined) => void, _ctx: Context): void {
    this.saveQueue.push(queuedCheck(model, uuid, check));
  }

  /**
   * Pre-write uniqueness check (opt-in): catch same-batch duplicates in memory, then `find` a
   * pre-existing document colliding on any unique key (excluding the batch's own saved/removed ids).
   * A partial index's key is held only by the documents its `where` matches: in the batch as the
   * reference reads it, in the collection by the same filter the index is built with.
   * Throws `UniqueConstraintError` before the `bulkWrite`, mirroring the in-memory reference.
   */
  private async precheckUnique(saved: PersistedChange[], removed: PersistedChange[]): Promise<void> {
    const byModel = new Map<string, PersistedChange[]>();
    for (const change of saved) {
      const list = byModel.get(change.model);
      if (list) list.push(change);
      else byModel.set(change.model, [change]);
    }
    for (const [model, changes] of byModel) {
      const keySets = this.uniqueKeys.get(model);
      if (!keySets || keySets.length === 0) continue;

      const dup = sameBatchConflict(changes, keySets);
      if (dup) throw new UniqueConstraintError(model, dup);

      const freed = new Set(changes.map((c) => String(c.record.uuid)));
      for (const change of removed) if (change.model === model) freed.add(String(change.record.uuid));
      const whole = keyChunks([...freed]).length <= 1;
      const identity = this.identityFor(model);
      const idField = identity.field;
      const filterField = (f: string) => (f === "uuid" ? idField : f);
      const natives = this.natives(model);
      const encodeVal = (f: string, v: unknown): unknown =>
        f === "uuid" ? identity.encode(String(v)) : natives.native(f, v);

      const collection = this.db.collection(model);
      for (const spec of keySets) {
        const fields = spec.fields;
        const tuples = changes
          .filter((c) => uniqueKey(c.record, spec) !== null)
          .map((c) => fields.map((f) => uniqueKeyValue(c.record, f)));
        if (tuples.length === 0) continue;

        const keyPredicate = (tuples: readonly unknown[][]): MongoFilter =>
          fields.length === 1
            ? { [filterField(fields[0]!)]: { $in: tuples.map((t) => encodeVal(fields[0]!, t[0])) } }
            : { $or: tuples.map((t) => Object.fromEntries(fields.map((f, i) => [filterField(f), encodeVal(f, t[i])]))) };
        const notFreed: MongoFilter = { [idField]: { $nin: [...freed].map((u) => identity.encode(u)) } };
        const scope: MongoFilter[] = spec.where ? [this.filter(model, spec.where)] : [];
        for (const chunk of keyChunks(tuples)) {
          // A batch whose own ids fill no more than one command leaves them to the server; of a larger one, what is
          // found is sorted out here.
          const found = await collection
            .find(
              { $and: [...(whole ? [notFreed] : []), keyPredicate(chunk), ...scope] },
              whole ? { limit: 1 } : { projection: { [idField]: 1 } }
            )
            .toArray();
          if (found.some((doc) => !freed.has(identity.decode(doc[idField])))) throw new UniqueConstraintError(model, fields);
        }
      }
    }
  }

  discardPending(): void {
    this.saveQueue = [];
    this.removeQueue = [];
  }

  takePending(): PendingQueue {
    const taken = { saves: this.saveQueue, removes: this.removeQueue };
    this.saveQueue = [];
    this.removeQueue = [];
    return taken as unknown as PendingQueue;
  }

  restorePending(taken: PendingQueue): void {
    const { saves, removes } = taken as unknown as Record<"saves" | "removes", never[]>;
    this.saveQueue = [...saves, ...this.saveQueue];
    this.removeQueue = [...removes, ...this.removeQueue];
  }

  /**
   * One upsert filtered on "free, expired, or mine". When another owner's live lease exists the filter
   * matches nothing, so the upsert tries to insert a second document with the same key, and the
   * unique index on the key rejects it: that rejection is the refusal.
   */
  async acquireLease(model: string, key: string, owner: string, now: number, ttlMs: number, _ctx: Context): Promise<boolean> {
    const collection = this.db.collection(model);
    await this.keyIndex(model);
    try {
      await collection.updateOne(
        { ...keyFilter(key, this.identityFor(model)), $or: [{ expiresAt: { $lte: now } }, { expiresAt: null }, { owner }] },
        { $set: { owner, expiresAt: now + ttlMs } },
        { upsert: true }
      );
      return true;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 11000) return false;
      throw error;
    }
  }

  async releaseLease(model: string, key: string, owner: string, _ctx: Context): Promise<void> {
    await this.db.collection(model).bulkWrite([{ deleteOne: { filter: { ...keyFilter(key, this.identityFor(model)), owner } } }]);
  }

  /**
   * Flush the queued writes: one ordered `bulkWrite` per collection, after the models' indexes are built
   * (`ensure`). A persist is all or nothing (README "atomic writes"), so `orm.transaction`'s write-batching
   * holds on Mongo too: when one write fails — a duplicate key, most often — none of the persist's writes
   * stay, in every collection it touched. See `flush` for how, and what that does and doesn't promise. (A queued
   * rewrite is written first, in a flush of its own: `flushRewrites`.)
   */
  async persist(_ctx: Context): Promise<PersistResult> {
    const { checks, rewrites, saves } = splitQueue(this.saveQueue);
    let saved = saves;
    let removed = this.removeQueue;
    this.saveQueue = [];
    this.removeQueue = [];

    for (const change of saved) {
      if (typeof change.record.uuid !== "string" || change.record.uuid.length === 0) {
        change.record.uuid = generateUuid();
      }
    }

    await this.ensureAll([...checks, ...rewrites, ...saved, ...removed].map((change) => change.model));
    const rewritten = await this.flushRewrites(rewrites);
    if (saved.some((change) => change.insert)) saved = await this.applyInsertModes(saved);
    for (const change of saved) this.refuseArrayKeys(change.model, change.record);
    // A removal of what the persist saves itself is judged as it saves it, any other by the server.
    const conditions = new RemovalConditions(saved);
    const judgedThere = (change: PersistedChange) => change.where !== undefined && !conditions.savedAs(change);
    const conditional = await this.conditionalDeletes(removed.filter(judgedThere));
    removed = removed.filter((change) => (judgedThere(change) ? conditional.has(change) : conditions.isMet(change, undefined)));
    if (this.uniquePreCheck) await this.precheckUnique(saved, removed);

    const writes = new Map<string, CollectionWrites>();
    const depended = new Map<string, CollectionWrites>();
    const push = (model: string, id: string, op: object, onto = writes): CollectionWrites => {
      const collection = onto.get(model) ?? { ops: [], ids: [] };
      const identity = this.identityFor(model);
      collection.ops.push(op);
      collection.ids.push(identity.decode(identity.encode(id))); // as documents are found by, however the caller spells it
      onto.set(model, collection);
      return collection;
    };
    for (const change of saved) {
      const id = String(change.record.uuid);
      const filter = keyFilter(id, this.identityFor(change.model));
      if (change.insert === "fail") {
        // The key's unique index refuses it where another writer has inserted one since `applyInsertModes` looked.
        push(change.model, id, { insertOne: { document: this.storedChange({ ...change, insert: undefined, dirty: undefined }).stored } });
        continue;
      }
      const { stored, unset, whole } = this.storedChange(change);
      if (whole) {
        push(change.model, id, { replaceOne: { filter, replacement: stored, upsert: true } });
        continue;
      }
      // Mongo rejects an empty `$set` (`FailedToParse: '$set' is empty`) and that failure takes the
      // whole `bulkWrite` — every unrelated write batched with it — down. A dirty hint naming only
      // deleted fields produces exactly that shape, so include each operator only when it has work,
      // and skip the op entirely when neither does.
      const update: Record<string, object> = {};
      // An insert-only write never overwrites: one a concurrent writer beat to the key leaves its document (`gaveWay`).
      if (change.insert) update.$setOnInsert = stored;
      else if (Object.keys(stored).length) update.$set = stored;
      if (!change.insert && Object.keys(unset).length) update.$unset = unset;
      if (!Object.keys(update).length) continue;
      if (!change.insert) {
        // The document may have been removed meanwhile: then this inserts the record, whole, as on every engine.
        const written = overlapping([...Object.keys(stored), ...Object.keys(unset)]);
        const rest = this.storedChange({ ...change, dirty: Object.keys(change.record) }).stored;
        update.$setOnInsert = Object.fromEntries(Object.entries(rest).filter(([path]) => !written(path)));
      }
      const collection = push(change.model, id, { updateOne: { filter, update, upsert: true } });
      if (change.insert) (collection.yielding ??= new Map()).set(collection.ops.length - 1, change);
    }
    for (const change of removed) {
      const id = String(change.record.uuid);
      const key = keyFilter(id, this.identityFor(change.model));
      const condition = conditional.get(change);
      const op = { deleteOne: { filter: condition ? { $and: [key, condition] } : key } };
      if (condition && change.unmet === "fail") (push(change.model, id, op, depended).depended ??= []).push(change);
      else push(change.model, id, op);
    }
    try {
      const undone = await this.flush([...depended, ...writes], conditional, checks);
      saved = saved.filter((change) => !undone.has(change));
      removed = removed.filter((change) => !undone.has(change));
    } catch (error) {
      throw this.uniqueViolation(error, [...writes.keys()]) ?? error;
    }

    this.announce({ saved, removed });
    return { saved: [...rewritten.saved, ...saved], removed: [...rewritten.removed, ...removed] };
  }

  private announce(result: PersistResult): void {
    for (const event of eventsOf(result)) this.emit(event);
  }

  /**
   * What a save sets and unsets in its document. Without a `dirty` hint the record replaces the document
   * (`whole`), but for its `_id`: a field it doesn't hold is gone. With one (§12), only the fields that actually
   * changed are written: `record` always carries the complete row regardless, but a field absent from `dirty`
   * keeps the value the document has by now. An insert has none: there is no document that it changes.
   */
  private storedChange(change: PersistedChange): { stored: Record<string, unknown>; unset: Record<string, string>; whole: boolean } {
    const dirty = change.insert ? undefined : change.dirty;
    const given = new Map(Object.entries(change.record)); // (a field may be called what every object has, `constructor`)
    const fields = dirty ? Object.fromEntries(dirty.filter((f) => given.has(f)).map((f) => [f, given.get(f)!])) : change.record;
    const removed = dirty?.filter((f) => given.get(f) === undefined) ?? [];
    const stored = toStoredFields(fields, change.model, this.identityFor(change.model), this.natives(change.model));
    const unset: Record<string, string> = Object.fromEntries(removed.map((f) => [f, ""]));
    // The BSON date copy of each TTL field this write sets (or clears).
    const whole = !dirty && !change.insert;
    for (const copy of this.copies(change.model)) {
      if (dirty && !dirty.some((f) => overlaps(f, copy.path))) continue;
      const value = copyValue(copy, getPath(change.record, copy.path));
      if (value === null) unset[copyShadow(copy)] = "";
      else if (whole) setPath(stored, copyShadow(copy), value);
      else stored[copyShadow(copy)] = value;
    }
    return { stored, unset, whole };
  }

  /**
   * Write a persist's rewrites (`RewritingBackend`), all or nothing for each model. Where the deployment runs
   * transactions, one reads the documents and writes them: another client's write in between is a write conflict,
   * on which the driver runs it again. Elsewhere each write is held to the document as it was read
   * (`rewriteInPlace`).
   */
  private async flushRewrites(rewrites: readonly QueuedRewrite[]): Promise<Resolved> {
    const done: Resolved = { saved: [], removed: [] };
    for (const model of new Set(rewrites.map((queued) => queued.model))) {
      const queued = rewrites.filter((one) => one.model === model);
      let result: Resolved = { saved: [], removed: [] };
      const session = await this.transactionSession();
      try {
        if (!session) {
          const documents = this.named(model, queued.map(({ record }) => String(record.uuid)));
          result = await this.turns.inPlace(documents, () => this.rewriteInPlace(model, queued));
        } else {
          await session.withTransaction(async () => {
            const { changes, ops } = await this.readRewrites(model, queued, (doc) => ({ _id: doc._id }), session);
            result = changes;
            if (ops.length) await this.db.collection(model).bulkWrite(ops, { session });
          });
        }
      } catch (error) {
        throw this.uniqueViolation(error, [model]) ?? error;
      } finally {
        await session?.endSession().catch(() => {});
      }
      for (const change of result.saved) asStored(change.record);
      this.announce(result);
      done.saved.push(...result.saved);
      done.removed.push(...result.removed);
    }
    return done;
  }

  /** The documents `rewrites` name, what the rewrites make of them, and the writes for that, each under `filter`. */
  private async readRewrites(
    model: string,
    rewrites: readonly QueuedRewrite[],
    filter: (doc: Record<string, unknown>, id: string) => MongoFilter,
    session?: MongoSession
  ): Promise<{ docs: Map<string, Record<string, unknown>>; changes: Resolved; ops: object[]; ids: string[] }> {
    const [identity, natives] = [this.identityFor(model), this.natives(model)];
    const docs = await this.readByKey(model, rewrites.map(({ record }) => String(record.uuid)), session);
    const changes = resolveRewrites(rewrites, rewrites.map(({ record }) => {
      const doc = docs.get(String(record.uuid));
      return doc && fromStored(doc, model, identity, natives);
    }));
    for (const { record } of changes.saved) this.refuseArrayKeys(model, record);
    const ops = changes.saved.map((change): object => {
      const id = String(change.record.uuid);
      const doc = docs.get(id)!;
      const { stored, unset, whole } = this.storedChange(change);
      if (whole) return { replaceOne: { filter: filter(doc, id), replacement: stored } };
      // (`_id` as it is: Mongo refuses an empty `$set`.)
      return { updateOne: { filter: filter(doc, id), update: { $set: { ...stored, _id: doc._id }, ...(Object.keys(unset).length ? { $unset: unset } : {}) } } };
    });
    const ids = [...changes.saved, ...changes.removed].map((change) => String(change.record.uuid));
    for (const id of ids.slice(ops.length)) ops.push({ deleteOne: { filter: filter(docs.get(id)!, id) } });
    return { docs, changes, ops, ids };
  }

  /**
   * Rewrite documents without a transaction: a bulk write in which each write fails once its document isn't as it
   * was read (`unlessChanged`), and which stops there. What came before it has landed; that document and the ones
   * after it are read again and written with what their rewrites make of them now. When a write fails for a reason
   * of its own, what had landed is put back, as in `flush` and with the same limits.
   */
  private async rewriteInPlace(model: string, rewrites: readonly QueuedRewrite[]): Promise<Resolved> {
    const landed: Resolved = { saved: [], removed: [] };
    const before = new Map<string, Record<string, unknown>>();
    // A document read back exactly as its write had it isn't equal to itself: its fields come from the driver in
    // another order than they are stored in (numeric names, set one by one). It is written by its key alone.
    const untold = new Set<string>();
    let missed: { id: string; doc: unknown } | undefined;
    let gone = false;
    for (let left = rewrites, attempt = 1; ; attempt++) {
      const { docs, changes, ops, ids } = await this.readRewrites(model, left, (doc, id) => {
        if (missed?.id === id && sameDocument(missed.doc, doc)) untold.add(id);
        return untold.has(id) ? { _id: doc._id } : unlessChanged(doc);
      });
      let failure: unknown;
      try {
        const result = ops.length ? ((await this.db.collection(model).bulkWrite(ops)) as { matchedCount?: number } | null | undefined) : null;
        gone ||= Number(result?.matchedCount ?? changes.saved.length) < changes.saved.length;
      } catch (error) {
        failure = error ?? new Error("bulkWrite failed");
        gone = true; // or may be: a failed bulk write tells no count to go by
      }
      const applied = failure === undefined ? ids.length : (appliedBefore(failure) ?? ids.length);
      for (const id of ids.slice(0, applied)) before.set(id, docs.get(id)!);
      landed.saved.push(...changes.saved.slice(0, applied));
      landed.removed.push(...changes.removed.slice(0, Math.max(0, applied - changes.saved.length)));
      if (failure === undefined) {
        // A document removed between its read and its write matched nothing, and wasn't saved.
        const there = gone ? await this.readByKey(model, landed.saved.map((change) => String(change.record.uuid))) : null;
        return there ? { ...landed, saved: landed.saved.filter((change) => there.has(String(change.record.uuid))) } : landed;
      }
      if (applied > 0) attempt = 0;
      const id = ids[applied];
      const changed = (failure as { code?: unknown }).code === CONVERSION_FAILURE && id !== undefined;
      if (!changed || attempt === REWRITE_ATTEMPTS) {
        try {
          await this.restore([[model, [...before.keys()]]], new Map([[model, before]]));
        } catch (restoreError) {
          throw new MongoRestoreError(failure, restoreError);
        }
        if (changed) throw new PatchContentionError(model, REWRITE_ATTEMPTS, "rewrite");
        throw failure;
      }
      missed = { id, doc: docs.get(id) };
      const open = new Set(ids.slice(applied));
      left = left.filter(({ record }) => open.has(String(record.uuid)));
    }
  }

  /**
   * What each of these removals (`Backend.remove`, with a condition) adds to its delete's filter: the condition,
   * as far as Mongo can compute it, and for the rest, which is judged here, that the fields it names are as they
   * were for that. Those not met as it is are left out.
   */
  private async conditionalDeletes(removed: readonly PersistedChange[]): Promise<Map<PersistedChange, MongoFilter>> {
    const deletes = new Map<PersistedChange, MongoFilter>();
    const parts = new Map<string, Map<ExpressionNode, ReturnType<MongoBackend["split"]>>>();
    const partsOf = ({ model, where }: PersistedChange) => {
      const ofModel = parts.get(model) ?? new Map<ExpressionNode, ReturnType<MongoBackend["split"]>>();
      parts.set(model, ofModel);
      if (!ofModel.has(where!)) ofModel.set(where!, this.split(model, where!));
      return ofModel.get(where!)!;
    };
    const uuidOf = (change: PersistedChange) => String(change.record.uuid);
    for (const change of removed) if (!partsOf(change).residual) deletes.set(change, partsOf(change).filter);
    for (const model of parts.keys()) {
      const judged = removed.filter((change) => change.model === model && !deletes.has(change));
      const docs = judged.length ? await this.readByKey(model, judged.map(uuidOf)) : new Map<string, Record<string, unknown>>();
      for (const change of judged) {
        const doc = docs.get(uuidOf(change));
        const { filter, residual } = partsOf(change);
        if (!doc || !parse(residual!).match(fromStored(doc, model, this.identityFor(model), this.natives(model)))) {
          unmet(change);
          continue;
        }
        const named = [...fieldsNamed(residual)].filter((field) => field !== "uuid");
        const asRead = named.map((field) => (field in doc ? { $expr: { $eq: [`$${field}`, { $literal: doc[field] }] } } : { [field]: { $exists: false } }));
        deletes.set(change, { $and: [filter, ...asRead] });
      }
    }
    return deletes;
  }

  /**
   * A duplicate-key error (code 11000) as the driver-agnostic `UniqueConstraintError`, with the driver's
   * error as `cause`: the model by the collection named in the message, the fields by the registered index
   * named there (the identity field's index or `_id_` as `uuid`), else by the error's `keyPattern` (that of a bulk write has none).
   */
  private uniqueViolation(error: unknown, models: readonly string[] = []): UniqueConstraintError | undefined {
    const failed = error as { code?: unknown; message?: unknown; keyPattern?: unknown; writeErrors?: unknown } | null;
    const first = Array.isArray(failed?.writeErrors) ? (failed!.writeErrors[0] as { code?: unknown; errmsg?: unknown } | undefined) : undefined;
    if (failed?.code !== 11000 && first?.code !== 11000) return undefined;
    const text = String(failed?.message ?? first?.errmsg ?? "");
    const model = /collection: [^.\s]+\.(\S+)/.exec(text)?.[1] ?? (models.length === 1 ? models[0]! : "unknown");
    const indexName = /index: (\S+)/.exec(text)?.[1];
    const spec = this.indexSpecs.get(model)?.find((index) => index.name === indexName) ?? this.renamedIndexes.get(`${model}\0${indexName}`);
    const keys = failed?.keyPattern && typeof failed.keyPattern === "object" ? Object.keys(failed.keyPattern) : [];
    const identity = this.identityFor(model).field;
    const fields = spec
      ? spec.fields.map((field) => field.path)
      : indexName === "_id_" || indexName === `${identity}_1` || keys.includes(identity)
        ? ["uuid"]
        : keys.map((key) => key.replace(/^__ci\./, ""));
    const mapped = new UniqueConstraintError(model, fields);
    (mapped as { cause?: unknown }).cause = error;
    return mapped;
  }

  /**
   * The batch's saves without the insert-only ones (`InsertMode`) whose key the store, or an earlier write
   * in the batch, already holds: "ignore" drops such a write, "fail" refuses the whole persist before
   * anything is written. Read before the write, so a concurrent insert of the same key in between is not
   * seen here: the write tells of it, a plain insert for "fail", a `$setOnInsert` for "ignore" (`gaveWay`).
   */
  private async applyInsertModes(queued: PersistedChange[]): Promise<PersistedChange[]> {
    const existing = new Map<string, Set<string>>();
    for (const model of new Set(queued.filter((change) => change.insert).map((change) => change.model))) {
      const ids = queued.filter((change) => change.insert && change.model === model).map((change) => String(change.record.uuid));
      existing.set(model, new Set((await this.readByKey(model, ids)).keys()));
    }
    const claimed = new Set<string>();
    const kept: PersistedChange[] = [];
    for (const change of queued) {
      const uuid = String(change.record.uuid);
      const key = `${change.model}\u0000${uuid}`;
      if (change.insert) {
        if (claimed.has(key) || existing.get(change.model)!.has(uuid)) {
          if (change.insert === "fail") throw new UniqueConstraintError(change.model, ["uuid"]);
          continue;
        }
      }
      claimed.add(key);
      kept.push(change);
    }
    return kept;
  }

  /**
   * Send a persist's writes, all or nothing. A single write is atomic by itself. Several run as one
   * multi-document transaction where the deployment has them (a replica set or a sharded cluster, asked
   * once with `hello`; see `MongoBackendOptions.transactions`): atomic and isolated — a failure aborts it
   * and nothing is written, and no reader sees part of it.
   *
   * Elsewhere (a standalone server) they are undone instead. The current documents of every record the
   * persist touches are read first; when a write fails, every record it had already written gets its
   * document back (a record it created is deleted), and the write's error is thrown. That leaves nothing
   * persisted, but it is weaker than a transaction:
   * - not isolated: until the undo, other readers can see the writes that landed, and act on them;
   * - not a lock: a write another client makes to one of the same records between the read and the undo
   *   is overwritten by the undo (a lost update), and a record another client creates under an id the
   *   persist created is deleted with it. Within this process they take turns (`DocumentTurns`), so it is only
   *   another process's write that this can happen to;
   * - not durable against a crash: a process that dies between a failed write and its undo leaves the
   *   writes that landed in place;
   * - when the undo itself fails (the connection lost, say), `MongoRestoreError` carries both errors, and
   *   the store may hold part of the persist.
   * The documents are read and the undo sent only for a persist of more than one write.
   *
   * Resolves which of the writes weren't made: the inserts that gave way to another client's (`gaveWay`), and the
   * `conditional` deletes that found nothing to delete. Of those a bulk write tells only how many did:
   * inside a transaction those that match are read first, which holds until it commits; elsewhere they are what
   * was there before and is gone after (of a record two clients remove at the same moment, both may say they did).
   * Removals the flush depends on come first in `batches`: if one's record has changed, nothing else is written.
   *
   * `checks` (`queueCheck`) are made on the documents the transaction reads, which another client's write is a conflict
   * with; elsewhere the first write of each is held to the document its check was made on (`heldAsRead`).
   */
  private async flush(
    batches: ReadonlyArray<[model: string, writes: CollectionWrites]>,
    conditional: ReadonlyMap<PersistedChange, MongoFilter>,
    checks: readonly QueuedCheck[]
  ): Promise<Set<PersistedChange>> {
    const kept = new Set<PersistedChange>();
    const settle = (change: PersistedChange, met: boolean | undefined) => void (met || unmet(change) || kept.add(change));
    const count = batches.reduce((total, [, collection]) => total + collection.ops.length, 0);
    if (count === 0 && !checks.length) return kept;
    if (count === 1 && !checks.length) {
      const [[model, collection]] = batches as [[string, CollectionWrites]];
      const result = (await this.turns.atomic(this.named(model, collection.ids), () => this.db.collection(model).bulkWrite(collection.ops))) as
        | { deletedCount?: number }
        | undefined;
      for (const change of insertsAt(collection, gaveWay(collection, result))) kept.add(change);
      for (const change of conditional.keys()) settle(change, result?.deletedCount !== 0);
      return kept;
    }
    const session = await this.transactionSession();
    if (session) {
      try {
        await session.withTransaction(async () => {
          kept.clear(); // (tried again)
          await this.runChecks(checks, session);
          for (const [change, met] of await this.matching(conditional, session)) settle(change, met);
          for (const [model, collection] of batches) {
            const result = await this.db.collection(model).bulkWrite(collection.ops, { session });
            for (const change of insertsAt(collection, gaveWay(collection, result))) kept.add(change);
          }
        });
      } finally {
        await session.endSession().catch(() => {});
      }
      return kept;
    }
    const untold = new Set<string>();
    const documents = [...batches.flatMap(([model, { ids }]) => this.named(model, ids)), ...checks.flatMap(({ model, record }) => this.named(model, [String(record.uuid)]))];
    return this.turns.inPlace(documents, async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await this.flushInPlace(batches, conditional, checks, untold);
        } catch (error) {
          if (!(error instanceof DocumentChanged)) throw error;
          const { model, id } = error;
          if (attempt === REWRITE_ATTEMPTS) throw new PatchContentionError(model, REWRITE_ATTEMPTS, "rewrite");
          // Its check says what it makes of the document as it is now; one that reads as it did isn't equal to itself.
          if (sameDocument((await this.readByKey(model, [id])).get(id), error.doc)) untold.add(`${model}\0${id}`);
        }
      }
    });
  }

  /** Which documents are being written by whom (`DocumentTurns`). */
  private get turns(): DocumentTurns {
    return DocumentTurns.of(this.db.client ?? this.db);
  }

  /** The documents of `model` with these ids, for `turns`. */
  private named(model: string, ids: readonly string[]): string[] {
    const identity = this.identityFor(model);
    return ids.map((id) => `${model}\0${identity.decode(identity.encode(id))}`); // (as documents are found by, however it is spelt)
  }

  /** Make `checks` on the documents as they are now, read in `session`'s transaction where there is one; resolves these, by `model\0id`. */
  private async runChecks(checks: readonly QueuedCheck[], session?: MongoSession): Promise<Map<string, Record<string, unknown>>> {
    const found = new Map<string, Record<string, unknown>>();
    for (const model of new Set(checks.map((queued) => queued.model))) {
      const queued = checks.filter((one) => one.model === model);
      const docs = await this.readByKey(model, queued.map(({ record }) => String(record.uuid)), session);
      for (const { record, check } of queued) {
        const doc = docs.get(String(record.uuid));
        check(doc && fromStored(doc, model, this.identityFor(model), this.natives(model)));
        if (doc) found.set(`${model}\0${String(record.uuid)}`, doc);
      }
    }
    return found;
  }

  /** `flush` without a transaction. `untold`: the documents checked that aren't equal to themselves (`unlessPlainlyChanged`). */
  private async flushInPlace(
    given: ReadonlyArray<[model: string, writes: CollectionWrites]>,
    conditional: ReadonlyMap<PersistedChange, MongoFilter>,
    checks: readonly QueuedCheck[],
    untold: ReadonlySet<string>
  ): Promise<Set<PersistedChange>> {
    const kept = new Set<PersistedChange>();
    const settle = (change: PersistedChange, met: boolean | undefined) => void (met || unmet(change) || kept.add(change));
    const found = await this.runChecks(checks);
    const batches = found.size ? heldAsRead(given, found, untold) : given;
    const before = new Map<string, Map<string, Record<string, unknown>>>();
    for (const [model, { ids }] of batches) before.set(model, new Map([...(before.get(model) ?? []), ...(await this.readByKey(model, ids))]));
    const written: Array<[string, string[]]> = [];
    const uuidOf = (change: PersistedChange) => String(change.record.uuid);
    /** Judge conditional deletes of `model` by what they have left. */
    const judge = async (model: string, changes: readonly PersistedChange[]) => {
      const left = await this.readByKey(model, changes.map(uuidOf));
      for (const change of changes) settle(change, before.get(model)!.has(uuidOf(change)) && !left.has(uuidOf(change)));
    };
    // Mostly this tells already, before anything is written and has to be put back.
    for (const [change, met] of await this.matching(new Map([...conditional].filter(([change]) => change.unmet === "fail")))) settle(change, met);
    try {
      for (const [model, collection] of batches) {
        written.push([model, collection.ids]);
        /** Of these writes, `applied` were made but for the inserts that gave way: their records are another client's. */
        const made = (applied: number, answer: unknown): number[] => {
          const places = gaveWay(collection, answer).filter((place) => place < applied);
          written[written.length - 1] = [model, collection.ids.slice(0, applied).filter((_id, place) => !places.includes(place))];
          return places;
        };
        let result: unknown;
        try {
          result = await this.db.collection(model).bulkWrite(collection.ops);
        } catch (error) {
          // Ordered: the writes before the failed one were applied, the rest weren't.
          const applied = appliedBefore(error);
          made(applied ?? collection.ops.length, error);
          const id = applied === undefined ? "" : collection.ids[applied]!;
          const doc = (error as { code?: unknown } | null)?.code === CONVERSION_FAILURE && found.get(`${model}\0${id}`);
          throw doc ? new DocumentChanged(model, id, doc) : error;
        }
        for (const change of insertsAt(collection, made(collection.ops.length, result))) kept.add(change);
        if (collection.depended) await judge(model, collection.depended);
      }
      for (const model of before.keys()) {
        const others = [...conditional.keys()].filter((change) => change.model === model && change.unmet !== "fail");
        if (others.length) await judge(model, others);
      }
      return kept;
    } catch (error) {
      if (batches.length === 1 && batches[0]![1].ops.length === 1) throw error; // atomic by itself
      try {
        await this.restore(written, before, new Set([...conditional.keys()].map((change) => `${change.model}\0${uuidOf(change)}`)));
      } catch (restoreError) {
        throw new MongoRestoreError(error, restoreError);
      }
      throw error;
    }
  }

  /** Whether the record of each of these conditional deletes matches, as `session`'s transaction sees it, if there is one. */
  private async matching(conditional: ReadonlyMap<PersistedChange, MongoFilter>, session?: MongoSession): Promise<Map<PersistedChange, boolean>> {
    const groups = new Map<MongoFilter, PersistedChange[]>();
    for (const [change, filter] of conditional) {
      const group = groups.get(filter);
      if (group) group.push(change);
      else groups.set(filter, [change]);
    }
    const found = new Map<PersistedChange, boolean>();
    for (const [filter, changes] of groups) {
      const { model } = changes[0]!;
      const identity = this.identityFor(model);
      for (const chunk of keyChunks(changes, (change) => change.record.uuid)) {
        const keys = { [identity.field]: { $in: chunk.map((change) => identity.encode(String(change.record.uuid))) } };
        const docs = await this.db.collection(model).find({ $and: [keys, filter] }, { projection: { [identity.field]: 1 }, ...(session ? { session } : {}) }).toArray();
        const ids = new Set(docs.map((doc) => identity.decode(doc[identity.field])));
        for (const change of chunk) found.set(change, ids.has(String(change.record.uuid)));
      }
    }
    return found;
  }

  /** A session to flush in, when this deployment runs multi-document transactions; otherwise `null`. */
  private async transactionSession(): Promise<MongoSession | null> {
    const client = this.db.client;
    if (this.transactions === false || typeof client?.startSession !== "function") return null;
    if (this.transactions === undefined) {
      if (typeof this.db.command !== "function") return null;
      // A replica set names itself (`setName`), a mongos says `isdbgrid`; a standalone server is neither.
      // An unanswered question is asked again by the next persist.
      this.canTransact ??= this.db.command({ hello: 1 }).then(
        (hello) => hello.logicalSessionTimeoutMinutes != null && (hello.setName != null || hello.msg === "isdbgrid"),
        () => {
          this.canTransact = undefined;
          return false;
        }
      );
      if (!(await this.canTransact)) return null;
    }
    return client.startSession();
  }

  /** The stored documents of `ids` in `model`, by id. */
  private async readByKey(model: string, ids: Iterable<string>, session?: MongoSession): Promise<Map<string, Record<string, unknown>>> {
    const identity = this.identityFor(model);
    const keys = [...ids].map((id) => identity.encode(id));
    const found = new Map<string, Record<string, unknown>>();
    for (const chunk of keyChunks(keys)) {
      const docs = await this.db.collection(model).find({ [identity.field]: { $in: chunk } }, session && { session }).toArray();
      for (const doc of docs) found.set(identity.decode(doc[identity.field]), doc);
    }
    return found;
  }

  /**
   * Put back the documents of the records a failed flush wrote (`written`, by collection): each as it was
   * read before the flush, and a record that didn't exist then deleted. One whose delete was conditional
   * (`conditional`: `model\0id`) may not have been deleted, and is as another client left it: only what is gone
   * comes back. Every collection is tried; the first failure is thrown.
   *
   * A record's old value under a unique index may be held by one written after it, or created. So the last written
   * goes back first, and one that is refused is tried again once the others are back. Where they hold each
   * other's values (a swap through a third one) none can be the first: their unique fields are taken off, and all
   * of them put back then.
   */
  private async restore(
    written: ReadonlyArray<[string, readonly string[]]>,
    before: Map<string, Map<string, Record<string, unknown>>>,
    conditional: ReadonlySet<string> = new Set()
  ): Promise<void> {
    let failure: { error: unknown } | null = null;
    for (const [model, ids] of written) {
      if (!ids.length) continue;
      const identity = this.identityFor(model);
      const documents = before.get(model)!;
      const collection = this.db.collection(model);
      let left = [...new Set([...ids].reverse())].flatMap((id): object[] => {
        const filter = keyFilter(id, identity);
        const document = documents.get(id);
        if (conditional.has(`${model}\0${id}`)) return document ? [{ updateOne: { filter, update: { $setOnInsert: document }, upsert: true } }] : [];
        return document ? [{ replaceOne: { filter, replacement: document, upsert: true } }] : [{ deleteOne: { filter } }];
      });
      const unique = Object.fromEntries(this.uniqueFields(model).map(({ path }) => [path, ""]));
      try {
        for (let parted = false; left.length; ) {
          const refused = await this.refusedWrites(collection, left);
          if (refused.length === left.length) {
            const holding = refused.flatMap(({ op }) =>
              "replaceOne" in op
                ? [{ updateOne: { filter: (op.replaceOne as { filter: MongoFilter }).filter, update: { $unset: unique } } }]
                : []
            );
            if (parted || !holding.length || !Object.keys(unique).length) throw refused[0]!.error;
            parted = true;
            await collection.bulkWrite(holding, { ordered: false });
          }
          left = refused.map(({ op }) => op);
        }
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
  }

  /** Send `ops`, each by itself, and resolve those a unique index refused, with its error. Any other error is thrown. */
  private async refusedWrites(collection: MongoCollection, ops: readonly object[]): Promise<Array<{ op: object; error: unknown }>> {
    try {
      await collection.bulkWrite([...ops], { ordered: false });
      return [];
    } catch (error) {
      const { writeErrors, code: first } = (error ?? {}) as { writeErrors?: unknown; code?: unknown };
      const refused = (writeErrors ? [writeErrors].flat() : []) as Array<{ index?: unknown; code?: unknown }>;
      if (!refused.length || refused.some(({ code = first, index }) => code !== 11000 || typeof index !== "number")) throw error;
      return refused.map(({ index }) => ({ op: ops[index as number]!, error }));
    }
  }

  /** Each field a unique index of `model` covers, with that index's name (the uuid aside). */
  private uniqueFields(model: string): Array<{ path: string; index: string; where?: ExpressionNode }> {
    return (this.indexSpecs.get(model) ?? [])
      .filter((index) => index.unique && !index.text)
      .flatMap((index) => index.fields.filter((field) => field.path !== "uuid").map((field) => ({ path: field.path, index: index.name, where: index.where })));
  }

  /**
   * Refuse a record that holds an array in a field a unique index covers (`arrayKeyError`): the field's
   * declared type can hold one (an `embedded()`, a custom `scalar()`) or it isn't declared. `partial`: a
   * patch's or upsert's fields, keyed by path, where only the fields named are checked.
   */
  private refuseArrayKeys(model: string, record: JsonObject, partial = false): void {
    for (const { path, index, where } of this.uniqueFields(model)) {
      // A whole record its `where` leaves out isn't indexed.
      if (!partial && where && !parse(where).match(record)) continue;
      const hit = partial && path in record ? Array.isArray(record[path]) : arrayOnPath(record, path);
      if (hit) throw arrayKeyError(model, index, path);
    }
  }

  /** A patch that would leave an array in a field a unique index covers: a `set` to one, a push or addToSet. */
  private refuseArrayOps(model: string, ops: Record<string, PatchOp>): void {
    for (const { path, index } of this.uniqueFields(model)) {
      for (const [name, op] of Object.entries(ops)) {
        if (name !== path && !path.startsWith(`${name}.`)) continue;
        const hit = op.kind === "push" || op.kind === "addToSet" || (op.kind === "set" && (name === path ? Array.isArray(op.value) : arrayOnPath(op.value, path.slice(name.length + 1), true)));
        if (hit) throw arrayKeyError(model, index, path);
      }
    }
  }

  /**
   * Refuse a unique index over a field some stored document holds an array in: Mongo would enforce it
   * per element (`arrayUniqueError`). For a migration's `addIndex`, where the field may not be declared.
   */
  private async refuseStoredArrays(model: string, index: IndexSpec, types: ReadonlyMap<string, string>): Promise<void> {
    const collection = this.db.collection(model);
    for (const { path } of index.fields) {
      if (path === "uuid" || types.has(path)) continue; // a declared field: `planIndex` decides
      // An array at the path or at any prefix of it (`doc` holding [{k: 1}] for `doc.k`).
      const segments = path.split(".");
      const prefixes = segments.map((_, i) => segments.slice(0, i + 1).join("."));
      const filter = prefixes.length === 1 ? { [path]: { $type: "array" } } : { $or: prefixes.map((prefix) => ({ [prefix]: { $type: "array" } })) };
      const [holder] = await collection.find(filter, { limit: 1, projection: { _id: 1 } }).toArray();
      if (holder) throw arrayUniqueError(model, index.name, [path]);
    }
  }

  changes(listener: ChangeListener, _ctx: Context): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ChangeEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

/** The field a computed sort key's value is kept under while the pipeline sorts; removed before return. */
const sortField = (i: number): string => `__sort${i}`;
/** And whether the key has no value (1) or has one (0), for a key whose nulls go where Mongo's don't. */
const nullField = (i: number): string => `__sortNull${i}`;

/**
 * What a record is sorted by at `path`, which may hold an array or go through one: arrays and objects have no order and are
 * all alike (`compareForOrder`), and a path through an array leads nowhere (`getPath`).
 */
function sortedValue(path: string): MongoExpr {
  const value = `$${fieldPath(path)}`;
  const segments = path.split(".");
  const above = segments.slice(1).map((_, i) => ({ $isArray: `$${segments.slice(0, i + 1).join(".")}` }));
  return above.length ? { $cond: [{ $or: above }, null, alikeIfComposite(value)] } : alikeIfComposite(value);
}

const alikeIfComposite = (value: MongoExpr): MongoExpr => ({
  $let: { vars: { v: value }, in: { $cond: [{ $or: [{ $isArray: "$$v" }, { $eq: [{ $type: "$$v" }, "object"] }] }, { $literal: {} }, "$$v"] } }
});

/**
 * A query whose order Mongo's `find` can't express — a computed key (`SortKey.expr`), nulls placed
 * explicitly (`SortKey.nulls`), or a field that may hold arrays — as an aggregation: the keys' values computed beside each document,
 * sorted by, and dropped again. Mongo sorts a missing or null value lowest; a key wanting its nulls
 * elsewhere sorts by a 0/1 "has no value" flag first.
 */
function computedSortPipeline(
  plan: QueryPlan,
  filter: MongoFilter,
  options: MongoFindOptions,
  values: ValueVisitor<MongoExpr>,
  identity: MongoIdentity,
  natives: NativeFields
): object[] {
  refuseSwelling(plan.order.flatMap(({ expr }) => (expr ? [expr] : [])), natives);
  const computed: Record<string, unknown> = {};
  const sort: Record<string, 1 | -1> = {};
  plan.order.forEach((key, i) => {
    const path = key.expr?.type === "field" ? key.expr.path : key.expr ? undefined : key.property;
    const computedValue = () => {
      const value = parseValue(key.expr!).compile(values);
      return ["number", "text", "boolean"].includes(natives.kind(key.expr!) ?? "") ? value : alikeIfComposite(value);
    };
    const plain = (path: string) => (natives.sortsApart(path) ? sortedValue(path) : `$${path === "uuid" ? identity.field : fieldPath(path)}`);
    const value = path === undefined || (key.expr && !natives.sortsApart(path)) ? computedValue() : plain(path);
    const name = sortField(i);
    computed[name] = value;
    if (nullsFirst(key) !== !key.descending) {
      computed[nullField(i)] = { $cond: [{ $eq: [{ $ifNull: [value, null] }, null] }, 1, 0] };
      sort[nullField(i)] = nullsFirst(key) ? -1 : 1;
    }
    sort[name] = key.descending ? -1 : 1;
  });
  const pipeline: object[] = [{ $match: filter }, { $addFields: computed }, { $sort: sort }];
  if (options.skip) pipeline.push({ $skip: options.skip });
  if (options.limit !== undefined) pipeline.push({ $limit: options.limit });
  pipeline.push(options.projection ? { $project: options.projection } : { $project: Object.fromEntries(Object.keys(computed).map((name) => [name, 0])) });
  return pipeline;
}

function findOptions(plan: QueryPlan, identity: MongoIdentity): MongoFindOptions {
  const options: MongoFindOptions = {};
  if (plan.order.length) {
    // Sort keys are lexicographic, so a repeated key's first occurrence decides and a later one changes
    // nothing — as the reference and SQL's ORDER BY have it, and as `page()`'s keyset seek assumes when it
    // appends `uuid` to a sort already holding it. A document's later key would keep the first one's
    // position but take its own direction, so each stored field is set once, by its first occurrence.
    // Built with `Object.fromEntries`: a field name from the query becomes an own key, whatever it is.
    const sort = new Map<string, 1 | -1>();
    for (const key of plan.order) {
      const field = key.property === "uuid" ? identity.field : key.property;
      if (!sort.has(field)) sort.set(field, key.descending ? -1 : 1);
    }
    options.sort = Object.fromEntries(sort);
  }
  if (plan.paging.start > 0) options.skip = plan.paging.start;
  if (plan.paging.end !== undefined) options.limit = plan.paging.end - plan.paging.start;
  if (plan.project) {
    // Keep the key field so `fromStored` can recover `uuid`: `_id` when that's the key, else drop `_id`.
    const keep: [string, 0 | 1][] = identity.field === "uuid" ? [["_id", 0], ["uuid", 1]] : [["_id", 1]];
    for (const field of plan.project) if (field !== "uuid") keep.push([field, 1]);
    options.projection = Object.fromEntries(keep);
  }
  return options;
}

// --- Mongo filter compilation (the ExpressionVisitor seam, ARCHITECTURE.md §3) --------------

const MONGO_OP: Record<Exclude<Comparator, "=">, string> = {
  "!=": "$ne",
  ">": "$gt",
  "<": "$lt",
  ">=": "$gte",
  "<=": "$lte"
};

/** True for a Mongo query-operator body like `{ $gt: 5 }` (every key is `$`-prefixed) — vs a plain value. */
function isOperatorObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => key.startsWith("$"));
}

/**
 * `path` as a field of the stored document. It is data from a query plan: over a transport, from the client. A
 * `$`-prefixed segment would be read as an operator (`$where` runs server-side JavaScript) or, in an aggregation
 * expression, as a variable (`$$ROOT`, `$$CURRENT`, …), so it is refused.
 */
function fieldPath(path: string): string {
  if (path.split(".").some((segment) => segment.startsWith("$")) || path.includes("\0")) {
    throw new Error(`Invalid field name ${JSON.stringify(path)}: a field name may not start with "$".`);
  }
  return path;
}

class MongoVisitor implements ExpressionVisitor<MongoFilter> {
  constructor(
    private readonly identity: MongoIdentity = UUID_IDENTITY,
    private readonly refs: ReadonlySet<string> = new Set(),
    /**
     * Whether the filter is a query's top level, where `$expr` may appear. An `$elemMatch` body (`any`)
     * and a `partialFilterExpression` refuse it: there an array comparand keeps the plain `$eq`.
     */
    private readonly topLevel: boolean = true,
    /** The model's `bigint()` fields: a comparand there is a stored key, compared as the NumberLong it names. */
    private readonly natives: NativeFields = NO_NATIVES,
    /** The longest text looked for in others, or at their end, by a regular expression: tried anew at every place of each. */
    private readonly longest: number = Infinity
  ) {}

  /** Whether an array may be stored at `property` or on the way to it: not in the key, nor in an id-typed reference. */
  protected maybeArray(property: string): boolean {
    return property !== "uuid" && !this.refs.has(property) && this.natives.maybeArray(property);
  }
  /**
   * A comparison with the value at `property`. Mongo makes it with each element of an array too, there or on the
   * way there (`a.b` in each of `a`). Everywhere else an array is one value, which no scalar equals and none is
   * less than, and a path doesn't lead through it: where there may be one, only a value that isn't is compared.
   */
  private value(property: string, condition: MongoFilter, maybeArray = this.maybeArray(property)): MongoFilter {
    const prop = this.prop(property);
    return maybeArray ? this.outsideArrays(property, { [prop]: { ...condition, $not: { $type: "array" } } }) : { [prop]: condition };
  }
  /** `filter` on the value at `property`, unless the path to it leads through an array. */
  private outsideArrays(property: string, filter: MongoFilter): MongoFilter {
    const above = this.above(property);
    return above.length ? { $and: [filter, ...above.map((path) => ({ [path]: { $not: { $type: "array" } } }))] } : filter;
  }
  /** The paths on the way to `property` that may hold an array: a path doesn't lead through one. */
  private above(property: string): string[] {
    if (!this.maybeArray(property)) return [];
    const names = this.prop(property).split(".");
    return names.slice(1).map((_, i) => names.slice(0, i + 1).join("."));
  }
  /** `filter`, which holds where there is no value at `property`: so does one whose path leads through an array. */
  private orBelowArrays(property: string, filter: MongoFilter): MongoFilter {
    const above = this.natives.nullsApartFromArrays(property) ? this.above(property) : [];
    return above.length ? { $or: [filter, ...above.map((path) => ({ [path]: { $type: "array" } }))] } : filter;
  }

  // Map the model's `uuid` to the stored key field, and encode id-typed values (uuid + FK refs).
  protected prop(property: string): string {
    return property === "uuid" ? this.identity.field : fieldPath(property);
  }
  private val(property: string, value: JsonValue): unknown {
    if (this.natives.bigint(property) || this.natives.decimal(property)) return this.natives.native(property, value);
    return property === "uuid" || this.refs.has(property) ? this.identity.encode(String(value)) : value;
  }

  all(): MongoFilter {
    return {};
  }
  compare(property: string, comparator: Comparator, value: JsonValue): MongoFilter {
    const prop = this.prop(property);
    // Null equality: the reference matches an *explicit* null only (a missing field is `undefined`,
    // not `null`). Plain `{x: null}` in Mongo also matches missing, and `{x: {$ne: null}}` fails to
    // match a missing field — both inverted from the reference. `$type: "null"` matches the BSON null
    // type only (never missing), so it (and its negation) restores exact parity.
    // (`true`: an array holding a null element would match it as well.)
    const storedNull = this.value(property, { $type: "null" }, true);
    if (value === null && comparator === "=") return storedNull;
    if (value === null && comparator === "!=") return { $nor: [storedNull] };
    // Ordered against null, as the reference has it: `<=`/`>=` hold only where `=` does, and `<`/`>`
    // never. Mongo's `$lte: null` matches a missing field too.
    if (value === null) return comparator === "<=" || comparator === ">=" ? storedNull : { [prop]: { $in: [] } };
    const v = this.val(property, value);
    // An array: whole-value equality, which `$eq` alone isn't.
    if (Array.isArray(v) && this.topLevel && comparator === "=") return this.outsideArrays(property, wholeEq(prop, v));
    if (Array.isArray(v) && this.topLevel && comparator === "!=") return { $nor: [this.compare(property, "=", value)] };
    // Within an element, where `$expr` may not appear, `$eq` alone: it takes a stored array that holds this one, too.
    if (Array.isArray(v) && this.maybeArray(property) && (comparator === "=" || comparator === "!=")) {
      const equal = this.outsideArrays(property, { [prop]: { $eq: v } });
      return comparator === "=" ? equal : { $nor: [equal] };
    }
    // `$eq`, never a bare value: a bare object value like `{ $ne: null }` would be *executed* as an
    // operator — `password: { $ne: null }` matching every row — where the reference compares it.
    if (comparator === "=") return this.value(property, { $eq: v });
    if (comparator === "!=" && this.maybeArray(property)) return { $nor: [this.value(property, { $eq: v })] };
    return this.value(property, { [MONGO_OP[comparator]]: v });
  }
  expr(left: ValueExpr, comparator: Comparator, right: ValueExpr): MongoFilter {
    if (!this.topLevel) throw new NotPushable("Mongo computes nothing for each element of an array.");
    // Computed comparisons use the aggregation-expression form via $expr, with the reference's null rule.
    return { $expr: compareValues(comparator, left, right, mongoValues(this.identity, this.refs, this.natives), this.natives) };
  }
  any(property: string, predicate: Expression): MongoFilter {
    // The predicate's field conditions are matched against each array element via $elemMatch. The
    // sub-predicate is element-scoped, so it compiles with a plain visitor (no key/FK remapping).
    const prop = this.prop(property);
    const natives = this.natives.declared ? UNDECLARED : NO_NATIVES;
    const compiled = predicate.compile(new MongoVisitor(UUID_IDENTITY, new Set(), false, natives, this.longest));
    // A predicate every element meets (`all()`, an empty `and()`) compiles to `{}`, and `$elemMatch: {}`
    // matches only an element that is itself a document. Any element will do, so: a non-empty array.
    if (Object.keys(compiled).length === 0) return this.outsideArrays(property, { [prop]: { $type: "array", $not: { $size: 0 } } });
    // `value` is the element itself where that is a bare value, and its own field of that name where it is a document.
    const bare = bareElement(predicate.serialize());
    const elements = (conditions: MongoFilter[]): MongoFilter => {
      const met = conditions.map((element) => ({ [prop]: { $elemMatch: element } }));
      return this.outsideArrays(property, met.length === 1 ? met[0]! : { $or: met });
    };
    if (!this.natives.declared && bare.length === 1 && "value" in compiled) return elements(bare);
    if (!this.natives.declared || bare.length === 0) return elements([compiled]);
    return elements([compiled, ...bare.map((condition) => ({ $type: BARE_TYPES, ...condition }))]);
  }
  // Mongo's `$in: [null]` also matches a missing field, which the reference's null does not: a null
  // member is matched by `$type: "null"` (an explicit null only), as in `compare`.
  in(property: string, values: JsonValue[]): MongoFilter {
    const prop = this.prop(property);
    if ((this.topLevel || this.maybeArray(property)) && values.some((value) => Array.isArray(value))) {
      // An array member is matched whole (`wholeEq`): `$in` would also take a stored array holding it.
      const scalars = values.filter((value) => !Array.isArray(value));
      const arrays = values.filter((value) => Array.isArray(value)).map((value) => this.compare(property, "=", value));
      return { $or: [...(scalars.length ? [this.in(property, scalars)] : []), ...arrays] };
    }
    const rest = values.filter((value) => value !== null).map((value) => this.val(property, value));
    const listed = this.value(property, { $in: rest });
    if (rest.length === values.length) return listed;
    const storedNull = this.value(property, { $type: "null" });
    return rest.length ? { $or: [listed, storedNull] } : storedNull;
  }
  nin(property: string, values: JsonValue[]): MongoFilter {
    const prop = this.prop(property);
    if (this.maybeArray(property) || (this.topLevel && values.some((value) => Array.isArray(value)))) return { $nor: [this.in(property, values)] };
    const rest = values.filter((value) => value !== null).map((value) => this.val(property, value));
    if (rest.length === values.length) return { [prop]: { $nin: rest } };
    return rest.length ? { $and: [{ [prop]: { $nin: rest } }, { [prop]: { $not: { $type: "null" } } }] } : { [prop]: { $not: { $type: "null" } } };
  }
  contains(property: string, value: JsonValue): MongoFilter {
    // Equality against an array field matches documents whose array contains the value. `$eq`, for
    // the same reason as `compare`: an object value is data, not an operator.
    const prop = this.prop(property);
    const v = this.val(property, value);
    // A null is an element too: `{f: null}` also takes a document without the field. `$elemMatch` takes
    // only an array with an element equal to it.
    if (v === null && this.topLevel) return this.outsideArrays(property, { [prop]: { $elemMatch: { $eq: null } } });
    // `$eq` also takes a field that is the value: not where it is known to hold an array.
    if (!Array.isArray(v) || !this.topLevel) {
      return this.maybeArray(property) && !this.natives.array(property) ? this.outsideArrays(property, { [prop]: { $eq: v, $type: "array" } }) : { [prop]: { $eq: v } };
    }
    // An array value is an element, never the whole field (`$eq` takes `xs` equal to it too): `$eq`
    // narrows (and can use an index), `$in` over the array keeps an element equal to it whole.
    const field = "$" + prop;
    return this.outsideArrays(property, { $and: [{ [prop]: { $eq: v } }, { $expr: { $and: [{ $isArray: field }, { $in: [{ $literal: v }, field] }] } }] });
  }
  between(property: string, lowerEnd: JsonValue, upperEnd: JsonValue): MongoFilter {
    return this.value(property, { $gte: this.val(property, lowerEnd), $lte: this.val(property, upperEnd) });
  }
  exists(property: string, shouldExist: boolean): MongoFilter {
    const filter = { [this.prop(property)]: { $exists: shouldExist } };
    return shouldExist ? this.outsideArrays(property, filter) : this.orBelowArrays(property, filter);
  }
  isNull(property: string, negated: boolean): MongoFilter {
    // Mongo `{field: null}` matches a null value OR a missing field (exactly null-or-absent); `$ne: null`
    // matches present-and-not-null (it excludes both null and missing), mirroring the reference. Both take an
    // array holding a null for one, and look for one in each element of an array on the way: kept from it where
    // that costs no index (`nullsApartFromArrays`), and elsewhere left the form that reads one.
    if (this.maybeArray(property) && this.natives.nullsApartFromArrays(property)) {
      const absent = this.orBelowArrays(property, { [this.prop(property)]: { $eq: null, $not: { $type: "array" } } });
      return negated ? { $nor: [absent] } : absent;
    }
    return { [this.prop(property)]: negated ? { $ne: null } : null };
  }
  size(property: string, length: number): MongoFilter {
    return this.outsideArrays(property, { [this.prop(property)]: { $size: length } });
  }
  textmatch(property: string, value: string, mode: TextMode, caseInsensitive: boolean, fold?: boolean): MongoFilter {
    if (fold) throw new NotPushable(`A folded text match on "${property}" has no Mongo operator.`);
    if (value === "") return this.value(property, { $type: "string" }); // empty matches any string
    if (mode !== "prefix" && value.length > this.longest) throw new NotPushable("A long text is looked for in memory.");
    // Case folding is baked into the pattern (ASCII char classes), not `$options: "i"` (Unicode) —
    // so it matches the in-memory / SQL ASCII-only semantics exactly.
    return this.value(property, { $regex: textRegexSource(value, mode, caseInsensitive) });
  }
  // Mongo refuses an empty `$and` or `$or` ("argument must be a non-empty array"), and the library builds
  // an empty `or()` itself (a `relationToMany` filter whose target matches nothing). An empty `and()`
  // matches everything, as `all()` does; an empty `or()` matches nothing: `_id` holds a value in every
  // document, never one of no values, and the planner answers that without reading a document.
  and(expressions: readonly Expression[]): MongoFilter {
    if (expressions.length === 0) return {};
    return { $and: expressions.map((expression) => expression.compile(this)) };
  }
  or(expressions: readonly Expression[]): MongoFilter {
    if (expressions.length === 0) return { _id: { $in: [] } };
    return { $or: expressions.map((expression) => expression.compile(this)) };
  }
  not(expression: Expression): MongoFilter {
    return { $nor: [expression.compile(this)] };
  }
}

/** Every BSON type of an array's element that isn't a document. */
const BARE_TYPES = [...NON_NULL_TYPES.filter((type) => type !== "object"), "null"];

/** The most of them an `any()` is spelled out in. */
const MAX_ALTERNATIVES = 100;

/**
 * The conditions of an `any()` on an element that is a bare value, of which one is to hold, each as the operators of an
 * `$elemMatch`: that takes no `$and`, `$or` or `$nor` for a bare value. `NotPushable` for a predicate that can't be
 * spelled so.
 */
function bareElement(node: ExpressionNode, negated = false): MongoFilter[] {
  if (node.type === "not") return bareElement(node.expression, !negated);
  if (node.type === "and" || node.type === "or") {
    const children = node.expressions.map((child) => bareElement(child, negated));
    if ((node.type === "or") !== negated) return children.flat();
    return children.reduce((met, child) => {
      if (met.length * child.length > MAX_ALTERNATIVES) throw new NotPushable("Too many conditions on an element.");
      return met.flatMap((left) => child.map((right) => bothOf(left, right)));
    }, [{}]);
  }
  // A bare value has no other field: a condition on one holds, or doesn't, as for a record without it.
  if (!("property" in node) || node.property !== "value") return parse(node).match({}) !== negated ? [{}] : [];
  if (node.type === "in" || node.type === "nin") return [{ [(node.type === "in") !== negated ? "$in" : "$nin"]: node.values }];
  if (node.type === "compare") {
    const { comparator, value } = node;
    if (value === null && (comparator === "<" || comparator === ">")) return negated ? [{}] : [];
    if (value === null || comparator === "=" || comparator === "!=") return [{ [(comparator === "!=") !== negated ? "$ne" : "$eq"]: value }];
  }
  const { value, ...others } = parse(node).compile(new MongoVisitor(UUID_IDENTITY, NO_FIELDS, false));
  if (node.type === "contains" || node.type === "any" || value === undefined || Object.keys(others).length) {
    throw new NotPushable("A condition Mongo can't put on a bare element.");
  }
  const condition = isOperatorObject(value) ? value : { $eq: value };
  return [negated ? { $not: condition } : condition];
}

/** Two sets of operators that are both to hold. */
function bothOf(a: MongoFilter, b: MongoFilter): MongoFilter {
  if (Object.keys(a).some((operator) => operator in b)) throw new NotPushable("Mongo takes an operator once for an element.");
  return { ...a, ...b };
}

/** Compile a serialized expression AST to a MongoDB query filter (identity-aware for `uuid`/FK fields). */
export function compileMongoFilter(
  where: QueryPlan["where"],
  identity: MongoIdentity = UUID_IDENTITY,
  model?: string,
  natives: NativeFields = NO_NATIVES
): MongoFilter {
  return compileFilter(where, identity, model, natives);
}

function compileFilter(
  where: QueryPlan["where"],
  identity: MongoIdentity,
  model: string | undefined,
  natives: NativeFields,
  longest?: number
): MongoFilter {
  const refs = new Set(model ? (identity.references?.[model] ?? []) : []);
  return parse(where).compile(new MongoVisitor(identity, refs, true, natives, longest));
}

/**
 * Compiles an index's `where` to a `partialFilterExpression`, whose grammar is narrower than a query's:
 * equality, `$exists: true`, `$gt`/`$gte`/`$lt`/`$lte`, `$type`, and `$in`, `$and` and `$or` (MongoDB 6.0+
 * for those three nested). `isNotNull(x)` becomes `$type` of every non-null type (the query's `$ne: null`
 * is refused there; `$exists: true` would keep an explicit null). Anything with no such form — `neq`,
 * `not`, `notInList`, `exists(x, false)`, `size`, a text match, `any`, a value-expression comparison — is
 * refused by name rather than left to a server error.
 */
class PartialFilterVisitor extends MongoVisitor {
  constructor(
    identity: MongoIdentity,
    refs: ReadonlySet<string>,
    private readonly refuse: (what: string) => never,
    natives: NativeFields = NO_NATIVES
  ) {
    super(identity, refs, false, natives);
  }
  /** A partialFilterExpression takes no `$not`: an array with an element a condition matches is in the index's scope too. */
  protected override maybeArray(): boolean {
    return false;
  }
  override compare(property: string, comparator: Comparator, value: JsonValue): MongoFilter {
    if (comparator === "!=") return this.refuse(`neq("${property}", …)`);
    // For the same reason a stored null is `$type: "null"` alone here.
    if (value === null) return comparator === "<" || comparator === ">" ? { [this.prop(property)]: { $in: [] } } : { [this.prop(property)]: { $type: "null" } };
    return super.compare(property, comparator, value);
  }
  override expr(): MongoFilter {
    return this.refuse("a value-expression comparison");
  }
  override any(property: string): MongoFilter {
    return this.refuse(`any("${property}", …)`);
  }
  override nin(property: string): MongoFilter {
    return this.refuse(`notInList("${property}", …)`);
  }
  override exists(property: string, shouldExist: boolean): MongoFilter {
    return shouldExist ? super.exists(property, true) : this.refuse(`exists("${property}", false)`);
  }
  override isNull(property: string, negated: boolean): MongoFilter {
    return negated ? { [this.prop(property)]: { $type: NON_NULL_TYPES } } : super.isNull(property, false);
  }
  override size(property: string): MongoFilter {
    return this.refuse(`size("${property}", …)`);
  }
  override textmatch(property: string): MongoFilter {
    return this.refuse(`a text match on "${property}"`);
  }
  override not(): MongoFilter {
    return this.refuse("not(…)");
  }
}

/**
 * Compile the `where` of the index `index` on `model` to a `partialFilterExpression` (`PartialFilterVisitor`),
 * or `undefined` for a predicate that matches every document. Throws, naming the index, for a predicate
 * a partial index can't hold.
 */
export function compilePartialFilter(
  where: ExpressionNode,
  identity: MongoIdentity,
  model: string,
  index: string,
  natives: NativeFields = NO_NATIVES
): MongoFilter | undefined {
  const refs = new Set(identity.references?.[model] ?? []);
  const refuse = (what: string): never => {
    throw new Error(
      `MongoBackend can't build the partial index "${index}" on "${model}": its where predicate uses ${what}, which a Mongo partial index ` +
        "can't hold. A partial index takes eq (null included), inList, contains, gt, gte, lt, lte, between, exists(field), isNull and " +
        "isNotNull, combined with and() and or()."
    );
  };
  const filter = parse(where).compile(new PartialFilterVisitor(identity, refs, refuse, natives));
  return Object.keys(filter).length ? filter : undefined;
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/;

/** A regex source matching `value` literally, with ASCII letters as `[aA]` classes when case-insensitive. */
function textRegexSource(value: string, mode: TextMode, caseInsensitive: boolean): string {
  const body = [...value]
    .map((char) => {
      if (caseInsensitive && /[a-zA-Z]/.test(char)) return `[${char.toLowerCase()}${char.toUpperCase()}]`;
      return REGEX_SPECIAL.test(char) ? `\\${char}` : char;
    })
    .join("");
  return mode === "prefix" ? `^${body}` : mode === "suffix" ? `${body}$` : body;
}

/** The array ops. Without a computed op they stay in a classic update (`$push`, `$addToSet`, `$pullAll`). */
const ARRAY_OPS: ReadonlySet<PatchOp["kind"]> = new Set(["push", "addToSet", "pull"]);

/**
 * Compile patch ops to a Mongo update (shared by `patch`/`patchMany`). With no computed `setExpr`
 * this is a classic update document; when a `setExpr` is present the whole update becomes an
 * aggregation pipeline whose single `$set` stage evaluates every field against the input document —
 * so derived fields see the pre-update record (snapshot semantics), matching SQL and the reference.
 *
 * `ttl` (the model's TTL fields) keeps their BSON date copies in step with the write. A `set` or `unset`
 * of one writes its copy in the same update. A value the server computes (`inc`, `mul`, `setExpr`, or a
 * `set` of the object holding the field) has the copy computed from it by a last pipeline stage: in the
 * same update where it is (or can be) a pipeline, else — with an array op beside it, kept in a classic
 * update — by `after`, a second update of the same documents. A computed patch compiles its array ops
 * into the pipeline's `$set` too, so it stays one atomic write.
 */
function compileMongoUpdate(
  ops: Record<string, PatchOp>,
  copies: readonly Copy[] = [],
  values: ValueVisitor<MongoExpr> = MONGO_VALUES,
  idFields: IdFields = NO_ID_FIELDS
): { update: object; after?: object[] } {
  const touched = copies.filter((copy) => Object.keys(ops).some((field) => overlaps(field, copy.path)));
  const computed = Object.values(ops).some((op) => op.kind === "setExpr");
  if (computed) return { update: touched.length ? [...pipelineUpdate(ops, values, idFields), copyStage(touched)] : pipelineUpdate(ops, values, idFields) };
  if (!touched.length) return { update: classicUpdate(ops) };
  const direct = touched.every((copy) =>
    Object.entries(ops).every(([field, op]) => !overlaps(field, copy.path) || (field === copy.path && (op.kind === "set" || op.kind === "unset")))
  );
  if (direct) {
    const update = classicUpdate(ops);
    for (const copy of touched) {
      const op = ops[copy.path]!;
      const value = op.kind === "set" ? copyValue(copy, op.value) : null;
      if (value !== null) (update.$set ??= {})[copyShadow(copy)] = value;
      else (update.$unset ??= {})[copyShadow(copy)] = "";
    }
    return { update };
  }
  if (!Object.values(ops).some((op) => ARRAY_OPS.has(op.kind))) return { update: [...pipelineUpdate(ops, values, idFields), copyStage(touched)] };
  return { update: classicUpdate(ops), after: [copyStage(touched)] };
}

/** Patch ops as a classic update document (`$set`, `$inc`, `$push`, …). */
function classicUpdate(ops: Record<string, PatchOp>): Record<string, Record<string, unknown>> {
  const update: Record<string, Record<string, unknown>> = {};
  const at = (operator: string): Record<string, unknown> => (update[operator] ??= {});
  for (const [field, op] of Object.entries(ops)) {
    switch (op.kind) {
      case "set":
        at("$set")[field] = op.value;
        break;
      case "unset":
        at("$unset")[field] = ""; // value ignored by convention
        break;
      case "inc":
        at("$inc")[field] = op.by;
        break;
      case "mul":
        at("$mul")[field] = op.by;
        break;
      case "push":
        at("$push")[field] = { $each: op.values };
        break;
      case "addToSet":
        at("$addToSet")[field] = { $each: op.values };
        break;
      case "pull":
        at("$pullAll")[field] = op.values;
        break;
      case "setExpr":
        break; // unreachable here (no computed op in this branch)
    }
  }
  return update;
}

/** The field paths a filter's conditions name outside its operators — what the server seeds an upsert from. */
function filterPaths(filter: MongoFilter): string[] {
  const paths: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === "$and" || key === "$or") walk(value);
      else if (!key.startsWith("$")) paths.push(key);
    }
  };
  walk(filter);
  return paths;
}

/**
 * Whether an identity stores the model's id as it is (`encode` and `decode` give it back unchanged), so
 * a value expression reads its key and reference fields as ids with no mapping. Asked of a sample id;
 * an `encode` that refuses it (an `ObjectId` of a non-hex string) maps.
 */
function keepsIds(identity: MongoIdentity): boolean {
  try {
    const sample = "keepsIds-probe";
    return identity.encode(sample) === sample && identity.decode(sample) === sample;
  } catch {
    return false;
  }
}

/** A model's reference fields, and how a computed id is written into one (`MongoIdentity.expressions.write`). */
interface IdFields {
  fields: ReadonlySet<string>;
  write(field: string, value: MongoExpr): MongoExpr;
}
const NO_ID_FIELDS: IdFields = { fields: new Set(), write: (_field, value) => value };

/** The field's pre-update value where it is an array, else [] (the reference's `asArray`). */
function asArrayExpr(field: string): object {
  return { $cond: [{ $isArray: `$${field}` }, `$${field}`, []] };
}

/** Patch ops as the stages of a pipeline update, every value evaluated against the document as it was. */
function pipelineUpdate(ops: Record<string, PatchOp>, values: ValueVisitor<MongoExpr>, idFields: IdFields = NO_ID_FIELDS): object[] {
  const setStage: Record<string, unknown> = {};
  const unsetFields: string[] = [];
  for (const [field, op] of Object.entries(ops)) {
    switch (op.kind) {
      case "set":
        setStage[field] = { $literal: op.value };
        break;
      case "setExpr":
        setStage[field] = idFields.fields.has(field) ? idFields.write(field, parseValue(op.value).compile(values)) : parseValue(op.value).compile(values);
        break;
      case "inc":
        setStage[field] = { $add: [{ $ifNull: [`$${field}`, 0] }, op.by] };
        break;
      case "mul":
        setStage[field] = { $multiply: [{ $ifNull: [`$${field}`, 0] }, op.by] };
        break;
      case "unset":
        unsetFields.push(field);
        break;
      // The array ops, as the reference applies them (`applyPatch`): over the pre-update array, a
      // missing or non-array value read as [], so they join a computed patch's single atomic `$set`.
      case "push":
        setStage[field] = { $concatArrays: [asArrayExpr(field), { $literal: op.values }] };
        break;
      case "addToSet":
        // In order, each value not already there (`$setUnion` would reorder).
        setStage[field] = {
          $reduce: {
            input: { $literal: op.values },
            initialValue: asArrayExpr(field),
            in: { $cond: [{ $in: ["$$this", "$$value"] }, "$$value", { $concatArrays: ["$$value", ["$$this"]] }] }
          }
        };
        break;
      case "pull":
        setStage[field] = { $filter: { input: asArrayExpr(field), cond: { $not: [{ $in: ["$$this", { $literal: op.values }] }] } } };
        break;
    }
  }
  const pipeline: object[] = [];
  if (Object.keys(setStage).length) pipeline.push({ $set: setStage });
  if (unsetFields.length) pipeline.push({ $unset: unsetFields });
  return pipeline;
}

// --- Aggregation ($group) compilation (ARCHITECTURE.md §11) ---------------------------------

const AGG_ACCUMULATOR: Record<Exclude<AggregateStage["op"], "count" | "countDistinct" | "minText" | "maxText" | "collect">, string> = {
  sum: "$sum",
  avg: "$avg",
  min: "$min",
  max: "$max"
};

/** The reductions whose answer holds values of the records. */
const TEXT_REDUCTIONS: ReadonlySet<AggregateStage["op"]> = new Set(["minText", "maxText", "collect", "countDistinct"] as const);

/** Leaves to memory what makes far more text for each document than there is of it (`swells`). */
function refuseSwelling(nodes: readonly ValueNode[], natives: NativeFields): void {
  if (swells(nodes.filter((node) => !["number", "boolean", "null"].includes(natives.kind(node) ?? "")))) {
    throw new NotPushable("Texts that grow far beyond the documents they are made of are computed in memory, where they are counted.");
  }
}

/** The `_id` of a `$group`: `null` for a global aggregate, the key expr for one key, else a sub-doc. */
function groupId(groupBy: ValueNode[], values: ValueVisitor<MongoExpr>): unknown {
  if (groupBy.length === 0) return null;
  if (groupBy.length === 1) return parseValue(groupBy[0]!).compile(values);
  // Without `$ifNull` a missing value and a null one would be two keys: a sub-document has the field or hasn't.
  return Object.fromEntries(groupBy.map((node, i) => [`g${i}`, { $ifNull: [parseValue(node).compile(values), null] }]));
}

/** Recover the group-key values (parallel to `groupBy`) from a `$group` document's `_id`. */
function keyOf(id: unknown, groupBy: ValueNode[]): JsonValue[] {
  if (groupBy.length === 0) return [];
  if (groupBy.length === 1) return [id as JsonValue];
  const obj = id as Record<string, JsonValue>;
  return groupBy.map((_, i) => obj[`g${i}`] as JsonValue);
}

/** The BSON types of a number (`$type` names; `$isNumber` needs MongoDB 4.4, `$type` 3.4). */
const BSON_NUMBERS = ["double", "int", "long", "decimal"];

/**
 * One `$group` accumulator: `count` → `{ $sum: 1 }`; the rest reduce a value (aggregation) expression.
 * `sum`/`avg`/`min`/`max` see the value only where it is a number, null otherwise: the reference ignores
 * every other value (aggregateReduce.ts), and `$min`/`$max` compare across BSON types instead (a string
 * outranks every number, so `$max` would return it, and `Number()` of it NaN). `$sum`/`$avg` already skip
 * non-numbers, a boolean included; the guard costs them nothing.
 */
/** The field paths a value expression reads. */
function valueFields(node: ValueNode): string[] {
  const paths: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (record.type === "field" && typeof record.path === "string") paths.push(record.path);
      else if (record.type !== "lit") Object.values(record).forEach(walk);
    }
  };
  walk(node);
  return paths;
}

/** Whether an aggregate reduces a bigint() field itself (`sum`/`min`/`max`), as a NumberLong. */
function bigintReduction(agg: AggregateStage, natives: NativeFields): boolean {
  return (agg.op === "sum" || agg.op === "min" || agg.op === "max") && agg.value?.type === "field" && natives.bigint(agg.value.path);
}

/**
 * The digits of what such a reduction came to. Mongo goes on in doubles where a sum is past 64 bits, and takes any value for
 * the least or greatest, one that is none of the field's (`heldKey`) as well: then it is worked out in memory, exactly.
 */
function reducedBigint(result: unknown): string {
  if (result === null || result === undefined) return "0";
  const isDouble = typeof result === "number" && !Number.isSafeInteger(result);
  const key = isDouble ? null : heldKey(result, bigintKeyOf);
  if (!isBigintKey(key)) throw new NotPushable("A reduction of bigint() values that Mongo gives no exact answer for.");
  return bigintOfKey(key).toString();
}

function aggregateAccumulator(agg: AggregateStage, values: ValueVisitor<MongoExpr>, natives: NativeFields = NO_NATIVES): Record<string, unknown> {
  if (agg.op === "count") return { $sum: 1 };
  // Over a bigint() field the NumberLong itself (`$avg` of longs is a double, as the reference's mean is).
  if (bigintReduction(agg, natives) || (agg.op === "avg" && agg.value?.type === "field" && natives.bigint(agg.value.path))) {
    return { [AGG_ACCUMULATOR[agg.op as "sum" | "avg" | "min" | "max"]]: `$${(agg.value as { path: string }).path}` };
  }
  // The key of a bigint() field, as one of several values: `$sum` leaves it out, for no number.
  if (agg.op !== "countDistinct" && agg.op !== "minText" && agg.op !== "maxText" && agg.op !== "collect" && givesKey(agg.value!, natives)) {
    throw new NotPushable("A reduction of bigint() fields among other values is computed in memory.");
  }
  const value = parseValue(agg.value!).compile(values);
  // countDistinct pushes down as `$addToSet` (server-side dedup); the client sizes the returned set.
  if (agg.op === "countDistinct") return { $addToSet: value };
  // Text only: Mongo's simple collation orders strings by code point, and `$min`/`$max` skip null.
  if (agg.op === "minText" || agg.op === "maxText") return { [agg.op === "minText" ? "$min" : "$max"]: { $cond: [{ $eq: [{ $type: value }, "string"] }, value, null] } };
  if (agg.op === "collect") return { $addToSet: value }; // ordered and filtered on the way out (`collectValues`)
  return { [AGG_ACCUMULATOR[agg.op]]: { $cond: [{ $in: [{ $type: value }, BSON_NUMBERS] }, value, null] } };
}

/** Aggregation comparison operators, used inside `$expr`. */
const MONGO_CMP: Record<Comparator, string> = {
  "=": "$eq",
  "!=": "$ne",
  ">": "$gt",
  "<": "$lt",
  ">=": "$gte",
  "<=": "$lte"
};

const ARITH_MONGO: Record<ArithOp, string> = {
  "+": "$add",
  "-": "$subtract",
  "*": "$multiply",
  "/": "$divide",
  "%": "$mod",
  "&": "$bitAnd",
  "|": "$bitOr",
  "^": "$bitXor"
};

type MongoExpr = unknown;

/** Whether an expression is a path, a constant, or a path with a constant in the place of null. */
function isShort(value: MongoExpr): boolean {
  if (typeof value !== "object" || value === null || "$literal" in value) return true;
  const parts = (value as { $ifNull?: unknown }).$ifNull;
  return Array.isArray(parts) && parts.every((part) => typeof part !== "object" || part === null);
}

/**
 * `make`'s expression over `values`, a computed one that it names more than once bound to a variable. Written out at each
 * place it would double, or worse, with every level it is nested in, and a few hundred bytes fill the command.
 */
function named(values: readonly MongoExpr[], make: (...names: MongoExpr[]) => MongoExpr): MongoExpr {
  const made = JSON.stringify(make(...values.map((value, i) => (isShort(value) ? value : `$$n${i}`))));
  const again = values.flatMap((_, i) => (made.split(`"$$n${i}"`).length > 2 ? [i] : []));
  const result = make(...values.map((value, i) => (again.includes(i) ? `$$n${i}` : value)));
  return again.length ? bound(Object.fromEntries(again.map((i) => [`n${i}`, values[i]])), result) : result;
}

/**
 * `body` with `vars`, none of which names another, bound in it. In a pipeline Mongo's optimizer goes twice through what a
 * `$let` binds, so that it takes twice as long for each `$let` in what the next one binds, and neither a time limit nor
 * `killOp` ends it: forty `lower()` in one another, 1.7 KB, held a server for good. A value with a `$let` in it is bound
 * by a `$map` over it alone, through which it goes once.
 */
function bound(vars: Record<string, MongoExpr>, body: MongoExpr): MongoExpr {
  const [plain, nested]: [string, MongoExpr][][] = [[], []];
  for (const entry of Object.entries(vars)) (holdsLet(entry[1]) ? nested : plain)!.push(entry);
  return nested!.reduceRight<MongoExpr>(
    (inner, [as, value]) => ({ $arrayElemAt: [{ $map: { input: [value], as, in: inner } }, 0] }),
    plain!.length ? { $let: { vars: Object.fromEntries(plain!), in: body } } : body
  );
}

/** By expression, whether there is a `$let` in it: asked of an operand again at each level it is nested in. */
const lets = new WeakMap<object, boolean>();

function holdsLet(expr: MongoExpr): boolean {
  if (typeof expr !== "object" || expr === null) return false;
  let known = lets.get(expr);
  if (known === undefined) lets.set(expr, (known = "$let" in expr || Object.values(expr).some(holdsLet)));
  return known;
}

/**
 * Compare two value expressions as the reference does (`compareJson`): two-valued, with a missing field
 * read as null. Bare aggregation comparisons don't: they order by BSON type, missing and null below
 * every number (so `$lte: ["$qty", "$min_qty"]` holds for a null `qty`), and `$eq` tells a missing field
 * from null (so `$eq: ["$x", null]` misses a document without `x`). Here `=`/`!=` read a missing side as
 * null (`$ifNull`) where both sides may be null, so null equals null; an ordering holds only between two
 * present values (`$gt: [v, null]` is false for null and for missing); and `<=`/`>=` also hold when both
 * sides are null. A side that can't be null (`nullability`, shared with the SQL compilers) is left bare.
 */
function compareValues(
  op: Comparator,
  left: ValueExpr,
  right: ValueExpr,
  values: ValueVisitor<MongoExpr> = MONGO_VALUES,
  natives: NativeFields = NO_NATIVES
): MongoExpr {
  const leftCan = nullability(nodeOf(left));
  const rightCan = nullability(nodeOf(right));
  const orNull = (value: MongoExpr) => ({ $ifNull: [value, null] });
  const bothNullable = leftCan !== "never" && rightCan !== "never";
  const sides = [left.compile(values), right.compile(values)];
  if (op === "=" || op === "!=") return { [MONGO_CMP[op]]: bothNullable ? sides.map(orNull) : sides };
  return named(sides, (l, r) => {
    const nullable = [...(leftCan === "never" ? [] : [l]), ...(rightCan === "never" ? [] : [r])];
    const present: MongoExpr[] = nullable.map((value) => ({ $gt: [value, null] }));
    present.push(...sameKind(natives, [left, l], [right, r]));
    const compared = { [MONGO_CMP[op]]: [l, r] };
    const ordered = present.length ? { $and: [...present, compared] } : compared;
    if (op === "<" || op === ">" || !bothNullable) return ordered;
    // Two arrays or objects have no order, equal ones included: where both may be one, only null is as good as itself.
    const composite = [left, right].every((side) => [undefined, "mixed"].includes(natives.kind(nodeOf(side), "null")));
    const none = composite ? { $and: [l, r].map((value) => ({ $eq: [orNull(value), null] })) } : { $eq: [orNull(l), orNull(r)] };
    return { $or: [none, ordered] };
  });
}

/** Whether `value` is of a kind that has an order: an array or an object has none. */
const isKind = (value: MongoExpr, kind: ValueKind): MongoExpr =>
  kind === "number" ? { $in: [{ $type: value }, BSON_NUMBERS] } : { $eq: [{ $type: value }, kind === "text" ? "string" : "bool"] };

/**
 * What an ordering of two values has to be sure of besides: that they are of one kind. Mongo orders any value
 * against any other by its BSON type, each text above every number, where the reference orders neither. Nothing
 * where the declared types say so already, or aren't given.
 */
function sameKind(natives: NativeFields, ...sides: ReadonlyArray<[ValueExpr, MongoExpr]>): MongoExpr[] {
  const kinds = new Set<ValueKind>();
  const unknown: MongoExpr[] = [];
  for (const [expr, value] of sides) {
    const kind = natives.kind(nodeOf(expr), "null");
    if (kind === "null") return []; // no order either way, which the test for a value says
    if (kind === undefined || kind === "mixed") unknown.push(value);
    else kinds.add(kind);
  }
  if (kinds.size > 1) return [{ $literal: false }];
  if (kinds.size) return unknown.map((value) => isKind(value, [...kinds][0]!));
  return [{ $or: (["number", "text", "boolean"] as const).map((kind) => ({ $and: unknown.map((value) => isKind(value, kind)) })) }];
}

/**
 * Whether a value expression reads no field: such a one is worked out here. Mongo works out what it finds to be
 * constant while it plans the query, down to branches that would never be taken, and fails the command over `$trim`
 * of a number there. It finds more than these (`$or` of true and a field), so what is tested for its type is also
 * converted to it (`asText`, `asNumber`).
 */
const isConstant = (expr: ValueExpr): boolean => valueFields(nodeOf(expr)).length === 0;
const workedOut = (node: ValueNode): MongoExpr => ({ $literal: parseValue(node).evaluate({}) });

const asText = (value: MongoExpr): MongoExpr => ({ $convert: { input: value, to: "string", onError: "", onNull: "" } });
const asNumber = (value: MongoExpr): MongoExpr => ({ $convert: { input: value, to: "double", onError: 0, onNull: 0 } });

/** The white space `Number()` takes off a text. `$trim` alone takes U+0000 too, by which a stored key begins (`core/bigint.ts`). */
const BLANKS = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/**
 * `value`, of any type, as the reference reads an operand of arithmetic: a text is the number it spells, true is 1,
 * and what is no number is 0, where Mongo's operators fail the command over one document that holds it. (Only a text
 * in hexadecimal, octal or binary, and an array of one number, are 0 here and that number there.)
 */
function numberFrom(value: MongoExpr): MongoExpr {
  const trimmed = { $trim: { input: asText("$$v"), chars: BLANKS } };
  const spelled = { $and: [isKind("$$v", "text"), { $regexMatch: { input: trimmed, regex: NUMERIC_TEXT_SOURCE } }] };
  return bound({ v: value }, {
    $switch: {
      branches: [
        { case: isKind("$$v", "number"), then: "$$v" },
        { case: { $eq: ["$$v", true] }, then: 1 },
        { case: spelled, then: { $convert: { input: trimmed, to: "double", onError: 0 } } }
      ],
      default: 0
    }
  });
}

/**
 * `value`, of any type, as the reference joins it to a text (`String()`, and "" for null), where `$concat` takes
 * nothing but text. A whole number is converted as one: a double prints as `1e+16`. An array is its elements with
 * commas between them (`nested`: not of one inside it).
 */
function textFrom(value: MongoExpr, nested = false): MongoExpr {
  const whole = { $and: [{ $eq: ["$$v", { $trunc: asNumber("$$v") }] }, { $lte: [{ $abs: asNumber("$$v") }, Number.MAX_SAFE_INTEGER] }] };
  const fraction = { $cond: [{ $eq: [{ $type: "$$v" }, "double"] }, doubleText(asNumber("$$v")), { $toString: "$$v" }] };
  const join = () => {
    const element = { $concat: [{ $cond: [{ $eq: ["$$this", 0] }, "", ","] }, textFrom({ $arrayElemAt: ["$$v", "$$this"] }, true)] };
    const size = { $size: { $cond: [{ $isArray: "$$v" }, "$$v", []] } };
    return { $reduce: { input: { $range: [0, size] }, initialValue: "", in: { $concat: ["$$value", element] } } };
  };
  return bound({ v: value }, {
    $switch: {
      branches: [
        { case: isKind("$$v", "text"), then: "$$v" },
        {
          case: isKind("$$v", "number"),
          then: { $cond: [whole, { $toString: { $convert: { input: "$$v", to: "long", onError: 0 } } }, fraction] }
        },
        { case: isKind("$$v", "boolean"), then: { $toString: "$$v" } },
        { case: { $eq: [{ $type: "$$v" }, "object"] }, then: "[object Object]" },
        ...(nested ? [] : [{ case: { $isArray: "$$v" }, then: join() }])
      ],
      default: asText("$$v")
    }
  });
}

/**
 * A stored date (epoch ms) as the BSON date Mongo's date operators take. The driver writes a whole number
 * that fits in 32 bits as an int — every date within ±24.8 days of 1970-01-01 — and `$toDate` refuses an
 * int ("Unsupported conversion from int to date"), failing the whole command over one such document; so
 * a long first, which takes an int, long, double or decimal (truncating a fraction toward zero, as a
 * JS Date does) and passes null and missing through. Through a double, as the reference reads the value with
 * `Number()` — text trimmed, empty text as 0, a string "1.5" or "1e3" converts to a double but not straight to a long — and with
 * `$convert`'s `onError: null` rather than `$toLong`, which fails the whole command on a value it can't
 * convert (text, say, or a double past the long range): the reference reads such a value as no date,
 * and gives null.
 */
function toMongoDate(value: MongoExpr, kind: ValueKind | undefined): MongoExpr {
  // `Number()` trims whitespace and reads empty text as 0; `$convert` refuses both.
  const read = named([value], (v) => {
    const trimmed = { $trim: { input: kind === "text" ? v : asText(v) } };
    return { $cond: [{ $eq: [{ $type: v }, "string"] }, { $cond: [{ $eq: [trimmed, ""] }, 0, trimmed] }, v] };
  });
  const spelled = kind === undefined || kind === "text" || kind === "mixed";
  const double = { $convert: { input: spelled ? read : value, to: "double", onError: null, onNull: null } };
  return { $toDate: { $convert: { input: double, to: "long", onError: null, onNull: null } } };
}

/**
 * A number as a signed 64-bit integer, truncated toward zero, for Mongo's bitwise operators: one past the range wraps
 * around, as the reference's does. `$toLong` would fail the command there, and Mongo comes to an `$or` before the other
 * conditions of an `$and`: the failure would tell of a record an access policy hides.
 */
function toLong(computed: MongoExpr): MongoExpr {
  return named([computed], wrappedLong);
}

function wrappedLong(value: MongoExpr): MongoExpr {
  const turn = 2 ** 64;
  const rest = { $mod: [{ $trunc: value }, turn] };
  const wrapped = {
    $switch: {
      branches: [
        { case: { $gte: [rest, turn / 2] }, then: { $subtract: [rest, turn] } },
        { case: { $lt: [rest, -turn / 2] }, then: { $add: [rest, turn] } }
      ],
      default: rest
    }
  };
  return { $convert: { input: { $trunc: value }, to: "long", onError: { $convert: { input: wrapped, to: "long", onError: 0 } } } };
}

/**
 * A number held as a double, as JavaScript writes it. Mongo writes the same digits, but turns to an exponent from 1e16
 * and below 1e-4, where JavaScript does from 1e21 and below 1e-6, and writes that with two digits.
 */
function doubleText(value: MongoExpr): MongoExpr {
  const size = { $abs: value };
  const part = (i: number): MongoExpr => ({ $arrayElemAt: [{ $split: ["$$written", "e"] }, i] });
  const digits = { $replaceAll: { input: part(0), find: ".", replacement: "" } };
  const exponent = { $abs: { $toInt: part(1) } };
  const zeros = (count: MongoExpr): MongoExpr => ({ $substrCP: ["0".repeat(21), 0, count] });
  const from = (low: number, high: number): MongoExpr => ({ $and: [{ $gte: [size, low] }, { $lt: [size, high] }] });
  const text = {
    $switch: {
      branches: [
        { case: { $eq: [size, 0] }, then: "0" },
        { case: from(1e16, 1e21), then: { $concat: [digits, zeros({ $subtract: [{ $add: [exponent, 1] }, { $strLenCP: digits }] })] } },
        { case: from(1e-6, 1e-4), then: { $concat: ["0.", zeros({ $subtract: [exponent, 1] }), digits] } }
      ],
      default: { $replaceAll: { input: "$$written", find: "e-0", replacement: "e-" } }
    }
  };
  return bound({ written: { $toString: size } }, { $concat: [{ $cond: [{ $lt: [value, 0] }, "-", ""] }, text] });
}

/** The tokens `dateToString` writes (`formatDate`), as what a date operator gives and the digits it is written with. */
const DATE_TOKENS: Record<string, [operator: string, width: number]> = {
  "%Y": ["$year", 4],
  "%m": ["$month", 2],
  "%d": ["$dayOfMonth", 2],
  "%H": ["$hour", 2],
  "%M": ["$minute", 2],
  "%S": ["$second", 2]
};

/** From the first day of the year 1 to the last but one of 9999: `$dateToString` writes these dates, in every timezone. */
const WRITABLE_DATES = [new Date(-62_135_596_800_000), new Date(253_402_214_400_000)] as const;

/**
 * A date in a format. `$dateToString` fails the command over a year past 9999 or before 0: there each part is written by
 * itself, as the reference does.
 */
function dateText(format: string, date: MongoExpr, timezone: string | undefined): MongoExpr {
  const at = { date: "$$date", ...(timezone ? { timezone: mongoTimezone(timezone) } : {}) };
  const [first, last] = WRITABLE_DATES;
  const writable = { $or: [{ $eq: ["$$date", null] }, { $and: [{ $gte: ["$$date", first] }, { $lt: ["$$date", last] }] }] };
  const pieces = format.split(/(%[%YmdHMS])/).filter(Boolean);
  const parts = pieces.map((piece): MongoExpr => {
    const token = DATE_TOKENS[piece];
    if (!token) return { $literal: piece === "%%" ? "%" : piece };
    const [operator, width] = token;
    const digits = { $ifNull: [{ $toString: { [operator]: at } }, ""] }; // no date is none of these: see `isConstant`
    return { $concat: [{ $substrCP: ["0".repeat(width), 0, { $max: [0, { $subtract: [width, { $strLenCP: digits }] }] }] }, digits] };
  });
  // A letter the reference doesn't know stays as it is; Mongo refuses some, and has a meaning for others.
  const known = pieces.map((piece) => (DATE_TOKENS[piece] || piece === "%%" ? piece : piece.replaceAll("%", "%%"))).join("");
  const native = { $dateToString: { format: textArgument(known), ...at } };
  return bound({ date }, { $cond: [writable, native, { $concat: parts }] });
}

/** Whether `node` may give the stored key of a bigint() or decimal() field, itself or as one of several values. */
function givesKey(node: ValueNode, natives: NativeFields): boolean {
  const gives = (value: ValueNode): boolean => givesKey(value, natives);
  switch (node.type) {
    case "field":
      return natives.bigint(node.path) || natives.decimal(node.path) !== undefined;
    case "coalesce":
      return node.operands.some(gives);
    case "cond":
      return gives(node.then) || gives(node.otherwise);
    case "switch":
      return gives(node.otherwise) || node.branches.some((branch) => gives(branch.then));
    default:
      return false;
  }
}

/** A timezone by the name Mongo knows it by: it tells `europe/berlin` from `Europe/Berlin`, the reference doesn't. */
const mongoTimezone = (timezone: string): MongoExpr => textArgument(timezoneName(timezone) ?? timezone);

/** The format or timezone of a date operator. Mongo takes an expression there: a text starting with `$` would read the field it names. */
const textArgument = (text: string): MongoExpr => (text.startsWith("$") ? { $literal: text } : text);

/**
 * Whole-value equality with an array: `$eq` matches a stored array equal to it and also one holding it as
 * an element (`[[1, 2], 3]` for `[1, 2]`), where the reference compares the whole value. `$eq` narrows (and
 * can use an index); the `$expr` keeps only the whole match.
 */
function wholeEq(prop: string, value: unknown[]): MongoFilter {
  return { $and: [{ [prop]: { $eq: value } }, { $expr: { $eq: ["$" + prop, { $literal: value }] } }] };
}

/**
 * Compiles value expressions to MongoDB aggregation expressions (ARCHITECTURE.md §11), for a model with
 * `identity` and the reference fields `refs`. `field("uuid")` reads the identity's key field, and the key
 * and the reference fields read as the model's ids through the identity's `expressions`.
 */
function mongoValues(identity: MongoIdentity = UUID_IDENTITY, refs: ReadonlySet<string> = new Set(), natives: NativeFields = NO_NATIVES): ValueVisitor<MongoExpr> {
  // The default identity stores the model's id as it is; another maps it through its `expressions`.
  const mapped = identity !== UUID_IDENTITY && !keepsIds(identity);
  const read = (path: string, stored: string): MongoExpr => {
    if (!mapped) return stored;
    if (!identity.expressions) {
      throw new Error(
        `A value expression over "${path}" needs this MongoIdentity's mapping as aggregation expressions: its encode/decode are JavaScript, ` +
          "which the server can't run. Give the identity `expressions: { read, write }` (objectIdIdentity has them), or filter on the field directly."
      );
    }
    return identity.expressions.read(stored);
  };
  /** An operand that is computed with. A bigint() or decimal() field compiles to its stored key, for a comparison. */
  const computed = (operand: ValueExpr): MongoExpr => {
    if (givesKey(nodeOf(operand), natives)) {
      throw new NotPushable("Text computed from a bigint() or decimal() field is computed in memory.");
    }
    return operand.compile(values);
  };
  const keyed = (node: ValueNode): node is Extract<ValueNode, { type: "field" }> => node.type === "field" && givesKey(node, natives);
  /** An operand with the number a bigint() or decimal() field holds in the place of its key. */
  const unkeyed = (operand: ValueExpr): MongoExpr => {
    const node = nodeOf(operand);
    return keyed(node) ? { $convert: { input: "$" + node.path, to: "double", onError: null, onNull: null } } : computed(operand);
  };
  /** The kind of value `unkeyed` gives; `known` where no types are declared. */
  const kindOf = (operand: ValueExpr, known: ValueKind): ValueKind | undefined => {
    const node = nodeOf(operand);
    return keyed(node) ? "number" : natives.kind(node, known);
  };
  /** An operand of arithmetic, a number: null and a missing field are 0, as the reference coerces them (`num()`). */
  const numberOf = (operand: ValueExpr): MongoExpr => {
    if (isConstant(operand)) return { $literal: add(operand).evaluate({}) };
    const node = nodeOf(operand);
    const kind = kindOf(operand, "number");
    if (kind === "number" || kind === "null") return { $ifNull: [unkeyed(operand), 0] };
    // What is known to be none isn't read here at all: `Number()` finds one in more texts than Mongo does.
    if (kind === "text" || kind === "mixed" || (node.type === "field" && natives.array(node.path))) throw new NotPushable("Mongo computes with numbers alone.");
    return numberFrom(computed(operand));
  };
  /** An operand of a bitwise operator, which takes 64-bit integers alone. */
  const integerOf = (operand: ValueExpr): MongoExpr => {
    const node = nodeOf(operand);
    return node.type === "field" && natives.bigint(node.path) ? { $toLong: { $ifNull: [`$${node.path}`, 0] } } : toLong(numberOf(operand));
  };
  /** An operand of a concatenation, a text: null and a missing field are "". */
  const textOf = (operand: ValueExpr): MongoExpr => {
    if (isConstant(operand)) return { $literal: concat(operand).evaluate({}) };
    const node = nodeOf(operand);
    const kind = natives.kind(node, "text");
    if (kind === "text" || kind === "null") return { $ifNull: [computed(operand), ""] };
    // Servers print a fraction each in their own way, and `textFrom` joins no array inside another.
    const whole = node.type === "field" ? natives.whole(node.path) : node.type === "datepart" || (node.type === "fn" && node.fn === "length");
    if ((kind === "number" && !whole) || (node.type === "field" && natives.array(node.path))) {
      throw new NotPushable("Mongo writes a fraction, and an array, in another way than the reference.");
    }
    return textFrom(computed(operand));
  };
  /** An operand as a date: none, for a number no JavaScript Date reaches. */
  const dateOf = (operand: ValueExpr): MongoExpr => {
    const node = nodeOf(operand);
    const date = toMongoDate(unkeyed(operand), kindOf(operand, "text"));
    if (!natives.declared || (node.type === "field" && natives.type(node.path) === "date")) return date;
    const reached = { $and: [{ $gte: ["$$date", new Date(-MAX_DATE)] }, { $lte: ["$$date", new Date(MAX_DATE)] }] };
    return bound({ date }, { $cond: [reached, "$$date", null] });
  };
  const values: ValueVisitor<MongoExpr> = {
    field: (path) => {
      fieldPath(path);
      if (path === "uuid") return read(path, `$${identity.field}`);
      if (natives.bigint(path)) return bigintKeyExpr(`$${path}`);
      if (natives.decimal(path)) return decimalKeyExpr(`$${path}`, natives.decimal(path)!);
      return refs.has(path) ? read(path, `$${path}`) : `$${path}`;
    },
    lit: (value) => ({ $literal: value }),
    arith: (op, operands) => {
      if (operands.every(isConstant)) return workedOut({ type: "arith", op, operands: operands.map((operand) => nodeOf(operand)) });
      if (op === "&" || op === "|" || op === "^") return { [ARITH_MONGO[op]]: operands.map(integerOf) };
      // Each coerced to a number: a bare `$add` is null if any operand is, and fails over a text.
      const parts = operands.map(numberOf);
      if ((op === "/" || op === "%") && parts.length === 2) {
        // Reference returns 0 for a zero divisor; a bare `$divide`/`$mod` *aborts the whole aggregation*
        // on a 0 divisor. Guard with `$cond` for exact parity and no crash. (The divisor is guarded once more by
        // itself: one that Mongo finds to be constant is divided by while it plans, see `isConstant`.)
        return named(parts, (a, b) => {
          const isZero = { $eq: [b, 0] };
          return { $cond: [isZero, 0, { [ARITH_MONGO[op]]: [a, { $cond: [isZero, 1, b] }] }] };
        });
      }
      return { [ARITH_MONGO[op]]: parts };
    },
    neg: (operand) => ({ $multiply: [numberOf(operand), -1] }),
    concat: (operands) => ({ $concat: operands.map(textOf) }),
    coalesce: (operands) => {
      // $ifNull is binary; fold right so coalesce(a, b, c) -> $ifNull[a, $ifNull[b, c]].
      const compiled = operands.map((operand) => operand.compile(values));
      return compiled.reduceRight((rest, head) => ({ $ifNull: [head, rest] }));
    },
    datepart: (part, operand, timezone) => {
      // Stored as epoch ms → a Date (`toMongoDate`); the date operators default to UTC, and Mongo's
      // 1-based $month and 1–7 $dayOfWeek already match the in-memory reference. A timezone is passed
      // through to the operator's `{ date, timezone }` form (Mongo evaluates the offset, DST-aware).
      if (isConstant(operand)) return workedOut({ type: "datepart", part, operand: nodeOf(operand), timezone });
      const date = dateOf(operand);
      return { [MONGO_DATE_OP[part]]: timezone ? { date, timezone: mongoTimezone(timezone) } : date };
    },
    datestring: (format, operand, timezone) => {
      if (isConstant(operand)) return workedOut({ type: "datestring", format, operand: nodeOf(operand), timezone });
      const date = dateOf(operand);
      if (natives.declared) return dateText(format, date, timezone);
      return { $dateToString: { format: textArgument(format), date, ...(timezone ? { timezone: mongoTimezone(timezone) } : {}) } };
    },
    fn: (name, operand, args) => {
      if (isConstant(operand)) return { $literal: applyFn(name, operand.evaluate({}), args) };
      if (name === "fold" || name === "md5") throw new NotPushable(`${name}() has no Mongo operator.`);
      const reads = name === "toNumber" || name === "toInt";
      const isText = (reads ? kindOf(operand, "text") : natives.kind(nodeOf(operand), "text")) === "text";
      return named([reads ? unkeyed(operand) : computed(operand)], (value) => {
        const text = isText ? value : asText(value);
        const isString = { $eq: [{ $type: value }, "string"] };
        // Code points, as the reference counts them (`$strLenCP`, `$substrCP`); `$replaceAll` is exact.
        if (name === "length") return { $cond: [isString, { $strLenCP: text }, null] };
        if (name === "substr") {
          const start = Number(args[0]);
          const count = args[1] === undefined ? { $max: [{ $subtract: [{ $strLenCP: text }, start] }, 0] } : Number(args[1]);
          return { $cond: [isString, { $substrCP: [text, start, count] }, null] };
        }
        if (name === "replaceAll") {
          const replaced = { $replaceAll: { input: text, find: { $literal: args[0] }, replacement: { $literal: args[1] } } };
          return { $cond: [isString, replaced, null] };
        }
        if (name === "lower" || name === "upper") {
          // `$toLower`/`$toUpper` fold ASCII letters only, as the reference does; anything but text is null.
          return { $cond: [isString, { [name === "lower" ? "$toLower" : "$toUpper"]: text }, null] };
        }
        // Numbers as they are; text only where it reads strictly as a number (`NUMERIC_TEXT`), so `$convert`
        // never sees what it would read differently from the reference (" 12", "0x1f", "Infinity").
        const number = {
          $switch: {
            branches: [
              {
                case: { $in: [{ $type: value }, ["double", "int", "long", "decimal"]] },
                then: { $convert: { input: value, to: "double", onError: null } }
              },
              // `onError`: text out of double range ("1e400") would otherwise fail the whole query.
              {
                case: { $and: [isString, { $regexMatch: { input: text, regex: NUMERIC_TEXT_SOURCE } }] },
                then: { $convert: { input: value, to: "double", onError: null } }
              }
            ],
            default: null
          }
        };
        return name === "toInt" ? { $add: [{ $trunc: number }, 0] } : number;
      });
    },
    vcompare: (op, left, right) => compareValues(op, left, right, values, natives),
    vand: (operands) => ({ $and: operands.map((operand) => operand.compile(values)) }),
    vor: (operands) => ({ $or: operands.map((operand) => operand.compile(values)) }),
    vnot: (operand) => ({ $not: [operand.compile(values)] }),
    cond: (test, then, otherwise) => ({
      $cond: [test.compile(values), then.compile(values), otherwise.compile(values)]
    }),
    switch: (branches, otherwise) => ({
      $switch: {
        branches: branches.map((branch) => ({
          case: branch.when.compile(values),
          then: branch.then.compile(values)
        })),
        default: otherwise.compile(values)
      }
    })
  };
  return values;
}

const MONGO_VALUES = mongoValues();

const MONGO_DATE_OP: Record<DatePart, string> = {
  year: "$year",
  month: "$month",
  dayOfMonth: "$dayOfMonth",
  dayOfWeek: "$dayOfWeek",
  hour: "$hour",
  minute: "$minute",
  second: "$second"
};
