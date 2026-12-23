/**
 * Exact decimals (`decimal({ precision, scale })`). A value is a count of the smallest unit — 12.30 at
 * scale 2 is 1230 hundredths — held inside the library, where records are JSON, as a key that sorts in
 * numeric order: U+0000, `d`, the scale as two digits, then the count plus 10^precision as
 * precision + 1 digits. Within one field every key has the same width, so comparing two keys by code
 * point compares the amounts; equal amounts are equal keys. `text()` refuses U+0000, so no text reads as
 * one, and a `bigint()` key (U+0000 and digits only) is never one either.
 *
 * At the API a value is its canonical text: `"12.30"`, every fraction digit of the scale written out.
 */

/** The widest decimal every store holds exactly: Mongo's Decimal128 has 34 significant digits. */
export const DECIMAL_MAX_PRECISION = 34;
/** The most fraction digits: MySQL's DECIMAL keeps at most 30. */
export const DECIMAL_MAX_SCALE = 30;

/** One digit more than the precision. No longer: a key may come from a client, and each use reads the digits. */
const KEY = /^\u0000d(\d\d)(\d{2,35})$/;
const TEXT = /^([+-])?(\d+)(?:\.(\d+))?$/;

/** A decimal field's stored type tag, `decimal(<precision>,<scale>)`, carrying both into DDL and migrations. */
export type DecimalType = `decimal(${number},${number})`;

export function decimalType(precision: number, scale: number): DecimalType {
  if (!Number.isInteger(precision) || precision < 1 || precision > DECIMAL_MAX_PRECISION) {
    throw new RangeError(`decimal() precision must be an integer from 1 to ${DECIMAL_MAX_PRECISION}, got ${precision}`);
  }
  if (!Number.isInteger(scale) || scale < 0 || scale > DECIMAL_MAX_SCALE || scale > precision) {
    throw new RangeError(`decimal() scale must be an integer from 0 to ${Math.min(precision, DECIMAL_MAX_SCALE)}, got ${scale}`);
  }
  return `decimal(${precision},${scale})`;
}

/** The precision and scale a stored type tag names, or null for any other type. */
export function decimalSpec(type: string | undefined): { precision: number; scale: number } | null {
  const match = type ? /^decimal\((\d+),(\d+)\)$/.exec(type) : null;
  return match ? { precision: Number(match[1]), scale: Number(match[2]) } : null;
}

/**
 * The count of smallest units a value names at `scale`, or why it can't be stored: text (`"12.3"`,
 * `"-0.05"`, `"7"`), a finite number written without an exponent, or a bigint. More fraction digits than
 * the scale is refused, not rounded (a value is stored as it was written, or not at all), and so is a
 * value with more than `precision` digits.
 */
export function decimalUnits(value: unknown, precision: number, scale: number): bigint | string {
  let text: string;
  if (typeof value === "bigint") text = value.toString();
  else if (typeof value === "number") {
    if (!Number.isFinite(value)) return "Expected a finite decimal";
    text = String(value);
    if (/e/i.test(text)) return `Expected a decimal: ${text} can't be written without an exponent; pass it as text`;
  } else if (typeof value === "string") text = value.trim();
  else return "Expected a decimal (text such as \"12.30\", a number, or a bigint)";
  const match = TEXT.exec(text);
  if (!match) return `Expected a decimal, got ${JSON.stringify(value)}`;
  const [, sign, whole, fraction = ""] = match;
  if (fraction.length > scale) return `Expected at most ${scale} decimal places, got ${JSON.stringify(text)}`;
  // Told by their number, before they are read: a million digits are half a second of work.
  const digits = whole!.replace(/^0+/, "");
  if (digits.length > precision - scale) {
    return `Expected at most ${precision} digits (${precision - scale} before the point), got ${JSON.stringify(text)}`;
  }
  const units = BigInt(digits + fraction.padEnd(scale, "0"));
  return sign === "-" ? -units : units;
}

/** The stored key of `units` smallest units at `precision`/`scale`. Throws past `precision` digits. */
export function decimalKey(units: bigint, precision: number, scale: number): string {
  const bound = 10n ** BigInt(precision);
  if (units >= bound || units <= -bound) throw new RangeError(`${decimalText(units, scale)} has more than ${precision} digits`);
  return `\u0000d${String(scale).padStart(2, "0")}${(units + bound).toString().padStart(precision + 1, "0")}`;
}

