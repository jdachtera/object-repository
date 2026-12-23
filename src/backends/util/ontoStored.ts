import type { PersistedChange } from "../../core/Backend.ts";
import type { JsonObject } from "../../core/types.ts";

/**
 * The saves of a flush as a store that keeps whole records writes them. A save that names the fields that changed
 * (`Backend.save`'s `dirty`) has the others as its caller knew them, and another writer may have changed those since: it
 * writes the ones it names, into the record as `stored` has it, or an earlier save of the flush has left it. A record that
 * isn't there (any more) is written whole, as one is that names no fields.
 */
export function ontoStored(saves: PersistedChange[], stored: (change: PersistedChange) => JsonObject | undefined): PersistedChange[] {
  if (!saves.some(namesFields)) return saves;
  const left = new Map<string, JsonObject>();
  return saves.map((change) => {
    const key = `${change.model}\0${String(change.record.uuid)}`;
    const before = namesFields(change) ? (left.get(key) ?? stored(change)) : undefined;
    const written = before ? { ...change, record: withFields(before, change.record, change.dirty!) } : change;
    left.set(key, written.record);
    return written;
  });
}

/**
 * Two saves of one record queued one after the other, as one. The later one needn't know what the earlier one writes: it may be
 * of another caller, who has read the record before that.
 */
export function asOne<Save extends { record: JsonObject; dirty?: readonly string[] }>(first: Save, then: Save): Save {
  const { dirty } = then;
  if (!dirty) return then;
  if (!first.dirty) return { ...then, dirty: undefined, record: withFields(first.record, then.record, dirty) };
  const before = first.dirty.filter((field) => !dirty.includes(field));
  return { ...then, record: withFields(then.record, first.record, before), dirty: [...before, ...dirty] };
}

const exact = new WeakSet<JsonObject>();

/**
 * `record`, for a change event: the record as it is stored. A database is sent the fields a save changed and answers nothing of
 * the others, so the event of such a save has those as its caller knew them (`StoreQueue.told`); any other event says so here.
 */
export function asStored(record: JsonObject): JsonObject {
  exact.add(record);
  return record;
}

export const isAsStored = (record: JsonObject): boolean => exact.has(record);

/** Whether a save is of some fields only. */
export const namesFields = (change: PersistedChange): boolean => change.dirty !== undefined && !change.insert;

function withFields(record: JsonObject, from: JsonObject, fields: readonly string[]): JsonObject {
  const next = { ...record };
  for (const field of fields) {
    // (Its own: a field may be named as something every object answers to, `constructor` say, and be gone from the record.)
    const value = Object.prototype.hasOwnProperty.call(from, field) ? from[field] : undefined;
    if (value === undefined) delete next[field];
    else next[field] = value;
  }
  return next;
}
