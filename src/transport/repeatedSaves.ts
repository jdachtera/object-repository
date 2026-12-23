import type { IndexSpec, PersistedChange } from "../core/Backend.ts";
import { fieldPathsOf } from "../backends/util/indexFields.ts";
import { asOne } from "../backends/util/ontoStored.ts";
import type { JsonValue } from "../core/types.ts";
import { sameValue } from "../repository/patch.ts";

/** How many saves of one record a flush may hold as they were sent, and how many in all: see `fewSavesEach`. */
const FEW = 16;
const MOST = 64;

/** Saves of one record that are taken as one, the how-manieth of its saves that is, and what they make of its unique fields. */
interface Saves {
  /** (None, where an insert of the record has come since: what is saved after that stays behind it.) */
  saves?: PersistedChange[];
  times: number;
  values: Map<string, JsonValue>;
}

/**
 * The saves of a client's flush, where one record has many of them with those after the first few taken as one: a layer that
 * judges a save by what it makes of the stored record looks at all of that record for each, and a few bytes could have it
 * look at a large one a thousand times. The flush is stored all at once, so nobody sees what the record was in between.
 *
 * A save that may change a unique value stays behind the saves of other records of its model that come before it, one of
 * which may give that value up. `null` where a record is left with more than `MOST` of them.
 */
export function fewSavesEach(
  saves: readonly PersistedChange[],
  indexesOf: (model: string) => readonly IndexSpec[] | undefined
): PersistedChange[] | null {
  const written: PersistedChange[][] = [];
  const last = new Map<string, Saves>(); // by record
  const latest = new Map<string, PersistedChange[]>(); // by model
  const keys = new Map<string, string[]>(); // by model, the fields its unique indexes are over
  const fieldsOf = (model: string): string[] => {
    let fields = keys.get(model);
    if (!fields) {
      const unique = (indexesOf(model) ?? []).filter((index) => index.unique);
      const paths = unique.flatMap((index) => [...index.fields.map(({ path }) => path), ...fieldPathsOf(index.where)]);
      keys.set(model, (fields = [...new Set(paths.map((path) => path.split(".")[0]!))]));
    }
    return fields;
  };
  for (const change of saves) {
    const { model, record, insert } = change;
    const own = [change];
    const key = `${model}\0${String(record.uuid)}`;
    if (insert) delete last.get(key)?.saves;
    else if (record.uuid) { // (else a new record)
      const named = change.dirty && new Set(change.dirty);
      const values = fieldsOf(model).filter((field) => !named || named.has(field)).map((field) => [field, record[field] ?? null] as const);
      const before = last.get(key);
      const moves = values.some(([field, value]) => !before?.values.has(field) || !sameValue(before.values.get(field)!, value));
      if (before?.saves && before.times >= FEW && (before.saves === latest.get(model) || !moves)) {
        before.saves.push(change);
        for (const [field, value] of values) before.values.set(field, value);
        continue;
      }
      const times = (before?.times ?? 0) + 1;
      if (times > MOST) return null;
      last.set(key, { saves: own, times, values: new Map(values) });
    }
    written.push(own);
    latest.set(model, own);
  }
  return written.map((own) => (own.length === 1 ? own[0]! : asOne(own)));
}
