/**
 * Property-based conformance: random records, random migrations, every backend against the reference.
 *
 * `conformance.test.ts` pins the cases someone thought of. This generates the ones nobody did: records
 * with absent fields, stored nulls, awkward strings and floats an engine renders its own way, and
 * sequences of valid migration steps — fields added (with and without a fill), dropped, renamed,
 * copied between, retyped along the widening lattice, portably indexed — each step planned against the layout the steps
 * before it produced. Every backend must leave exactly the record set the in-memory reference does, or
 * refuse exactly when the reference refuses.
 *
 * Half of them are split over several migrations, all pending in one run. The reference then gets a run (and
 * a build of the application) for each: which of them a store meets together must not matter.
 *
 * A failure prints fast-check's seed and the shrunk counterexample; `PROPERTY_SEED` replays it and
 * `PROPERTY_RUNS` raises the run count (CI keeps the default, a soak run can go much higher).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fc from "fast-check";
import { newDb } from "pg-mem";
import pg from "pg";
import { createPool, type Pool as MySqlPool } from "mysql2/promise";
import { Decimal128, MongoClient, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import "fake-indexeddb/auto";
import { exclusiveLiveDbs, requireLiveDb } from "../testing/liveDb.testutil.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { MongoBackend } from "../backends/mongo/MongoBackend.js";
import type { JsonObject } from "../core/types.js";
import type { Backend, FieldSpec } from "../core/Backend.js";
import { MigrationBlockedError } from "./errors.js";
import { runMigrations } from "./run.js";
import type { MigrationOp, StoredType } from "./types.js";
import {
  ALL_KINDS,
  MODEL,
  MODES,
  cutsArb,
  describeSteps,
  exceeds15Digits,
  foundBy,
  intentArb,
  layoutArb,
  lateRowsOf,
  migrationsOf,
  plan,
  readBack,
  recordsOf,
  ReferenceStore,
  scriptOf,
  seed,
  wrongCopies,
  type Cuts,
  type Intent,
  type Mode,
  type Script
} from "../testing/migrationScenarios.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const RUNS = Number(process.env.PROPERTY_RUNS ?? 25);
const SEED = process.env.PROPERTY_SEED === undefined ? undefined : Number(process.env.PROPERTY_SEED);

type Outcome = { refused: string } | { rows: JsonObject[]; found: Record<string, string[]> };

/** Every deploy of the scenario's script in turn; the first refusal ends it. */
async function outcome(backend: Backend, initial: FieldSpec[], rows: JsonObject[], script: Script): Promise<Outcome> {
  await seed(backend, initial, rows);
  for (const deploy of script.deploys) {
    try {
      await deploy(backend, { skipLock: true });
    } catch (error) {
      return { refused: refusal(error as Error) };
    }
  }
  const left = await readBack(backend, script.read);
  return { rows: left, found: await foundBy(backend, script.read, left) };
}

/**
 * The kind of refusal. A write that breaks a unique index is refused by the store's own index, with
 * its driver's error (documented: SQL surfaces it as it is); the reference raises UniqueConstraintError.
 * Either way the migration was refused for the same reason.
 */
function refusal(error: Error): string {
  if (["UniqueConstraintError", "ConstraintError"].includes(error.name) || /duplicate (key|entry)|unique constraint/i.test(error.message)) return "unique violation";
  return error.name;
}

// --- backends -----------------------------------------------------------------------------------

const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";
const TABLES = [MODEL, "_object_repository_migration_log", "_object_repository_schema_state"];

let releaseLiveDbs: () => Promise<void> = async () => {};
let pgPool: pg.Pool | undefined;
let myPool: MySqlPool | undefined;
let mongoServer: MongoMemoryServer | undefined;
let mongoClient: MongoClient | undefined;
let mongoDb: Db | undefined;
/**
 * MariaDB (a local stand-in; CI and the supported target are MySQL 8) renders a DOUBLE with 15
 * significant digits in the text protocol, so a float needing more doesn't survive a plain round trip
 * — no migration involved. Scenarios holding one are skipped there.
 */
let mariaDb = false;

