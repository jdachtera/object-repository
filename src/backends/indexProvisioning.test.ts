/**
 * Declared indexes, held to the in-memory reference on every engine (src/testing/engines.testutil.ts).
 *
 * - Writes made right after `define()` wait for the model's indexes. MongoBackend sent them alongside
 *   the `createIndex` calls `define()` starts: duplicates written first were accepted, the unique build
 *   then failed on them, and every later duplicate was accepted too. The SQL backends already gate every
 *   write on the model's provisioning.
 * - A unique index with `where: isNotNull(x)` builds and enforces. Mongo compiled the predicate with the
 *   query compiler (`$ne: null`), which a partial index refuses, so the index was never built.
 * - A unique index over an `array()` field compares the whole array, in order, on every engine that can
 *   build one; Mongo can't (its array index is per element) and refuses it at `define()`.
 * - `ttlSeconds` is accepted everywhere and changes no result: only Mongo expires documents, out of band.
 */
import { expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { ScalarProperty } from "../properties/ScalarProperty.js";
import { array, date, integer, text } from "../properties/factories.js";
import { exists, isNotNull } from "../expressions/index.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("ipv_");

/** A text field that also holds null — stored as an explicit null, unlike an absent field. */
const nullableText = () =>
  new ScalarProperty<string | null, string | null>({
    schema: {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => (value === null || typeof value === "string" ? { value } : { issues: [{ message: "Expected text or null" }] })
      }
    },
    codec: { encode: (value) => value, decode: (stored) => stored ?? null },
    type: "text"
  });

/** "accepted", or "rejected" when the write threw. */
const outcome = async (write: () => Promise<unknown>): Promise<string> => {
  try {
    await write();
    return "accepted";
  } catch {
    return "rejected";
  }
};

onEveryEngine(engines, "writes made right after define() wait for its unique index", async (backend) => {
  const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
  const members = orm.define({
    name: "ipv_members",
    properties: { user_id: integer(), project_id: integer() },
    indexes: [{ name: "members_user_project", fields: ["user_id", "project_id"], unique: true }]
  });
  // No `await orm.ready()`: the README quick start writes straight away.
  members.save(members.createInstance({ uuid: "1", user_id: 2, project_id: 1 }));
  members.save(members.createInstance({ uuid: "2", user_id: 2, project_id: 1 }));
  const first = await outcome(() => members.persist());
  const provisioned = await outcome(() => orm.ready());
  members.save(members.createInstance({ uuid: "3", user_id: 2, project_id: 1 }));
  const single = await outcome(() => members.persist());
  members.save(members.createInstance({ uuid: "4", user_id: 2, project_id: 1 }));
  const later = await outcome(() => members.persist());
  return { first, provisioned, single, later, rows: (await members.all().list()).map((row) => row.uuid).sort() };
});

onEveryEngine(engines, "a unique index with where: isNotNull builds, skips null and absent keys, and refuses a duplicate", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const statuses = orm.define({
    name: "ipv_statuses",
    properties: { uri: nullableText(), url: nullableText() },
    indexes: [
      { name: "index_statuses_on_uri", fields: ["uri"], unique: true, where: isNotNull("uri") },
      // Present but null is still not a key: two explicit nulls don't collide under `exists` either.
      { name: "index_statuses_on_url", fields: ["url"], unique: true, where: exists("url") }
    ]
  });
  const provisioned = await outcome(() => orm.ready());
  statuses.save(statuses.createInstance({ uuid: "1", uri: "https://remote.example/1", url: "https://remote.example/@a/1" }));
  statuses.save(statuses.createInstance({ uuid: "2", uri: null, url: null }));
  statuses.save(statuses.createInstance({ uuid: "3", uri: null, url: null }));
  statuses.save(statuses.createInstance({ uuid: "4" }));
  statuses.save(statuses.createInstance({ uuid: "5" }));
  const nulls = await outcome(() => statuses.persist());
  statuses.save(statuses.createInstance({ uuid: "6", uri: "https://remote.example/1" }));
  const duplicateUri = await outcome(() => statuses.persist());
  statuses.save(statuses.createInstance({ uuid: "7", url: "https://remote.example/@a/1" }));
  const duplicateUrl = await outcome(() => statuses.persist());
  return { provisioned, nulls, duplicateUri, duplicateUrl, rows: await statuses.all().count() };
});

