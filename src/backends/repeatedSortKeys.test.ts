/**
 * A sort that names one key twice, held to the in-memory reference on every engine
 * (src/testing/engines.testutil.ts).
 *
 * Sort keys are lexicographic: the first occurrence of a key orders the rows, and a later one can never
 * change that order (the reference compares key by key; SQL's ORDER BY does the same). `page()` always
 * appends `uuid` ascending as its tiebreaker, so a sort that already holds `uuid` descending — Ghost's
 * `created_at DESC, id DESC` member list — names it twice. MongoBackend built its sort document with
 * `Object.fromEntries`, where a repeated key keeps its first position but takes its LAST direction: Mongo
 * sorted `uuid` ascending while the keyset cursor sought `uuid <` the last one, so pages repeated rows and
 * never returned others. It now keeps each stored field's first occurrence.
 */
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { date, integer, text } from "../properties/factories.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("rsk_");

async function members(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: "rsk_members", properties: { email: text(), created_at: date(), n: integer() } });
  await orm.ready();
  const imported = Date.UTC(2024, 1, 1);
  for (let i = 1; i <= 7; i++) {
    // m1…m4 imported in the same second: only the uuid tells them apart.
    const created = i <= 4 ? imported : imported + i * 1000;
    repo.save(repo.createInstance({ uuid: `m${i}`, email: `m${i}@x`, created_at: new Date(created), n: i % 2 }));
  }
  await repo.persist();
  return repo;
}

type Members = Awaited<ReturnType<typeof members>>;

/** Every page of `query()`, three at a time, by uuid. */
async function walk(query: () => ReturnType<Members["all"]>): Promise<string[][]> {
  const pages: string[][] = [];
  let page = await query().page({ limit: 3 });
  pages.push(page.items.map((member) => member.uuid));
  while (page.hasMore) {
    page = await query().page({ limit: 3, after: page.nextCursor });
    pages.push(page.items.map((member) => member.uuid));
  }
  return pages;
}

onEveryEngine(engines, "page() over a sort that already holds uuid, or names a key twice, visits every row once", async (backend) => {
  const repo = await members(backend);
  return {
    createdAtUuidDesc: await walk(() => repo.all().sort("created_at", true).sort("uuid", true)),
    uuidDesc: await walk(() => repo.all().sort("uuid", true)),
    uuidAsc: await walk(() => repo.all().sort("uuid")),
    nDescThenAsc: await walk(() => repo.all().sort("n", true).sort("n")),
    nAscThenDesc: await walk(() => repo.all().sort("n").sort("n", true).sort("uuid", true))
  };
});

onEveryEngine(engines, "list() orders by the first occurrence of a repeated sort key", async (backend) => {
  const repo = await members(backend);
  const uuids = async (query: ReturnType<Members["all"]>) => (await query.list()).map((member) => member.uuid);
  return {
    emailAscThenDesc: await uuids(repo.all().sort("email").sort("email", true)),
    emailDescThenAsc: await uuids(repo.all().sort("email", true).sort("email")),
    nDescUuidThenN: await uuids(repo.all().sort("n", true).sort("uuid").sort("n")),
    windowed: await uuids(repo.all().sort("uuid", true).sort("uuid").slice(2, 5))
  };
});
