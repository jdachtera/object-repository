/**
 * Vectors as the library stores and compares them (docs/VECTOR_SEARCH.md): the stored text form, the
 * metrics, and the compact copy a `portable: "compact"` index keeps: about one bit per dimension.
 */

/** How two vectors are compared. A higher score is better for each: see `vectorScore`. */
export type VectorMetric = "cosine" | "dot" | "euclidean";

/** A vector() field's type where a store or a migration asks for one: `vector(<dimensions>)`. */
export type VectorType = `vector(${number})`;

export const vectorType = (dimensions: number): VectorType => `vector(${dimensions})`;

/** How many dimensions the values of a stored type have, or `null` for a type other than `vector(n)`. */
export function vectorDimensions(type: string | undefined): number | null {
  const match = type ? /^vector\((\d+)\)$/.exec(type) : null;
  return match ? Number(match[1]) : null;
}

/** Why `value` isn't a vector of `dimensions` numbers a store can hold, or `null`. */
export function vectorIssue(value: unknown, dimensions: number): string | null {
  if (!Array.isArray(value) && !(value instanceof Float32Array) && !(value instanceof Float64Array)) return "Expected a vector (an array of numbers)";
  if (value.length !== dimensions) return `Expected a vector of ${dimensions} dimensions, got ${value.length}`;
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "number" || !Number.isFinite(Math.fround(value[i] as number))) return `Expected a finite 32-bit number at dimension ${i}`;
  }
  return null;
}

/**
 * The shortest decimal that reads back as the same 32-bit float, the nearest to its value among several, the
 * even one between two as near: what Postgres prints, so a native `vector` column gives back this text
 * (`canonicalVector`).
 */
function float32Text(value: number): string {
  const single = Math.fround(value);
  if (single === 0) return "0";
  const size = Math.abs(single);
  if (size >= 1e-4 && size < 1e6) {
    // Here the decimals are whole numbers divided by a power of ten a double holds exactly, which is far
    // faster than text. `whole` is off by less than 1e-6, so only next to a half could it round the wrong way.
    const first = 8 - Math.floor(Math.log10(size));
    let best = NaN;
    for (let places = first; places >= 0; places--) {
      const power = POWERS[places]!;
      const whole = size * power;
      const rounded = Math.round(whole);
      if (Math.abs(whole - rounded) > 0.499999) return shortestText(single);
      if (Math.fround(rounded / power) !== size) break;
      best = rounded / power;
    }
    if (!Number.isNaN(best)) return String(single < 0 ? -best : best);
  }
  return shortestText(single);
}

const POWERS = Array.from({ length: 14 }, (_, places) => Number(`1e${places}`));

/** `float32Text` for any value. */
function shortestText(single: number): string {
  // Nine significant digits always suffice; most values need eight, a round one far fewer.
  let best = single.toPrecision(9);
  for (let digits = 8; digits > 0; digits--) {
    let shorter = single.toPrecision(digits);
    // `toPrecision` rounds a half up: where exactly a half is cut off, an odd last digit gives way to the even one.
    if (Number(best) === single && /5(e|$)/.test(best)) shorter = shorter.replace(/[13579](?=e|$)/, (digit) => String(Number(digit) - 1));
    if (Math.fround(Number(shorter)) !== single) break;
    best = shorter;
  }
  return String(Number(best));
}

/** A vector's stored form, `[0.1,0.2,…]` at 32-bit precision: pgvector's text format. */
export function formatVector(vector: ArrayLike<number>): string {
  const parts = new Array<string>(vector.length);
  for (let i = 0; i < vector.length; i++) parts[i] = float32Text(vector[i]!);
  return `[${parts.join(",")}]`;
}

/**
 * A vector as Postgres prints it from a native column, in the stored form. The digits are the same; below
 * 0.0001 and from a million on it writes an exponent (`1e-05`), and there its choice of digits can differ too.
 */
export function canonicalVector(text: string): string {
  let out = "";
  let from = 0;
  for (let at = text.indexOf("e"); at >= 0; at = text.indexOf("e", from)) {
    const start = text.lastIndexOf(",", at) + 1 || 1;
    const comma = text.indexOf(",", at);
    const end = comma < 0 ? text.length - 1 : comma;
    out += text.slice(from, start) + float32Text(Number(text.slice(start, end)));
    from = end;
  }
  out += text.slice(from);
  return out.includes("-0,") || out.includes("-0]") ? out.replace(/-0(?=[,\]])/g, "0") : out;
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

const SINGLE = new Float32Array(1);
const BITS = new Uint32Array(SINGLE.buffer);
/** Characters a number takes in a compact copy: the upper 24 bits of its 32-bit float, some 4 digits. */
const NUMBER = 4;
const HEADER = 3 * NUMBER;

