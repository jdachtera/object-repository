/**
 * The op IR: recording, classification, phase decomposition and fusion. Pure functions — nothing here
 * touches a store.
 *
 * `OpRecorder` collects portable `MigrationOp` objects rather than rendering DDL, which is what lets the same migration run on a SQL table, a
 * Mongo collection and an IndexedDB object store, and lets a plan be printed without executing it.
 */
import { decimalSpec } from "../core/decimal.ts";
import { vectorDimensions } from "../core/vector.ts";
import type { FieldSpec, IndexSpec } from "../core/Backend.ts";
import type { JsonValue } from "../core/types.ts";
import type { Expression } from "../expressions/Expression.ts";
import { derivedFieldsOf, derivedTouched, withDerivedFields } from "../repository/derived.ts";
import { foldFilterByTypes } from "../repository/storedForm.ts";
import { MigrationBlockedError } from "./errors.ts";
import type { IndexInput, Migration, MigrationBlocker, MigrationBuilder, MigrationOp, PhasedOps, Phase, StoredType } from "./types.ts";

/**
 * `op` with the `where` of what it indexes as `define()` hands it to a store: an amount or a 64-bit integer to compare
 * with as the store's key for it, by the types the model's fields have at that step. The op itself stays as it was
 * written: it is what the journal's hash is of.
 */
export function withStoredPredicates(op: MigrationOp, types: ReadonlyMap<string, string>): MigrationOp {
  const stored = (index: IndexSpec, by: ReadonlyMap<string, string>): IndexSpec => (index.where ? { ...index, where: foldFilterByTypes(index.where, by) } : index);
  if (op.kind === "addIndex") return { ...op, index: stored(op.index, types) };
  if (op.kind !== "createModel" || !op.indexes) return op;
  const created = new Map(op.fields.map((field) => [field.name, field.type as string]));
  return { ...op, indexes: op.indexes.map((index) => stored(index, created)) };
}

/** Each model's stored layout, as `MigrateOptions.models` holds them. */
export type Layouts = Record<string, { fields: FieldSpec[]; indexes: IndexSpec[] }>;

/** Collects the ops an `up`/`down` body declares, in call order. */
export class OpRecorder implements MigrationBuilder {
  readonly ops: MigrationOp[] = [];

  createModel(model: string, fields: FieldSpec[], declared?: IndexInput[]): void {
    const indexes = declared?.map((index) => indexSpec(model, index));
    this.ops.push({ kind: "createModel", model, fields: withDerivedFields(fields, indexes), ...(indexes ? { indexes } : {}) });
  }
  dropModel(model: string): void {
    this.ops.push({ kind: "dropModel", model });
  }
  addField(model: string, field: string, type: StoredType, options?: { fill?: JsonValue }): void {
    this.ops.push({ kind: "addField", model, field, type, ...(options?.fill !== undefined ? { fill: options.fill } : {}) });
  }
  dropField(model: string, field: string): void {
    this.ops.push({ kind: "dropField", model, field });
  }
  renameField(model: string, from: string, to: string, type: StoredType): void {
    this.ops.push({ kind: "renameField", model, from, to, type });
  }
  retypeField(model: string, field: string, from: StoredType, to: StoredType): void {
    this.ops.push({ kind: "retypeField", model, field, from, to });
  }
  copyField(model: string, from: string, to: string, type: StoredType, options?: { overwrite?: boolean; fromType?: StoredType }): void {
    this.ops.push({
      kind: "copyField",
      model,
      from,
      to,
      type,
      overwrite: options?.overwrite ?? false,
      ...(options?.fromType ? { fromType: options.fromType } : {})
    });
  }
  addIndex(model: string, declared: IndexInput): void {
    const index = indexSpec(model, declared);
    const kept = derivedFieldsOf(index);
    // Steps of their own: a store that leaves its schema to migrations (`ensureSchema: false`) has no other
    // hand to create the columns.
    for (const { name, type } of kept) this.addField(model, name, type);
    this.ops.push({ kind: "addIndex", model, index });
    if (kept.length) this.fillIndex(model, index);
  }
  fillIndex(model: string, declared: IndexInput): void {
    const index = indexSpec(model, declared);
    if (!derivedFieldsOf(index).length) throw new Error(`fillIndex("${model}"): "${index.name}" isn't portable: nothing to fill.`);
    this.ops.push({ kind: "fillIndex", model, index, phase: "expand" });
  }
  dropIndex(model: string, name: string): void {
    this.ops.push({ kind: "dropIndex", model, index: name });
  }
  transform(model: string, transformId: string, fields: string[], where?: Expression, options?: { phase?: Phase }): void {
    this.ops.push({
      kind: "transform",
      model,
      transform: transformId,
      fields,
      ...(where ? { where: where.serialize() } : {}),
      ...(options?.phase ? { phase: options.phase } : {})
    });
  }
  sql(statement: string, params: JsonValue[] = [], options?: { phase?: Phase }): void {
    this.ops.push({ kind: "rawSql", dialect: "*", statement, params, phase: options?.phase ?? "expand" });
  }
}

