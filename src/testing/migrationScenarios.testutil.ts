/**
 * Random migration scenarios for the property-based suites: a starting layout, records of it (with
 * absent fields, stored nulls, awkward strings and floats), and a sequence of valid migration steps
 * planned against the layout the steps before each one left.
 */
import fc from "fast-check";
import { isWidening } from "../migrations/ops.js";
import { everything } from "../migrations/paging.js";
import { bigintKey } from "../core/bigint.js";
import { decimalKey, decimalSpec } from "../core/decimal.js";
import { formatVector } from "../core/vector.js";
import { SYSTEM_CONTEXT, type JsonObject, type JsonValue } from "../core/types.js";
import type { Backend, FieldSpec, IndexSpec } from "../core/Backend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SqlBackend, type SqlExecutor } from "../backends/sql/SqlBackend.js";
import type { SqlDialect } from "../backends/sql/dialect.js";
import { MongoBackend, type Decimal128Class, type MongoDatabase, type MongoIdentity } from "../backends/mongo/MongoBackend.js";
import type { Migration, MigrationBuilder, MigrationOp, RecordTransform, StoredType } from "../migrations/types.js";
import { rollbackMigrations, runMigrations, type RunnerOptions } from "../migrations/run.js";
import { derivedFields, derivedFieldNames, withDerivedFields } from "../repository/derived.js";

const ctx = SYSTEM_CONTEXT;
export const MODEL = "Prop";

// --- values -------------------------------------------------------------------------------------

export const TYPES: StoredType[] = [
  "text",
  "integer",
  "float",
  "boolean",
  "array",
  "scalar",
  "json",
  "bigint",
  "decimal(12,2)",
  "decimal(30,6)", // holds any of the numbers before it but a float
  "vector(3)"
];

const awkwardText = fc.constantFrom("", "42", "-7", "1e15", "0.1", "abc", 'say "hi"', "null", "true", "[1]", "ünïcødé", " padded ");
// text() refuses U+0000 on every engine (Postgres can't store it: properties/schema.ts NUL_MESSAGE).
const plainText = (max: number) => fc.string({ maxLength: max }).filter((s) => !s.includes("\u0000"));
// Engines store doubles exactly, but -0 is not worth chasing (JSON can't carry it).
const finiteDouble = fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e18, max: 1e18 }).filter((n) => !Object.is(n, -0));

export function valueOf(type: StoredType): fc.Arbitrary<JsonValue> {
  switch (type) {
    case "text":
      return fc.oneof(awkwardText, plainText(12));
    case "integer":
      return fc.integer({ min: -1_000_000, max: 1_000_000 });
    case "float":
      return fc.oneof(fc.constantFrom(1e15, 1e-7, 0.1, 1.5, -2.25, 3), finiteDouble);
    case "boolean":
      return fc.boolean();
    case "array":
      return fc.array(fc.oneof(awkwardText, plainText(6)), { maxLength: 3 });
    case "scalar":
      return fc.oneof(awkwardText, fc.integer({ min: -1000, max: 1000 }), fc.boolean());
    case "json":
      // The json() codec stores JSON text.
      return fc.oneof(fc.integer(), awkwardText, fc.array(fc.integer(), { maxLength: 3 })).map((v) => JSON.stringify(v));
    case "bigint":
      return fc.oneof(fc.constantFrom(0n, -7n, 9007199254740995n, 2n ** 63n - 1n, -(2n ** 63n)), fc.bigInt({ min: -1000n, max: 1000n })).map((n) => bigintKey(n));
    case "vector(3)":
      return fc.array(fc.constantFrom(0, 1, -0.5, 0.1, 1e-7), { minLength: 3, maxLength: 3 }).map((v) => formatVector(v));
    default: {
      const { precision, scale } = decimalSpec(type)!;
      const most = 10n ** BigInt(precision) - 1n;
      return fc.oneof(fc.constantFrom(0n, 1n, -5n, 150n, most, -most), fc.bigInt({ min: -100_000n, max: 100_000n })).map((units) => decimalKey(units, precision, scale));
    }
  }
}

// --- layouts, records, steps --------------------------------------------------------------------

