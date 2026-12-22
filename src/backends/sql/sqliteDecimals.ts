/**
 * A stored amount in SQLite converted by SQL alone, for a retype. SQLite has no exact decimal: a `decimal(p,s)`
 * column is text holding the digits of its key (`core/decimal.ts`) — `d`, the scale as two digits, then the
 * amount's smallest units plus 10^p as p + 1 digits. So a non-negative amount is `1` and its p digits, and a
 * negative one `0` and 10^p less its magnitude. That is up to 35 digits, where SQLite computes in 19: the
 * magnitude of a negative amount is worked out in two halves.
 */
import { DECIMAL_MAX_PRECISION as WIDTH } from "../../core/decimal.ts";

interface Spec {
  precision: number;
  scale: number;
}

const HALF = WIDTH / 2;
const digits = (digit: "0" | "9", count: number): string => `'${digit.repeat(count)}'`;
const scaleOf = ({ scale }: Spec): string => String(scale).padStart(2, "0");

/** 10^34 less the number that the 34 digits `text` spell (which isn't 0), as 34 digits. */
function complement(text: string): string {
  const [high, low] = [`CAST(substr(${text}, 1, ${HALF}) AS INTEGER)`, `CAST(substr(${text}, ${HALF + 1}) AS INTEGER)`];
  const all = `1${"0".repeat(HALF)}`;
  return `printf('%0${HALF}d', ${"9".repeat(HALF)} - ${high} + (${low} = 0)) || printf('%0${HALF}d', (${all} - ${low}) % ${all})`;
}

/** A conversion: `value` for the rows `where` holds. Anything else in the column is left as it is, converted already. */
export interface Conversion {
  value: string;
  where: string;
}

/** An integer, in a column of text by now, as an amount of `to`. */
export function integerToDecimal(column: string, to: Spec): Conversion {
  const whole = to.precision - to.scale;
  const magnitude = `ltrim(${column}, '-')`;
  const padded = `substr(${digits("0", WIDTH)} || ${magnitude}, -${WIDTH})`;
  const from = WIDTH - whole + 1;
  return {
    value:
      `'d${scaleOf(to)}' || CASE WHEN ${column} GLOB '-*' THEN '0' || substr(${complement(padded)}, ${from}) ` +
      `ELSE '1' || substr(${padded}, ${from}) END || ${digits("0", to.scale)}`,
    where: `${column} GLOB '*[0-9]' AND ${magnitude} NOT GLOB '*[^0-9]*' AND length(${magnitude}) <= ${whole}`
  };
}

const holdsAmount = (column: string, from: Spec): string =>
  `${column} GLOB 'd${scaleOf(from)}[01]*' AND length(${column}) = ${from.precision + 4}`;

/** An amount of `from` as one of `to`, which has at least as many digits before the point and after it. */
export function decimalToDecimal(column: string, from: Spec, to: Spec): Conversion {
  const after = to.scale - from.scale;
  const before = to.precision - from.precision - after;
  const sign = `substr(${column}, 4, 1)`;
  return {
    value: `'d${scaleOf(to)}' || ${sign} || CASE ${sign} WHEN '1' THEN ${digits("0", before)} ELSE ${digits("9", before)} END || substr(${column}, 5) || ${digits("0", after)}`,
    where: holdsAmount(column, from)
  };
}

/** An amount of `from` as its canonical text (`decimalText`): `-0.05`. */
export function decimalToText(column: string, from: Spec): Conversion {
  const sign = `substr(${column}, 4, 1)`;
  const rest = WIDTH - from.precision;
  const units = `(CASE ${sign} WHEN '1' THEN ${digits("0", rest)} || substr(${column}, 5) ELSE ${complement(`(${digits("9", rest)} || substr(${column}, 5))`)} END)`;
  const point = WIDTH - from.scale;
  const whole = `coalesce(nullif(ltrim(substr(${units}, 1, ${point}), '0'), ''), '0')`;
  return {
    value: `CASE ${sign} WHEN '1' THEN '' ELSE '-' END || ${whole}${from.scale ? ` || '.' || substr(${units}, ${point + 1})` : ""}`,
    where: holdsAmount(column, from)
  };
}