/**
 * An index as the ops hold it. One that can't work is refused here, where the migration is only being
 * recorded: found out by the step that builds or fills it, it would leave the migration interrupted on a
 * store that commits as it goes, and the corrected one refused as an edit of it (`CHECKSUM_DRIFT`).
 */
function indexSpec(model: string, index: IndexInput): IndexSpec {
  const refuse = (why: string) => new Error(`Index ${JSON.stringify(index.name ?? null)} on "${model}": ${why}`);
  // (A plain index without one was always taken, from JavaScript: a history may hold it.)
  if (!index.name && (index.portable || index.vector)) throw refuse("it needs a name.");
  const fields = (Array.isArray(index.fields) ? index.fields : []).map((field) => (typeof field === "string" ? { path: field } : field));
  if (!fields.length || fields.some((field) => typeof field?.path !== "string" || !field.path)) {
    throw refuse("it takes at least one field, by name or as { path }.");
  }
  if (index.portable && !index.text) {
    throw refuse(`portable belongs to a text index (a vector index takes vector: { portable: "compact" }).`);
  }
  if (index.vector) {
    const { metric, dimensions, portable } = index.vector;
    if (fields.length !== 1) throw refuse("a vector index takes exactly one vector() field.");
    if (!["cosine", "dot", "euclidean"].includes(metric)) throw refuse(`unknown metric "${String(metric)}" (cosine, dot or euclidean).`);
    if (!Number.isInteger(dimensions) || dimensions < 1) throw refuse("vector.dimensions must be its field's number of dimensions.");
    if (portable !== undefined && portable !== "compact") throw refuse(`vector.portable must be "compact".`);
    if (index.unique || index.text || index.ttlSeconds !== undefined || index.where) {
      throw refuse("a vector index can't also be unique, text, TTL or partial.");
    }
  }
  return { ...index, fields };
}

/**
 * The type lattice: which retypes preserve every existing value. Widening is `expand`; anything else
 * has to be authored as a new field of the new type, with the values converted by a transform.
 */
const WIDER_THAN: Readonly<Record<StoredType, readonly StoredType[]>> = {
  integer: ["bigint", "float", "text", "json", "scalar"],
  // A 64-bit integer has no exact float, and its stored key isn't JSON a reader expects: text only.
  bigint: ["text"],
  float: ["text", "json", "scalar"],
  boolean: ["text", "json", "scalar"],
  date: ["text", "json", "scalar"],
  text: ["json", "scalar"],
  array: ["json", "scalar"],
  // Not `json` → `scalar`: the stored JSON text would stay a string, so the runtime value would change
  // from the object it encodes to the text itself.
  json: [],
  scalar: []
};

/** Is `to` guaranteed to hold every value `from` can? (Reflexively true.) */
export function isWidening(from: StoredType, to: StoredType): boolean {
  if (from === to || (WIDER_THAN[from]?.includes(to) ?? false)) return true;
  // Decimals: a wider one keeps every amount when it has at least as many fraction digits and as many
  // before the point; an integer (16 digits at most) fits one with 16 before the point; any is text.
  const [source, target] = [decimalSpec(from), decimalSpec(to)];
  if (source && target) return target.scale >= source.scale && target.precision - target.scale >= source.precision - source.scale;
  if (target && (from === "integer" || from === "bigint")) return target.precision - target.scale >= (from === "integer" ? 16 : 19);
  return (source !== null || vectorDimensions(from) !== null) && to === "text";
}