export const NAMES = ["a", "b", "c", "d", "e", "f", "g", "h"];

/** A starting layout: three to five fields of random types. */
export const layoutArb: fc.Arbitrary<FieldSpec[]> = fc
  .uniqueArray(fc.constantFrom(...NAMES), { minLength: 3, maxLength: 5 })
  .chain((names) => fc.tuple(...names.map(() => fc.constantFrom(...TYPES))).map((types) => names.map((name, i) => ({ name, type: types[i]! }))));

/** Records of a layout: each field absent, null, or a value of its type. */
export function recordsOf(layout: FieldSpec[], max = 6): fc.Arbitrary<JsonObject[]> {
  const record = fc.record(
    Object.fromEntries(layout.map((field) => [field.name, fc.option(fc.option(valueOf(field.type as StoredType), { nil: null }), { nil: undefined })]))
  );
  return fc.array(record, { minLength: 1, maxLength: max }).map((rows) =>
    rows.map((row, i) => {
      const out: JsonObject = { uuid: `r${String(i).padStart(2, "0")}` };
      for (const [key, value] of Object.entries(row)) if (value !== undefined) out[key] = value as JsonValue;
      return out;
    })
  );
}

/** An intent, turned into a valid step against whatever layout the steps before it left. */
export interface Intent {
  kind: "add" | "drop" | "rename" | "copy" | "retype" | "transform" | "index" | "unindex" | "portable";
  pick: number;
  pick2: number;
  type: StoredType;
  fill: boolean;
  overwrite: boolean;
  seed: number;
}

export const ALL_KINDS: Intent["kind"][] = ["add", "drop", "rename", "copy", "retype", "transform", "index", "unindex", "portable"];

export function intentArb(kinds: Intent["kind"][] = ["add", "drop", "rename", "copy", "retype"]): fc.Arbitrary<Intent> {
  return fc.record({
    kind: fc.constantFrom(...kinds),
    pick: fc.nat(),
    pick2: fc.nat(),
    type: fc.constantFrom(...TYPES),
    fill: fc.boolean(),
    overwrite: fc.boolean(),
    seed: fc.nat()
  });
}

export type Step = (m: MigrationBuilder) => void;

export interface Plan {
  steps: Step[];
  /** The step undoing each of `steps`: `null` when it can't be undone, `"none"` when there is nothing to undo. */
  undo: Array<Step | null | "none">;
  describe: string[];
  /** The application's layout after each of `steps`: that of a build which ships no further than it. */
  layouts: Layout[];
  /** The layout before the steps. */
  initial: FieldSpec[];
  final: FieldSpec[];
  /** The indexes the steps leave, for the application's layout. */
  indexes: IndexSpec[];
  transforms: Record<string, RecordTransform>;
}

/** What a build of the application declares of the model. */
export interface Layout {
  fields: FieldSpec[];
  indexes: IndexSpec[];
}

