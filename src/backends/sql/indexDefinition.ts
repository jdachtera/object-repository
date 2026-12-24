/**
 * Whether an index the database has is the one a declaration would build. `CREATE INDEX IF NOT EXISTS` (and
 * MySQL's "duplicate key name") goes by the name alone, so a plain index of the name passes for a declared
 * unique one.
 *
 * Postgres and MySQL keep an index parsed and print it their own way: other parentheses and casts, `= ANY
 * (ARRAY[…])` or `=` for an `IN`, `0 = x` for `NOT x`. What comes through is the columns a definition reads, the
 * values it holds and most of how it compares them, in order. Two definitions with the same are taken for the
 * same one, so an index is never found to differ over how it is printed. What is overlooked: an `=` turned into
 * an `IN` of the same value, or a letter outside ASCII changed in a literal, which MySQL garbles.
 */
import type { SqlDialect } from "./dialect.ts";

/** An index as the catalog has it. */
export interface StoredIndex {
  readonly unique: boolean;
  /** `false` for one that Postgres didn't finish (`CREATE INDEX CONCURRENTLY`): it serves no query and guards nothing. */
  readonly valid: boolean;
  /** Its `CREATE INDEX` statement, or on MySQL, which keeps none, `ON (<key parts>)`. */
  readonly sql: string;
}

const TOKEN = (string: string) =>
  new RegExp(
    `(X?${string})|("[^"]*"|\`[^\`]*\`)|(\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)|([A-Za-z_][\\w$]*)|(<>|!=|<=|>=|~~|->>|->|[-<>(),])`,
    "gi"
  );
const TOKENS = { mysql: TOKEN(`'(?:[^'\\\\]|\\\\.|'')*'`), postgres: TOKEN(`'(?:[^']|'')*'`), sqlite: TOKEN(`'(?:[^']|'')*'`) };
/** A Postgres cast: `::text`, `::numeric(12,2)`, `::character varying[]`, `::public.vector(3)`. */
const PG_CAST = /::(?:"[^"]+"|\w+)(?:\.(?:"[^"]+"|\w+))?(?: varying| precision| with(?:out)? time zone)?(?:\(\d+(?:, ?\d+)?\))?(?:\[\])*/gi;
const NUMBER = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;
/** The words that say something of a definition, bare or before a parenthesis; any other is a column, or how one engine puts it. */
const WORDS = new Set(["and", "or", "not", "null", "true", "false", "like"]);
const FUNCTIONS = new Set([...WORDS, "lower", "upper"]);

/** A literal's value, as every engine's print of it has it. */
function literal(token: string): string {
  const quoted = token.replace(/^X?'|'$/gi, "");
  const text = /^X/i.test(token)
    ? new TextDecoder().decode(Uint8Array.from(quoted.match(/../g) ?? [], (byte) => parseInt(byte, 16)))
    : quoted.replace(/''/g, "'");
  if (NUMBER.test(text)) return String(Number(text));
  return `'${text.replace(/\\/g, "").replace(/[^\x00-\x7f]+/g, "·")}`;
}

/** What a definition says: each key part, and the predicate. `columns`: the table's, which a print may leave unquoted. */
function reduce(sql: string, engine: SqlDialect["name"], columns: ReadonlySet<string>): { key: string[]; where: string } {
  let text = engine === "postgres" ? sql.replace(PG_CAST, "") : sql;
  // MySQL keys a text column on a prefix and a hash of the whole: one part of the key, read twice.
  if (engine === "mysql") text = text.replace(/`\(\d+\)/g, "`").replace(/, ?256\)/g, ")").replace(/\(0 = /g, "(not ");
  const tokens = [...text.matchAll(TOKENS[engine])];
  const parts: string[][] = [[]];
  const where: string[] = [];
  let out: string[] | null = null; // the part being read
  let depth = 0;
  let minus = false;
  let between: string | undefined;
  let begun = false;
  for (let i = 0; i < tokens.length; i++) {
    const [token, string, ident, number] = tokens[i]!;
    const word = tokens[i]![4]?.toLowerCase();
    const calls = tokens[i + 1]?.[0] === "(";
    if (token === "(") {
      if (begun && depth === 0 && !out && parts[0]!.length === 0 && where.length === 0) out = parts[0]!;
      depth++;
    } else if (token === ")") {
      depth--;
      if (depth === 0 && out !== where) out = null;
    } else if (word === "on" && !begun) begun = true;
    else if (word === "where" && depth === 0) out = where;
    else if (!out) continue;
    else if (token === "," && depth === 1 && out !== where) parts.push((out = []));
    else if (token === "-") minus = true;
    else if (string !== undefined || number !== undefined) {
      const value = literal(token);
      out.push(minus && NUMBER.test(value) ? String(-Number(value)) : value);
      minus = false;
    } else if (word === "as") {
      // `CAST(x AS <type>)`: up to its end.
      for (let inner = 0; i + 1 < tokens.length && (inner > 0 || tokens[i + 1]![0] !== ")"); i++)
        inner += tokens[i + 1]![0] === "(" ? 1 : tokens[i + 1]![0] === ")" ? -1 : 0;
    } else if (word === "collate")
      i += tokens[i + 1]?.[4] && tokens[i + 2]?.[2] ? 2 : 1; // `"C"`, or `pg_catalog."default"`
    else if (word === "else" && tokens[i + 1]?.[4]?.toLowerCase() === "null")
      i++; // what no ELSE means
    else if (word === "between") {
      between = out.at(-1);
      out.push(">=");
    } else if (word === "and" && between !== undefined) {
      out.push("and", between, "<=");
      between = undefined;
    } else if (word && (calls ? FUNCTIONS : WORDS).has(word)) out.push(word);
    else if (ident !== undefined || (word && !calls && engine !== "mysql" && columns.has(token)))
      out.push(`"${ident ? ident.slice(1, -1) : token}`);
    else if (token === "~~") out.push("like");
    else if (/^[<>!]/.test(token)) out.push(token === "!=" ? "<>" : token);
  }
  const key = parts.map((part) => part.join(" "));
  return { key: engine === "mysql" ? [...new Set(key)] : key, where: where.join(" ") };
}

/**
 * In what `stored` isn't the index `declared` (a `CREATE INDEX` statement) builds, in words that follow "it":
 * nothing where it is that index.
 */
export function indexDifferences(
  stored: StoredIndex,
  declared: { unique: boolean; sql: string },
  engine: SqlDialect["name"],
  columns: ReadonlySet<string>
): string[] {
  const [has, wants] = [reduce(stored.sql, engine, columns), reduce(declared.sql, engine, columns)];
  return [
    ...(stored.valid ? [] : ["was never finished (a CREATE INDEX CONCURRENTLY that failed, or is still running)"]),
    ...(stored.unique === declared.unique ? [] : [stored.unique ? "is unique" : "isn't unique"]),
    ...(has.key.join("\n") === wants.key.join("\n")
      ? []
      : [engine === "mysql" ? "has another key, or holds it for other records" : "has another key"]),
    ...(has.where === wants.where ? [] : ["holds its key for other records (`where`)"])
  ];
}
