/** The harness of the engine tests itself: every scenario starts on a store with nothing in it. */
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "./engines.testutil.js";
import { RESERVED_MODEL_PREFIX, isSchemaAware, type Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";

const engines = useEngines("en_");
withD1(engines);
withReplicaSet(engines);

/** A fixture's table, and those the library keeps for itself. */
const SYNC = ["_outbox", "_sync_state", "_sync_base", "__sync_changes__"];
const RESERVED = ["migration_log", "schema_state", "sequences", "anything"].map((name) => RESERVED_MODEL_PREFIX + name);
const TABLES = ["en_note", ...SYNC, ...RESERVED];
const rows = async (store: Backend, model: string): Promise<number> => {
  return (await store.query({ model, where: { type: "all" }, order: [], paging: { start: 0 } }, ctx)).length;
};

// Twice, on one server and in one schema: the second must find nothing of the first, the library's own tables included.
for (const time of ["first", "second"]) {
  onEveryEngine(engines, `a scenario finds no rows of an earlier one, the ${time} time`, async (store) => {
    const found: Record<string, number> = {};
    for (const model of TABLES) {
      if (isSchemaAware(store)) await store.registerModel(model, []);
      found[model] = await rows(store, model);
      store.save(model, { uuid: "left behind" }, ctx);
    }
    await store.persist(ctx);
    for (const model of TABLES) if ((await rows(store, model)) !== 1) throw new Error(`${model} wasn't stored`);
    return found;
  });
}