/** Plan the steps, following the layout as each one changes it. */
export function plan(initial: FieldSpec[], intents: Intent[]): Plan {
  const layout = new Map(initial.map((field) => [field.name, field.type as StoredType]));
  const steps: Step[] = [];
  const describe: string[] = [];
  const transforms: Record<string, RecordTransform> = {};
  const indexes = new Map<string, IndexSpec>();
  const undone: Plan["undo"] = [];
  const undo = (step: Plan["undo"][number]) => void undone.push(step);
  const layouts: Layout[] = [];
  const now = (): Layout => ({
    fields: withDerivedFields([...layout].map(([name, type]) => ({ name, type })), [...indexes.values()]),
    indexes: [...indexes.values()]
  });
  /** A field leaving under its name takes its indexes' tracking with it (a SQL index follows the column). */
  const forget = (field: string) => {
    for (const [name, index] of indexes) if (index.fields[0]!.path === field) indexes.delete(name);
  };
  for (const intent of intents) {
    const present = [...layout.keys()];
    const absent = NAMES.filter((name) => !layout.has(name));
    const pickPresent = (n: number) => present[n % present.length]!;
    switch (intent.kind) {
      case "add": {
        if (!absent.length) continue;
        const field = absent[intent.pick % absent.length]!;
        const fill = intent.fill ? fc.sample(valueOf(intent.type), { seed: intent.seed, numRuns: 1 })[0] : undefined;
        steps.push((m) => m.addField(MODEL, field, intent.type, fill === undefined ? undefined : { fill }));
        undo((m) => m.dropField(MODEL, field));
        describe.push(`addField ${field}:${intent.type}${fill === undefined ? "" : ` fill=${JSON.stringify(fill)}`}`);
        layout.set(field, intent.type);
        break;
      }
      case "drop": {
        if (present.length <= 1) continue;
        const field = pickPresent(intent.pick);
        steps.push((m) => m.dropField(MODEL, field));
        describe.push(`dropField ${field}`);
        const type = layout.get(field)!;
        undo((m) => m.addField(MODEL, field, type)); // the schema back, not the values: a rollback refuses
        layout.delete(field);
        forget(field);
        break;
      }
      case "rename": {
        if (!present.length || !absent.length) continue;
        const from = pickPresent(intent.pick);
        // Not an indexed field: SQL carries its indexes along with the column, document stores leave
        // them on the old path (docs/MIGRATIONS.md, "What this does not protect you from").
        if ([...indexes.values()].some((index) => index.fields[0]!.path === from)) continue;
        const to = absent[intent.pick2 % absent.length]!;
        const type = layout.get(from)!;
        steps.push((m) => m.renameField(MODEL, from, to, type));
        undo((m) => m.renameField(MODEL, to, from, type));
        describe.push(`renameField ${from}→${to}:${type}`);
        forget(from);
        layout.delete(from);
        layout.set(to, type);
        break;
      }
      case "copy": {
        if (present.length < 2) continue;
        const from = pickPresent(intent.pick);
        const to = pickPresent(intent.pick2 === intent.pick ? intent.pick + 1 : intent.pick2);
        if (from === to) continue;
        const type = layout.get(to)!;
        const fromType = layout.get(from)!;
        steps.push((m) => m.copyField(MODEL, from, to, type, { overwrite: intent.overwrite, fromType }));
        undo("none");
        describe.push(`copyField ${from}→${to}:${type}${intent.overwrite ? " overwrite" : ""}`);
        break;
      }
      case "retype": {
        if (!present.length) continue;
        const field = pickPresent(intent.pick);
        const from = layout.get(field)!;
        if (from === intent.type || !isWidening(from, intent.type)) continue;
        steps.push((m) => m.retypeField(MODEL, field, from, intent.type));
        undo(null); // narrowing is refused
        describe.push(`retypeField ${field} ${from}→${intent.type}`);
        layout.set(field, intent.type);
        break;
      }
      case "transform": {
        // ×10 on an integer field, a word more on a portably indexed text: deliberately not safe to apply twice.
        const integers = present.filter((name) => layout.get(name) === "integer");
        const texts = [...indexes.values()].filter((index) => index.portable && layout.get(index.fields[0]!.path) === "text").map((index) => index.fields[0]!.path);
        if (!integers.length && !texts.length) continue;
        const field = [...integers, ...texts][intent.pick % (integers.length + texts.length)]!;
        if (!integers.includes(field)) {
          const [more, less] = [`more_${steps.length}`, `less_${steps.length}`];
          transforms[more] = (row) => (typeof row[field] === "string" ? { ...row, [field]: `${row[field] as string} more` } : row);
          transforms[less] = (row) => (typeof row[field] === "string" ? { ...row, [field]: (row[field] as string).replace(/ more$/, "") } : row);
          steps.push((m) => m.transform(MODEL, more, [field], undefined, { phase: "expand" }));
          undo((m) => m.transform(MODEL, less, [field], undefined, { phase: "expand" }));
          describe.push(`transform ${field} + " more"`);
          break;
        }
        const id = `times10_${steps.length}`;
        transforms[id] = (row) => (typeof row[field] === "number" ? { ...row, [field]: (row[field] as number) * 10 } : row);
        steps.push((m) => m.transform(MODEL, id, [field], undefined, { phase: "expand" }));
        const inverse = `div10_${steps.length}`;
        transforms[inverse] = (row) => (typeof row[field] === "number" ? { ...row, [field]: (row[field] as number) / 10 } : row);
        undo((m) => m.transform(MODEL, inverse, [field], undefined, { phase: "expand" }));
        describe.push(`transform ${field} ×10`);
        break;
      }
      case "index": {
        // On a field of a type every store can index directly; `overwrite` doubles as "unique".
        const candidates = present.filter((name) => ["text", "integer", "float", "boolean", "bigint", "decimal(12,2)", "decimal(30,6)"].includes(layout.get(name)!));
        if (!candidates.length) continue;
        const field = candidates[intent.pick % candidates.length]!;
        const name = `i_${field}`;
        if (indexes.has(name)) continue;
        const index: IndexSpec = { name, fields: [{ path: field }], ...(intent.overwrite ? { unique: true } : {}) };
        steps.push((m) => m.addIndex(MODEL, index));
        undo((m) => m.dropIndex(MODEL, name));
        describe.push(`addIndex ${name}${intent.overwrite ? " unique" : ""}`);
        indexes.set(name, index);
        break;
      }
      case "portable": {
        const candidates = present.filter((name) => layout.get(name) === "text" && !indexes.has(`p_${name}`));
        // One text index at a time: a Mongo collection holds no more.
        if (!candidates.length || [...indexes.values()].some((index) => index.text)) continue;
        const field = candidates[intent.pick % candidates.length]!;
        const index: IndexSpec = { name: `p_${field}`, fields: [{ path: field }], text: true, portable: true };
        steps.push((m) => m.addIndex(MODEL, index));
        undo((m) => {
          m.dropIndex(MODEL, index.name);
          for (const name of derivedFieldNames(index)) m.dropField(MODEL, name);
        });
        describe.push(`addIndex ${index.name} portable`);
        indexes.set(index.name, index);
        break;
      }
      case "unindex": {
        const names = [...indexes.keys()];
        if (!names.length) continue;
        const name = names[intent.pick % names.length]!;
        const index = indexes.get(name)!;
        steps.push((m) => m.dropIndex(MODEL, name));
        undo((m) => m.addIndex(MODEL, index));
        describe.push(`dropIndex ${name}`);
        indexes.delete(name);
        break;
      }
    }
    layouts.push(now());
  }
  const final = now();
  return { steps, undo: undone, describe, layouts, initial, final: final.fields, indexes: final.indexes, transforms };
}

