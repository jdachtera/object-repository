/**
 * A record may hold an object with a "toString" or a "valueOf" that is no function, in an `embedded()` or an `array()`
 * field: it is data like any other. JavaScript throws where it makes a text or a number of such a one by itself, and the
 * query of everybody that comes to the record would fail with it.
 */
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, embedded, text } from "../properties/factories.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import type { JsonObject, JsonValue } from "../core/types.js";
import { add, concat, dateToString, eq, field, year } from "./index.js";

const engines = useEngines("odd_");

onEveryEngine(engines, "a record that holds {\"toString\": 1} is sorted, computed with and grouped as any other", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const people = orm.define({ name: "odd_people", properties: { name: text(), profile: embedded<JsonObject>(), tags: array<JsonValue>() } });
  await orm.ready();
  const odd = { toString: 1, valueOf: null };
  for (const [uuid, city, tags] of [["1", "Oslo", ["a", 1]], ["2", "Rome", []], ["3", odd, [odd, "b"]]] as const) {
    people.save(people.createInstance({ uuid, name: `n${uuid}`, profile: { city }, tags: [...tags] } as never));
  }
  await people.persist();
  const city = field("profile.city");
  const found = async (rows: Promise<Array<{ uuid?: unknown }>>) => (await rows).map((row) => String(row.uuid));
  return {
    // (Where an object goes among texts is each engine's own.)
    sorted: (await found(people.all().sort(city).sort("uuid").list())).filter((uuid) => uuid !== "3"),
    joined: await found(people.all().filter(eq(concat(city, "!"), "Oslo!")).sort("uuid").list()),
    spelled: await found(people.all().filter(eq(concat(city), "[object Object]")).sort("uuid").list()),
    listed: await found(people.all().filter(eq(concat(field("tags")), "[object Object],b")).sort("uuid").list()),
    summed: await people.all().aggregate((a) => ({ total: a.sum(add(city, 1)) })),
    dated: await found(people.all().filter(eq(year(city), 1970)).list()),
    written: await found(people.all().filter(eq(dateToString(city, "%Y"), "1970")).list()),
    groups: (await people.all().groupByExpr(concat(city, "."), (a) => ({ n: a.count() }))).map((group) => group.key).sort()
  };
});
