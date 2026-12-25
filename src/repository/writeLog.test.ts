/**
 * Random writes made from every place of a stack at once, none waited for before the next, against the log of what reached
 * the store. Every value written is one of a kind, so the log tells which call stored what. The model is no more than that:
 * a call that resolved has its values in the log, one that was refused hasn't, what is stored by itself is alone in its flush,
 * and in the end each field holds what was written to it last, in some order that all the calls' answers allow.
 *
 * (`writeHistories.test.ts` has callers with records of their own, each of which waits for its calls. Here all write to the
 * same three records, through managers beside, above and beneath each other.)
 */
import { describe, expect, it } from "vitest";
import { useEngines, withD1, withReplicaSet, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { isKeptFor, keepingFlush, notBegun } from "../backends/util/keptFlush.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { PolicyBackend, PolicyError } from "../backends/decorators/PolicyBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { isTransactional, isUpserting, type Backend, type MultiPatchingBackend, type PersistedChange } from "../core/Backend.js";
import type { WireRequest, WireResponse } from "../core/Transport.js";

const engines = useEngines("wlg_");
withD1(engines);
withReplicaSet(engines);

/** How many runs of each kind, and from which seed on: more than the default to look for what these don't meet. */
const SEEDS = Number(process.env.WRITE_LOG_SEEDS ?? 6);
const FROM = Number(process.env.WRITE_LOG_FROM ?? 1);

type Random = (below: number) => number;
type Queue = { saves: PersistedChange[]; removes: PersistedChange[] };
/** What a flush stored: of each record, the values it wrote. */
type Entry = { flush: number; model: string; uuid: string; values: JsonObject };
/** How a store fails: before it stores a flush (`down`), after that (`lost`), or so that it can't begin (`blocked`). */
type Failures = { down?: boolean; lost?: boolean; blocked?: boolean };

const random = (seed: number): Random => {
  let state = (seed * 7919 + 17) % 2147483647;
  return (below) => (state = (state * 48271) % 2147483647) % below;
};
const pause = async (pick: Random) => {
  for (let i = pick(4); i > 0; i--) await (pick(4) ? null : new Promise((resolve) => setTimeout(resolve, 0)));
};

/** `store`, whose flushes take a while, fail as `failures` has it, and are logged. */
function logged(store: Backend, pick: Random, failures: Failures, log: Entry[]): Backend {
  let flushes = 0;
  const take = () => store.takePending!()! as unknown as Queue;
  const back = (queue: Queue) => store.restorePending!(queue as never);
  const itself: Backend = new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (name === "patchMany" && value) {
        return async (...args: Parameters<MultiPatchingBackend["patchMany"]>) => {
          const [model, where, ops] = args;
          const rows = await target.query({ model, where, order: [], paging: { start: 0 } }, ctx);
          const count = await (value as MultiPatchingBackend["patchMany"]).apply(target, args);
          const sets = Object.entries(ops).flatMap(([field, op]) => (op.kind === "set" ? [[field, op.value]] : []));
          const values = Object.fromEntries(sets) as JsonObject;
          if (count) for (const { uuid } of rows) log.push({ flush: ++flushes, model, uuid: String(uuid), values });
          return count;
        };
      }
      if (name !== "persist") return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      return async (context: typeof ctx) => {
        const isKept = isKeptFor(itself);
        const batch = take();
        const fate = batch.saves.length ? pick(14) : 13;
        await pause(pick);
        if (failures.down && fate === 0) throw new Error("the store is down");
        if (failures.blocked && fate === 1) {
          if (isKept) throw notBegun(new Error("blocked"));
          back(batch);
          throw keepingFlush(new Error("blocked"), () => {
            const all = take();
            const others = (kind: keyof Queue) => all[kind].filter((change) => !batch[kind].includes(change));
            back({ saves: others("saves"), removes: others("removes") });
          });
        }
        const since = take();
        back(batch);
        const flushing = store.persist(context);
        back(since);
        const saved = new Map((await flushing).saved.map((change) => [String(change.record.uuid), change]));
        flushes++;
        for (const change of batch.saves) {
          const uuid = String(change.record.uuid);
          // (What a rewrite writes is only known by then.)
          const isRewrite = "rewrite" in change;
          if ((change.insert === "ignore" || isRewrite) && !saved.has(uuid)) continue;
          const { model, record, dirty, insert } = isRewrite ? saved.get(uuid)! : change;
          const fields = dirty && !insert ? dirty : Object.keys(record);
          log.push({ flush: flushes, model, uuid, values: Object.fromEntries(fields.map((field) => [field, record[field]!])) });
        }
        if (failures.lost && fate === 2) throw new Error("the answer is lost");
        return flushing;
      };
    }
  });
  return itself;
}