beforeAll(async () => {
  releaseLiveDbs = await exclusiveLiveDbs(PG_URL, MYSQL_URL);
  try {
    let url = process.env.MONGO_URL;
    if (!url) {
      mongoServer = await MongoMemoryServer.create({ binary: { version: process.env.MONGOMS_VERSION ?? "8.0.4" } });
      url = mongoServer.getUri();
    }
    mongoClient = new MongoClient(url, { serverSelectionTimeoutMS: 2000 });
    await mongoClient.connect();
    mongoDb = mongoClient.db("migration_property");
  } catch (error) {
    requireLiveDb(error);
  }
  try {
    const pool = new pg.Pool({ connectionString: PG_URL, connectionTimeoutMillis: 2000 });
    await pool.query("SELECT 1");
    pgPool = pool;
  } catch (error) {
    requireLiveDb(error);
  }
  try {
    const pool = createPool({ uri: MYSQL_URL, connectTimeout: 2000 });
    const [[version]] = (await pool.query("SELECT VERSION() AS v")) as unknown as [[{ v: string }]];
    mariaDb = /mariadb/i.test(version.v);
    myPool = pool;
  } catch (error) {
    requireLiveDb(error);
  }
}, 700_000);

afterAll(async () => {
  await pgPool?.end().catch(() => {});
  await myPool?.end().catch(() => {});
  await mongoClient?.close().catch(() => {});
  await mongoServer?.stop().catch(() => {});
  await releaseLiveDbs();
});

