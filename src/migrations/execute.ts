/**
 * The reference executor: what every migration operation *means*, expressed against nothing but the
 * `Backend` interface (ARCHITECTURE.md §11).
 *
 * This table is the specification. A backend that can do better implements `lowerMigrationOp` and the
 * runner prefers it, but the result must be the record set this produces — a native lowering changes
 * the cost, never the effect. Because it needs only `query`/`save`/`persist`, it works on every store,
 * including the schemaless ones where a SQL-shaped migration would silently do nothing at all. (With
 * `queueRewrite` as well, the application can go on writing beside it: `rewrite`.)
 *
 * Three invariants:
 *
 *  1. **Every `save` carries an explicit `dirty` array.** Without one, `MongoBackend.persist` writes
 *     `$set: <whole record>` and an absent key simply keeps its stored value — so a save-based
 *     `dropField` would succeed on four backends and silently no-op on Mongo.
 *  2. **That array always includes `uuid`.** Belt and braces around the empty-`$set` shape.
 *  3. **A generic pass never writes a schema-aware backend a model it hasn't registered.** A SQL
 *     backend derives its column list from `registerModel`; writing before that lands the whole record
 *     in the JSON overflow while the typed columns keep pre-migration values, so a get-by-uuid reads
 *     correctly and a filtered query does not — a divergence §11 forbids.
 */
import type { Backend, FieldSpec, IndexSpec, MultiPatchingBackend, PatchOp, Rewritten } from "../core/Backend.ts";
import { isMigrationLowering, isModelProbing, isMultiPatching, isProvisionWarning, isRewriting, isSchemaAware } from "../core/Backend.ts";
import { UniqueConstraintError, uniqueKey, uniqueKeySpec, type UniqueKeySpec } from "../backends/util/unique.ts";
import type { Context, JsonObject, JsonValue } from "../core/types.ts";
import { TOMBSTONE_FIELD } from "../core/types.ts";
import { copyStored } from "../core/copy.ts";
import { decimalSpec } from "../core/decimal.ts";
import { sameValue } from "../repository/patch.ts";
import { MigrationNotSupportedError, SchemaUnknownError } from "./errors.ts";
import { everything, pageByUuid } from "./paging.ts";
import { cloneValue, coerce, fitsStored } from "./coerce.ts";
import { ObjectRepositoryError } from "../core/errors.ts";
import { unchanged, valueAt } from "../backends/util/unchanged.ts";
import { batches, bytesOf } from "../backends/util/batches.ts";
import { and, between, eq, inList } from "../expressions/builders.ts";
import { parse } from "../expressions/parse.ts";
import { TextMap } from "../expressions/textKeys.ts";
import { cmp, field as fieldOf, lit, switchExpr, type ValueExpr } from "../expressions/values.ts";
import {
  applyDerived,
  derivedFields,
  derivedFieldsOf,
  derivedTouched,
  withDerivedFields,
  type DerivedField
} from "../repository/derived.ts";
import type { MigrationOp, MigrationProgress, Phase, RecordTransform, StoredType } from "./types.ts";

