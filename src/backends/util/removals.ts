import type { PersistedChange } from "../../core/Backend.ts";
import type { ExpressionNode } from "../../core/QueryPlan.ts";
import type { JsonObject } from "../../core/types.ts";
import { RemovalConditionError } from "../../core/errors.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { parse } from "../../expressions/parse.ts";

const keyOf = (change: PersistedChange): string => `${change.model}\0${String(change.record.uuid)}`;

/**
 * The conditions of a flush's removals (`Backend.remove`), as the reference judges them: on the record as the
 * flush's own saves leave it, or as stored where they don't touch it.
 */
export class RemovalConditions {
  private readonly parsed = new Map<ExpressionNode, Expression>();
  private readonly saved = new Map<string, JsonObject>();

  constructor(saves: readonly PersistedChange[]) {
    for (const change of saves) this.saved.set(keyOf(change), change.record);
  }

  /** The record one of the flush's saves makes of the one to be removed, if any does. */
  savedAs(removal: PersistedChange): JsonObject | undefined {
    return this.saved.get(keyOf(removal));
  }

  /** Whether `removal` applies, given what is stored of its record; throws where the flush depends on it. */
  isMet(removal: PersistedChange, stored: JsonObject | undefined): boolean {
    if (!removal.where) return true;
    let where = this.parsed.get(removal.where);
    if (!where) this.parsed.set(removal.where, (where = parse(removal.where)));
    const record = this.savedAs(removal) ?? stored;
    return (record !== undefined && where.match(record)) || unmet(removal);
  }
}

/** `removal`'s condition isn't met: false, or an error where the flush depends on it. */
export function unmet(removal: PersistedChange): false {
  if (removal.unmet === "fail") throw new RemovalConditionError(removal.model, String(removal.record.uuid));
  return false;
}