function numberText(value: number): string {
  SINGLE[0] = Math.max(-3.4e38, Math.min(3.4e38, value));
  const bits = BITS[0]! >>> 8;
  return ALPHABET[bits >>> 18]! + ALPHABET[(bits >>> 12) & 63]! + ALPHABET[(bits >>> 6) & 63]! + ALPHABET[bits & 63]!;
}

function numberAt(text: string, at: number): number {
  let bits = 0;
  for (let i = at; i < at + NUMBER; i++) {
    const sixtet = SIXTET[text.charCodeAt(i)];
    if (sixtet === undefined || sixtet > 63) return NaN;
    bits = (bits << 6) | sixtet;
  }
  BITS[0] = bits << 8;
  return SINGLE[0]!;
}

const mean = (vector: ArrayLike<number>): number => {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i]!;
  return sum / vector.length;
};

/**
 * A vector's compact copy: one bit per dimension, set where the value is above the vector's own mean, six
 * to a base64 character (the last one padded with zero bits). Measured from the mean rather than from zero,
 * the bits tell vectors without negative values apart too. In front of them three numbers: the mean, the
 * standard deviation, and how far from the mean a value is taken to be. With these a copy gives an estimate
 * of the real score, the vector's length included. 1,536 dimensions take 268 characters.
 */
export function compactVector(vector: ArrayLike<number>): string {
  const centre = mean(vector);
  let squares = 0;
  let distances = 0;
  let bits = 0;
  let text = "";
  for (let i = 0; i < vector.length; i++) {
    const offset = vector[i]! - centre;
    squares += offset * offset;
    distances += Math.abs(offset);
    bits = (bits << 1) | (offset > 0 ? 1 : 0);
    if (i % 6 === 5) {
      text += ALPHABET[bits];
      bits = 0;
    }
  }
  const rest = vector.length % 6;
  if (rest) text += ALPHABET[bits << (6 - rest)];
  const deviation = Math.sqrt(squares / vector.length);
  // 0 says that every value is the mean (`isFlatCopy`), so nothing else is rounded down to it. What the sum
  // itself rounds is far below the last place of a 32-bit value.
  const flat = deviation <= 1e-11 * Math.abs(centre);
  const spread = (value: number) => numberText(flat ? 0 : Math.max(1e-37, value));
  return numberText(centre) + spread(deviation) + spread(squares / distances) + text;
}

/**
 * Whether a compact copy is of a vector without any spread: all-zero, as some applications store for a failed
 * embedding, or constant. Its estimate is its score, so of many such vectors only the best few matter.
 */
export const isFlatCopy = (compact: string): boolean => compact.startsWith("AAAA", NUMBER);

/**
 * Rank compact copies against `query`: the returned function gives a copy an estimate that orders as
 * `vectorScore` does under `metric`. `NaN` for a vector that has no score (all-zero, by cosine), `null` for a
 * text that isn't a copy of as many dimensions.
 *
 * The query is split as the copies are, into its mean and what is left of each value, and
 * `dot(q, v) = n · mean(q) · mean(v) + sum(q's offsets · v's offsets)`. For `v`'s offsets a copy has the signs and
 * one size. The whole query against one bit a dimension ranks better than one bit against one bit. The
 * sums of six dimensions are looked up, one table per character.
 */
export function compactScorer(metric: VectorMetric, query: ArrayLike<number>): (compact: string) => number | null {
  const size = query.length;
  const centre = mean(query);
  const characters = Math.ceil(size / 6);
  const table = new Float64Array(characters * 64);
  for (let c = 0; c < characters; c++) {
    for (let bits = 0; bits < 64; bits++) {
      let sum = 0;
      for (let i = 0; i < 6 && c * 6 + i < size; i++) {
        const offset = query[c * 6 + i]! - centre;
        sum += (bits >> (5 - i)) & 1 ? offset : -offset;
      }
      table[c * 64 + bits] = sum;
    }
  }
  return (compact) => {
    if (compact.length !== HEADER + characters) return null;
    const [average, deviation, step] = [numberAt(compact, 0), numberAt(compact, NUMBER), numberAt(compact, 2 * NUMBER)];
    let signs = 0;
    for (let c = 0; c < characters; c++) signs += table[c * 64 + SIXTET[compact.charCodeAt(HEADER + c)]!]!;
    const dot = size * centre * average + step * signs;
    const squared = size * (average * average + deviation * deviation);
    if (Number.isNaN(dot + squared)) return null;
    if (metric === "dot") return dot;
    // The squared distance is the query's squared length, the same for every copy, less this.
    if (metric === "euclidean") return 2 * dot - squared;
    return squared === 0 ? NaN : dot / Math.sqrt(squared);
  };
}