export interface ExecuteOptions {
  ctx: Context;
  batchSize: number;
  /** Which migration and phase this op belongs to — carried through purely for progress reporting. */
  migration: string;
  phase: Phase;
  /** Field/index layout per model, so a schema-aware backend is registered before it is written. */
  models: Record<string, { fields: FieldSpec[]; indexes: IndexSpec[] }>;
  transforms: Record<string, RecordTransform>;
  onProgress?: (progress: MigrationProgress) => void;
  /** Reported in `MigrationNotSupportedError`, purely for the message. */
  backendName?: string;
  /** Resume a record pass after this uuid: an interrupted run's last persisted page. */
  after?: string | null;
  /**
   * Called with a page's last uuid once its writes are queued and before they are persisted, so the
   * runner can queue a resume marker that lands in the same flush as the page it describes.
   */
  checkpoint?: (cursor: string) => void | Promise<void>;
  /** Called after each persisted page — the runner renews its lease here. */
  heartbeat?: () => Promise<void>;
  /**
   * Called before anything of a page is written: the runner proves it still holds its lease. Renewing
   * only after the write would let a runner that stalled past its lease write over its successor's work.
   */
  holdLease?: () => Promise<void>;
  /**
   * Unique indexes (`model\0name`) an op of this run has already built. A pass keeps enforcing these:
   * they exist on the store, and every store but the reference would refuse a duplicate anyway.
   */
  built?: ReadonlySet<string>;
  /**
   * Called before a page's writes are queued, with the cursor it starts after and its last uuid. The
   * runner records the page as in flight here when the store can't persist it with its marker.
   */
  beforePage?: (after: string | null, through: string) => Promise<void>;
  /** Collects the models a pass registered with a reduced index set, so the runner can restore them. */
  registered?: Set<string>;
  /**
   * Each field's type right after this op, as the runner works it out from the application's layout by
   * undoing every op of the run still to come, later migrations' among them. The layout alone is the shape
   * after all of them: it can give a field its later type, name one a later step adds, or omit one a later
   * step renames away.
   */
  typesAfter?: ReadonlyMap<string, string>;
  /**
   * The model's indexes as they stand at this op, where the runner worked them out: the layout's, less
   * every index a later op adds or drops (which would otherwise be built before its step).
   */
  indexesNow?: readonly IndexSpec[];
}

/** How many records an op rewrote. */
export interface OpResult {
  rows: number;
}

/**
 * Apply one operation using only the portable `Backend` surface.
 *
 * Every op but `transform` and a retype to `json` is idempotent: re-running a completed pass is a no-op
 * (see `reappliesSafely`). The other two need not be (`price * 100`; JSON text quoted again), so an
 * interrupted pass resumes from its last persisted page (`after`) instead of starting over.
 */
/**
 * Whether applying `op` to a record that already has it applied leaves the record as it is. A transform
 * is arbitrary code. A retype to `json` stores the value's JSON text, and can't tell text it already
 * encoded from text it hasn't: applied twice, `"abc"` becomes `"\"abc\""`.
 */
export function reappliesSafely(op: MigrationOp): boolean {
  if (op.kind === "transform") return false;
  if (op.kind === "retypeField") return !(op.to === "json" && op.from !== "json");
  return true;
}