export function isDecimalKey(value: unknown): value is string {
  return typeof value === "string" && KEY.test(value);
}

/** What a stored key holds: the count of smallest units, the scale and the precision. */
export function decimalOfKey(key: string): { units: bigint; scale: number; precision: number } {
  const match = KEY.exec(key);
  if (!match) throw new TypeError(`Not a stored decimal: ${JSON.stringify(key)}`);
  const precision = match[2]!.length - 1;
  return { units: BigInt(match[2]!) - 10n ** BigInt(precision), scale: Number(match[1]), precision };
}

/** `units` smallest units at `scale` as canonical text: `1230n, 2` is `"12.30"`. */
export function decimalText(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = scale ? `.${digits.slice(digits.length - scale)}` : "";
  return `${negative ? "-" : ""}${whole}${fraction}`;
}

/** A stored key as canonical text. */
export function decimalKeyText(key: string): string {
  const { units, scale } = decimalOfKey(key);
  return decimalText(units, scale);
}

/**
 * A value a store read back for a `decimal(p,s)` field as its stored key: the key, the key's digits as
 * SQLite stores them (without the U+0000), or the amount as a driver returns it (text such as `"12.30"`
 * or `"1.2E+3"`, a number, a Decimal128).
 */
export function decimalKeyOf(value: unknown, precision: number, scale: number): string | null {
  if (value === null || value === undefined) return null;
  if (isDecimalKey(value)) return value;
  if (typeof value === "string" && KEY.test(`\u0000${value}`)) return `\u0000${value}`;
  const text = typeof value === "object" ? String(value) : typeof value === "number" ? String(value) : String(value);
  const plain = plainDecimal(text);
  let units = decimalUnits(plain, precision, scale);
  // A column with more fraction digits than the field: a later build has widened it, and this one still reads it.
  if (typeof units === "string") units = decimalUnits(withoutZeros(plain), precision, scale);
  if (typeof units === "string") throw new TypeError(`Not a decimal(${precision},${scale}): ${text} (${units})`);
  return decimalKey(units, precision, scale);
}

/** The key of an amount at the scale it is written with, whatever its field's is; null where no `decimal()` holds it. */
export function ownDecimalKey(text: string): string | null {
  const plain = plainDecimal(text);
  const scale = plain.split(".")[1]?.length ?? 0;
  const units = scale > DECIMAL_MAX_SCALE ? "" : decimalUnits(plain, DECIMAL_MAX_PRECISION, scale);
  return typeof units === "string" ? null : decimalKey(units, DECIMAL_MAX_PRECISION, scale);
}

/** Plain decimal digits without the zeros a fraction ends in. */
const withoutZeros = (text: string): string => (text.includes(".") && text.endsWith("0") ? trimmed(text) : text);

/**
 * A fraction without the zeros it ends in, nor a point nothing follows. By a loop: `/0+$/` starts again at every zero of
 * a run that doesn't end the text, so `1e-80000` took it half a minute.
 */
function trimmed(text: string): string {
  let end = text.length;
  while (text[end - 1] === "0") end--;
  return text.slice(0, text[end - 1] === "." ? end - 1 : end);
}

/** The largest exponent written out, either way: Decimal128's go from -6176 to 6111, and no `decimal()` holds as much. */
const MAX_EXPONENT = 6200;

/** Text in exponent form (`1.2E+3`, as Decimal128 or a float prints) as plain decimal digits. */
export function plainDecimal(text: string): string {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?[eE]([+-]?\d+)$/.exec(text.trim());
  if (!match) return text;
  const [, sign, whole = "", fraction = "", exponentText] = match;
  const exponent = Number(exponentText);
  const digits = whole + fraction;
  if (!digits || Math.abs(exponent) > MAX_EXPONENT) return text; // no decimal, as whoever reads it says
  const point = whole.length + exponent;
  if (point <= 0) return trimmed(`${sign}0.${"0".repeat(-point)}${digits}`);
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return trimmed(`${sign}${digits.slice(0, point)}.${digits.slice(point)}`);
}

/** The SQL-side text of a key (`decimal(p,s)` columns bind and read canonical text). */
export function decimalKeySql(key: string): string {
  return decimalKeyText(key);
}
