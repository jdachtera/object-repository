/**
 * Storing what a replica received where one of its unique indexes refuses it as it comes: the records that fit are
 * stored, those whose value another record holds are told apart. A value the records hand on to each other (a swap, a
 * shift of positions) is no conflict, whichever order they come in, though a store refuses it: it checks each write
 * as it lands.
 */
import type { InsertMode, UnmetRemoval } from "../core/Backend.ts";
import type { ExpressionNode, QueryPlan } from "../core/QueryPlan.ts";
import type { JsonObject, Uuid } from "../core/types.ts";
import { and, eq, or } from "../expressions/builders.ts";
import { field, lower } from "../expressions/values.ts";
import { UniqueConstraintError, uniqueKey, uniqueKeyValue, type UniqueKeySpec } from "../backends/util/unique.ts";

/** One write for the local store. */
export interface LocalWrite {
  kind: "save" | "remove";
  model: string;
  record: JsonObject;
  dirty?: readonly string[];
  insert?: InsertMode;
  /** What a removal is conditional on (`Backend.remove`). */
  where?: ExpressionNode;
  unmet?: UnmetRemoval;
}

/** What keeps a record out: the fields of the unique index, and the record that holds its values there (`null`: not known). */
export interface Blocker {
  fields: string[];
  holder: Uuid | null;
  /** Where it is no unique index (`fields` is empty): what the store says to the record. */
  why?: string;
}

/** The local store as `storeFitting` works on it. */
export interface FittingStore {
  /** Store these in one flush, or none of them. */
  flush(writes: readonly LocalWrite[]): Promise<unknown>;
  query(plan: QueryPlan): Promise<JsonObject[]>;
  /** The unique keys of a model, as far as they are known. */
  uniqueKeys(model: string): readonly UniqueKeySpec[];
}

/** Records whose holders one read asks for. */
const HOLDER_CHUNK = 100;

const at = (model: string, uuid: unknown): string => `${model}\u0000${String(uuid)}`;

/**
 * Store the records of `arriving` that fit, one write per record; resolves what keeps out each of the others. For a store
 * that takes writes, that is: what fails is taken to fail for what it is.
 */
export async function storeFitting<Arriving extends LocalWrite>(store: FittingStore, arriving: readonly Arriving[]): Promise<Map<Arriving, Blocker>> {
  const out = new Map<Arriving, Blocker>();
  for (let left = arriving; left.length; ) {
    const blocked = await holdersOf(store, left);
    const together = goTogether(store, left, blocked);
    if (!together.length) {
      for (const write of left) out.set(write, { fields: blocked.get(write)![0]!.spec.fields, holder: String(blocked.get(write)![0]!.record.uuid) });
      break;
    }
    await storeTogether(store, together, blocked, out);
    left = left.filter((write) => !together.includes(write)); // looked at again, as the store is now
  }
  return out;
}

/**
 * Store records that fit once all of them are. Those that make room for each other first give up their values, in a
 * flush of its own, since a store takes no swap in one. (If this process dies in between, the server's version of
 * them, which is newer, is still to be pulled.)
 */
async function storeTogether<Arriving extends LocalWrite>(
  store: FittingStore,
  together: readonly Arriving[],
  blocked: ReadonlyMap<Arriving, readonly Holder[]>,
  out: Map<Arriving, Blocker>
): Promise<void> {
  const stepping = new Map<string, { write: LocalWrite; before: JsonObject; given: Set<string> }>();
  for (const taker of together) {
    const { model } = taker;
    for (const { spec, record } of blocked.get(taker) ?? []) {
      const key = at(model, record.uuid);
      const step = stepping.get(key) ?? { write: { kind: "save", model, record: { ...record } }, before: record, given: new Set<string>() };
      const given = spec.fields.find((name) => name !== "uuid")!.split(".")[0]!;
      step.write.record[given] = null;
      step.given.add(given);
      stepping.set(key, step);
    }
  }
  const steps = [...stepping.values()];
  if (steps.length) await store.flush(steps.map(({ write, given }) => ({ ...write, dirty: [...given] })));
  try {
    await store.flush(together);
  } catch (error) {
    if (steps.length) await store.flush(steps.map(({ write, before, given }) => ({ ...write, record: before, dirty: [...given] })));
    // The store holds them to an index that isn't known here, or compares its values in another way; or it can't take one.
    await storeApart(store, together, out);
  }
}

