/**
 * Date bucketing (`year`/`month`/… and `dateToString`) over dates near 1970-01-01, held to the in-memory
 * reference on every engine (src/testing/engines.testutil.ts).
 *
 * A `date()` is stored as epoch ms. The Node driver writes a whole number that fits in 32 bits as a BSON
 * int32 — every date from 1969-12-07T03:28:36.352Z to 1970-01-25T20:31:23.647Z — and anything else as a
 * double. Mongo's `$toDate` takes a double or a long but refuses an int ("Unsupported conversion from int
 * to date in $convert with no onError value"), so one such record failed the whole aggregate, filter or
 * computed patch that bucketed it. MongoBackend now converts with `$toLong` before `$toDate`.
 */
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { date, integer, text } from "../properties/factories.js";
import { all, eq, gte, type Expression } from "../expressions/index.js";
import { dateToString, dayOfWeek, field, hour, month, year } from "../expressions/values.js";

const engines = useEngines("dbe_");

const INT32_MAX = 2 ** 31 - 1;
const INT32_MIN = -(2 ** 31);

/** Each record's date: the int32 window's edges and points inside it, and dates just outside. */
const DATES: Record<string, number> = {
  epoch: 0,
  jan10: Date.UTC(1970, 0, 10),
  dec20: Date.UTC(1969, 11, 20, 18),
  int32Max: INT32_MAX,
  int32Min: INT32_MIN,
  pastMax: INT32_MAX + 1,
  pastMin: INT32_MIN - 1,
  later: Date.UTC(1985, 0, 12, 7)
};

const define = (orm: RepositoryManager) =>
  orm.define({ name: "dbe_events", properties: { name: text(), at: date(), m: integer(), y: integer() } });

async function events(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = define(orm);
  await orm.ready();
  for (const [name, ms] of Object.entries(DATES)) repo.save(repo.createInstance({ uuid: name, name, at: new Date(ms), m: 0, y: 0 }));
  await repo.persist();
  return repo;
}

const sortedKeys = <T extends { key: unknown }>(groups: T[], value: (group: T) => unknown) =>
  groups.map((group) => [group.key, value(group)] as const).sort((a, b) => String(a[0]).localeCompare(String(b[0])));

onEveryEngine(engines, "groupByExpr buckets dates within ±24.8 days of the epoch", async (backend) => {
  const repo = await events(backend);
  const at = field("at");
  return {
    byMonth: sortedKeys(await repo.all().groupByExpr(month(at), (a) => ({ n: a.count() })), (g) => g.n),
    byYear: sortedKeys(await repo.all().groupByExpr(year(at), (a) => ({ n: a.count() })), (g) => g.n),
    byWeekday: sortedKeys(await repo.all().groupByExpr(dayOfWeek(at), (a) => ({ n: a.count() })), (g) => g.n),
    byHour: sortedKeys(await repo.all().groupByExpr(hour(at), (a) => ({ n: a.count() })), (g) => g.n),
    // To the minute: SQLite truncates a pre-1970 instant's milliseconds toward zero, into the next second.
    byMinute: sortedKeys(await repo.all().groupByExpr(dateToString(at, "%Y-%m-%d %H:%M"), (a) => ({ n: a.count() })), (g) => g.n),
    januaries: sortedKeys(await repo.all().filter(eq(month(at), 1)).groupByExpr(year(at), (a) => ({ n: a.count() })), (g) => g.n)
  };
});

onEveryEngine(engines, "filters and computed patches bucket dates within ±24.8 days of the epoch", async (backend) => {
  const repo = await events(backend);
  const at = field("at");
  const names = async (where: Expression) => (await repo.all().filter(where).list()).map((event) => event.name).sort();
  const filtered = {
    january: await names(eq(month(at), 1)),
    in1969: await names(eq(year(at), 1969)),
    day: await names(eq(dateToString(at, "%m-%d"), "01-10")),
    since1970: await repo.all().filter(gte(year(at), 1970)).count()
  };
  // A computed patch: Mongo runs it as an update pipeline, through the same date operators.
  const patched = await repo.patchWhere(all(), { m: month(at), y: year(at) });
  const stored = await define(new RepositoryManager({ backend })).all().sort("name").list();
  return { filtered, patched, stored: stored.map((event) => [event.name, event.y, event.m]) };
});
