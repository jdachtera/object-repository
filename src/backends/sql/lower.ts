/**
 * Lowering the portable migration IR to SQL (ARCHITECTURE.md §11).
 *
 * A pure function over the op IR: given a dialect and the columns a table actually has, return the
 * statements that realize an operation, or `null` to decline so the portable reference executor runs
 * it instead. Declining is not failure — it is how a rename of a field that lives in the `_extra` JSON
 * overflow still happens, correctly, just row by row.
 *
 * The payoff for lowering is asymptotic, not cosmetic: a rename is one `ALTER TABLE ... RENAME COLUMN`
 * (metadata, O(1)) instead of rewriting every row, and a field copy is a single set-based `UPDATE`
 * instead of N round-trips.
 */
import { encodeValue, physicalIndexName, type IndexKey, type SqlDialect } from "./dialect.ts";
import { partialIndexWhere } from "./indexPredicate.ts";
import { coerce } from "../../migrations/coerce.ts";
import { isWidening } from "../../migrations/ops.ts";
import type { MigrationOp } from "../../migrations/types.ts";
import type { IndexSpec } from "../../core/Backend.ts";
import { decimalSpec } from "../../core/decimal.ts";
import { vectorDimensions } from "../../core/vector.ts";
import { decimalToDecimal, decimalToText, integerToDecimal, type Conversion } from "./sqliteDecimals.ts";

export interface Statement {
  sql: string;
  params: unknown[];
}

/**
 * Statements realizing `op`, or `null` to decline.
 *
 * `present` is the live column set for `op`'s model; empty means the table doesn't exist. A field
 * operation naming a column that isn't there refers to something held in the JSON overflow (a relation,
 * or a field the model never declared as a scalar), and DDL against a missing column would throw, so
 * those decline. `engineTypes`: the columns' types as the catalog names them, where it does.
 */
