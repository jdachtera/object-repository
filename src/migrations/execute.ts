/**
 * The reference executor: what every migration operation *means*, expressed against nothing but the
 * `Backend` interface (ARCHITECTURE.md §11).
 *
 * This table is the specification. A backend that can do better implements `lowerMigrationOp` and the
 * runner prefers it, but the result must be the record set this produces — a native lowering changes
 * the cost, never the effect. Because it needs only `query`/`save`/`persist`, it works on every store,
 * including the schemaless ones where a SQL-shaped migration would silently do nothing at all.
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
import type { Backend, FieldSpec, IndexSpec } from "../core/Backend.ts";
import { isModelProbing, isProvisionWarning, isSchemaAware } from "../core/Backend.ts";
import { UniqueConstraintError, uniqueKey, uniqueKeySpec, type UniqueKeySpec } from "../backends/util/unique.ts";
import type { Context, JsonObject, JsonValue } from "../core/types.ts";
import { MigrationNotSupportedError, SchemaUnknownError } from "./errors.ts";
import { everything, pageByUuid } from "./paging.ts";
import { cloneValue, coerce, fitsStored } from "./coerce.ts";
import { ObjectRepositoryError } from "../core/errors.ts";
import { applyDerived, derivedFieldsOf, withDerivedFields } from "../repository/derived.ts";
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
   * undoing the phase's later ops. The layout alone is the shape after the whole migration: it can give
   * a field its later type, or omit one a later step renames away.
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

    case "renameField":
      return rewrite(backend, op, options, [op.from, op.to], (record) => {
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

    case "retypeField":
      return rewrite(backend, op, options, [op.field], (record) => {
        const value = record[op.field];
        if (value === undefined) return null;
        const converted = coerce(value, op.to, op.from);
        return converted === value ? null : { ...record, [op.field]: converted };
      });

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
      const kept = (options.indexesNow ?? schema.indexes).filter((index) => index.name !== named);
      options.registered?.add(op.model);
      const fields = op.kind === "addIndex" ? withDerivedFields(schema.fields, [op.index]) : schema.fields;
      await register(backend, op.model, fields, op.kind === "addIndex" ? [...kept, op.index] : kept);
      return { rows: 0 };
    }

    case "fillIndex": {
      const kept = derivedFieldsOf(op.index);
      if (!kept.length) return { rows: 0 };
      return rewrite(backend, op, options, kept.map((field) => field.name), (record) => {
        const next = { ...record };
        for (const field of kept) applyDerived(next, field);
        const same = kept.every(({ name }) => JSON.stringify(next[name] ?? null) === JSON.stringify(record[name] ?? null));
        return same ? null : next;
      });
    }

    case "rawSql":
      throw new MigrationNotSupportedError(op, options.backendName ?? "the portable executor");
  }
}

/**
 * Page through a model applying `change` to each record. `change` returns `null` to leave a record
 * alone (so an already-migrated row costs nothing) or the replacement record; a `transform` op may
 * also return `null` from the user's function to *remove* the record, which is distinguished by
 * `removeOnNull`.
 */