export async function applyOp(backend: Backend, op: MigrationOp, options: ExecuteOptions): Promise<OpResult> {
  switch (op.kind) {
    case "createModel":
      // The model as this step makes it, which a document store takes for all there is of one that is defined already.
      options.registered?.add(op.model);
      await register(backend, op.model, op.fields, op.indexes ?? []);
      return { rows: 0 };

    case "dropModel": {
      let rows = 0;
      for await (const page of pageByUuid(
        backend,
        op.model,
        everything(),
        options.batchSize,
        options.ctx,
        options.after ?? null
      )) {
        await options.holdLease?.(); // before anything is queued: a fallback claim persists
        for (const row of page.rows) backend.remove(op.model, row, options.ctx);
        await flushPage(backend, options, page.cursor);
        rows += page.rows.length;
        report(options, op, rows);
      }
      return { rows };
    }

    case "addField":
      // Without a fill there is nothing to write: an absent field already reads as absent everywhere.
      if (op.fill === undefined) return { rows: 0 };
      // A stored null is unset, as SQL's `WHERE col IS NULL` has it: filled like an absent field.
      return rewrite(backend, op, options, [op.field], (record) => {
        if (record[op.field] != null) return null;
        return { ...record, [op.field]: coerce(cloneValue(op.fill as JsonValue), op.type) };
      });

    case "dropField":
      return rewrite(backend, op, options, [op.field], (record) => {
        if (!(op.field in record)) return null;
        const next = { ...record };
        delete next[op.field];
        return next;
      });

    case "copyField":
      // Null and absent are one state, as in a SQL column (`IS NULL`): a null target is unset and gets
      // the copy, and a null source is nothing to copy.
      return rewrite(backend, op, options, [op.to], (record) => {
        if (!op.overwrite && record[op.to] != null) return null;
        if (record[op.from] == null) {
          if (!op.exact || record[op.to] === undefined) return null;
          const next = { ...record };
          delete next[op.to]; // an older build cleared the source: the copy is cleared with it
          return next;
        }
        return { ...record, [op.to]: coerce(cloneValue(record[op.from] as JsonValue), op.type) };
      });

    case "renameField": {
      const moved = await rewrite(backend, op, options, [op.from, op.to], (record) => {
        if (record[op.from] === undefined) return null;
        if (record[op.from] === null) {
          // Unset, as a NULL column is: the old key goes, and nothing is carried to the new one.
          const next = { ...record };
          delete next[op.from];
          return next;
        }
        const next = { ...record, [op.to]: coerce(cloneValue(record[op.from] as JsonValue), op.type) };
        delete next[op.from];
        return next;
      });
      // On a table the old field is also a column, which a field added later under that name would be put in.
      if (isColumnar(backend) && isMigrationLowering(backend)) await backend.lowerMigrationOp({ kind: "dropField", model: op.model, field: op.from }, options.ctx);
      return moved;
    }

    case "retypeField": {
      // Registered under the new type, a store that holds it in a type of its driver's reads the old value as the new
      // one: it is written all the same, or it stays the number of the old type.
      const native = (op.to === "bigint" || decimalSpec(op.to) !== null) && isSchemaAware(backend) && !isColumnar(backend);
      return rewrite(backend, op, options, [op.field], (record) => {
        const value = record[op.field];
        if (value === undefined || value === null) return null;
        const converted = coerce(value, op.to, op.from);
        return converted === value && !native ? null : { ...record, [op.field]: converted };
      });
    }

    case "transform": {
      const transform = options.transforms[op.transform];
      if (!transform) {
        throw new Error(
          `Migration references transform "${op.transform}", which is not in the migration's \`transforms\` map.`
        );
      }
      return rewrite(backend, op, options, op.fields, (record) => transform(record, op.model), op.where);
    }

    case "addIndex":
    case "dropIndex": {
      // Index maintenance is schema, not data: register the model with the index added or removed
      // and let the backend reconcile. A store whose registration only ever adds indexes has to lower
      // `dropIndex` natively; registration alone would leave the index — and its constraint — in place.
      if (!isSchemaAware(backend)) return { rows: 0 };
      const schema = options.models[op.model];
      const named = op.kind === "addIndex" ? op.index.name : op.index;
      if (!schema) {
        // A document store needs no field layout: change this one index against the ones the model is
        // registered with. A columnar store would provision from the layout, so there it must be known.
        if (backend.columnar) throw new SchemaUnknownError(op.model);
        const kept = (backend.registeredIndexes?.(op.model) ?? []).filter((index) => index.name !== named);
        await register(backend, op.model, [], op.kind === "addIndex" ? [...kept, op.index] : kept);
        return { rows: 0 };
      }
      const kept = standing(options.indexesNow ?? schema.indexes, op.model, options).filter((index) => index.name !== named);
      options.registered?.add(op.model);
      const added = op.kind === "addIndex" ? [op.index] : [];
      await register(backend, op.model, withDerivedFields(await fieldsNow(backend, op.model, options, []), added), [...kept, ...added]);
      return { rows: 0 };
    }

    case "fillIndex": {
      if (isMultiPatching(backend)) return fillIndex(backend, op, options);
      const kept = derivedFieldsOf(op.index);
      return rewrite(backend, op, options, kept.map((field) => field.name), (record) => {
        const next = { ...record };
        for (const field of kept) applyDerived(next, field);
        return staleCopies(kept, record).length ? next : null;
      });
    }

    case "rawSql":
      throw new MigrationNotSupportedError(op, options.backendName ?? "the portable executor");
  }
}

/** The copies of `kept` that aren't what `record`'s values give, with what they should be. */
function staleCopies(kept: readonly DerivedField[], record: Readonly<JsonObject>): Array<{ field: DerivedField; copy: JsonValue }> {
  return kept
    .map((field) => ({ field, copy: field.compute(record) }))
    .filter(({ field, copy }) => JSON.stringify(copy) !== JSON.stringify(record[field.name] ?? null));
}

/** How many bytes one write of a fill carries, the values and their copies: well inside the 16 MB of a Mongo command. */
const FILL_BYTES = 8_000_000;