export function lowerToSql(
  op: MigrationOp,
  dialect: SqlDialect,
  present: ReadonlySet<string>,
  columnTypes?: ReadonlyMap<string, string>,
  keyedPartial = false,
  engineTypes?: ReadonlyMap<string, string>
): Statement[] | null {
  const ddl = (sql: string): Statement => ({ sql: dialect.finalize(sql), params: [] });
  // CREATE INDEX binds nothing, and a partial index's predicate carries its values as literals, where a
  // `?` is text: not finalized, which would number it as a placeholder. `keyedPartial`: the server's
  // partial indexes can't be trusted (`SqlDialect.createIndex`'s `keyed`).
  const createIndex = (model: string, name: string, index: IndexSpec, paths: string[], types?: ReadonlyMap<string, string>): Statement => ({
    sql: dialect.createIndex(model, name, foldedKeys(index, paths), !!index.unique, types, partialIndexWhere(model, index, dialect, types), keyedPartial),
    params: []
  });

  switch (op.kind) {
    case "createModel": {
      const statements = [ddl(dialect.createTable(op.model, op.fields))];
      // Named and typed as provisioning makes them: scoped to the table (Postgres index names are
      // schema-global, so two models' `email` indexes would collide and the second silently not exist),
      // and with the field types, so MySQL can prefix-length a TEXT column instead of refusing it.
      const types = new Map(op.fields.map((field) => [field.name, vectorDimensions(field.type) === null ? field.type : "text"]));
      for (const index of op.indexes ?? []) {
        if (index.text || index.vector || index.ttlSeconds !== undefined) continue; // Mongo-only index kinds
        const paths = index.fields.map((f) => f.path);
        // No column to index: provisioning keys a unique one on the field's JSON value once the model is
        // registered (`SqlBackend.provision`), and leaves a non-unique one out.
        if (!paths.every((path) => path === "uuid" || types.has(path))) continue;
        statements.push(createIndex(op.model, physicalIndexName(op.model, index.name, dialect.maxIdentifierLength), index, paths, types));
      }
      return statements;
    }

    case "dropModel":
      return [ddl(dialect.dropTable(op.model))];

    case "addField": {
      // No table yet: the reference executor provisions it from the model's declared layout. An
      // existing column (auto-provisioned by `define()`, or added by an interrupted earlier attempt)
      // is already in the target state, so only the fill remains.
      if (present.size === 0) return null;
      const statements = present.has(op.field) ? [] : [ddl(dialect.addColumn(op.model, op.field, dialect.columnType(op.type)))];
      if (op.fill !== undefined) {
        // Bound exactly as a write would bind it: the stored form under `op.type`, encoded for the
        // column. Bound raw, an array fill would become a Postgres array literal that later reads can't decode.
        const column = dialect.column(op.field);
        // SQLite's driver binds every number as a REAL, which is "5.0" in a column a later step has text in.
        const value = dialect.name === "sqlite" && dialect.columnType(op.type) === "INTEGER" ? "CAST(? AS INTEGER)" : "?";
        statements.push({
          sql: dialect.finalize(`UPDATE ${dialect.ref(op.model)} SET ${column} = ${value} WHERE ${column} IS NULL`),
          params: [encodeValue(op.type, coerce(op.fill, op.type), dialect)]
        });
      }
      return statements;
    }

    case "dropField":
      return present.has(op.field) ? [ddl(dialect.dropColumn(op.model, op.field))] : null;

    case "renameField":
      // A target column that already exists would make the rename fail (or, on a retry, mean it
      // already ran): decline, and let the reference move the values without losing either field.
      return present.has(op.from) && !present.has(op.to) ? [ddl(dialect.renameColumn(op.model, op.from, op.to))] : null;

    case "retypeField":
      return present.has(op.field) ? lowerRetype(op, dialect, engineTypes?.get(op.field)) : null;

    case "copyField": {
      if (!present.has(op.from) || !present.has(op.to)) return null;
      const from = dialect.column(op.from);
      const to = dialect.column(op.to);
      // `from IS NOT NULL` mirrors the reference, which skips a record whose source field is absent —
      // and a NULL column decodes as absent, so the two agree exactly. Without `overwrite`, `to IS NULL`
      // is likewise the SQL spelling of "the target is still unset".
      // `exact` copies NULL too: a cleared source clears the target.
      if (op.exact) return [ddl(`UPDATE ${dialect.ref(op.model)} SET ${to} = ${from}`)];
      const guard = op.overwrite ? `${from} IS NOT NULL` : `${to} IS NULL AND ${from} IS NOT NULL`;
      return [ddl(`UPDATE ${dialect.ref(op.model)} SET ${to} = ${from} WHERE ${guard}`)];
    }

    case "addIndex": {
      if (op.index.text || op.index.vector || op.index.ttlSeconds !== undefined) return null; // not expressible here
      const paths = op.index.fields.map((field) => field.path);
      // A nested path or a field held in the JSON overflow has no column to index: decline. The reference
      // executor then registers the model with the index, and provisioning keys a unique one on the
      // field's JSON value (a non-unique one is left out).
      if (!paths.every((path) => path === "uuid" || present.has(path))) return null;
      return [createIndex(op.model, physicalIndexName(op.model, op.index.name, dialect.maxIdentifierLength), op.index, paths, columnTypes)];
    }

    case "dropIndex":
      return [ddl(dialect.dropIndex(op.model, physicalIndexName(op.model, op.index, dialect.maxIdentifierLength)))];

    case "rawSql":
      // A statement written for another engine is not ours to run.
      if (op.dialect !== "*" && op.dialect !== dialect.name) return null;
      return [{ sql: op.statement, params: op.params }];

    case "fillIndex": // computed by the reference executor, page by page
      return null;

    case "transform":
      // A user-supplied JavaScript function has no SQL form.
      return null;
  }
}

/**
 * A retype whose DDL converts the column but whose stored values then need the reference pass: a
 * float's text as the engine renders it (`1e+15`, `1e-07`) isn't `coerce()`'s `String(value)`, nor is a vector's.
 * The backend runs the returned DDL and declines the op, so the reference rewrites each value.
 */
export function retypeThenRewrite(op: MigrationOp): boolean {
  // `scalar` stores JSON too, but decodes it back to the number, so only these two read the text.
  return op.kind === "retypeField" && ((op.from === "float" && (op.to === "text" || op.to === "json")) || (vectorDimensions(op.from) !== null && op.to === "text"));
}

/** Which ops change a table's column set, so the backend must refresh what it thinks the layout is. */
export function changesColumns(op: MigrationOp): boolean {
  return (
    op.kind === "addField" ||
    op.kind === "dropField" ||
    op.kind === "renameField" ||
    op.kind === "retypeField" ||
    op.kind === "createModel" ||
    op.kind === "dropModel"
  );
}

const INTEGERS = new Set(["integer", "bigint"]);
const NUMERIC_OR_BOOLEAN = new Set(["integer", "float", "date", "boolean"]);
const TEXT_FORMS = new Set(["text", "json", "scalar"]);

