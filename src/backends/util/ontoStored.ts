import type { ChangeEvent, PersistedChange, PersistResult } from "../../core/Backend.ts";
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
 * Several saves of one record queued one after the other, as one. A later one needn't know what an earlier one writes: it may be
 * of another caller, who has read the record before that. (All at once: a client may send thousands of one record.)
 */
export function asOne<Save extends { record: JsonObject; dirty?: readonly string[] }>(saves: readonly Save[]): Save {
  const last = saves[saves.length - 1]!;
  const whole = saves.map((save) => !save.dirty).lastIndexOf(true);
  const named = new Map<string, Save>(); // by field, the last save that writes it
  for (const save of saves.slice(whole + 1)) {
    for (const field of save.dirty!) {
      named.delete(field);
      named.set(field, save);
    }
  }
  const record = { ...(saves[whole] ?? last).record };
  for (const [field, save] of named) setField(record, field, save.record);
  return { ...last, record, dirty: whole < 0 ? [...named.keys()] : undefined };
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

/** What the event of a write says besides, by its record, for the repositories that hear of it. */
interface Besides {
  /** In a database's transaction: the record as it was before that, where the write has read it (`null`: there was none). */
  before?: JsonObject | null;
  /** In one: the fields a save has written, where the others are as its caller knew them; none where it is written whole. */
  written?: readonly string[];
  /** Another write of the record was told of while this one was on its way, and may be the later one. */
  isOverlapped?: boolean;
}
const besides = new WeakMap<JsonObject, Besides>();

/** Have the event of `record` say that. */
export function sayOf(record: JsonObject, what: Besides): void {
  besides.set(record, what);
}

/** What the event of `record` says, if anything. */
export const saidOf = (record: JsonObject | undefined): Besides | undefined => record && besides.get(record);

/**
 * The events of a flush, or of a transaction that is stored: one of each record, as that has left it. What it has had in between was
 * nowhere to be read, and an instance that hears of it might go on to show it: a relation, where it has the record that was referenced
 * then, and not the last one. (`written`: the fields a save has written, where it says so.)
 */
export function asLeft(
  events: readonly ChangeEvent[], written: (record: JsonObject) => readonly string[] | undefined = (record) => saidOf(record)?.written
): ChangeEvent[] {
  const left = new Map<string, ChangeEvent[]>();
  for (const event of events) {
    const key = `${event.model}\0${event.uuid}`;
    const saves = event.kind === "saved" && left.get(key)?.[0]!.kind === "saved" ? left.get(key)! : [];
    saves.push(event);
    left.delete(key); // (it comes where the last of them does)
    left.set(key, saves);
  }
  return [...left.values()].map((saves) => {
    const last = saves[saves.length - 1]!;
    if (saves.length === 1 || !written(last.record!)) return last;
    const { record, dirty } = asOne(saves.map((save) => ({ record: save.record!, dirty: written(save.record!) })));
    if (saidOf(last.record)) sayOf(record, { written: dirty });
    if (!dirty && saves.some((save) => isAsStored(save.record!))) asStored(record);
    return { ...last, record };
  });
}

/** The events of what a flush has written: as that has left it (`asLeft`), or, `isInside` a transaction, each write by itself. */
export function eventsOf({ saved, removed }: PersistResult, isInside = false): ChangeEvent[] {
  const event = ({ model, record }: PersistedChange) => ({ model, uuid: String(record.uuid) });
  const events = [
    ...saved.map((change): ChangeEvent => ({ ...event(change), kind: "saved", record: change.record })),
    ...removed.map((change): ChangeEvent => ({ ...event(change), kind: "removed" }))
  ];
  if (isInside) return events;
  const written = new Map(saved.map((change) => [change.record, namesFields(change) ? change.dirty : undefined]));
  return asLeft(events, (record) => written.get(record));
}

/** Whether a save is of some fields only. */
export const namesFields = (change: PersistedChange): boolean => change.dirty !== undefined && !change.insert;

/** `record` with these `fields` as `from` has them. */
export function withFields(record: JsonObject, from: JsonObject, fields: readonly string[]): JsonObject {
  const next = { ...record };
  for (const field of fields) setField(next, field, from);
  return next;
}

/** Give `record` the field as `from` has it itself: one may be called what every object has, `constructor`, or `__proto__`. */
function setField(record: JsonObject, field: string, from: JsonObject): void {
  const value = Object.prototype.hasOwnProperty.call(from, field) ? from[field] : undefined;
  if (value === undefined) delete record[field];
  else if (field === "__proto__") Object.defineProperty(record, field, { value, enumerable: true, configurable: true, writable: true });
  else record[field] = value;
}