/**
 * Which phase an op belongs to — a pure property of the op, so the same migration classifies
 * identically on every backend and in every process.
 *
 * A unique index is `contract`, which surprises people: it rejects writes an older, still-supported
 * build is entitled to make, and on IndexedDB a unique index over already-duplicate data aborts the
 * versionchange transaction, which surfaces through the open request and bricks the local database.
 *
 * A copy that overwrites is `contract`: it clobbers whatever the target field already holds.
 *
 * A transform is `contract` unless its author declared it `expand`. It can delete a record or
 * overwrite a value, and only running it would tell which.
 *
 * A raw statement defaults to `expand` because the documented use is a backfill; defaulting it to
 * `contract` would silently stop running every backfill in every existing migration.
 */
export function classify(op: MigrationOp): Phase {
  switch (op.kind) {
    case "createModel":
    case "addField":
      return "expand";
    case "copyField":
      return op.overwrite ? "contract" : "expand";
    case "transform":
      return op.phase ?? "contract";
    case "fillIndex":
      return op.phase;
    case "retypeField":
      return isWidening(op.from, op.to) ? "expand" : "contract";
    case "addIndex":
      return op.index.unique ? "contract" : "expand";
    case "dropField":
    case "dropModel":
    case "dropIndex":
    case "renameField":
      return "contract";
    case "rawSql":
      return op.phase;
    default: {
      // An unrecognised op is treated as destructive — the deliberate inverse of the dialect's
      // silent fallback to an opaque column type. Withholding something harmless is recoverable;
      // running something destructive is not.
      return "contract";
    }
  }
}

/** Record a migration's ops and split them by phase. See `splitPhases` for `whole`. */
export async function phaseOps(migration: Migration, whole: boolean): Promise<PhasedOps> {
  const recorder = new OpRecorder();
  await migration.up(recorder);
  return splitPhases(recorder.ops, whole);
}

/**
 * Record a migration's `down` ops, in the order authored.
 *
 * Deliberately phase-blind and un-reordered: a rollback runs whole, and the inverse of an expand is
 * usually a contract, so filtering by phase would run nothing. Author order also carries sequencing
 * a phase split would break — dropping an index before the column it covers, say.
 */
export async function downOps(migration: Migration): Promise<MigrationOp[]> {
  if (!migration.down) return [];
  const recorder = new OpRecorder();
  await migration.down(recorder);
  return recorder.ops;
}

/**
 * Desugar and classify, unless the whole migration runs in one pass. Exported for tests.
 *
 * `whole` is true only when both halves are going to run right now anyway: an ungated migration, or a
 * gated one whose gate is open *and* whose contracts the caller asked to apply. Then a `renameField`
 * stays whole, so SQL does it as an O(1) metadata rename instead of rewriting every row, and ops run
 * in the order they were written. An open gate alone is not enough: without `applyContracts` the
 * destructive half must still be split off and withheld.
 */
export function splitPhases(ops: MigrationOp[], whole: boolean): PhasedOps {
  if (whole) return { expand: [...ops], contract: [] };
  return desugar(ops);
}

/**
 * Expand `renameField` into its four constituent ops across the two phases.
 *
 * The contract half leads with a re-copy that *does* overwrite. That step is the one everybody
 * forgets: old writers kept writing the legacy field for the entire window, so dropping it without
 * re-copying first destroys everything they wrote. The `overwrite` polarity flip between the halves
 * is the precise statement of that — don't clobber a new-build write during the window, do adopt the
 * legacy value at the end of it.
 */
function desugar(ops: MigrationOp[]): PhasedOps {
  const expand: MigrationOp[] = [];
  const contract: MigrationOp[] = [];
  for (const op of ops) {
    if (op.kind === "renameField") {
      expand.push({ kind: "addField", model: op.model, field: op.to, type: op.type });
      // Both halves of a rename hold the rename's type. Said explicitly, because the legacy field is in
      // no layout once the application has moved on: read by the catalog alone, a scalar's JSON text
      // comes back as plain text, and the release copies `"0"` over `0`.
      expand.push({ kind: "copyField", model: op.model, from: op.from, to: op.to, type: op.type, overwrite: false, fromType: op.type });
      contract.push({ kind: "copyField", model: op.model, from: op.from, to: op.to, type: op.type, overwrite: true, exact: true, fromType: op.type });
      contract.push({ kind: "dropField", model: op.model, field: op.from, closes: { renamedTo: op.to } });
      continue;
    }
    (classify(op) === "expand" ? expand : contract).push(op);
    // Older builds write the indexed field without what the index keeps of it, for as long as they run.
    if (op.kind === "fillIndex" && op.phase === "expand") contract.push({ ...op, phase: "contract" });
  }
  return { expand, contract };
}

