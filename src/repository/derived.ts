/**
 * The fields a `portable` index keeps beside the ones it covers (docs/VECTOR_SEARCH.md): a compact copy of
 * a vector, or the distinct words of a text. Computed from the *stored* record on every write, and for
 * stored records by a migration's `fillIndex`. They are stored fields, never properties.
 *
 * Each belongs to one source field, not to the index: an index over two texts keeps two word lists, and
 * two indexes over one field share its copy. So whoever writes a source field knows everything its copy
 * depends on, whatever the rest of the record holds by then.
 */
import type { FieldSpec, IndexSpec, PatchOp } from "../core/Backend.ts";
import { fnv1a } from "../core/hash.ts";
import type { JsonObject, JsonValue } from "../core/types.ts";
import { compactVector, parseVector } from "../core/vector.ts";
import { textWords } from "../expressions/textSearch.ts";

export interface DerivedField {
  /** The stored field's name (`derivedFieldNames`). */
  name: string;
  /** Its stored type. */
  type: "text" | "array";
  /** The stored field (or path) it is computed from. */
  source: string;
  /** Its value for a stored record; `null` for none. */
  compute(record: Readonly<JsonObject>): JsonValue;
}

/** Names starting so are the library's own, on every stored record; properties can't have them. */
export const LIBRARY_PREFIX = "__";

/** Whether a stored field is one the library keeps, such as a portable index's: never the application's data. */
export const isDerivedName = (name: string): boolean => name.startsWith(LIBRARY_PREFIX) && !(name in Object.prototype);

type PortableIndex = Pick<IndexSpec, "fields" | "text" | "portable" | "vector">;

/** The longest name every store takes as a column (Postgres cuts one at 63 bytes). */
const MAX_NAME = 60;

function derivedName(kind: "vec" | "words", source: string): string {
  const name = `${LIBRARY_PREFIX}${kind}_${source}`;
  const plain = name.replace(/[^A-Za-z0-9_]/g, "_");
  // A path, or a name cut short, could meet another field's: told apart by a hash of the source.
  return plain === name && name.length <= MAX_NAME ? name : `${plain.slice(0, MAX_NAME - 9)}_${fnv1a(source)}`;
}

/** The stored fields a portable index keeps, one per field it covers; none for an index that keeps nothing. */
export function derivedFieldNames(index: PortableIndex): string[] {
  return derivedFieldsOf(index).map((field) => field.name);
}

/** The word list a portable text index keeps for `source`, one of its fields. */
export const wordListName = (source: string): string => derivedName("words", source);

/** The compact copy a portable vector index keeps of `source`. */
export const compactName = (source: string): string => derivedName("vec", source);

function read(record: Readonly<JsonObject>, path: string): JsonValue | undefined {
  if (path in record) return record[path];
  return path.split(".").reduce<unknown>((at, key) => (at !== null && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined), record) as JsonValue | undefined;
}

/** What `index` keeps. */
export function derivedFieldsOf(index: PortableIndex): DerivedField[] {
  if (index.vector?.portable) {
    return index.fields.map(({ path }) => ({
      name: compactName(path),
      type: "text",
      source: path,
      compute: (record) => {
        const vector = parseVector(read(record, path));
        return vector && compactVector(vector);
      }
    }));
  }
  if (!index.text || !index.portable) return [];
  return index.fields.map(({ path }) => ({
    name: wordListName(path),
    type: "array",
    source: path,
    // `""` marks a record whose words are recorded even when it has none (`WORDS_RECORDED`).
    compute: (record) => {
      const value = read(record, path);
      return [...new Set([WORDS_RECORDED, ...(typeof value === "string" ? textWords(value) : [])])].sort();
    }
  }));
}

/** In every word list: a store can count the records that have one, and so knows when all of them do. */
export const WORDS_RECORDED = "";

/** What `indexes` keep, each field once. */
export function derivedFields(indexes: readonly IndexSpec[] | undefined): DerivedField[] {
  return [...new Map((indexes ?? []).flatMap(derivedFieldsOf).map((field) => [field.name, field])).values()];
}

/** `fields` with the ones `indexes` keep. */
export function withDerivedFields(fields: readonly FieldSpec[], indexes: readonly IndexSpec[] | undefined): FieldSpec[] {
  const known = new Set(fields.map((field) => field.name));
  return [...fields, ...derivedFields(indexes).filter((field) => !known.has(field.name)).map(({ name, type }) => ({ name, type }))];
}

/** Set `field` on `record` to what the record's sources give. */
export function applyDerived(record: JsonObject, field: DerivedField): void {
  const value = field.compute(record);
  if (value === null) delete record[field.name];
  else record[field.name] = value;
}

/** `record` without the library's own fields, for code that isn't the library's (the same object when it has none). */
export function withoutDerived(record: JsonObject): JsonObject {
  if (!Object.keys(record).some(isDerivedName)) return record;
  return Object.fromEntries(Object.entries(record).filter(([name]) => !isDerivedName(name)));
}

const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/** The derived fields a write of `keys` (fields, or paths into them) changes. */
export function derivedTouched(fields: readonly DerivedField[], keys: readonly string[]): DerivedField[] {
  if (!fields.length) return [];
  return fields.filter((field) => keys.some((key) => overlaps(field.source, key)));
}

/**
 * The `dirty` hint of a save whose record `record` holds: a derived field is in it exactly when its source
 * is. A copy that differs while its source doesn't says that the stored source was written by someone else
 * since this record was read, and that copy is theirs to keep.
 */
export function withDerivedDirty(fields: readonly DerivedField[], dirty: readonly string[]): string[] {
  const names = new Set(fields.map((field) => field.name));
  return [...new Set([...dirty.filter((name) => !names.has(name)), ...derivedTouched(fields, dirty).map((field) => field.name)])];
}

/**
 * `ops` with an op for each derived field whose source they set to a given value or unset, itself or as part
 * of the whole value it is in. For one they compute in the store, or reach into, the record has to be read
 * (`derivedTouched` without an op here).
 */
export function deriveOps(fields: readonly DerivedField[], ops: Record<string, PatchOp>): Record<string, PatchOp> {
  const touched = derivedTouched(fields, Object.keys(ops));
  if (!touched.length) return ops;
  const out = { ...ops };
  for (const field of touched) {
    const [write, another] = Object.entries(ops).filter(([name]) => overlaps(field.source, name));
    const [name, op] = write!;
    if (another || !(field.source === name || field.source.startsWith(`${name}.`)) || (op.kind !== "set" && op.kind !== "unset")) continue;
    const value = field.compute(op.kind === "set" ? { [name]: op.value as JsonValue } : {});
    out[field.name] = value === null ? { kind: "unset" } : { kind: "set", value };
  }
  return out;
}