/** The copies a portable index of `indexes` keeps in `rows` that aren't their stored values'. */
export function wrongCopies(rows: JsonObject[], indexes: IndexSpec[]): unknown[] {
  return rows.flatMap((row) =>
    derivedFields(indexes)
      .filter((field) => JSON.stringify(row[field.name] ?? null) !== JSON.stringify(field.compute(row)))
      .map((field) => ({ uuid: row.uuid, value: row[field.source], copy: row[field.name] }))
  );
}

/** Whether each step after the first starts a migration of its own. */
export type Cuts = boolean[];
/** Half of the scenarios in one migration, half in several. */
export const cutsArb: fc.Arbitrary<Cuts> = fc.oneof(fc.constant<Cuts>([]), fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }));

/** The steps' positions, by the migration they are in. */
function parts(planned: Plan, cuts: Cuts): number[][] {
  const out: number[][] = [];
  planned.steps.forEach((_, i) => (i === 0 || cuts[i - 1] ? out.push([i]) : out[out.length - 1]!.push(i)));
  return out;
}

/** The steps in words, a bar where a migration ends. */
export function describeSteps(planned: Plan, cuts: Cuts = []): string[] {
  return parts(planned, cuts).flatMap((part, i) => [...(i ? ["|"] : []), ...part.map((at) => planned.describe[at]!)]);
}

/** The planned steps as migrations, versioned from 2 up when `gated`. */
export function migrationsOf(planned: Plan, cuts: Cuts = [], gated = false): Migration[] {
  return parts(planned, cuts).map((part, i) => {
    const undo = part.map((at) => planned.undo[at] ?? null).reverse();
    return {
      name: `${String(i + 1).padStart(4, "0")}_random`,
      ...(gated ? { schemaVersion: i + 2 } : {}),
      transforms: planned.transforms,
      up: (m) => part.forEach((at) => planned.steps[at]!(m)),
      ...(undo.includes(null) ? {} : { down: (m: MigrationBuilder) => undo.forEach((step) => typeof step === "function" && step(m)) })
    };
  });
}