/** The indexes an op adds. */
const indexesAdded = (op: MigrationOp): readonly IndexSpec[] =>
  op.kind === "addIndex" ? [op.index] : op.kind === "createModel" ? (op.indexes ?? []) : [];

/**
 * The field `op` rewrites in the store itself, without the reference executor (which writes a portable
 * index's copy with its source, `rewrite`): any on a `columnar` store, and a drop on Mongo too.
 */
function rewrittenNatively(op: MigrationOp, columnar: boolean): string[] {
  if (op.kind === "dropField") return [op.field];
  if (!columnar) return [];
  if (op.kind === "retypeField" || (op.kind === "addField" && op.fill !== undefined)) return [op.field];
  return op.kind === "copyField" || op.kind === "renameField" ? [op.to] : [];
}

/**
 * A phase's ops with its fills last, where the runner takes them off to run once every phase has
 * (`runFills`): what a portable index keeps is computed from the value stored at that moment, so a fill
 * belongs after everything else that writes one. An index whose fields the phase rewrote natively gets a fill
 * too: one the ops add, or that `layouts` declares and none of the phases after this one (`later`) adds.
 */
export function withFills(
  ops: MigrationOp[],
  phase: Phase,
  later: readonly MigrationOp[],
  layouts: Layouts,
  columnar: boolean
): MigrationOp[] {
  const key = (model: string, index: string) => `${model}\0${index}`;
  const fills = new Map<string, MigrationOp>();
  const standing = new Map<string, { model: string; index: IndexSpec }>();
  for (const [model, { indexes }] of Object.entries(layouts)) {
    for (const index of indexes) standing.set(key(model, index.name), { model, index });
  }
  for (const op of later) if ("model" in op) for (const { name } of indexesAdded(op)) standing.delete(key(op.model, name));
  for (const op of ops) {
    if (!("model" in op)) continue;
    for (const index of indexesAdded(op)) standing.set(key(op.model, index.name), { model: op.model, index });
    if (op.kind === "fillIndex") fills.set(key(op.model, op.index.name), op);
    if (op.kind !== "dropIndex" && op.kind !== "dropModel") continue;
    for (const at of [...standing.keys(), ...fills.keys()]) {
      if (op.kind === "dropModel" ? !at.startsWith(key(op.model, "")) : at !== key(op.model, op.index)) continue;
      standing.delete(at);
      fills.delete(at);
    }
  }
  for (const [at, { model, index }] of standing) {
    const rewritten = ops.flatMap((op) => ("model" in op && op.model === model ? rewrittenNatively(op, columnar) : []));
    if (fills.has(at) || !derivedTouched(derivedFieldsOf(index), rewritten).length) continue;
    fills.set(at, { kind: "fillIndex", model, index, phase });
  }
  return [...ops.filter((op) => op.kind !== "fillIndex"), ...fills.values()];
}

/**
 * Portable and vector indexes that can't be built or filled for want of a layout: one over a field its model
 * doesn't declare and no migration (`named`, every op of all of them) mentions, as the history of a field
 * since dropped would, or on a table (`columnar`) of a model nobody defines.
 */
