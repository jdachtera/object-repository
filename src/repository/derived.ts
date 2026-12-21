/**
 * The fields a `portable` index keeps beside the ones it covers (docs/VECTOR_SEARCH.md): a compact copy of
 * a vector, or the distinct words of a text. Computed from the *stored* record on every write, and for
 * stored records by a migration's `fillIndex`. They are stored fields, never properties.
 */
import type { FieldSpec, IndexSpec, PatchOp } from "../core/Backend.ts";
import type { JsonObject, JsonValue } from "../core/types.ts";
import { compactVector, parseVector } from "../core/vector.ts";
import { textWords } from "../expressions/textSearch.ts";

export interface DerivedField {
  /** The stored field's name (`derivedFieldName`). */
  name: string;
  /** Its stored type. */
  type: "text" | "array";
  /** The stored fields (or paths) it is computed from. */
  sources: string[];
  /** Its value for a stored record; `null` for none. */
  compute(record: Readonly<JsonObject>): JsonValue;
}

/** The names `derivedFieldName` gives, refused for properties. */
export const DERIVED_PREFIXES = ["__vec_", "__words_"] as const;

/** Whether a stored field is one a portable index keeps. */
export const isDerivedName = (name: string): boolean => DERIVED_PREFIXES.some((prefix) => name.startsWith(prefix));

/** The stored field a portable index keeps, or `null` for an index that keeps none. */
export function derivedFieldName(index: Pick<IndexSpec, "name" | "text" | "portable" | "vector">): string | null {
  if (index.vector?.portable) return `__vec_${index.name}`;
  if (index.text && index.portable) return `__words_${index.name}`;
  return null;
}

function read(record: Readonly<JsonObject>, path: string): JsonValue | undefined {
  if (path in record) return record[path];
  return path.split(".").reduce<unknown>((at, key) => (at !== null && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined), record) as JsonValue | undefined;
}

/** What `index` keeps, or `null`. */
export function derivedField(index: IndexSpec): DerivedField | null {
  const name = derivedFieldName(index);
  if (name === null) return null;
  const sources = index.fields.map((field) => field.path);
  if (index.vector) {
    return {
      name,
      type: "text",
      sources,
      compute: (record) => {
        const vector = parseVector(read(record, sources[0]!));
        return vector && compactVector(vector);
      }
    };
  }
  return {
    name,
    type: "array",
    sources,
    // `""` marks a record whose words are recorded even when it has none (`WORDS_RECORDED`).
    compute: (record) => {
      const words = new Set<string>([WORDS_RECORDED]);
      for (const source of sources) {
        const value = read(record, source);
        if (typeof value === "string") for (const word of textWords(value)) words.add(word);
      }
      return [...words].sort();
    }
  };
}

/** In every word list: a store can count the records that have one, and so knows when all of them do. */
export const WORDS_RECORDED = "";

export function derivedFields(indexes: readonly IndexSpec[] | undefined): DerivedField[] {
  return (indexes ?? []).flatMap((index) => derivedField(index) ?? []);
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

const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/** The derived fields a patch changes: those with a source among its keys. */
export function derivedTouched(fields: readonly DerivedField[], keys: readonly string[]): DerivedField[] {
  if (!fields.length) return [];
  return fields.filter((field) => field.sources.some((source) => keys.some((key) => overlaps(source, key))));
}

/**
 * `ops` with an op for each derived field it determines: one whose sources it all sets to given values or
 * unsets. For any other touched field the record has to be read (`derivedTouched` without an op here).
 */
export function deriveOps(fields: readonly DerivedField[], ops: Record<string, PatchOp>): Record<string, PatchOp> {
  const touched = derivedTouched(fields, Object.keys(ops));
  if (!touched.length) return ops;
  const out = { ...ops };
  for (const field of touched) {
    const given: JsonObject = {};
    const literal = field.sources.every((source) => {
      const op = ops[source];
      if (op?.kind === "set") given[source] = op.value as JsonValue;
      return op?.kind === "set" || op?.kind === "unset";
    });
    if (!literal) continue;
    const value = field.compute(given);
    out[field.name] = value === null ? { kind: "unset" } : { kind: "set", value };
  }
  return out;
}