/**
 * How a scenario is deployed:
 * - `plain`: one `migrate()`, the whole migration at once.
 * - `gated`: versioned, over two deploys — the expand half, then the contract half once released.
 * - `rollback`: migrated, then rolled back by the build before it.
 */
export type Mode = "plain" | "gated" | "rollback";
export const MODES: Mode[] = ["plain", "gated", "rollback"];

/** One deploy: a runner call against `backend`, given the options it shares with the others. */
export type Deploy = (backend: Backend, options: RunnerOptions) => Promise<unknown>;

export interface Script {
  deploys: Deploy[];
  /** The layout the application reads the result with: the build that ran last. */
  read: FieldSpec[];
}

/**
 * Records an older build writes during a window, under the layout it knows (the one before the
 * migration): fresh uuids, so they are told apart from the seeded ones.
 */
export function lateRowsOf(layout: FieldSpec[]): fc.Arbitrary<JsonObject[]> {
  return recordsOf(layout, 3).map((rows) => rows.map((row, i) => ({ ...row, uuid: `w${String(i).padStart(2, "0")}` })));
}

/**
 * `late`: what an older build writes between a gated migration's two deploys. `cuts`: where the steps are
 * split into several migrations, all brought by one build and pending in one run; `apart` deploys each with a
 * build of its own instead, which must come to the same.
 */
export function scriptOf(planned: Plan, mode: Mode, late: JsonObject[] = [], cuts: Cuts = [], apart = false): Script {
  // The application's layout declares the indexes the migration leaves, unique ones aside: declared
  // over data that still holds duplicates (its contract not yet released), IndexedDB fails the next
  // operation once to say so, by design. The migration's own `addIndex` steps cover unique indexes.
  const models = ({ fields, indexes }: Layout) => ({ [MODEL]: { fields, indexes: indexes.filter((index) => !index.unique) } });
  const migrations = migrationsOf(planned, cuts, mode === "gated");
  /** What each build declares, the one before them all first. */
  const layouts = [{ fields: planned.initial, indexes: [] }, ...parts(planned, cuts).map((part) => planned.layouts[part[part.length - 1]!]!)];
  /** The builds that migrate, by how many of the migrations each brings. */
  const builds = apart ? migrations.map((_, i) => i + 1) : [migrations.length];
  const migrate = (count: number, over: RunnerOptions = {}): Deploy => (b, o) =>
    runMigrations(b, migrations.slice(0, count), { ...o, models: models(layouts[count]!), ...over });
  switch (mode) {
    case "plain":
      return { deploys: builds.map((count) => migrate(count)), read: planned.final };
    case "gated": {
      const version = migrations.length + 1;
      return {
        deploys: [
          ...builds.map((count) => migrate(count, { schemaVersion: count + 1, minSupportedSchemaVersion: 1 })),
          // An older build, still serving during the window, writes under the layout it knows. The
          // window keeps every field it writes in place until the release adopts them.
          // Not with a retype: older builds write the old type into the retyped field, which no store
          // adopts the same way yet (docs/MIGRATIONS.md, "What this does not protect you from").
          async (b) => {
            if (late.length && !planned.describe.some((step) => step.startsWith("retypeField"))) await seed(b, planned.initial, late);
          },
          migrate(migrations.length, { schemaVersion: version, minSupportedSchemaVersion: version, applyContracts: true })
        ],
        read: planned.final
      };
    }
    case "rollback":
      return {
        deploys: [
          ...builds.map((count) => migrate(count)),
          ...(apart ? migrations.map((_, i) => [migrations.length - i, 1] as const) : [[migrations.length, migrations.length] as const]).map(
            ([count, revert]): Deploy =>
              (b, o) =>
                rollbackMigrations(b, migrations.slice(0, count), revert, { ...o, models: models(layouts[count - revert]!) })
          )
        ],
        read: planned.initial
      };
  }
}