const define = (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "wlg_item", properties: { key: text({ unique: true }), v: integer(), w: integer(), tag: text() } });
  const lines = orm.define({ name: "wlg_line", properties: { of: text() } });
  return { orm, items, lines };
};
type Manager = ReturnType<typeof define>;

/** A line a hook has written for `of`, and what it was told where it asked. */
type Line = { uuid: string; of: string; told: Promise<string> };
type Setup = { store: Backend; lines: Line[]; answers: [WireRequest, WireResponse][] };

const answerOf = (call: Promise<unknown>) => call.then(() => "ok", (error: Error) => error.message);

/** A layer that writes a line for each item with a manager of its own, one in three stored at once and one left to the item's flush. */
const hooked = (over: Backend, { store, lines }: Setup): Backend => {
  const audit = define(store);
  return new HooksBackend(over, {
    beforeSave: (model, record) => {
      if (model !== "wlg_item") return;
      const row = { uuid: `line${lines.length}`, of: String(record.uuid) };
      const how = lines.length % 3;
      if (how < 2) audit.lines.save(audit.lines.createInstance(row));
      const call = how === 0 ? undefined : how === 1 ? audit.lines.persist() : audit.lines.create(row);
      lines.push({ ...row, told: call ? answerOf(call) : Promise.resolve("") });
      if (record.tag === "ugly") throw new RangeError("not that tag");
    }
  });
};
const policed = (over: Backend): Backend => new PolicyBackend(over, { write: (_model, record) => record.tag !== "bad" });
const client = async (backend: Backend, { answers }: Setup): Promise<Manager> => {
  const server = define(backend);
  const adapter = new BackendAdapter({ backend, models: server.orm });
  const handle = adapter.handle.bind(adapter);
  adapter.handle = async (request, context) => {
    const answer = await handle(request, context);
    answers.push([request, answer]);
    return answer;
  };
  const remote = new RemoteBackend(new InProcessTransport(adapter), backend.capabilities);
  await remote.handshake(server.orm.fingerprint(), ctx);
  return define(remote);
};

/** Who writes, all at once. */
const setups: Record<string, (setup: Setup) => Promise<Manager[]> | Manager[]> = {
  "managers side by side": ({ store }) => [define(store), define(store), define(observe(store))],
  "managers over policies and hooks, and one beneath them": (setup) => {
    const { store } = setup;
    const layered = [policed(hooked(store, setup)), hooked(policed(store), setup), new PolicyBackend(policed(store), {})];
    return [define(store), ...layered.map(define)];
  },
  "a server and its clients": async (setup) => {
    const { store } = setup;
    const served = [policed(store), policed(hooked(store, setup)), hooked(policed(store), setup)];
    return [define(store), ...(await Promise.all(served.map((backend) => client(backend, setup))))];
  }
};

/** One value written, by whom and when: from the call (`at`) to its answer (`done`). Those of one `unit` stand or fall together. */
interface Write {
  by: Manager;
  how: "save" | "create" | "upsert" | "transaction";
  uuid: string;
  field: "v" | "w";
  value: number;
  at: number;
  done: number;
  told: "ok" | "refused" | "lost" | "blocked";
  unit?: number;
  /** Of a save: what the instance held, for it names what an earlier one, not answered yet, has written. */
  held?: { v?: number; w?: number };
}