async function rewrite(
  backend: Backend,
  op: MigrationOp & { model: string },
  options: ExecuteOptions,
  fields: string[],
  change: (record: Readonly<JsonObject>) => JsonObject | null,
  where = everything()
): Promise<OpResult> {
  const known = [...(options.typesAfter ?? [])].map(([name, type]) => ({ name, type }));
  await reregister(backend, op.model, options, false, [...fieldsWritten(op), ...known]);
  const removeOnNull = op.kind === "transform";
  const types = new Map<string, StoredType>((options.typesAfter ? known : []).map((field) => [field.name, field.type as StoredType]));
  const declared = ["uuid", ...fields.filter((field) => field !== "uuid")];
  let rows = 0;
  let after = options.after ?? null;

  for await (const page of pageByUuid(
    backend,
    op.model,
    where,
    options.batchSize,
    options.ctx,
    options.after ?? null
  )) {
    let written = 0;
    // Every change is worked out before any is queued, so the page can be marked in flight (a write
    // that persists whatever is queued) before its own writes are.
    const writes: Array<{ remove: JsonObject } | { save: JsonObject; dirty: string[] }> = [];
    try {
      for (const row of page.rows) {
        // A transform gets its own copy: one that edits a nested value in place would otherwise edit
        // `row` too, and the diff against it — what a store that writes only changed fields relies
        // on — would find nothing to write.
        const next = change(op.kind === "transform" ? structuredClone(row) : row);
        if (next === null) {
          if (!removeOnNull) continue; // unchanged — skip, which is what makes a re-run free
          if (op.kind === "transform" && op.phase === "expand") {
            // Declared expand is a promise that nothing pre-existing is disturbed; deleting a record
            // breaks it, and the gate that should have held it back was bypassed on that promise.
            throw new Error(
              `Transform "${op.transform}" on "${op.model}" is declared phase "expand" but deleted record ${JSON.stringify(row.uuid)}. A transform that deletes must be a contract.`
            );
          }
          writes.push({ remove: row });
          continue;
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
        }
        // The fields that actually changed, by diff: a transform's declared list is a hint that may be
        // incomplete, and a store that writes only dirty fields would drop whatever it left out.
        const dirty = op.kind === "transform" ? changedFields(row, next) : declared;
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
        writes.push({ save: next, dirty });
      }
      if (writes.length) {
        await options.holdLease?.();
        await options.beforePage?.(after, page.cursor);
      }
      for (const write of writes) {
        if ("remove" in write) backend.remove(op.model, write.remove, options.ctx);
        else backend.save(op.model, write.save, options.ctx, write.dirty);
        written += 1;
      }
    } catch (error) {
      // A throw mid-page must not leave that page half-queued: the next persist anyone issues — the
      // lease release, or the application's own — would commit it, and the rerun would apply it again.
      backend.discardPending?.();
      throw error;
    }
    if (written > 0) {
      await flushPage(backend, options, page.cursor);
      rows += written;
      report(options, op, rows);
    } else {
      // Nothing to write, but the pass is still working: move the resume point past the page and renew
      // the lease, or a long run of pages that are already migrated lets it lapse and a second runner
      // starts on what comes next.
      await options.checkpoint?.(page.cursor);
      await options.heartbeat?.();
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
      return [{ name: op.from, type: op.type }];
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
    // A document store writes whole records whatever it was told: without a layout it keeps the
    // registration it has. Only a columnar store would misplace every value.
    if (!backend.columnar) return;
    throw new SchemaUnknownError(model);
  }
  // A record pass registers the model so a columnar store knows its columns, but leaves its unique
  // indexes out. A unique index is a contract, created by an explicit `addIndex` behind the gate;
  // building it here, over data the migration may be about to de-duplicate, would block the very
  // migration that makes it valid. The runner restores the full registration when the run ends.
  const current = options.indexesNow ?? schema.indexes;
  const indexes = withUnique ? current : current.filter((index) => !index.unique || options.built?.has(`${model}\0${index.name}`));
  options.registered?.add(model);
  // Physical columns the model has stopped declaring stay visible to the pass (a transform reading the
  // old column must see its values, not `undefined`); the declared type wins where both exist.
  // The layout as it stands at this op, where the runner worked it out: the application's is the
  // shape after the whole migration, and provisioning from it creates columns a later step is meant to
  // create — a rename's target, which then keeps the native rename from running and leaves the old
  // column behind under a name a later step may reuse with another type.
  let fields: FieldSpec[] = options.typesAfter ? [...options.typesAfter].map(([name, type]) => ({ name, type })) : schema.fields;
  const live = (backend as Partial<{ liveFieldSpecs(model: string): Promise<FieldSpec[]> }>).liveFieldSpecs;
  if (typeof live === "function") {
    const declared = new Set(fields.map((field) => field.name));
    fields = [...fields, ...(await live.call(backend, model)).filter((field) => !declared.has(field.name))];
  }
  // Only re-types a field the store knows (declared or physical): a hint never provisions a column.
  // The first hint for a field wins: the op's own knowledge before the runner's reconstruction.
  fields = fields.map((field) => hints.find((hint) => hint.name === field.name) ?? field);
  await register(backend, model, fields, [...indexes]);
}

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
  if (options.models[op.model]) {
    const known = [...(options.typesAfter ?? [])].map(([name, type]) => ({ name, type }));
    await reregister(backend, op.model, options, false, known);
  }
  const spec: UniqueKeySpec = uniqueKeySpec(op.index);
  const seen = new Set<string>();
  for await (const page of pageByUuid(backend, op.model, everything(), options.batchSize, options.ctx)) {
    for (const row of page.rows) {
      const key = uniqueKey(row, spec);
      if (key === null) continue;
      if (seen.has(key)) throw new UniqueConstraintError(op.model, spec.fields);
      seen.add(key);
    }
  }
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
    if (key !== "uuid" && JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed.push(key);
  }
  return changed;
}