// --- stores -------------------------------------------------------------------------------------

/**
 * The in-memory store as the reference for these scenarios: a unique index that a migration has added holds until one
 * drops it, as in a database. By itself the store has the indexes it is registered with, and a run registers a model for a
 * record pass without the unique ones it hasn't built itself (docs/OPEN_BUGS.md, `reference-pass-unique`): a later deploy
 * could store duplicates that every database refuses.
 */
export class ReferenceStore extends InMemoryBackend {
  private readonly unique = new Map<string, Map<string, IndexSpec>>();

  /** Told of each step before the portable executor runs it: this lowers none. */
  async lowerMigrationOp(op: MigrationOp): Promise<null> {
    if (op.kind === "dropModel") this.unique.delete(op.model);
    if (op.kind !== "addIndex" && op.kind !== "dropIndex" && op.kind !== "dropField") return null;
    const held = this.unique.get(op.model) ?? new Map<string, IndexSpec>();
    this.unique.set(op.model, held);
    if (op.kind === "dropIndex") held.delete(op.index);
    else if (op.kind === "dropField") for (const [name, { fields }] of held) void (fields.some(({ path }) => path === op.field) && held.delete(name));
    else if (op.index.unique) held.set(op.index.name, op.index);
    else held.delete(op.index.name);
    return null;
  }

  override registerModel(model: string, indexes: IndexSpec[]): void {
    const held = [...(this.unique.get(model)?.values() ?? [])];
    super.registerModel(model, [...indexes.filter(({ name }) => !held.some((index) => index.name === name)), ...held]);
  }
}

type Registering = Partial<{ registerModel(model: string, indexes: never[], fields: FieldSpec[]): unknown }>;

/** Register the starting layout and write the records. */
export async function seed(backend: Backend, initial: FieldSpec[], rows: JsonObject[]): Promise<void> {
  const registering = backend as Registering;
  if (registering.registerModel) await registering.registerModel(MODEL, [], initial);
  for (const row of rows) backend.save(MODEL, structuredClone(row), ctx);
  await backend.persist(ctx);
}

/**
 * The records as the application sees them under the final layout. Absent and null are one state
 * everywhere, and a field the final layout doesn't declare isn't something the application reads (SQL
 * keeps no column for it to compare).
 */