/**
 * Compute what a portable index keeps, page by page, while the application goes on writing.
 *
 * A copy depends on its source's value alone, so what a page writes is a table from value to copy, which the
 * store looks up in the write itself (`patchMany`, atomic per record). A record whose value another writer
 * changed since the page was read isn't in the table, and keeps the copy that writer stored with it; one
 * removed since stays removed. Nothing but the copies is written. (A store without `patchMany` gets each
 * page's records written back as any record pass does: a write to one within that page's turn is lost.)
 */
async function fillIndex(
  backend: Backend & MultiPatchingBackend,
  op: MigrationOp & { kind: "fillIndex" },
  options: ExecuteOptions
): Promise<OpResult> {
  await reregister(backend, op.model, options, false, [...fieldsWritten(op), ...typesNow(options)]);
  // Without its column nothing is kept: an index the application declares, in a schema that is left to
  // migrations (`ensureSchema: false`), none of which has added it.
  const live = await liveFields(backend, op.model);
  const kept = derivedFieldsOf(op.index).filter((field) => !live || live.some(({ name }) => name === field.name));
  if (!kept.length) return { rows: 0 };
  const project = ["uuid", ...kept.flatMap((field) => [field.source.split(".")[0]!, field.name])];
  let rows = 0;
  for await (const page of pageByUuid(backend, op.model, everything(), options.batchSize, options.ctx, options.after ?? null, project)) {
    const stale = page.rows.map((row) => ({ row, copies: staleCopies(kept, row) })).filter(({ copies }) => copies.length);
    if (stale.length) await options.holdLease?.();
    const carried = ({ row, copies }: (typeof stale)[number]) =>
      copies.reduce((bytes, { field, copy }) => bytes + bytesOf(valueAt(row, field.source)) + bytesOf(copy) + 100, bytesOf(row.uuid));
    for (const batch of batches(stale, options.batchSize, FILL_BYTES, carried)) {
      rows += await writeCopies(backend, op.model, batch, options.ctx);
      report(options, op, rows);
    }
    await flushPage(backend, options, page.cursor);
  }
  return { rows };
}

/** Write the copies of one batch of a fill (see `fillIndex`); resolves how many records it wrote. */
async function writeCopies(
  backend: MultiPatchingBackend,
  model: string,
  batch: Array<{ row: JsonObject; copies: Array<{ field: DerivedField; copy: JsonValue }> }>,
  ctx: Context
): Promise<number> {
  const tables = new Map<DerivedField, Map<JsonValue, JsonValue>>();
  let rows = 0;
  for (const { row, copies } of batch) {
    for (const { field, copy } of copies) {
      const value = valueAt(row, field.source) ?? null;
      if (typeof value === "object" && value !== null) {
        // Not a value a store compares in an expression, nor one an index keeps anything of but "nothing".
        const where = and(eq("uuid", String(row.uuid)), unchanged(row, [field.source])).serialize();
        rows += await backend.patchMany(model, where, { [field.name]: { kind: "set", value: copy } }, ctx);
      } else tables.set(field, (tables.get(field) ?? new Map()).set(value, copy));
    }
  }
  if (!tables.size) return rows;
  const ops = Object.fromEntries(
    [...tables].map(([{ name, source }, table]): [string, PatchOp] => {
      const branches = [...table].map(([value, copy]): [ValueExpr, ValueExpr] => [cmp(fieldOf(source), "=", lit(value)), lit(copy)]);
      return [name, { kind: "setExpr", value: switchExpr(branches, fieldOf(name)).serialize() }];
    })
  );
  const uuids = batch.map(({ row }) => String(row.uuid));
  // The range too: IndexedDB reads a list of keys as a scan of the whole store.
  const where = and(between("uuid", uuids[0]!, uuids[uuids.length - 1]!), inList("uuid", uuids)).serialize();
  return rows + (await backend.patchMany(model, where, ops, ctx));
}

/**
 * Page through a model applying `change` to each record. `change` returns `null` to leave a record
 * alone (so an already-migrated row costs nothing) or the replacement record; a `transform` op may
 * also return `null` from the user's function to *remove* the record, which is distinguished by
 * `removeOnNull`.
 *
 * The application may go on writing. What a page's records become is worked out from the page as read, before
 * anything of it is written; the store then hands back each record as it stands when it is written
 * (`RewritingBackend`), and one that has changed since is worked out again (`onRecordAsWritten`). A store without
 * that gets the records written back as they were read: what another writer changes within a page's turn is lost.
 */
