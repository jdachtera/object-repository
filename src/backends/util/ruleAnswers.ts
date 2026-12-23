import type { Context, JsonObject } from "../../core/types.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { parse } from "../../expressions/parse.ts";
import { foldNoValuesIn } from "../../repository/storedForm.ts";
import type { AccessPolicy } from "../decorators/PolicyBackend.ts";

/**
 * The rules of an `AccessPolicy` as `PolicyBackend` and `SyncTargetAdapter` ask them. An answer that can only be a mistake
 * of the application's is an error of the server's own (not a refusal, which the caller would be told): a promise is
 * truthy and would allow every write, and what is no expression would be no filter at all, without anyone noticing.
 */
export function mayWrite(policy: AccessPolicy, model: string, record: JsonObject, ctx: Context): boolean {
  return !policy.write || !!settled("write", model, policy.write(model, record, ctx));
}

/**
 * The filter `read` answers with; `null` for none. What the context doesn't hold (`eq("owner", ctx.identity?.id)` for somebody
 * who isn't signed in) is compared as in a repository's filter: it is nobody's, not that of the records without an owner.
 */
export function readRule(policy: AccessPolicy, model: string, ctx: Context): Expression | null {
  const filter = policy.read ? settled("read", model, policy.read(model, ctx)) : null;
  if (filter === null) return null;
  if (typeof (filter as Partial<Expression> | undefined)?.serialize === "function") {
    const node = filter.serialize();
    const folded = foldNoValuesIn(node);
    return folded === node ? filter : parse(folded);
  }
  throw mistaken("read", model, filter, "a filter, or null where all of the model may be read");
}

/** The fields `hide` names; `null` for none. */
export function hiddenNames(policy: AccessPolicy, model: string, ctx: Context): string[] | null {
  const names: unknown = policy.hide && settled("hide", model, policy.hide(model, ctx));
  if (!names) return null;
  if (typeof names === "string" || typeof (names as Partial<Iterable<string>>)[Symbol.iterator] !== "function") {
    throw mistaken("hide", model, names, "a list of field names, or null");
  }
  const hidden = [...(names as Iterable<string>)];
  // Fields are hidden whole: a path into one would hide nothing.
  const other = hidden.find((name) => typeof name !== "string" || name.includes("."));
  if (other !== undefined) throw mistaken("hide", model, other, "the names of whole fields: to hide a part of one, hide all of it");
  return hidden.length ? hidden : null;
}

function settled<T>(rule: string, model: string, answer: T): T {
  if (typeof (answer as { then?: unknown } | null | undefined)?.then !== "function") return answer;
  Promise.resolve(answer).catch(() => {}); // it has nobody else to tell
  throw mistaken(rule, model, answer, "at once: what it has to look up belongs in the request's context, or in a cache it can read");
}

function mistaken(rule: string, model: string, answer: unknown, expected: string): Error {
  const promised = typeof (answer as { then?: unknown } | null | undefined)?.then === "function";
  const shown = promised ? "a promise" : typeof answer === "string" ? JSON.stringify(answer) : String(answer);
  return new Error(`AccessPolicy.${rule} answered ${shown} for "${model}". It has to answer ${expected}.`);
}
