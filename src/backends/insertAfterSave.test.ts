/** An insert-only write of a record that the same flush saves before it: the record is there by then, on every engine. */
import { expect } from "vitest";
import { onEveryEngine, useEngines, withD1 } from "../testing/engines.testutil.js";
import { SYSTEM_CONTEXT as system } from "../core/types.js";
import { integer } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";

const engines = useEngines("ias_");
withD1(engines);

const model = "ias_item";
const plan = { model, where: { type: "all" as const }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } };

onEveryEngine(engines, "an insert of a record saved before it in the same flush gives way, or is refused", async (store) => {
  const orm = new RepositoryManager({ backend: store });
  orm.define({ name: model, properties: { n: integer() } });
  await orm.ready();
  store.save(model, { uuid: "a", n: 1 }, system);
  store.save(model, { uuid: "a", n: 100 }, system, undefined, "ignore");
  store.save(model, { uuid: "b", n: 2 }, system, undefined, "ignore");
  store.save(model, { uuid: "b", n: 3 }, system);
  const { saved } = await store.persist(system);
  const told = saved.map(({ record }) => [record.uuid, record.n]);
  expect(told).not.toContainEqual(["a", 100]);
  store.save(model, { uuid: "c", n: 1 }, system);
  store.save(model, { uuid: "c", n: 100 }, system, undefined, "fail");
  const refused = await store.persist(system).then(() => "stored", (error: Error) => error.name);
  return { refused, rows: await store.query(plan, system) };
});