async function rewrite(
  backend: Backend,
  op: MigrationOp & { model: string },
  options: ExecuteOptions,
  fields: string[],
  change: (record: Readonly<JsonObject>) => JsonObject | null,
  where = everything()
): Promise<OpResult> {
  const known = typesNow(options);
  await reregister(backend, op.model, options, false, [...fieldsWritten(op), ...known, ...(await undeclaredSource(backend, op, options))]);
  const kept = derivedFields(indexesOf(backend, op.model, options));
  const removeOnNull = op.kind === "transform";
  const types = new Map<string, StoredType>((options.typesAfter ? known : []).map((field) => [field.name, field.type as StoredType]));
  const declared = ["uuid", ...fields.filter((field) => field !== "uuid")];
  let rows = 0;
  let after = options.after ?? null;

  const writeOf = (row: JsonObject): Rewritten => {
    // On a device that syncs, the note that a record was removed: it has none of the fields a transform reads.
    if (op.kind === "transform" && row[TOMBSTONE_FIELD] === true) return null;
    // A transform gets its own copy: one that edits a nested value in place would otherwise edit
    // `row` too, and the diff against it — what a store that writes only changed fields relies
    // on — would find nothing to write.
    const next = change(op.kind === "transform" ? withoutFields(copyStored(row), kept) : row);
    if (next === null) {
      if (!removeOnNull) return null; // unchanged — skip, which is what makes a re-run free
      if (op.kind === "transform" && op.phase === "expand") {
        // Declared expand is a promise that nothing pre-existing is disturbed; deleting a record
        // breaks it, and the gate that should have held it back was bypassed on that promise.
        throw new Error(
          `Transform "${op.transform}" on "${op.model}" is declared phase "expand" but deleted record ${JSON.stringify(row.uuid)}. A transform that deletes must be a contract.`
        );
      }
      return { remove: true };
    }
    if (op.kind === "transform") {
      // A record's identity is not the transform's to change: a new uuid would insert a duplicate
      // that the keyset scan then reaches again, and a missing one a record with a fresh identity.
      if (next.uuid === undefined) next.uuid = row.uuid!;
      else if (next.uuid !== row.uuid) {
        throw new Error(
          `Transform "${op.transform}" on "${op.model}" changed a record's uuid (${JSON.stringify(row.uuid)} → ${JSON.stringify(next.uuid)}). A transform rewrites records in place; create new records in a separate step.`
        );
      }
      // The library's own fields, which it wasn't shown.
      for (const { name } of kept) if (name in row) next[name] = row[name]!;
    }
    // The fields that actually changed, by diff: a transform's declared list is a hint that may be
    // incomplete, and a store that writes only dirty fields would drop whatever it left out.
    const dirty = op.kind === "transform" ? changedFields(row, next) : [...declared];
    // Nothing converts a transform's output, so a value outside its field's stored form would be
    // the store's to interpret: MySQL rounds 31.1 into an INT column, Postgres refuses it, the
    // in-memory store keeps it. Refused here instead, the same everywhere (as coerce() does).
    if (op.kind === "transform") {
      for (const field of dirty) {
        const type = types.get(field);
        if (type && !fitsStored(next[field], type)) {
          throw new ObjectRepositoryError(
            `Transform "${op.transform}" on "${op.model}" wrote ${JSON.stringify(next[field])} to ${type} field "${field}" of record ${JSON.stringify(row.uuid)}, which is not a stored ${type} value. A transform returns stored forms (docs/MIGRATIONS.md); nothing converts its output.`,
            "TRANSFORM_VALUE_INVALID"
          );
        }
      }
    }
    // What a portable index keeps of a field goes with it, as in every other write.
    for (const field of derivedTouched(kept, dirty)) {
      applyDerived(next, field);
      dirty.push(field.name);
    }
    return { save: next, dirty };
  };
  const matcher = parse(where);
  /** `write`, which was worked out from `read`, as a rewrite of whatever the record is when it is written. */
  const onRecordAsWritten = (read: JsonObject, write: Rewritten) => (stored: JsonObject): Rewritten =>
    changedFields(read, stored).length === 1 ? write : matcher.match(stored) ? writeOf(stored) : null;

  for await (const page of pageByUuid(
    backend,
    op.model,
    where,
    options.batchSize,
    options.ctx,
    options.after ?? null
  )) {
    try {
      // Every change is worked out before any is queued, so the page can be marked in flight (a write
      // that persists whatever is queued) before its own writes are.
      const writes = page.rows.map((row) => ({ row, write: writeOf(row) })).filter(({ write }) => write !== null);
      if (writes.length) {
        await options.holdLease?.();
        await options.beforePage?.(after, page.cursor);
        for (const { row, write } of writes) {
          if (isRewriting(backend)) backend.queueRewrite(op.model, String(row.uuid), onRecordAsWritten(row, write), options.ctx);
          else if ("save" in write!) backend.save(op.model, write.save, options.ctx, write.dirty);
          else backend.remove(op.model, row, options.ctx);
        }
        await flushPage(backend, options, page.cursor);
        rows += writes.length;
        report(options, op, rows);
      } else {
        // Nothing to write, but the pass is still working: move the resume point past the page and renew
        // the lease, or a long run of pages that are already migrated lets it lapse and a second runner
        // starts on what comes next.
        await options.checkpoint?.(page.cursor);
        await options.heartbeat?.();
      }
    } catch (error) {
      // A throw mid-page must not leave that page half-queued: the next persist anyone issues — the
      // lease release, or the application's own — would commit it, and the rerun would apply it again.
      backend.discardPending?.();
      throw error;
    }
    after = page.cursor;
  }
  return { rows };
}

