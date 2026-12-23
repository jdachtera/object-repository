/** What is computed from a record's fields follows an edit of them that is saved, as it follows a patch. */
import { expect } from "vitest";
import { onEveryEngine, useEngines, withD1 } from "../testing/engines.testutil.js";
import { computed, integer, text } from "../properties/factories.js";
import { RepositoryManager } from "./RepositoryManager.js";

const engines = useEngines("cas_");
withD1(engines);

onEveryEngine(engines, "a computed field of a held instance follows its saved edits", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const people = orm.define({
    name: "cas_people",
    properties: { first: text(), last: text(), n: integer(), full: computed((one: { first: string; last: string }) => `${one.first} ${one.last}`) }
  });
  const { instance: ann } = await people.create({ uuid: "a", first: "Ann", last: "Lee", n: 1 });
  const seen = [ann.full];
  ann.first = "Bea";
  await people.save(ann).persist();
  seen.push(ann.full);
  await people.patch("a", { last: "Kim" });
  seen.push(ann.full);
  expect(seen).toEqual(["Ann Lee", "Bea Lee", "Bea Kim"]);
  return (await people.all().list()).map((one) => one.full);
});
