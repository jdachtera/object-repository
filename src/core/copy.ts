/**
 * A copy of a stored value that shares nothing with it, so that editing one in place leaves the other as it
 * is. Several times faster than `structuredClone` on the small values records hold. An object of a class (a
 * driver's ObjectId or Long, a `Set`, one of the application's own) is a value like a number, and is kept: what it
 * takes to make another of it isn't known here.
 */
export function copyStored<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(copyStored) as T;
  if (value instanceof Date) return new Date(value) as T;
  if (!isPlain(value)) return value;
  const copy = { ...value } as Record<string, unknown>;
  for (const key in copy) if (typeof copy[key] === "object") copy[key] = copyStored(copy[key]);
  return copy as T;
}

/** Whether an object has no class: its prototype is none, or one that has none itself (`Object.prototype`, of any realm). */
export function isPlain(value: object): boolean {
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * A literal value several records are made from (a default, a factory's field), for one of them: an array or a
 * plain object is copied, so that editing one record's doesn't edit the others'; anything else, inside it too, is
 * itself. (One that is edited in place, a `Set` say, belongs in a function that makes it.)
 */
export function copyLiteral<T>(value: T): T {
  return typeof value === "object" && value !== null && (Array.isArray(value) || isPlain(value)) ? copyStored(value) : value;
}
