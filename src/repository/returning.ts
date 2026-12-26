/**
 * Increment-and-return: patch one record and learn the values *this* write read and left, atomically —
 * the portable `UPDATE … RETURNING` (`RepositoryManager.sequence`, and `Repository.patch(…, { returning: true })`
 * where the backend has no `queueRewrite`, which computes the record in the write itself, nor `patchInTurn`).
 *
 * It is a compare-and-set over the guarded `patchMany` every engine runs atomically per record (a
 * native set-update, rows locked for the write, one readwrite transaction, one step): read the record,
 * compute its new state in JS (`compute`, the reference's `applyPatch`), and write the changed fields
 * only if each still holds the value read. A write between the read and the guarded write fails the
 * guard and the whole step is tried again, so no two callers can both act on the same state — two
 * concurrent `inc(1)`s return different values. Costs two round trips, more under contention.
 */
import type { Backend, PatchOp } from "../core/Backend.ts";
import { isMultiPatching } from "../core/Backend.ts";
import type { ExpressionNode } from "../core/QueryPlan.ts";
import type { Context, JsonObject, JsonValue } from "../core/types.ts";
import { ObjectRepositoryError } from "../core/errors.ts";
import { copyStored } from "../core/copy.ts";
import { sameValue } from "./patch.ts";

/** How many times a contended compare-and-set is tried before giving up (`PatchContentionError`). */
export const RETURNING_ATTEMPTS = 64;

/** Wait a little before a contended compare-and-set is tried again, longer each time: let another writer through. */
export const backOff = (attempt: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(attempt, 10)));

/** A patch (a `removeWhere`, an `upsert`, a record pass of a migration) kept losing its compare-and-set to concurrent writers of the record. */
export class PatchContentionError extends ObjectRepositoryError {
  constructor(
    readonly model: string,
    readonly attempts: number,
    write: "patch" | "removal" | "rewrite" | "upsert" = "patch",
    /** The record hasn't changed: the store doesn't find the values it returned itself. */
    unmatched = false
  ) {
    super(
      unmatched
        ? `A ${write} on "${model}" could not hold the record to what was read: the store doesn't find it by the values it returned ` +
            "(one of a type of the driver's own, sent as text?). Nothing was written to it."
        : `A ${write} on "${model}" lost to concurrent writes of the record ${attempts} times in a row; nothing was written to it.`,
      "PATCH_CONTENTION"
    );
    this.name = "PatchContentionError";
  }
}

/**
 * Patch the first record `where` matches with the new state `compute` makes of it (it may mutate and
 * return its argument), and resolve that record before and after — or `null` when none matches.
 */
export async function patchReturning(
  backend: Backend,
  ctx: Context,
  model: string,
  where: ExpressionNode,
  compute: (row: JsonObject) => JsonObject
): Promise<{ before: JsonObject; after: JsonObject } | null> {
  if (!isMultiPatching(backend)) {
    throw new Error(`A returning patch needs a backend with patchMany (an atomic guarded update); this one has none.`);
  }
  for (let attempt = 1; attempt <= RETURNING_ATTEMPTS; attempt++) {
    const [row] = await backend.query({ model, where, order: [], paging: { start: 0, end: 1 } }, ctx);
    if (!row) return null;
    const before = copyStored(row);
    const after = compute(copyStored(row));
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => name !== "uuid" && !sameValue(before[name], after[name]));
    if (changed.length === 0) return { before, after };
    const guard: ExpressionNode = {
      type: "and",
      expressions: [where, { type: "compare", property: "uuid", comparator: "=", value: row.uuid! }, ...changed.map((name) => unchanged(model, name, before[name]))]
    };
    const ops: Record<string, PatchOp> = Object.fromEntries(
      changed.map((name) => [name, after[name] === undefined ? { kind: "unset" } : { kind: "set", value: after[name] as JsonValue }])
    );
    if ((await backend.patchMany(model, guard, ops, ctx)) > 0) return { before, after };
    await backOff(attempt); // lost to a concurrent write: read it again
  }
  throw new PatchContentionError(model, RETURNING_ATTEMPTS);
}

/** The guard that `name` still holds `value` (null-or-absent for none). */
function unchanged(model: string, name: string, value: JsonValue | undefined): ExpressionNode {
  if (value === undefined || value === null) return { type: "isNull", property: name, negated: false };
  if (typeof value === "object" && !Array.isArray(value)) {
    throw new Error(`A returning patch on "${model}" can't guard "${name}", an object value: patch the fields inside it as their own fields, or without \`returning\`.`);
  }
  return { type: "compare", property: name, comparator: "=", value };
}
