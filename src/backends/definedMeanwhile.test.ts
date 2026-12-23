/**
 * A manager that defines a model with another field while a write of the model is under way, as one does that a request makes
 * first: that write names no column that is only being made.
 */
import { onEveryEngine, useEngines, withD1 } from "../testing/engines.testutil.js";
import type { SchemaAwareBackend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as system } from "../core/types.js";

const engines = useEngines("dmw_");
withD1(engines);

onEveryEngine(engines, "a field declared while a save is under way doesn't fail it", async (store) => {
  const { registerModel } = store as typeof store & SchemaAwareBackend;
  const model = "dmw_item";
  const fields = [{ name: "a", type: "text" }];
  await registerModel.call(store, model, [], [...fields]);
  // (At one point of its way after the other, by the turns it takes.)
  for (let turns = 0; turns < 40; turns++) {
    store.save(model, { uuid: `i${turns}`, a: "x" }, system);
    const stored = store.persist(system);
    for (let turn = 0; turn < turns; turn++) await (turn % 4 === 3 ? new Promise((resolve) => setImmediate(resolve)) : null);
    fields.push({ name: `b${turns}`, type: "text" });
    await Promise.all([stored, registerModel.call(store, model, [], [...fields])]);
  }
  return store.query({ model, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, system);
});