/** Persist one page together with its resume marker, discarding both if the flush fails. */
async function flushPage(backend: Backend, options: ExecuteOptions, cursor: string): Promise<void> {
  try {
    await options.checkpoint?.(cursor);
    await backend.persist(options.ctx);
  } catch (error) {
    backend.discardPending?.();
    throw error;
  }
  await options.heartbeat?.();
}

/**
 * The field an op reads or writes, with the type it holds at that point of the migration. The run's
 * layout is the application's — the shape after the whole migration — so mid-way it can name a field's
 * later type, or not name a field a later step renames away (whose column the catalog then reads back
 * as plain text). Registered that way, an array written by a copy would reach the store unencoded, and
 * a rename would read an array back as text and wrap it in another array.
 */
function fieldsWritten(op: MigrationOp): FieldSpec[] {
  switch (op.kind) {
    case "renameField":
      return [{ name: op.from, type: op.type }, { name: op.to, type: op.type }];
    case "copyField":
      return [{ name: op.to, type: op.type }, ...(op.fromType ? [{ name: op.from, type: op.fromType }] : [])];
    case "addField":
      return [{ name: op.field, type: op.type }];
    case "retypeField":
      return [{ name: op.field, type: op.to }];
    case "fillIndex":
      return withDerivedFields([], [op.index]);
    default:
      return [];
  }
}

/**
 * The type of a copy's source that neither the application nor the copy names (`fromType`), where the store can tell
 * it exactly: an amount or a 64-bit integer, which it otherwise reads as a number, rounded past 2^53. Not for a
 * target that takes the number itself.
 */
async function undeclaredSource(backend: Backend, op: MigrationOp & { model: string }, options: ExecuteOptions): Promise<FieldSpec[]> {
  if (op.kind !== "copyField" || op.fromType || ["json", "scalar", "array", "boolean"].includes(op.type)) return [];
  if (options.typesAfter?.has(op.from) || options.models[op.model]?.fields.some(({ name }) => name === op.from)) return [];
  const exact = (backend as Partial<{ exactColumnType(model: string, field: string): Promise<StoredType | undefined> }>).exactColumnType;
  const type = typeof exact === "function" ? await exact.call(backend, op.model, op.from) : undefined;
  return type ? [{ name: op.from, type }] : [];
}

/** The types the runner worked out for this op's model (`ExecuteOptions.typesAfter`), as field specs. */
const typesNow = (options: ExecuteOptions): FieldSpec[] => [...(options.typesAfter ?? [])].map(([name, type]) => ({ name, type }));