export async function readBack(backend: Backend, final: FieldSpec[]): Promise<JsonObject[]> {
  const registering = backend as Registering;
  if (registering.registerModel) await registering.registerModel(MODEL, [], final);
  const rows = await backend.query({ model: MODEL, where: everything(), order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx);
  const names = new Set(final.map((field) => field.name));
  return rows
    .map((row) => {
      const out: JsonObject = {};
      for (const [key, value] of Object.entries(row)) {
        if (value === null || value === undefined) continue;
        if (key !== "uuid" && !names.has(key)) continue;
        out[key] = value;
      }
      return out;
    })
    .sort((x, y) => String(x.uuid).localeCompare(String(y.uuid)));
}

/**
 * Which of the records `rows` an equality filter finds by each of their numbers and texts: a value can read right
 * and still be stored in a form the store doesn't compare with a value of its type.
 */
export async function foundBy(backend: Backend, final: FieldSpec[], rows: JsonObject[]): Promise<Record<string, string[]>> {
  const found: Record<string, string[]> = {};
  for (const { name, type } of final) {
    if (!["text", "integer", "bigint"].includes(type) && !decimalSpec(type)) continue;
    for (const value of new Set(rows.map((row) => row[name]))) {
      if (value === undefined) continue;
      const where = { type: "compare" as const, property: name, comparator: "=" as const, value };
      const matched = await backend.query({ model: MODEL, where, order: [], paging: { start: 0 } }, ctx);
      found[`${name} = ${JSON.stringify(value)}`] = matched.map((row) => String(row.uuid)).sort();
    }
  }
  return found;
}

/**
 * MariaDB (a local stand-in; the supported target is MySQL 8) renders a DOUBLE with 15 significant
 * digits in the text protocol, so a float needing more doesn't survive a plain round trip there.
 */
export const exceeds15Digits = (rows: JsonObject[]): boolean =>
  rows.some((row) => Object.values(row).some((value) => typeof value === "number" && Number(value.toPrecision(15)) !== value));

/**
 * Run `action` right after the migration has read each page of `model`'s records and before it can write what it
 * made of them: what another process does meanwhile. Inside a transaction too.
 */
export function onEachPage(backend: Backend, model: string, action: (page: JsonObject[]) => Promise<void>): void {
  const watch = (store: Backend) => {
    const query = store.query.bind(store);
    store.query = async (plan, ctx) => {
      const page = await query(plan, ctx);
      if (plan.model === model && plan.order[0]?.property === "uuid" && plan.paging.end !== undefined && page.length) await action(page);
      return page;
    };
    const transactional = store as Partial<{ transaction(fn: (tx: Backend) => Promise<unknown>, ctx: unknown): Promise<unknown> }>;
    const transaction = transactional.transaction?.bind(store);
    if (transaction) transactional.transaction = (fn, ctx) => transaction((tx) => fn(watch(tx)), ctx);
    return store;
  };
  watch(backend);
}

/** `onEachPage`, on one page only. */
export function betweenReadAndWrite(
  backend: Backend,
  model: string,
  action: (page: JsonObject[]) => Promise<void>,
  onPage = 1
): { fired: () => boolean } {
  let pages = 0;
  onEachPage(backend, model, async (page) => {
    if (++pages === onPage) await action(page);
  });
  return { fired: () => pages >= onPage };
}

/** The same store as another process has it: a backend of its own over the same database. (A document store: the same one.) */
export function anotherProcess(backend: Backend): Backend {
  if (!(backend instanceof SqlBackend)) return backend;
  const { dialect, exec } = backend as unknown as { dialect: SqlDialect; exec: SqlExecutor };
  return new SqlBackend(dialect, exec, { capabilities: backend.capabilities, interactiveTransactions: dialect.name !== "sqlite" });
}

/** The same store as a process that starts now has it: `anotherProcess`, and on Mongo a backend told of no model yet. */
export function restarted(backend: Backend): Backend {
  if (!(backend instanceof MongoBackend)) return anotherProcess(backend);
  const { db, identity, decimal128 } = backend as unknown as { db: MongoDatabase; identity: MongoIdentity; decimal128?: Decimal128Class };
  return new MongoBackend(db, identity, { decimal128 });
}

/**
 * Run `action` once, right after `backend` has read which columns `model`'s table has and before it acts on what
 * it read: what another process changes in between. `reading`: for provisioning the model (`registerModel`), or for a
 * migration's `addField`. `fired`: whether it ran at all; a document store has no columns to read.
 */
export function afterColumnsRead(backend: Backend, model: string, reading: "provision" | "addField", action: (columns: Set<string>) => Promise<unknown>): { fired: () => boolean } {
  let fired = false;
  type Internals = Backend & {
    liveColumns?(model: string): Promise<Set<string>>;
    lowerMigrationOp(op: MigrationOp, ctx: unknown): Promise<unknown>;
    lowerMigrationOpRecorded(op: MigrationOp, ctx: unknown, record: unknown): Promise<unknown>;
    transaction?(fn: (tx: Backend) => Promise<unknown>, ctx: unknown): Promise<unknown>;
  };
  const watch = (store: Internals): Internals => {
    const read = store.liveColumns?.bind(store);
    if (!read) return store;
    let armed = reading === "provision";
    for (const lower of ["lowerMigrationOp", "lowerMigrationOpRecorded"] as const) {
      const run = store[lower].bind(store) as (...args: unknown[]) => Promise<unknown>;
      store[lower] = async (...args: unknown[]) => {
        armed ||= (args[0] as MigrationOp).kind === "addField";
        return run(...args);
      };
    }
    store.liveColumns = async (name) => {
      const columns = await read(name);
      if (armed && !fired && name === model) {
        fired = true;
        await action(columns);
      }
      return columns;
    };
    const transaction = store.transaction?.bind(store);
    if (transaction) store.transaction = (fn, ctx) => transaction((tx) => fn(watch(tx as Internals)), ctx);
    return store;
  };
  watch(backend as Internals);
  return { fired: () => fired };
}
