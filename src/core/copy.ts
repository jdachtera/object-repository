/**
 * A copy of a stored value that shares nothing with it, so that editing one in place leaves the other as it
 * is. Several times faster than `structuredClone` on the small values records hold, which also takes a value of
 * a driver's own type for its fields: an ObjectId comes back as a plain object of its numbers. An object with a
 * form of its own (an ObjectId, a Decimal128, a regular expression, anything with `toJSON`) is a value like a
 * number, and is kept.
 */
export function copyStored<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(copyStored) as T;
  if (value instanceof Date) return new Date(value) as T;
  const own = "toJSON" in value || "_bsontype" in value || ArrayBuffer.isView(value) || value instanceof RegExp;
  if (own && Object.getPrototypeOf(value) !== Object.prototype) return value;
  const copy = { ...value } as Record<string, unknown>;
  for (const key in copy) if (typeof copy[key] === "object") copy[key] = copyStored(copy[key]);
  return copy as T;
}

/**
 * A literal value several records are made from (a default, a factory's field), for one of them: an array or a
 * plain object is copied, so that editing one record's doesn't edit the others'; anything else is itself.
 */
export function copyLiteral<T>(value: T): T {
  const plain = Array.isArray(value) || (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype);
  return plain ? copyStored(value) : value;
}