/**
 * A unique key over an array compares the whole array, in order: one element in common, the same
 * elements in another order, a subset — none of these collide; only the same array does.
 */
const arrayKey = async (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const inbox = orm.define({
    name: "ipv_account_conversations",
    properties: { account_id: text(), conversation_id: text(), participant_account_ids: array<string>() },
    indexes: [{ name: "index_unique_conversations", fields: ["account_id", "conversation_id", "participant_account_ids"], unique: true }]
  });
  await orm.ready();
  const results: Record<string, string> = {};
  const sets: Array<[string, string[]]> = [
    ["first", ["2", "3"]],
    ["sharesOne", ["2", "4"]],
    ["reordered", ["3", "2"]],
    ["subset", ["2"]],
    ["same", ["2", "3"]]
  ];
  for (const [name, ids] of sets) {
    results[name] = await outcome(async () => {
      inbox.save(inbox.createInstance({ uuid: name, account_id: "1", conversation_id: "7", participant_account_ids: ids }));
      await inbox.persist();
    });
  }
  return { results, rows: await inbox.all().count() };
};

for (const engine of engines.list.filter((candidate) => candidate.name !== "Mongo")) {
  it(`a unique index over an array() field compares the whole array [${engine.name}]`, async (context) => {
    const backend = await engine.open();
    if (!backend) return context.skip();
    const expected = await arrayKey(engines.reference());
    expect(expected).toEqual({ results: { first: "accepted", sharesOne: "accepted", reordered: "accepted", subset: "accepted", same: "rejected" }, rows: 4 });
    expect(await arrayKey(backend)).toEqual(expected);
  });
}

it("a unique index over an array() field is refused on Mongo, which would enforce it per element [Mongo]", async (context) => {
  const backend = await engines.list.find((engine) => engine.name === "Mongo")!.open();
  if (!backend) return context.skip();
  const reported: unknown[] = [];
  const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => reported.push(error) });
  const inbox = orm.define({
    name: "ipv_account_conversations",
    properties: { account_id: text(), participant_account_ids: array<string>() },
    indexes: [{ name: "index_unique_conversations", fields: ["account_id", "participant_account_ids"], unique: true }]
  });
  await expect(orm.ready()).rejects.toThrow(/unique index "index_unique_conversations" on "ipv_account_conversations".*participant_account_ids.*array/s);
  expect(reported).toHaveLength(1);
  // A write would go to a collection without the declared constraint: it fails with the same cause.
  inbox.save(inbox.createInstance({ account_id: "1", participant_account_ids: ["2", "3"] }));
  await expect(inbox.persist()).rejects.toThrow(/text\(\) field/);
  expect(await inbox.all().count()).toBe(0);
});

onEveryEngine(engines, "a ttlSeconds index is accepted and changes no result", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const sessions = orm.define({
    name: "ipv_sessions",
    properties: { token: text(), seenAt: date() },
    indexes: [{ name: "sessions_ttl", fields: ["seenAt"], ttlSeconds: 3600 }]
  });
  const provisioned = await outcome(() => orm.ready());
  // Expired long ago: Mongo's monitor removes it within a minute or so, out of band. Nothing reads it
  // back as expired, and the write itself stores it as it does everywhere.
  sessions.save(sessions.createInstance({ uuid: "s1", token: "a", seenAt: new Date(Date.UTC(2020, 0, 1)) }));
  sessions.save(sessions.createInstance({ uuid: "s2", token: "b", seenAt: new Date(Date.UTC(2999, 0, 1)) }));
  await sessions.persist();
  const s2 = await sessions.get("s2");
  return { provisioned, s2: { uuid: s2?.uuid, token: s2?.token, seenAt: s2?.seenAt.toISOString(), fields: Object.keys(s2 ?? {}).sort() } };
});