async function run(engine: Engine, setup: string, seed: number, failures: Failures): Promise<string[]> {
  const pick = random(seed);
  const raw = (await engine.open())!;
  const failing: Failures = {};
  const log: Entry[] = [];
  const lines: Line[] = [];
  const answers: Setup["answers"] = [];
  const managers = await setups[setup]!({ store: logged(raw, pick, failing, log), lines, answers });
  const seeding = define(raw);
  await seeding.orm.ready();
  const seeded = (uuid: string) => seeding.items.createInstance({ uuid, key: uuid, v: 0, w: 0, tag: "" });
  for (const uuid of ["r0", "r1", "r2", "taken"]) seeding.items.save(seeded(uuid));
  await seeding.items.persist();
  for (const { orm } of managers) await orm.ready();
  Object.assign(failing, failures);

  const writes: Write[] = [];
  const calls: Promise<void>[] = [];
  const queued = new Map<Manager, Write[]>(managers.map((manager) => [manager, []]));
  let clock = 0;
  let value = 100;
  const wrote = (write: Omit<Write, "at" | "done" | "told">): Write => {
    const one: Write = { ...write, at: ++clock, done: Infinity, told: "lost" };
    writes.push(one);
    return one;
  };
  /** These are told of by `call`. */
  const asked = (own: Write[], call: Promise<unknown>) => {
    const settle = (told: Write["told"]) => {
      clock++;
      for (const write of own) Object.assign(write, { done: clock, told });
    };
    const failed = (error: Error) => {
      if (error.message === "blocked") return settle("blocked");
      const isRefused = [UniqueConstraintError, PolicyError, RangeError].some((kind) => error instanceof kind);
      settle(isRefused || /down|denied/.test(error.message) || (error as { code?: unknown }).code === "FORBIDDEN" ? "refused" : "lost");
    };
    calls.push(call.then(() => settle("ok"), failed));
  };
  const persist = (by: Manager) => {
    clock++;
    asked(queued.get(by)!.splice(0), by.items.persist());
  };

  const step = async (by: Manager): Promise<void> => {
    const { orm, items } = by;
    const own = value++;
    const tag = pick(9) === 0 ? "bad" : pick(9) === 0 ? "ugly" : "";
    const key = (uuid: string) => (pick(5) ? uuid : "taken");
    const change = (item: { v?: number; w?: number; tag?: string }) => {
      const field = pick(2) ? ("v" as const) : ("w" as const);
      item[field] = own;
      if (tag) item.tag = tag;
      return field;
    };
    switch (pick(9)) {
      case 0:
      case 1:
      case 2: {
        const uuid = `r${pick(3)}`;
        const item = (await items.get(uuid))!;
        const before = { v: item.v, w: item.w, tag: item.tag };
        const field = change(item);
        try {
          items.save(item);
        } catch {
          return void Object.assign(item, before); // refused as it was saved: else the next save writes it
        }
        queued.get(by)!.push(wrote({ by, how: "save", uuid, field, value: own, held: { v: item.v, w: item.w } }));
        return;
      }
      case 3:
      case 4:
        return persist(by);
      case 5: {
        const uuid = `c${own}`;
        const write = wrote({ by, how: "create", uuid, field: "v", value: own, unit: own });
        return asked([write], items.create({ uuid, key: key(uuid), v: own, w: 0, tag }));
      }
      case 6: {
        const uuid = `u${pick(3)}`;
        const write = wrote({ by, how: "upsert", uuid, field: "v", value: own, unit: own });
        return asked([write], items.upsert(eq("uuid", uuid), { set: { v: own, ...(tag && { tag }) }, setOnInsert: { key: uuid, w: 0 } }));
      }
      default: {
        const uuid = `r${pick(3)}`;
        const inserted = `t${own}`;
        const both = [uuid, inserted].map((one) => wrote({ by, how: "transaction", uuid: one, field: "v", value: own, unit: own }));
        const call = orm.transaction(async (tx) => {
          const mine = tx.repository<Manager["items"]>("wlg_item");
          const item = (await mine.get(uuid))!;
          both[0]!.field = change(item);
          mine.save(item).save(mine.createInstance({ uuid: inserted, key: key(inserted), v: own, w: 0, tag: "" }));
          if (pick(2)) await mine.persist();
          if (pick(5) === 0) throw new RangeError("given up");
        });
        return asked(both, call);
      }
    }
  };
  await Promise.all(
    managers.map(async (by) => {
      for (let i = 0; i < 12; i++) {
        await step(by);
        await pause(pick);
      }
    })
  );
  const tooLong = new Promise((resolve) => setTimeout(resolve, 15_000, false));
  if (!(await Promise.race([Promise.all(calls).then(() => true), tooLong]))) return ["a call is never answered"];
  for (const failure of Object.keys(failing) as (keyof Failures)[]) delete failing[failure];
  // (Three times: the first may tell of one that went ahead of something else, the second take along what others have left.)
  for (const by of [...managers, ...managers, ...managers]) {
    persist(by);
    await Promise.all(calls);
  }

  await Promise.all(lines.map((line) => line.told));

  const wrong: string[] = [];
  const nameOf = ({ by, how, uuid, field, value: own, told }: Write) =>
    `${managers.indexOf(by)}'s ${how} ${uuid}.${field} = ${own} (${told})`;
  // What an interactive transaction writes doesn't come by the log, nor does a store's own upsert.
  const isInteractive = isTransactional(raw) && raw.capabilities.transactions;
  const isLogged = ({ how }: Write) => !(how === "transaction" && isInteractive) && !(how === "upsert" && isUpserting(raw));
  const flushesOf = ({ uuid, field, value: own }: Write) =>
    log.filter((entry) => entry.uuid === uuid && entry.values[field] === own).map((entry) => entry.flush);
  for (const write of writes.filter(isLogged)) {
    const flushes = flushesOf(write);
    if (write.told === "ok" && !flushes.length) wrong.push(`${nameOf(write)} isn't stored`);
    // (Of the saves a persist() tells of some may have gone ahead of a create(), and only the others be refused.)
    if (write.told === "refused" && write.how !== "save" && flushes.length) wrong.push(`${nameOf(write)} is stored`);
    if (write.unit === undefined || !flushes.length) continue;
    const unit = writes.filter((other) => other.unit === write.unit);
    if (!unit.every((other) => flushesOf(other).length)) wrong.push(`${nameOf(write)} is stored without the rest of it`);
    for (const { model, uuid } of log.filter((entry) => entry.flush === flushes[0])) {
      if (model === "wlg_item" && !unit.some((other) => other.uuid === uuid)) wrong.push(`${nameOf(write)} took ${uuid} along`);
    }
  }

  const stored = async (model: string) => {
    const all = await raw.query({ model, where: { type: "all" }, order: [], paging: { start: 0 } }, ctx);
    return new Map(all.map((row) => [String(row.uuid), row]));
  };
  const [items, written] = [await stored("wlg_item"), await stored("wlg_line")];
  for (const uuid of new Set(writes.map((write) => write.uuid))) {
    for (const field of ["v", "w"] as const) {
      const own = items.get(uuid)?.[field];
      const all = writes.filter((write) => write.uuid === uuid && write.field === field);
      const isIts = (write: Write) => write.held?.[field] === own || (write.field === field && write.value === own);
      const wroteIt = writes.filter((write) => write.uuid === uuid && isIts(write));
      // Another one that was told it is stored, made once all that wrote this value had been answered, or saved after it by the same.
      const isAfter = (one: Write, other: Write) =>
        one.done < other.at || (one.by === other.by && one.how === "save" && one.at < other.at && other.how !== "transaction");
      const isLater = (other: Write) => wroteIt.every((one) => one.told !== "blocked" && isAfter(one, other));
      const later = all.find((other) => other.told === "ok" && other.value !== own && isLater(other));
      if (later) wrong.push(`${uuid}.${field} is ${String(own)}, though ${nameOf(later)} came later`);
    }
  }

  for (const { uuid, of, told } of lines) {
    const answer = await told;
    const isStored = written.has(uuid);
    const line = `${uuid} of ${of} is ${isStored ? "" : "not "}stored`;
    if (answer === "ok" && !isStored) wrong.push(`${line}, though the hook was told that it is`);
    if (answer && !/^ok|lost|blocked/.test(answer) && isStored) wrong.push(`${line}, though the hook was told "${answer}"`);
    if (!answer && /^[ct]/.test(of) && items.has(of) !== isStored) wrong.push(`${line}, and that is the other way round`);
  }
  for (const [{ method, params }, { ok, result }] of answers) {
    if (method !== "persist" || !ok) continue;
    const { saves = [], removes = [] } = params as Partial<Queue>;
    const own = new Set([...saves, ...removes].map(({ record }) => record.uuid));
    const { saved, removed } = result as { saved: PersistedChange[]; removed: PersistedChange[] };
    const others = [...saved, ...removed].filter(({ model, record }) => model === "wlg_item" && !own.has(record.uuid));
    for (const { record } of others) wrong.push(`a client was told of ${String(record.uuid)}`);
  }
  return wrong;
}

describe("writes made at once from all over a stack", () => {
  const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];
  for (const engine of every) {
    // pg-mem keeps the rows of a transaction that is rolled back; and without transactions, what Mongo puts back of a refused
    // flush can undo what others have written meanwhile.
    if (engine.name === "Postgres (pg-mem)" || engine.name === "Mongo") continue;
    for (const setup of Object.keys(setups)) {
      it(`${engine.name}: ${setup}`, async (context) => {
        if (!(await engine.open())) return context.skip();
        for (let seed = FROM; seed < FROM + SEEDS; seed++) {
          for (const failures of [{}, { down: true }, { down: true, blocked: true }, { down: true, lost: true }]) {
            expect({ seed, failures, wrong: await run(engine, setup, seed, failures) }).toEqual({ seed, failures, wrong: [] });
          }
        }
      }, 60_000 + SEEDS * 10_000);
    }
  }
});