export function unknownIndexFields(
  migration: string,
  ops: MigrationOp[],
  named: readonly MigrationOp[],
  layouts: Layouts,
  columnar: boolean
): MigrationBlocker[] {
  const blocker = (what: string): MigrationBlocker => {
    return { code: "SCHEMA_UNKNOWN", migration, message: `"${migration}" adds the index ${what}` };
  };
  return ops.flatMap((op) => {
    const indexes = indexesAdded(op).filter((index) => index.vector || index.portable);
    if (!indexes.length || !("model" in op)) return [];
    const { model } = op;
    const others = named.filter((other) => "model" in other && other.model === model);
    if (!layouts[model]) {
      if (!columnar || others.some((other) => other.kind === "createModel")) return [];
      return indexes.map(({ name }) => blocker(`"${name}" on "${model}", which isn't defined here: define() it before migrating.`));
    }
    const known = new Set(["uuid", ...layouts[model].fields.map((field) => field.name), ...others.flatMap(fieldsNamed)]);
    return indexes.flatMap(({ name, fields }) =>
      fields
        .filter(({ path }) => !known.has(path.split(".")[0]!))
        .map(({ path }) => blocker(`"${name}" over ${model}.${path}, but "${model}" declares no such field and no migration names one.`))
    );
  });
}

/** The fields an op names, an index's aside. */
function fieldsNamed(op: MigrationOp): string[] {
  switch (op.kind) {
    case "createModel":
      return op.fields.map((field) => field.name);
    case "addField":
    case "dropField":
    case "retypeField":
      return [op.field];
    case "copyField":
    case "renameField":
      return [op.from, op.to];
    case "transform":
      return op.fields;
    default:
      return [];
  }
}

/** Narrowing retypes, refused before anything runs — the values they would destroy are not recoverable. */
export function narrowingRetypes(migration: string, ops: MigrationOp[]): MigrationBlocker[] {
  const blockers: MigrationBlocker[] = [];
  for (const op of ops) {
    if (op.kind !== "retypeField" || isWidening(op.from, op.to)) continue;
    blockers.push({
      code: "NARROWING_RETYPE",
      migration,
      message: `"${migration}" narrows ${op.model}.${op.field} from ${op.from} to ${op.to}, which loses values. Add a new field of the new type and convert the values with a transform, then retire the old field.`
    });
  }
  return blockers;
}

/**
 * A versioned migration runs in two halves: its expand steps now, its contract steps (drops, an
 * overwriting copy, a unique index, a rename's release) only once released. A contract step written
 * *before* an expand step that touches the same field therefore runs after it, not before — and the
 * migration means something else: a field dropped and re-added is deleted by the late drop, a retyped
 * rename target gets the late re-copy in the old type, a transform sees a field that was meant to be
 * gone. Refused, naming the pair: reorder them, or put the later step in a migration of its own, which
 * waits for this one's release (`overtaken`).
 */
export function phaseReorders(migration: string, ops: MigrationOp[]): MigrationBlocker[] {
  const blockers: MigrationBlocker[] = [];
  const deferred: Array<{ op: MigrationOp; touches: string[] }> = [];
  for (const op of ops) {
    const touches = touched(op);
    // A rename is contract, but its expand half (create the target, copy into it) runs in place.
    const early = op.kind === "renameField" ? touched({ kind: "copyField", model: op.model, from: op.from, to: op.to, type: op.type, overwrite: false }) : touches;
    if (classify(op) === "expand" || op.kind === "renameField") {
      const earlier = deferred.find((entry) => overlaps(entry.touches, early));
      if (earlier) {
        blockers.push({
          code: "PHASE_REORDER",
          migration,
          message: `"${migration}" has a ${describeOp(earlier.op)} before a ${describeOp(op)} on the same field. With a schemaVersion the first is a contract step, withheld until released, so it would run after the second rather than before. Reorder them, or move the second into a later migration, to be deployed once this one's contract is released.`
        });
      }
    }
    if (classify(op) !== "expand") deferred.push({ op, touches });
  }
  return blockers;
}

/** The `model\0field` keys an op reads or writes; `model\0*` for one that sees whole records. */
function touched(op: MigrationOp): string[] {
  if (!("model" in op)) return [];
  const key = (field: string) => `${op.model}\0${field}`;
  switch (op.kind) {
    case "addIndex":
      return [...op.index.fields.map((field) => key(field.path)), key(`#${op.index.name}`)];
    case "dropIndex":
      return [key(`#${op.index}`)];
    case "fillIndex":
      return []; // runs last of all, and again with the contract
    case "transform":
    case "createModel":
    case "dropModel":
      return [key("*")];
    default:
      return fieldsNamed(op).map(key);
  }
}

