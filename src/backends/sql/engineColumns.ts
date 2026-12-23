/**
 * What a table's columns are by the database's own catalog, and whether one can hold what its field is declared
 * as. Provisioning adds columns and never changes one, so a field whose type changed keeps the column it had
 * until a migration retypes it — and before 3.0.0 a retype to a wider decimal, or of a bigint or decimal to
 * text, left the column behind.
 */
import { decimalSpec } from "../../core/decimal.ts";
import type { StoredType } from "../../migrations/types.ts";
import { vectorDimensions } from "../../core/vector.ts";
import { isWidening } from "../../migrations/ops.ts";
import { fieldTypeOfColumn } from "./dialect.ts";

/** A column as the catalog has it: its type's name, and the digits of a numeric one where the catalog says. */
export interface EngineColumn {
  type: string;
  precision: number | null;
  scale: number | null;
}

const digits = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/** The rows of `SqlDialect.columnsQuery` / `columnTypesQuery` by column; a dialect that tells no types gives none. */
export function engineColumns(rows: readonly Record<string, unknown>[]): Map<string, EngineColumn> {
  const typed = rows.filter((row) => row.data_type !== undefined && row.data_type !== null);
  return new Map(typed.map((row) => [String(row.column_name), { type: String(row.data_type), precision: digits(row.numeric_precision), scale: digits(row.numeric_scale) }]));
}

/** How many digits every integer type holds in full. */
const WHOLE_DIGITS: Readonly<Record<string, number>> = { smallint: 4, mediumint: 6, int: 9, integer: 9, bigint: 18 };

const isExact = (type: string): boolean => type === "numeric" || type === "decimal";

/** A column's type as DDL would name it: `numeric(12,2)`. */
export function engineTypeName({ type, precision, scale }: EngineColumn): string {
  return isExact(type.toLowerCase()) && precision !== null && scale !== null ? `${type}(${precision},${scale})` : type;
}

/** What a column of that type holds (`fieldTypeOfColumn`), an exact number with its digits: `decimal(12,2)`. */
export function columnKindOf(typeName: string): string {
  const type = typeName.toLowerCase().replace(/ collate .*$/, "");
  const exact = /^(?:numeric|decimal)\((\d+), *(\d+)\)$/.exec(type);
  return exact ? `decimal(${exact[1]},${exact[2]})` : fieldTypeOfColumn(type.replace(/\(.*$/, ""));
}

/**
 * The stored type a column of numbers was made for, where it holds less than a field declared as `declared`:
 * `undefined` where the column holds it all, or is of a type nothing here can judge (`varchar`, `uuid`, an
 * enum, a `numeric` without a precision: a schema made by hand has its reasons).
 */
export function narrowerColumn(engine: "postgres" | "mysql" | "sqlite", column: EngineColumn, declared: string): StoredType | undefined {
  const type = column.type.toLowerCase();
  const want = decimalSpec(declared);
  if (!want && declared !== "bigint" && declared !== "text") return undefined;
  if (engine === "sqlite") {
    // An amount is text there, and an integer any 64-bit one. Text of digits in a column of numbers is made a number.
    return declared !== "bigint" && (type === "integer" || type === "real") ? (type === "real" ? "float" : "bigint") : undefined;
  }
  if (isExact(type)) {
    const { precision, scale } = column;
    if (precision === null || scale === null) return undefined;
    const fits = want !== null && scale >= want.scale && precision - scale >= want.precision - want.scale;
    return fits || declared === "bigint" ? undefined : `decimal(${precision},${scale})`;
  }
  const whole = WHOLE_DIGITS[type];
  if (whole === undefined || column.precision === null) return undefined; // (pg-mem names types its own way, and tells no precision)
  if (want) return want.scale > 0 || want.precision > whole ? "bigint" : undefined;
  return declared === "text" || type !== "bigint" ? "bigint" : undefined;
}

/**
 * Whether a field of `declared`, for which `columnType` is made, can be in `column`: `false` only for two types known
 * to hold different things. A column too narrow for its values can't hold them either.
 */
export function canHold(engine: "postgres" | "mysql" | "sqlite", column: EngineColumn, declared: string, columnType: string): boolean {
  const [type, wanted] = [column.type.toLowerCase(), columnType.toLowerCase().replace(/\(.*$| collate .*$/, "")];
  const kind = fieldTypeOfColumn(type);
  if (vectorDimensions(declared) !== null || (kind === "text" && !TEXT.has(type))) return true;
  if (engine === "sqlite") return isExact(type) || kind === fieldTypeOfColumn(wanted);
  if (decimalSpec(declared)) return kind === "text" || kind === "boolean" ? false : column.precision === null || ((isExact(type) || kind === "integer") && narrowerColumn(engine, column, declared) === undefined);
  if (!isExact(type)) return kind === fieldTypeOfColumn(wanted);
  const whole = fieldTypeOfColumn(wanted) === "integer";
  return (whole || wanted === "double" || wanted === "double precision") && (column.scale === null || (whole && column.scale === 0));
}

/** The names of the types a text column here has; one of another name (`uuid`, `timestamptz`, an enum) says nothing. */
const TEXT = new Set(["text", "longtext", "varchar", "character varying"]);

/** What to tell the operator of a column that holds less than its field (`narrowerColumn`). */
export function narrowerColumnNotice(engine: "postgres" | "mysql" | "sqlite", model: string, field: string, column: EngineColumn, holds: StoredType, declared: string): string {
  const consequence = {
    postgres: "Postgres rounds or refuses a value the column can't hold",
    mysql: "MySQL rounds or refuses a value the column can't hold",
    sqlite: "SQLite makes a number of digits written there, and a filter misses what the column held before"
  }[engine];
  // An integer() and a bigint() field have the same column, and only the first is as narrow as some decimals need.
  const from = [holds, "integer" as StoredType].find((type) => (type === holds || holds === "bigint") && type !== declared && isWidening(type, declared as StoredType));
  const step = from ? `retypeField(${[model, field, from, declared].map((part) => JSON.stringify(part)).join(", ")})` : "a new field, and a transform that converts the values";
  return (
    `"${field}" on "${model}" is declared ${declared}, and its column is ${engineTypeName(column)}: ${consequence}. Change it in a migration: ${step}.` +
    (from ? ` If one has done that already, a release before 3.0.0 left the column as it was: the same step in a new migration changes it.` : "")
  );
}
