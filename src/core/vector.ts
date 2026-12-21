/**
 * Vectors as the library stores and compares them (docs/VECTOR_SEARCH.md): the stored text form, the
 * metrics, and the compact copy a `portable: "compact"` index keeps — one bit per dimension.
 */

/** How two vectors are compared. A higher score is better for each: see `vectorScore`. */
export type VectorMetric = "cosine" | "dot" | "euclidean";

/** Why `value` isn't a vector of `dimensions` numbers a store can hold, or `null`. */
export function vectorIssue(value: unknown, dimensions: number): string | null {
  if (!Array.isArray(value) && !(value instanceof Float32Array) && !(value instanceof Float64Array)) return "Expected a vector (an array of numbers)";
  if (value.length !== dimensions) return `Expected a vector of ${dimensions} dimensions, got ${value.length}`;
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "number" || !Number.isFinite(Math.fround(value[i] as number))) return `Expected a finite 32-bit number at dimension ${i}`;
  }
  return null;
}

/** The shortest decimal that reads back as the same 32-bit float. */
function float32Text(value: number): string {
  const single = Math.fround(value);
  if (single === 0) return "0";
  // Nine significant digits always suffice; most values need eight, a round one far fewer.
  let best = Number(single.toPrecision(9));
  for (let digits = 8; digits > 0; digits--) {
    const shorter = Number(single.toPrecision(digits));
    if (Math.fround(shorter) !== single) break;
    best = shorter;
  }
  return String(best);
}

/** A vector's stored form, `[0.1,0.2,…]` at 32-bit precision: pgvector's text format. */
export function formatVector(vector: ArrayLike<number>): string {
  const parts = new Array<string>(vector.length);
  for (let i = 0; i < vector.length; i++) parts[i] = float32Text(vector[i]!);
  return `[${parts.join(",")}]`;
}

/** Read a stored vector; `null` for a value that isn't one. */
export function parseVector(stored: unknown): number[] | null {
  if (typeof stored !== "string") return null;
  try {
    const vector = JSON.parse(stored) as unknown;
    return Array.isArray(vector) && vector.every((part) => typeof part === "number") ? (vector as number[]) : null;
  } catch {
    return null;
  }
}

/**
 * How close `a` is to `b`, higher being closer: cosine similarity, the dot product, or the negated
 * euclidean distance. `null` where there is no answer: different lengths, or an all-zero vector under
 * cosine, which has no direction.
 */
export function vectorScore(metric: VectorMetric, a: ArrayLike<number>, b: ArrayLike<number>): number | null {
  if (a.length !== b.length) return null;
  let dot = 0;
  let aa = 0;
  let bb = 0;
  let distance = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    aa += x * x;
    bb += y * y;
    distance += (x - y) * (x - y);
  }
  if (metric === "dot") return dot;
  if (metric === "euclidean") return distance === 0 ? 0 : -Math.sqrt(distance);
  if (aa === 0 || bb === 0) return null;
  return Math.max(-1, Math.min(1, dot / Math.sqrt(aa * bb)));
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** By character code; out of any table's range for a character that isn't base64. */
const SIXTET = new Uint32Array(128).fill(0xffffffff);
for (let i = 0; i < 64; i++) SIXTET[ALPHABET.charCodeAt(i)] = i;

/**
 * A vector's compact copy: one bit per dimension (set where the value is above zero), six to a base64
 * character, the last one padded with zero bits. 1,536 dimensions take 256 characters.
 */
export function compactVector(vector: ArrayLike<number>): string {
  let out = "";
  for (let at = 0; at < vector.length; at += 6) {
    let bits = 0;
    for (let i = 0; i < 6; i++) bits = (bits << 1) | (at + i < vector.length && vector[at + i]! > 0 ? 1 : 0);
    out += ALPHABET[bits];
  }
  return out;
}

/**
 * Rank compact copies against `query`: the returned function gives a copy the sum of the query's values,
 * each with the sign the copy has there. The whole query against one bit a dimension ranks better than
 * one bit against one bit. The sums of six dimensions are looked up, one table per character. `null` for a
 * copy of another length.
 */
export function compactScorer(query: ArrayLike<number>): (compact: string) => number | null {
  const characters = Math.ceil(query.length / 6);
  const table = new Float64Array(characters * 64);
  for (let c = 0; c < characters; c++) {
    for (let bits = 0; bits < 64; bits++) {
      let sum = 0;
      for (let i = 0; i < 6; i++) {
        const value = query[c * 6 + i];
        if (value !== undefined) sum += (bits >> (5 - i)) & 1 ? value : -value;
      }
      table[c * 64 + bits] = sum;
    }
  }
  return (compact) => {
    if (compact.length !== characters) return null;
    let score = 0;
    for (let c = 0; c < characters; c++) score += table[c * 64 + SIXTET[compact.charCodeAt(c)]!]!;
    return Number.isNaN(score) ? null : score;
  };
}
