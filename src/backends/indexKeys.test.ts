/**
 * Filters on an indexed field whose comparand IndexedDB can't use as a key, held to the in-memory
 * reference on every engine (src/testing/engines.testutil.ts).
 *
 * IndexedDB pushed an `eq`/range/`between` on any indexed field down to an `IDBKeyRange` over its index.
 * A boolean, null or object is not an IndexedDB key: the range factory threw a DataError (`list()` and
 * `count()` of `eq("seen", false)` on a `boolean({ index: true })` failed), and the index holds no record
 * with such a value anyway. `between` with its ends the wrong way round threw the same way, where the
 * reference matches nothing. The push-down now declines — the query scans, `count()` counts in memory.
 */
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { boolean, integer, text } from "../properties/factories.js";
import { and, between, eq, gt, gte, lt, neq, type Expression } from "../expressions/index.js";

const engines = useEngines("idk_");

onEveryEngine(engines, "eq, ranges and between on indexed fields with a comparand that isn't an IndexedDB key", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const notifications = orm.define({
    name: "idk_notifications",
    properties: { user_id: integer({ index: true }), seen: boolean({ index: true }), title: text({ index: true }), plain: integer() }
  });
  await orm.ready();
  const rows = [
    { uuid: "n0", user_id: 3, seen: false, title: "a", plain: 3 },
    { uuid: "n1", user_id: 3, seen: true, title: "b", plain: 3 },
    { uuid: "n2", user_id: 4, seen: false, plain: 4 }
  ];
  for (const row of rows) notifications.save(notifications.createInstance(row));
  await notifications.persist();

  const filters: Record<string, Expression> = {
    unseen: eq("seen", false),
    seen: eq("seen", true),
    notSeen: neq("seen", true),
    afterFalse: gt("seen", false),
    upToTrue: lt("seen", true),
    fromFalse: gte("seen", false),
    anySeen: between("seen", false, true),
    booleanFirst: and(eq("seen", false), eq("user_id", 3)),
    unindexedThenBoolean: and(eq("plain", 3), eq("seen", false)),
    nullTitle: eq("title", null),
    inverted: between("user_id", 5, 1),
    upright: between("user_id", 1, 5),
    mixedEnds: between("user_id", "z", 1)
  };
  const out: Record<string, { list: string[]; count: number }> = {};
  for (const [name, where] of Object.entries(filters)) {
    const query = notifications.all().filter(where);
    out[name] = { list: (await query.list()).map((row) => row.uuid).sort(), count: await query.count() };
  }
  return out;
});