/** Store them in as many flushes as it takes; those that don't fit even alone go to `out`. */
async function storeApart<Arriving extends LocalWrite>(store: FittingStore, writes: readonly Arriving[], out: Map<Arriving, Blocker>): Promise<void> {
  try {
    if (writes.length) await store.flush(writes);
  } catch (error) {
    if (writes.length === 1) {
      const by = error instanceof UniqueConstraintError ? { fields: error.fields } : { fields: [], why: messageOf(error) };
      return void out.set(writes[0]!, { ...by, holder: null });
    }
    const half = writes.length >> 1;
    await storeApart(store, writes.slice(0, half), out);
    await storeApart(store, writes.slice(half), out);
  }
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Another record that holds a value one of the arriving takes. */
interface Holder {
  spec: UniqueKeySpec;
  key: string;
  record: JsonObject;
}

/**
 * The arriving records that fit once all of them are stored: each value one takes is free, or held by a record that is
 * among them and gives it up. Of two that take the same value, the first.
 */
function goTogether<Arriving extends LocalWrite>(store: FittingStore, arriving: readonly Arriving[], blocked: ReadonlyMap<Arriving, readonly Holder[]>): Arriving[] {
  let group = [...arriving];
  for (;;) {
    const members = new Map(group.map((write) => [at(write.model, write.record.uuid), write]));
    const taken = new Set<string>();
    const fits = group.filter((write) => {
      const makesRoom = ({ spec, key, record }: Holder): boolean => {
        const holder = members.get(at(write.model, record.uuid));
        return holder !== undefined && uniqueKey(holder.record, spec) !== key;
      };
      if (!(blocked.get(write) ?? []).every(makesRoom)) return false;
      const values = store.uniqueKeys(write.model).flatMap((spec, i) => {
        const key = uniqueKey(write.record, spec);
        return key === null ? [] : [JSON.stringify([write.model, i, key])];
      });
      if (values.some((value) => taken.has(value))) return false;
      for (const value of values) taken.add(value);
      return true;
    });
    if (fits.length === group.length) break;
    group = fits;
  }
  // None, though one's values are free: it gave way to one that then turned out not to fit.
  return group.length ? group : arriving.filter((write) => !blocked.has(write)).slice(0, 1);
}

/** The stored records that hold a value of another uuid's among `arriving`, by the write that takes it. */
async function holdersOf<Arriving extends LocalWrite>(store: FittingStore, arriving: readonly Arriving[]): Promise<Map<Arriving, Holder[]>> {
  const out = new Map<Arriving, Holder[]>();
  for (const model of new Set(arriving.map((write) => write.model))) {
    for (const spec of store.uniqueKeys(model)) {
      const takers = arriving.filter((write) => write.model === model && uniqueKey(write.record, spec) !== null);
      const holders = new Map<string, JsonObject>();
      for (let from = 0; from < takers.length; from += HOLDER_CHUNK) {
        const held = takers.slice(from, from + HOLDER_CHUNK).map(({ record }) =>
          and(...spec.fields.map((name) => eq(spec.folded?.includes(name) ? lower(field(name)) : name, uniqueKeyValue(record, name, spec) as string)))
        );
        const rows = await store.query({ model, where: (held.length === 1 ? held[0]! : or(...held)).serialize(), order: [], paging: { start: 0 } });
        // The key decides: it has the index's predicate, and compares as the index does.
        for (const row of rows) {
          const key = uniqueKey(row, spec);
          if (key !== null) holders.set(key, row);
        }
      }
      for (const write of takers) {
        const key = uniqueKey(write.record, spec)!;
        const record = holders.get(key);
        if (record && record.uuid !== write.record.uuid) out.set(write, [...(out.get(write) ?? []), { spec, key, record }]);
      }
    }
  }
  return out;
}