function overlaps(a: string[], b: string[]): boolean {
  const model = (key: string) => key.slice(0, key.indexOf("\0"));
  return a.some((x) => b.some((y) => x === y || (model(x) === model(y) && (x.endsWith("\0*") || y.endsWith("\0*")))));
}

/**
 * The same between migrations: the first pair of a contract step still owed (`owed`) and a step written after
 * it (`ops`) that don't come out the same with the later one first. `null` when they can pass each other.
 *
 * Judged by the fields each names, where `phaseReorders` takes a transform for the whole record: a contract
 * can stay owed for months, and a transform waiting on a model mustn't stop every other change to it.
 */
export function overtaken(owed: readonly MigrationOp[], ops: readonly MigrationOp[]): { owed: string; op: string } | null {
  for (const late of owed) for (const op of ops) if (clash(late, op)) return { owed: describeOp(late), op: describeOp(op) };
  return null;
}

function clash(late: MigrationOp, op: MigrationOp): boolean {
  if (!("model" in late) || !("model" in op) || late.model !== op.model) return false;
  if (late.kind === "dropModel" || op.kind === "dropModel") return late.kind !== op.kind;
  // A transform reads what it likes of a record, and was written for the fields and types the record had then.
  if (late.kind === "transform" && (op.kind === "retypeField" || gone(op).length)) return true;
  if (late.kind === "fillIndex" || op.kind === "fillIndex") return false; // computed from what is stored when it runs
  if (meet(indexNames(late), indexNames(op))) return true;
  // An index follows whatever is written to its fields, and only goes with them.
  if (late.kind === "addIndex") return meet(indexedFields(late), gone(op));
  if (op.kind === "addIndex") return meet(indexedFields(op), gone(late));
  if (late.kind === "dropField" && op.kind === "dropField") return false;
  const reads = (step: MigrationOp) => (step.kind === "copyField" ? [step.from] : []);
  const writes = (step: MigrationOp) => (step.kind === "copyField" ? [step.to] : fieldsNamed(step));
  // A field about to be dropped can be copied from until it is, unless the copy is to be made again (a rename's).
  const rescued = late.kind === "dropField" && op.kind === "copyField" && !op.exact;
  return meet(writes(late), writes(op)) || meet(reads(late), writes(op)) || (!rescued && meet(writes(late), reads(op)));
}

const meet = (a: readonly string[], b: readonly string[]): boolean => a.some((name) => b.includes(name));

const indexNames = (op: MigrationOp): string[] => (op.kind === "dropIndex" ? [op.index] : indexesAdded(op).map((index) => index.name));

const indexedFields = (op: MigrationOp): string[] => indexesAdded(op).flatMap((index) => index.fields.map((field) => field.path.split(".")[0]!));

/** The field that isn't there any more once `op` has run. */
const gone = (op: MigrationOp): string[] => (op.kind === "dropField" ? [op.field] : op.kind === "renameField" ? [op.from] : []);

function describeOp(op: MigrationOp): string {
  if (!("model" in op)) return op.kind;
  switch (op.kind) {
    case "addField":
    case "dropField":
    case "retypeField":
      return `${op.kind}(${op.model}.${op.field})`;
    case "renameField":
    case "copyField":
      return `${op.kind}(${op.model}.${op.from} → ${op.to})`;
    case "addIndex":
      return `addIndex(${op.model}.${op.index.name})`;
    case "fillIndex":
      return `fillIndex(${op.model}.${op.index.name})`;
    case "dropIndex":
      return `dropIndex(${op.model}.${op.index})`;
    case "transform":
      return `transform(${op.model}, ${op.transform})`;
    default:
      return `${op.kind}(${op.model})`;
  }
}

/** Refuse a narrowing retype before anything runs. */
export function assertNoNarrowingRetype(migration: string, ops: MigrationOp[]): void {
  const blockers = narrowingRetypes(migration, ops);
  if (blockers.length) throw new MigrationBlockedError(blockers);
}

/**
 * A stable content hash of an op list, for detecting that an already-applied migration was edited.
 * Key order is normalized so a cosmetic reshuffle isn't reported as drift.
 */
export function opsHash(ops: MigrationOp[]): string {
  let hash = 0x811c9dc5; // FNV-1a offset basis
  const text = JSON.stringify(ops, (_key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    return value as unknown;
  });
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
