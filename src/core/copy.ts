/**
 * A copy of a stored value that shares nothing with it, so that editing one in place leaves the other as it
 * is. Several times faster than `structuredClone` on the small values records hold. An object with a form of
 * its own (a driver's ObjectId, anything with `toJSON`) is a value like a number, and is kept.
 */
export function copyStored<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(copyStored) as T;
  if (value instanceof Date) return new Date(value) as T;
  if (Object.getPrototypeOf(value) !== Object.prototype && ("toJSON" in value || "_bsontype" in value || ArrayBuffer.isView(value))) return value;
  const copy = { ...value } as Record<string, unknown>;
  for (const key in copy) if (typeof copy[key] === "object") copy[key] = copyStored(copy[key]);
  return copy as T;
}