/**
 * A retype, as statements that leave every stored value exactly as `coerce()` would.
 *
 * `ALTER COLUMN … TYPE` alone keeps the stored bytes and switches how they are decoded, which is right
 * only when the two types store a value the same way. So each pair of the widening lattice is spelled
 * out: a number or boolean becomes its own text (the same text is also its JSON); a text value is
 * JSON-quoted for `json`/`scalar`, which store JSON; an array is already stored as JSON. A pair not
 * listed declines, and the reference rewrites the values in the column as it is: right only where the column
 * holds the new type as well as the old. A column of `numeric(12,2)` or `bigint` left in place under a
 * wider decimal would have every later amount rounded to it (MySQL) or refused (Postgres).
 */
function lowerRetype(op: Extract<MigrationOp, { kind: "retypeField" }>, dialect: SqlDialect, engineType?: string): Statement[] | null {
  const ddl = (sql: string): Statement => ({ sql: dialect.finalize(sql), params: [] });
  // One statement, or the steps an engine that can't change a type in place takes (SQLite).
  const alterSteps = (to: string): Statement[] =>
    dialect.alterColumnTypeSteps
      ? dialect.alterColumnTypeSteps(op.model, op.field, dialect.columnType(to)).map(ddl)
      : [ddl(dialect.alterColumnType(op.model, op.field, dialect.columnType(to)))];
  const table = dialect.ref(op.model);
  const column = dialect.column(op.field);

  if (op.from === op.to) return [];
  if (!isWidening(op.from, op.to)) return null; // the engine would round: the reference converts each value exactly, or fails
  const decimal = decimalSpec(op.to);
  const amount = decimalSpec(op.from);
  if (INTEGERS.has(op.from) || amount) {
    // The digits an engine prints are the value's own text, and its numbers convert exactly to a wider type.
    // By the column there is, not by the one `from` would have: a retype before 3.0.0 can have left another.
    const same = (engineType ?? dialect.columnType(op.from)) === dialect.columnType(op.to);
    if (dialect.name !== "sqlite") {
      if (op.to === "bigint" || op.to === "float" || op.to === "text" || decimal) return same ? [] : alterSteps(op.to);
    } else if (decimal || (amount && op.to === "text")) {
      const conversion: Conversion = !amount ? integerToDecimal(column, decimal!) : decimal ? decimalToDecimal(column, amount, decimal) : decimalToText(column, amount);
      return [...(same ? [] : alterSteps(op.to)), ddl(`UPDATE ${table} SET ${column} = ${conversion.value} WHERE ${conversion.where}`)];
    } else if (op.to === "bigint" || op.to === "float" || op.to === "text") return same ? [] : alterSteps(op.to);
  }
  // Only a native vector column has a type to change; a text one already holds the text.
  if (vectorDimensions(op.from) !== null && op.to === "text") return dialect.columnType(op.from) === dialect.columnType("text") ? [] : alterSteps("text");

  if (NUMERIC_OR_BOOLEAN.has(op.from) && TEXT_FORMS.has(op.to)) {
    const statements = alterSteps(op.to);
    // MySQL and SQLite store a boolean as 1/0, so its text form is "1"/"0", where coerce() says "true"/"false".
    if (op.from === "boolean" && (dialect.name === "mysql" || dialect.name === "sqlite")) {
      statements.push(ddl(`UPDATE ${table} SET ${column} = CASE ${column} WHEN '1' THEN 'true' WHEN '0' THEN 'false' ELSE ${column} END`));
    }
    return statements;
  }

  if (op.from === "text" && (op.to === "json" || op.to === "scalar")) {
    const quote = dialect.name === "mysql" ? `JSON_QUOTE(${column})` : dialect.name === "sqlite" ? `json_quote(${column})` : `to_json(${column})::text`;
    const statements = dialect.columnType("text") === dialect.columnType(op.to) ? [] : alterSteps(op.to);
    statements.push(ddl(`UPDATE ${table} SET ${column} = ${quote} WHERE ${column} IS NOT NULL`));
    return statements;
  }

  if (op.from === "array" && (op.to === "json" || op.to === "scalar")) {
    return dialect.columnType("array") === dialect.columnType(op.to) ? [] : alterSteps(op.to);
  }

  return null;
}

/** An index's column keys, a case-insensitive field (`IndexField.caseInsensitive`) as its folded value. */
function foldedKeys(index: IndexSpec, paths: string[]): IndexKey[] {
  return paths.map((path, i) => (index.fields[i]?.caseInsensitive ? { column: path, fold: true } : path));
}