/** `model`'s indexes as they stand at this op. */
function indexesOf(backend: Backend, model: string, options: ExecuteOptions): readonly IndexSpec[] {
  const schema = options.models[model];
  if (schema) return options.indexesNow ?? schema.indexes;
  return isSchemaAware(backend) ? (backend.registeredIndexes?.(model) ?? []) : [];
}

function withoutFields(record: JsonObject, fields: readonly { name: string }[]): JsonObject {
  for (const { name } of fields) delete record[name];
  return record;
}

/** Whether the store keeps each field in a column of its own, and changes it with statements of its own. */
export const isColumnar = (backend: Backend): boolean => isSchemaAware(backend) && backend.columnar === true;

/** The columns `model`'s table has, with their types as the catalog tells them; `null` on a store that has none to ask. */
export async function liveFields(backend: Backend, model: string): Promise<FieldSpec[] | null> {
  const live = (backend as Partial<{ liveFieldSpecs(model: string): Promise<FieldSpec[]> }>).liveFieldSpecs;
  return typeof live === "function" ? live.call(backend, model) : null;
}

/** Register a model's layout with a schema-aware backend, refusing to guess when it isn't known. */
async function reregister(
  backend: Backend,
  model: string,
  options: ExecuteOptions,
  withUnique = false,
  /** Types the op itself knows for the fields it touches; they override both the layout and the catalog. */
  hints: FieldSpec[] = []
): Promise<void> {
  if (!isSchemaAware(backend)) return;
  const schema = options.models[model];
  if (!schema) {
    if (backend.columnar) throw new SchemaUnknownError(model); // it would misplace every value
    // A document store writes whole records whatever it was told: without a layout it keeps the registration it
    // has, with the types the op knows. One that stores a type in its driver's own (Mongo's Decimal128) can neither
    // read nor write the field without.
    const fields = registeredFields(backend, model);
    if (fields && hints.length) await register(backend, model, firstOfEach([...hints, ...fields]), backend.registeredIndexes?.(model) ?? []);
    return;
  }
  const current = options.indexesNow ?? schema.indexes;
  const indexes = withUnique ? current : standing(current, model, options);
  options.registered?.add(model);
  await register(backend, model, await fieldsNow(backend, model, options, hints), [...indexes]);
}

/**
 * What a step registers of a model's indexes: all but the unique ones that this run hasn't built. A record pass
 * registers the model so a columnar store knows its columns, and an `addIndex` to have its own index built. A
 * unique index is a contract, created by an explicit `addIndex` behind the gate; building it here, over data the
 * migration may be about to de-duplicate or a field it has yet to rename, would block the very migration that makes
 * it valid. The runner restores the full registration when the run ends.
 */
const standing = (indexes: readonly IndexSpec[], model: string, options: ExecuteOptions): IndexSpec[] =>
  indexes.filter((index) => !index.unique || options.built?.has(`${model}\0${index.name}`));

/** The fields `model` is registered with at this op; `hints`: the types the op itself knows (see `reregister`). */
async function fieldsNow(backend: Backend, model: string, options: ExecuteOptions, hints: FieldSpec[]): Promise<FieldSpec[]> {
  // Physical columns the model has stopped declaring stay visible to the pass (a transform reading the
  // old column must see its values, not `undefined`); the declared type wins where both exist.
  // The layout as it stands at this op, where the runner worked it out: the application's is the
  // shape after the whole migration, and provisioning from it creates columns a later step is meant to
  // create — a rename's target, which then keeps the native rename from running and leaves the old
  // column behind under a name a later step may reuse with another type.
  const layout = options.models[model]?.fields ?? [];
  let fields: FieldSpec[] = options.typesAfter ? typesNow(options) : layout;
  const live = await liveFields(backend, model);
  if (live) {
    // What only a later step names (a rename's source, a field dropped since) is typed where it has a column,
    // and isn't given one: its values may be in the overflow.
    fields = fields.filter((field) => [...layout, ...live].some(({ name }) => name === field.name));
    const declared = new Set(fields.map((field) => field.name));
    fields = [...fields, ...live.filter((field) => !declared.has(field.name))];
  }
  // The first hint for a field wins: the op's own knowledge before the runner's reconstruction.
  const typed = fields.map((field) => hints.find((hint) => hint.name === field.name) ?? field);
  // On a store with columns a hint only re-types a field it knows (declared or physical), and never provisions one.
  return isColumnar(backend) ? typed : firstOfEach([...typed, ...hints]);
}

