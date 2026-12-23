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

/** Whether a save is of some fields only. */
export const namesFields = (change: PersistedChange): boolean => change.dirty !== undefined && !change.insert;

function withFields(record: JsonObject, from: JsonObject, fields: readonly string[]): JsonObject {
  const next = { ...record };
  for (const field of fields) {
    if (from[field] === undefined) delete next[field];
    else next[field] = from[field];
  }
  return next;
}