let dbSeq = 0;
const BACKENDS: Array<[string, () => Promise<Backend | null>]> = [
  // The reference itself: several migrations in one run against a run for each.
  ["in-memory", async () => new ReferenceStore()],
  ["SQLite", async () => new SQLiteBackend(new DatabaseSync(":memory:"))],
  ["IndexedDB", async () => new IndexedDBBackend({ name: `property-${dbSeq++}` })],
  [
    "Postgres (real)",
    async () => {
      if (!pgPool) return null;
      await pgPool.query(`DROP TABLE IF EXISTS ${TABLES.map((t) => `"${t}"`).join(", ")} CASCADE`);
      return new PostgresBackend(pgPool);
    }
  ],
  [
    "MySQL (real)",
    async () => {
      if (!myPool) return null;
      await myPool.query(`DROP TABLE IF EXISTS ${TABLES.map((t) => `\`${t}\``).join(", ")}`);
      return new MySqlBackend(myPool);
    }
  ],
  [
    "Mongo",
    async () => {
      if (!mongoDb) return null;
      await mongoDb.dropDatabase();
      return new MongoBackend(mongoDb as never, undefined, { decimal128: Decimal128 });
    }
  ]
];

// pg-mem is left out: it has no to_json() and a handful of DDL gaps the conformance suite already
// documents, and real Postgres covers the same lowering.
void newDb;

type Scenario = { initial: FieldSpec[]; rows: JsonObject[]; intents: Intent[]; mode: Mode; late: JsonObject[]; cuts?: Cuts };
const I = (kind: Intent["kind"], pick: number, pick2: number, type: StoredType = "text", overwrite = false): Intent => ({
  kind,
  pick,
  pick2,
  type,
  fill: false,
  overwrite,
  seed: 0
});
const plain = (scenario: Omit<Scenario, "mode" | "late">): Scenario => ({ ...scenario, mode: "plain", late: [] });
/** Every counterexample these properties have found, shrunk: run first, on every run. */
const REGRESSIONS: Scenario[] = ([
  // float → json: MySQL renders 1e15 its own way
  { initial: [{ name: "h", type: "text" }, { name: "b", type: "array" }, { name: "d", type: "float" }], rows: [{ uuid: "r0", d: 1e15 }, { uuid: "r1" }], intents: [I("retype", 1001519696, 0, "json")] },
  // a copy into a field a later step renames: registered as catalog text, the array reached Postgres raw
  {
    initial: [{ name: "a", type: "boolean" }, { name: "e", type: "array" }, { name: "d", type: "float" }, { name: "f", type: "float" }, { name: "g", type: "json" }],
    rows: [{ uuid: "r0", a: false }],
    intents: [I("copy", 0, 0), I("rename", 893812491, 0)]
  },
  // a copy from a scalar a later step renames: its JSON text read as plain text
  {
    initial: [{ name: "d", type: "text" }, { name: "a", type: "json" }, { name: "c", type: "scalar" }],
    rows: [{ uuid: "r0", c: "" }],
    intents: [I("rename", 0, 0), I("copy", 3747235, 829287287), I("drop", 0, 0), I("rename", 0, 0)]
  },
  // provisioning from the final layout created a rename's target early and left the old column behind
  {
    initial: [{ name: "f", type: "float" }, { name: "c", type: "text" }, { name: "g", type: "integer" }, { name: "b", type: "float" }, { name: "d", type: "json" }],
    rows: [{ uuid: "r0", d: '""' }],
    intents: [I("copy", 0, 0), I("rename", 0, 1317603791), I("rename", 0, 110450057), I("copy", 756109397, 570273119)]
  },
  {
    initial: [{ name: "e", type: "scalar" }, { name: "h", type: "integer" }, { name: "d", type: "text" }],
    rows: [{ uuid: "r0", e: false }, { uuid: "r1" }],
    intents: [I("copy", 925996, 0), I("rename", 561929507, 1648225493), I("rename", 0, 2072852413)]
  },
  // a copy from a field a later step drops: only `fromType` says what it holds
  {
    initial: [{ name: "b", type: "integer" }, { name: "a", type: "text" }, { name: "g", type: "scalar" }, { name: "f", type: "array" }],
    rows: [{ uuid: "r0", g: 0 }],
    intents: [I("rename", 0, 0), I("copy", 1782889749, 642242670), I("drop", 517760001, 0)]
  },
  // a copy into a uniquely indexed field that moves a value between rows: refused by every store,
  // which checks each write as it lands, and by the reference
  {
    initial: [{ name: "f", type: "scalar" }, { name: "c", type: "scalar" }, { name: "a", type: "array" }, { name: "g", type: "text" }],
    rows: [{ uuid: "r00", c: "42" }, { uuid: "r01", c: 0, g: "42" }, { uuid: "r02" }],
    intents: [I("index", 0, 0, "text", true), I("copy", 793020149, 647800419, "text", true), I("add", 0, 0)]
  },
  // a unique index dropped and added again without `unique` under the same name: Mongo refused the run
  {
    initial: [{ name: "e", type: "scalar" }, { name: "g", type: "json" }, { name: "a", type: "boolean" }],
    rows: [{ uuid: "r00" }],
    intents: [I("index", 0, 0, "text", true), I("unindex", 0, 0), I("index", 0, 0), I("add", 0, 0)]
  },
  // what a portable index keeps of a field a later step rewrote was the old value's, on every store
  {
    initial: [{ name: "h", type: "array" }, { name: "b", type: "text" }, { name: "c", type: "text" }],
    rows: [{ uuid: "r00", b: "" }, { uuid: "r01", b: "one", c: "two" }, { uuid: "r02", c: "three" }],
    intents: [I("portable", 0, 0), I("transform", 0, 0), I("copy", 2, 1, "text", true)]
  }
] as Array<Omit<Scenario, "mode" | "late">>)
  .map(plain)
  .concat([
    // a unique index over duplicates: each store failed its own way, the reference not at all
    {
      initial: [{ name: "d", type: "float" }, { name: "f", type: "boolean" }, { name: "h", type: "json" }, { name: "b", type: "float" }],
      rows: [{ uuid: "r00", b: 1e15 }, { uuid: "r01", b: 1e15 }, { uuid: "r02" }],
      intents: [I("index", 309236534, 0, "text", true), I("add", 0, 0)],
      mode: "plain",
      late: []
    },
    // a unique index over a field no record holds: Mongo indexed every missing value as one `null`
    {
      initial: [{ name: "d", type: "text" }, { name: "e", type: "integer" }, { name: "f", type: "json" }],
      rows: [{ uuid: "r00" }, { uuid: "r01", e: 1 }],
      intents: [I("index", 0, 0, "text", true)],
      mode: "plain",
      late: []
    },
    // MySQL 8 won't make an indexed column TEXT without a key-length prefix
    {
      initial: [{ name: "b", type: "scalar" }, { name: "d", type: "integer" }, { name: "a", type: "scalar" }, { name: "f", type: "integer" }],
      rows: [{ uuid: "r00" }],
      intents: [I("index", 701927631, 0), I("retype", 1043312667, 0), I("add", 0, 0)],
      mode: "plain",
      late: []
    },
    // a copy into a field a unique index of the same run covers: refused by every store but the reference
    {
      initial: [{ name: "g", type: "float" }, { name: "d", type: "array" }, { name: "f", type: "float" }],
      rows: [{ uuid: "r00", f: 1e15 }, { uuid: "r01", f: 1e15 }, { uuid: "r02" }],
      intents: [I("index", 0, 0, "text", true), I("copy", 515470652, 0)],
      mode: "plain",
      late: []
    },
    // The same by a later deploy, whose application doesn't declare the index: every database refuses it, and the reference
    // took it (found by crash.test.ts)
    {
      initial: [{ name: "d", type: "integer" }, { name: "g", type: "text" }, { name: "b", type: "boolean" }],
      rows: [{ uuid: "r00", b: true }, { uuid: "r01", g: "true" }],
      intents: [I("index", 2, 0, "text", true), I("copy", 1, 2)],
      mode: "plain",
      late: [],
      cuts: [true]
    },
    // a gated rename's release re-copied a scalar read as text: 0 became "0"
    {
      initial: [{ name: "b", type: "boolean" }, { name: "e", type: "json" }, { name: "a", type: "scalar" }, { name: "g", type: "text" }, { name: "h", type: "json" }],
      rows: [{ uuid: "r00", a: 0 }],
      intents: [I("rename", 12, 0), I("copy", 0, 0)],
      mode: "gated",
      late: []
    },
    // the pre-check read under an older build's registration and saw no values
    {
      initial: [{ name: "h", type: "json" }, { name: "e", type: "text" }, { name: "f", type: "json" }, { name: "d", type: "scalar" }],
      rows: [{ uuid: "r00" }, { uuid: "r01" }],
      intents: [{ ...I("add", 0, 0), fill: true }, I("index", 332534235, 0, "text", true)],
      mode: "gated",
      late: [{ uuid: "w00" }]
    },
    // a transform read its field in the type a later migration of the run gives it, and did nothing
    {
      initial: [{ name: "a", type: "integer" }, { name: "b", type: "text" }],
      rows: [{ uuid: "r00", a: 5 }, { uuid: "r01" }],
      intents: [I("transform", 0, 0), I("retype", 0, 0, "text")],
      mode: "plain",
      late: [],
      cuts: [true]
    },
    // ... and one field under the name the next migration gives it, the other as text
    {
      initial: [{ name: "a", type: "integer" }, { name: "b", type: "array" }],
      rows: [{ uuid: "r00", a: 5, b: ["x"] }],
      intents: [I("transform", 0, 0), I("rename", 1, 0), I("rename", 0, 0), I("transform", 0, 0)],
      mode: "gated",
      late: [],
      cuts: [true, false, true]
    },
    // a name a gated rename leaves, used again by the next migration while the release still had it to drop
    {
      initial: [{ name: "b", type: "array" }, { name: "h", type: "float" }],
      rows: [{ uuid: "r00", h: 1.5 }],
      intents: [I("rename", 1, 0), I("add", 5, 0), I("portable", 0, 0)],
      mode: "gated",
      late: [{ uuid: "w00" }],
      cuts: [true]
    }
  ]);

const scenarioArb = layoutArb.chain((initial) =>
  fc.record({
    initial: fc.constant(initial),
    rows: recordsOf(initial),
    intents: fc.array(intentArb(ALL_KINDS), { minLength: 1, maxLength: 5 }),
    mode: fc.constantFrom(...MODES),
    late: lateRowsOf(initial),
    cuts: cutsArb
  })
);

describe("random migrations over random records", () => {
  for (const [name, make] of BACKENDS) {
    it(`${name} ${name === "in-memory" ? "leaves the same from one run as from a run for each" : "matches the in-memory reference"}`, async (context) => {
      const probe = await make();
      if (!probe) return context.skip();
      await fc.assert(
        fc.asyncProperty(scenarioArb as fc.Arbitrary<Scenario>, async ({ initial, rows, intents, mode, late, cuts }) => {
          const planned = plan(initial, intents);
          const description = [`(${mode})`, ...describeSteps(planned, cuts)];
          if (!planned.steps.length) return;
          fc.pre(!(name === "MySQL (real)" && mariaDb && exceeds15Digits([...rows, ...late])));
          const expected = await outcome(new ReferenceStore(), initial, rows, scriptOf(planned, mode, late, cuts, true));
          // The one thing the reference could get wrong with every store: a rolled back index keeps nothing.
          if ("rows" in expected && mode !== "rollback") expect(wrongCopies(expected.rows, planned.indexes)).toEqual([]);
          const backend = (await make())!;
          const actual = await outcome(backend, initial, rows, scriptOf(planned, mode, late, cuts));
          (backend as Partial<{ close(): void }>).close?.();
          // A run of them all sees a step it has to refuse before the first of them runs; run one by one, an earlier one may
          // have failed over a value by then. Refused is refused.
          if ("refused" in expected && "refused" in actual && actual.refused === "MigrationBlockedError") return;
          expect({ steps: description, ...actual }).toEqual({ steps: description, ...expected });
        }),
        { numRuns: RUNS + REGRESSIONS.length, ...(SEED === undefined ? {} : { seed: SEED }), examples: REGRESSIONS.map((scenario) => [scenario] as [Scenario]) }
      );
    }, 600_000);
  }
});

/**
 * What the gate may never change: contracts withheld and released later, over any number of migrations, leave
 * what the same steps in order do, and keep what the application wrote in between. Where they can't (a field
 * dropped by one migration and added by the next), the later one is refused before anything runs.
 */
describe("withholding contracts", () => {
  it("changes nothing once they are released, or is refused", async () => {
    const seen = { compared: 0, refused: 0 };
    const arb = fc.record({ scenario: scenarioArb as fc.Arbitrary<Scenario>, sample: fc.nat() });
    await fc.assert(
      fc.asyncProperty(arb, async ({ scenario: { initial, rows, intents, cuts }, sample }) => {
        const planned = plan(initial, intents);
        if (!planned.steps.length) return;
        // What the new build writes while the contracts wait: under its own layout, a rename's old field with the
        // new one. (An overwriting copy rewrites these too, by design.)
        const own = planned.describe.some((step) => step.endsWith("overwrite"))
          ? []
          : fc.sample(recordsOf(planned.final.filter(({ name }) => !name.startsWith("__"))), { seed: sample, numRuns: 1 })[0]!;
        const migrations = migrationsOf(planned, cuts, true);
        const models = { [MODEL]: { fields: planned.final, indexes: planned.indexes.filter((index) => !index.unique) } };
        const over = { models, skipLock: true, schemaVersion: migrations.length + 1 };
        const write = async (backend: Backend, mirrors: MigrationOp[] = []) => {
          const written = own.map((row, i): JsonObject => ({ ...row, uuid: `n${i}` }));
          for (const op of mirrors) if (op.kind === "copyField" && op.exact) for (const row of written) if (op.to in row) row[op.from] = row[op.to]!;
          await seed(backend, planned.final, written);
        };
        const values = async (backend: Backend) => (await readBack(backend, planned.final)).map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !name.startsWith("__"))));

        const [gated, inOrder] = [new InMemoryBackend(), new InMemoryBackend()];
        try {
          await seed(gated, initial, rows);
          const { deferred } = await runMigrations(gated, migrations, { ...over, minSupportedSchemaVersion: 1 });
          await write(gated, deferred.flatMap(({ ops }) => ops).reverse());
          await runMigrations(gated, migrations, { ...over, minSupportedSchemaVersion: over.schemaVersion, applyContracts: true });
          await seed(inOrder, initial, rows);
          await runMigrations(inOrder, migrationsOf(planned, cuts), over);
          await write(inOrder);
        } catch (error) {
          if (error instanceof MigrationBlockedError) seen.refused += 1;
          else if (!["unique violation", "CoercionError", "ObjectRepositoryError"].includes(refusal(error as Error))) throw error;
          return; // for what the records hold, wherever the step comes to stand
        }
        seen.compared += 1;
        const steps = describeSteps(planned, cuts);
        expect({ steps, rows: await values(gated) }).toEqual({ steps, rows: await values(inOrder) });
      }),
      {
        numRuns: Math.max(300, RUNS),
        ...(SEED === undefined ? {} : { seed: SEED }),
        examples: REGRESSIONS.map((scenario): [{ scenario: Scenario; sample: number }] => [{ scenario, sample: 1 }])
      }
    );
    expect(seen.compared).toBeGreaterThan(seen.refused);
  }, 600_000);
});