/** The field types a document store has `model` registered with; `null` on a store that doesn't tell. */
function registeredFields(backend: Backend, model: string): FieldSpec[] | null {
  const registered = (backend as Partial<{ registeredFields(model: string): FieldSpec[] }>).registeredFields;
  return typeof registered === "function" ? registered.call(backend, model) : null;
}

/** `fields` without those whose name one before them has. */
const firstOfEach = (fields: readonly FieldSpec[]): FieldSpec[] => fields.filter(({ name }, i) => fields.findIndex((field) => field.name === name) === i);

/**
 * Refuse a unique index the data already violates, before any store tries to build it. Each store
 * fails differently on its own — a driver error naming its own index, an IndexedDB upgrade that has to
 * be undone, or (the in-memory reference) nothing at all — so the same migration would stop on one
 * store and quietly succeed on another. A key with a null or absent part isn't enforced, as in SQL, nor
 * is one on a row a partial index's `where` leaves out (as the reference reads it). The model is
 * registered as it stands at this step first: read under another build's layout, a columnar store
 * wouldn't return the field at all.
 */
export async function assertUniqueBuildable(backend: Backend, op: MigrationOp & { kind: "addIndex" }, options: ExecuteOptions): Promise<void> {
  if (isModelProbing(backend) && !(await backend.hasModel(op.model))) return;
  if (options.models[op.model]) await reregister(backend, op.model, options, false, typesNow(options));
  const spec: UniqueKeySpec = uniqueKeySpec(op.index);
  const seen = new TextMap<string, true>();
  for await (const page of pageByUuid(backend, op.model, everything(), options.batchSize, options.ctx)) {
    for (const row of page.rows) {
      const key = uniqueKey(row, spec);
      if (key === null) continue;
      if (seen.has(key)) throw new UniqueConstraintError(op.model, spec.fields);
      seen.set(key, true);
    }
  }
}

/**
 * Before an `addField` on a store with columns: refuse one whose column is there and holds another field's values,
 * and clear one that holds none (`SqlBackend.clearForField`).
 */
export async function clearForField(backend: Backend, op: MigrationOp & { kind: "addField" }, options: ExecuteOptions): Promise<void> {
  const { clearForField: clear } = backend as Partial<{ clearForField(op: MigrationOp, declared: string | undefined, ctx: Context): Promise<void> }>;
  const declared = options.models[op.model]?.fields.find(({ name }) => name === op.field)?.type;
  if (typeof clear === "function") await clear.call(backend, op, declared, options.ctx);
}

/** Before a rename on a store with columns: take off what is built there for another field (`SqlBackend.clearForRename`). */
export async function clearForRename(backend: Backend, model: string, field: string, indexes: IndexSpec[]): Promise<boolean> {
  type Clear = (model: string, field: string, indexes: IndexSpec[]) => Promise<boolean>;
  const { clearForRename: clear } = backend as Partial<{ clearForRename: Clear }>;
  return indexes.length > 0 && typeof clear === "function" && (await clear.call(backend, model, field, indexes));
}

async function register(backend: Backend, model: string, fields: FieldSpec[], indexes: IndexSpec[]): Promise<void> {
  if (!isSchemaAware(backend)) return;
  try {
    await backend.registerModel(model, indexes, fields);
  } catch (error) {
    // Provisioned, with something for the operator: the application's own registration reports it.
    if (!isProvisionWarning(error)) throw error;
  }
}

function report(options: ExecuteOptions, op: MigrationOp, rows: number): void {
  options.onProgress?.({
    migration: options.migration,
    phase: options.phase,
    op,
    rows
  });
}

/** `uuid` plus every top-level field whose value differs between `before` and `after`, or was removed. */
function changedFields(before: Readonly<JsonObject>, after: JsonObject): string[] {
  const changed = ["uuid"];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key !== "uuid" && !sameValue(before[key], after[key])) changed.push(key);
  }
  return changed;
}
