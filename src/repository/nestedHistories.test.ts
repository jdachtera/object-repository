/**
 * Random programs of transactions inside transactions, against a plain model of what each leaves behind. Some of the inner ones
 * fail and the outer one goes on, some outer ones fail in the end, and the writes are made through the scope of the one that runs,
 * of any around it, or the manager's own repository. Each write has to see what was written before it and not taken back, and once the outermost transaction has ended,
 * the store has to hold the model's records, and the manager's repository to serve them.
 */
import { describe, expect, it } from "vitest";
import { useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { seededRandom } from "../testing/random.testutil.js";
import { RepositoryManager, type TransactionScope } from "./RepositoryManager.js";
import { integer } from "../properties/factories.js";
import { eq, gte } from "../expressions/index.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { inc } from "./patch.js";
import { isTransactional, type Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const engines = useEngines("nhi_");
withD1(engines);
withReplicaSet(engines);

/** How many programs on each engine, and from which seed on: more than the default to look for what these don't meet. */
const SEEDS = Number(process.env.NESTED_HISTORIES_SEEDS ?? 12);
const FROM = Number(process.env.NESTED_HISTORIES_FROM ?? 1);
/** In memory, where one takes a millisecond. */
const SEEDS_IN_MEMORY = SEEDS * 25;

type Row = { n: number; m: number };
/** The records there are, by uuid. */
type Model = Map<string, Row>;
const UUIDS = ["a", "b", "c", "d", "e"];

const define = (backend: Backend, readThrough?: boolean) => {
  const orm = new RepositoryManager({ backend, readThrough });
  return { orm, items: orm.define({ name: "nhi_items", properties: { n: integer(), m: integer() } }) };
};
type Items = ReturnType<typeof define>["items"];

const shown = (row: Row | null | undefined) => (row ? { n: row.n, m: row.m } : null);
const copied = (model: Model): Model => new Map([...model].map(([uuid, row]) => [uuid, { ...row }]));
class Failed extends Error {}

/** Each makes a write (or a read) of the record, and the same of the model, and returns what it was told and what it should have been. */
const steps: Record<string, (items: Items, uuid: string, model: Model) => Promise<[told: unknown, expected: unknown]>> = {
  patch: async (items, uuid, model) => {
    const told = await items.patch(uuid, { n: inc(1) });
    const row = model.get(uuid);
    if (row) row.n++;
    return [shown(told), shown(row)];
  },
  "guarded patch": async (items, uuid, model) => {
    const told = await items.patch(uuid, { n: inc(-2), m: inc(1) }, { where: gte("n", 5) });
    const row = model.get(uuid);
    if (!row || row.n < 5) return [told, null];
    row.n -= 2;
    row.m++;
    return [shown(told), shown(row)];
  },
  "patch, returning": async (items, uuid, model) => {
    const told = await items.patch(uuid, { m: inc(1) }, { returning: true });
    const before = shown(model.get(uuid));
    if (before) model.get(uuid)!.m++;
    return [told && [shown(told.before as Row), shown(told.after as Row)], before && [before, shown(model.get(uuid))]];
  },
  patchWhere: async (items, _uuid, model) => {
    const told = await items.patchWhere(gte("n", 6), { m: inc(1), n: 0 });
    const met = [...model.values()].filter(({ n }) => n >= 6);
    for (const row of met) Object.assign(row, { n: 0, m: row.m + 1 });
    return [told, met.length];
  },
  create: async (items, uuid, model) => {
    const { inserted } = await items.create({ uuid, n: 1, m: 1 }, { onConflict: "ignore" });
    const isNew = !model.has(uuid);
    if (isNew) model.set(uuid, { n: 1, m: 1 });
    return [inserted, isNew];
  },
  upsert: async (items, uuid, model) => {
    const told = await items.upsert(eq("uuid", uuid), { set: { n: 9 }, setOnInsert: { m: 2 } });
    model.set(uuid, { n: 9, m: model.get(uuid)?.m ?? 2 });
    return [shown(told), shown(model.get(uuid))];
  },
  removeWhere: async (items, uuid, model) => [await items.removeWhere(eq("uuid", uuid)), model.delete(uuid) ? 1 : 0],
  save: async (items, uuid, model) => {
    const item = await items.get(uuid);
    const before = shown(model.get(uuid));
    if (item && before) {
      item.m = 7;
      await items.save(item).persist();
      model.get(uuid)!.m = 7;
    }
    return [item && before && { n: item.n }, before && { n: before.n }];
  },
  "save a new one": async (items, uuid, model) => {
    if (model.has(uuid)) return [0, 0];
    await items.save(items.createInstance({ uuid, n: 5, m: 5 })).persist();
    model.set(uuid, { n: 5, m: 5 });
    return [0, 0];
  },
  remove: async (items, uuid, model) => {
    const item = await items.get(uuid);
    if (item) await items.remove(item).persist();
    return [!!item, model.delete(uuid)];
  },
  get: async (items, uuid, model) => [shown(await items.get(uuid)), shown(model.get(uuid))]
};
/** Those that read with `get()`, which through the manager's own repositories shows what is committed. */
const READING = new Set(["save", "remove", "get"]);
const KINDS = [...Object.keys(steps), "nested", "nested", "nested"];

async function run(backend: Backend, seed: number): Promise<void> {
  const random = seededRandom(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const { orm, items } = define(backend, pick([undefined, false]));
  await orm.ready();
  await items.removeWhere(gte("n", -1000));
  let model: Model = new Map(UUIDS.slice(0, 3).map((uuid) => [uuid, { n: 5, m: 5 }]));
  for (const [uuid, row] of model) items.save(items.createInstance({ uuid, ...row }));
  await items.persist();
  const log: string[] = [];
  const told: string[] = [];
  /** The manager's own repositories patch in a transaction only where that is written in one flush, and read past it. */
  const canUseManagers = !(isTransactional(backend) && backend.capabilities.transactions);
  const listening = backend.changes((event) => void told.push(event.uuid), SYSTEM_CONTEXT);

  /** The callback of a transaction whose scope is the last of `scopes`: a few steps, then it fails or returns the records as it has left them. */
  const program = async (scopes: TransactionScope[], before: Model): Promise<Model> => {
    let now = copied(before);
    const margin = "  ".repeat(scopes.length);
    for (let i = 1 + Math.floor(random() * 5); i > 0; i--) {
      const kind = pick(KINDS);
      const scope = random() < 0.6 ? scopes.at(-1)! : pick(scopes);
      if (kind !== "nested") {
        const uuid = pick(UUIDS);
        const isManagers = random() < 0.25 && canUseManagers && !READING.has(kind);
        log.push(`${margin}${kind} ${uuid}, ${isManagers ? "the manager's" : `scope ${scopes.indexOf(scope) + 1}`}`);
        const [seen, expected] = await steps[kind]!(isManagers ? items : scope.repository<Items>("nhi_items"), uuid, now);
        expect(seen).toEqual(expected);
      } else if (scopes.length < 4) {
        log.push(`${margin}a transaction inside`);
        const inner = (tx: TransactionScope) => program([...scopes, tx], now);
        await (pick([true, false]) ? orm.transaction(inner) : scope.transaction(inner)).then((left) => (now = left), unlessFailed);
      }
    }
    if (random() < 0.3) {
      log.push(`${margin}fails`);
      throw new Failed();
    }
    return now;
  };
  const unlessFailed = (error: unknown) => {
    if (!(error instanceof Failed)) throw error;
  };

  const round = async () => {
    log.push("a transaction");
    told.length = 0;
    const before = model;
    await orm.transaction((tx) => program([tx], model)).then((left) => (model = left), unlessFailed);
    const other = define(backend);
    const stored = await other.items.getMany(UUIDS);
    other.orm.dispose();
    expect(new Map(stored.map((item) => [item.uuid, shown(item)]))).toEqual(model);
    expect(new Map((await items.getMany(UUIDS)).map((item) => [item.uuid, shown(item)]))).toEqual(model);
    if (model === before) expect(told).toEqual([]); // of what was taken back
  };
  for (let i = 0; i < 3; i++) {
    await round().catch((error: Error) => {
      error.message = `seed ${seed}: ${error.message}\n${log.join("\n")}`;
      throw error;
    });
  }
  listening();
  orm.dispose();
}

describe("random programs of transactions inside transactions", () => {
  const list = [
    { name: "reference", open: async () => engines.reference() },
    ...engines.list.filter(({ name }) => name !== "Postgres (pg-mem)"), // (no savepoints there)
    { name: "hooks over Postgres", open: async () => engines.list.find(({ name }) => name === "Postgres")!.open().then((store) => store && new HooksBackend(store, {})) }
  ];
  it.each(list.map((engine) => [engine.name, engine] as const))("leave what the model says [%s]", async (name, engine) => {
    const backend = await engine.open();
    if (!backend) return;
    try {
      for (let seed = FROM; seed < FROM + (name === "reference" ? SEEDS_IN_MEMORY : SEEDS); seed++) await run(backend, seed);
    } finally {
      (backend as Partial<{ close(): void }>).close?.();
    }
  }, 120_000);
});
