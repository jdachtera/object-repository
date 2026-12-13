/**
 * Bugs found while porting Mastodon, kept as regression tests: each case asserts the correct behaviour.
 * mastodon-9 is a type-level case, checked by `pnpm run typecheck:fixtures` (tsconfig.fixtures.json), not at
 * runtime.
 *
 * Engine-specific cases open that engine directly; cross-engine ones compare an engine with the
 * in-memory reference. Model names carry the `ma_` prefix the harness drops between cases.
 */
import { expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Model } from "../../repository/Repository.ts";
import { text, integer, boolean, array, scalar } from "../../properties/factories.ts";
import { and, eq, lt, inList, isNotNull } from "../../expressions/builders.ts";
import { cmp, cond, field } from "../../expressions/values.ts";
import { useEngines } from "../../testing/engines.testutil.ts";
import { nullable, sid, snowflakeAt } from "./models.ts";
import { seedMastodon } from "./seed.ts";
import { nextId, scoped, T0, MIN } from "./services.ts";

const engines = useEngines("ma_");

/** A fresh store of the named engine (fails rather than skips: these cases need it). */
async function engine(name: string): Promise<Backend> {
  const backend = await engines.list.find((e) => e.name === name)!.open();
  if (!backend) throw new Error(`${name} is not reachable`);
  return backend;
}

/** Run `scenario` on the reference and on `name`; return both results. */
async function both<T>(name: string, scenario: (backend: Backend) => Promise<T>): Promise<{ reference: T; engine: T }> {
  const reference = await scenario(engines.reference());
  const backend = await engine(name);
  try {
    return { reference, engine: await scenario(backend) };
  } finally {
    (backend as Partial<{ close(): void }>).close?.();
  }
}

async function threw(fn: () => Promise<unknown>): Promise<string | false> {
  try {
    await fn();
    return false;
  } catch (error) {
    return (error as Error).message.slice(0, 120) || "error";
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-1 — Mongo builds a partial unique index declared `where: isNotNull(x)`.
//
// `index_statuses_on_uri` (UNIQUE uri WHERE uri IS NOT NULL) keeps federation idempotent: an incoming Create
// for a status already stored must hit it. The literal port is `{ fields: ["uri"], unique: true, where:
// isNotNull("uri") }`. (models.ts drops the `where`: a plain unique index is already NULL-distinct.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("mastodon-1: Mongo builds a `where: isNotNull(uri)` partial unique index (statuses.uri), and refuses a duplicate uri", async () => {
  const backend = await engine("Mongo");
  const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
  const statuses = orm.define({
    name: "ma_bug1_statuses",
    properties: { uri: nullable(text()) },
    indexes: [{ name: "index_statuses_on_uri", fields: ["uri"], unique: true, where: isNotNull("uri") }]
  });
  const provisioned = await orm.ready().then(
    () => "ok",
    (error: Error) => error.message.slice(0, 80)
  );
  statuses.save(statuses.createInstance({ uuid: "1", uri: "https://remote.example/statuses/1" }));
  statuses.save(statuses.createInstance({ uuid: "2", uri: null })); // local statuses before store_uri
  statuses.save(statuses.createInstance({ uuid: "3", uri: null }));
  await statuses.persist();
  const duplicate = await threw(async () => {
    statuses.save(statuses.createInstance({ uuid: "4", uri: "https://remote.example/statuses/1" }));
    await statuses.persist();
  });
  expect({ provisioned, duplicateRejected: duplicate !== false }).toEqual({ provisioned: "ok", duplicateRejected: true });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-2 — a unique index over an array field compares the whole array, or is refused.
//
// `index_unique_conversations` is UNIQUE (account_id, conversation_id, participant_account_ids): one row per
// distinct participant set. Mongo can't index a whole array (its array indexes are per element), so it refuses
// the declaration at define(); every other engine compares the whole array. A second participant set that
// shares one id must never be refused. (models.ts uses a `participant_key` text column.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("mastodon-2: Mongo refuses a unique index over an array at define(), never a second participant set that shares one id", async () => {
  const scenario = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
    const inbox = orm.define({
      name: "ma_bug2_account_conversations",
      properties: { account_id: text(), conversation_id: text(), participant_account_ids: array<string>() },
      indexes: [{ name: "index_unique_conversations", fields: ["account_id", "conversation_id", "participant_account_ids"], unique: true }]
    });
    const message = (fn: () => Promise<unknown>) => fn().then(() => false, (error: Error) => error.message);
    const ready = await message(() => orm.ready());
    if (ready) return { refused: ready, write: await message(async () => {
      inbox.save(inbox.createInstance({ uuid: "1", account_id: sid(1), conversation_id: sid(7), participant_account_ids: [sid(2), sid(3)] }));
      await inbox.persist();
    }) };
    inbox.save(inbox.createInstance({ uuid: "1", account_id: sid(1), conversation_id: sid(7), participant_account_ids: [sid(2), sid(3)] }));
    await inbox.persist();
    const second = await threw(async () => {
      inbox.save(inbox.createInstance({ uuid: "2", account_id: sid(1), conversation_id: sid(7), participant_account_ids: [sid(2), sid(4)] }));
      await inbox.persist();
    });
    const same = await threw(async () => {
      inbox.save(inbox.createInstance({ uuid: "3", account_id: sid(1), conversation_id: sid(7), participant_account_ids: [sid(2), sid(3)] }));
      await inbox.persist();
    });
    return { secondRejected: second !== false, sameRejected: same !== false, rows: await inbox.all().count() };
  };
  const { reference, engine: mongo } = await both("Mongo", scenario);
  // Whole-array uniqueness on the reference (and every engine but Mongo): a shared id is no duplicate.
  expect(reference).toEqual({ secondRejected: false, sameRejected: true, rows: 2 });
  // Mongo refuses the declaration by name, and doesn't write without the index it can't build.
  expect(mongo).toEqual({
    refused: expect.stringMatching(/"participant_account_ids" holds an array.*Keep the key in a text\(\) field/),
    write: expect.stringMatching(/"participant_account_ids" holds an array/)
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-3 — `eq(arrayField, [...])` (whole-array equality) gives the same answer on every engine.
//
// AccountConversation.add_status looks its row up with `find_or_initialize_by(…, participant_account_ids:
// [sorted ids])` — equality on a `bigint[]` column.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

for (const name of ["SQLite", "Mongo"]) {
  it(`mastodon-3: ${name} agrees with the reference on eq(array, [...]) (find_or_initialize_by participant_account_ids)`, async () => {
    const { reference, engine: result } = await both(name, async (backend) => {
      const orm = new RepositoryManager({ backend });
      const inbox = orm.define({ name: "ma_bug3_account_conversations", properties: { participant_account_ids: array<string>() } });
      await orm.ready();
      inbox.save(inbox.createInstance({ uuid: "1", participant_account_ids: [sid(2), sid(3)] }));
      inbox.save(inbox.createInstance({ uuid: "2", participant_account_ids: [sid(2)] }));
      await inbox.persist();
      return inbox.all().filter(eq("participant_account_ids", [sid(2), sid(3)])).listUuids();
    });
    expect(result).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-4 — `cmp(x, "=", null)` inside a value expression agrees across engines, for explicit nulls and
// absent fields alike.
//
// Account::Counters writes `last_status_at = GREATEST(account_stats.last_status_at, ?)`; the natural port of
// GREATEST over a NULL-able column is `cond(cmp(field("last_status_at"), "=", null), t, …)` in a `patch`.
// (services.ts uses `cmp(coalesce(field, 0), "<", t)`.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────

for (const name of ["SQLite", "Mongo"]) {
  it(`mastodon-4: ${name} evaluates cmp(field, "=", null) in a patch as the reference does (GREATEST over NULL last_status_at)`, async () => {
    const { reference, engine: result } = await both(name, async (backend) => {
      const orm = new RepositoryManager({ backend });
      const stats = orm.define({ name: "ma_bug4_account_stats", properties: { statuses_count: integer({ default: 0 }), last_status_at: nullable(integer()) } });
      await orm.ready();
      stats.save(stats.createInstance({ uuid: "explicit-null", last_status_at: null }));
      stats.save(stats.createInstance({ uuid: "absent" }));
      await stats.persist();
      const t = T0;
      for (const uuid of ["explicit-null", "absent"]) {
        await stats.patch(uuid, { last_status_at: cond(cmp(field("last_status_at"), "=", null), t, field("last_status_at")) });
      }
      return [(await stats.get("explicit-null"))!.last_status_at, (await stats.get("absent"))!.last_status_at];
    });
    expect(result).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-5 — SQLite binds a boolean in `patch` / `patchWhere` / a conditional patch.
//
// Mastodon flips booleans set-wise all the time: ProcessStatusUpdateService
// `mentions.where.not(account_id: …).update_all(silent: true)`, Trends::StatusBatch `update_all(trendable: true)`,
// AccountConversation `unread`.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("mastodon-5: SQLite patchWhere({ silent: true }) / patch({ unread }) write booleans (mentions update_all(silent: true))", async () => {
  const backend = await engine("SQLite");
  const orm = new RepositoryManager({ backend });
  const mentions = orm.define({ name: "ma_bug5_mentions", properties: { account_id: text(), status_id: text(), silent: boolean({ default: false }) } });
  await orm.ready();
  for (const [uuid, account] of [["1", sid(2)], ["2", sid(3)]]) mentions.save(mentions.createInstance({ uuid, account_id: account, status_id: sid(9) }));
  await mentions.persist();
  const errors = {
    patchWhere: await threw(() => mentions.patchWhere(and(eq("status_id", sid(9)), eq("account_id", sid(3))), { silent: true })),
    patch: await threw(() => mentions.patch("1", { silent: true })),
    guarded: await threw(() => mentions.patch("1", { silent: false }, { where: eq("account_id", sid(2)) }))
  };
  expect(errors).toEqual({ patchWhere: false, patch: false, guarded: false });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-6 — a `scalar()` BigInt-as-text column can be filtered on Postgres/MySQL.
//
// `scalar()` is the documented way to store "a BigInt as text" — what a snowflake id needs. The SQL backends
// store it JSON-encoded, so `eq` and `lt` (Status.find, paginate_by_max_id) must compare the encoded operand.
// (models.ts uses padded ids in a plain `text()`.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const bigintId = () =>
  scalar<bigint, string>(
    {
      "~standard": {
        version: 1,
        vendor: "mastodon-fixture",
        validate: (value) => (typeof value === "bigint" ? { value } : { issues: [{ message: "Expected a bigint" }] })
      }
    },
    { encode: (value) => sid(value), decode: (stored) => BigInt(stored) }
  );

for (const name of ["Postgres", "MySQL", "Postgres (pg-mem)"]) {
  it(`mastodon-6: ${name} filters a scalar() BigInt snowflake id (Status.find, paginate_by_max_id)`, async () => {
    const { reference, engine: result } = await both(name, async (backend) => {
      const orm = new RepositoryManager({ backend });
      const statuses = orm.define({ name: "ma_bug6_statuses", properties: { id: bigintId(), text: text() } });
      await orm.ready();
      const ids = [0, 1, 2].map((i) => BigInt(snowflakeAt(T0 + i * MIN, i)));
      for (const id of ids) statuses.save(statuses.createInstance({ uuid: String(id), id, text: `status ${id}` }));
      await statuses.persist();
      return {
        find: (await statuses.all().filter(eq("id", sid(ids[1]!))).list()).map((row) => String(row.id)),
        olderThanNewest: (await statuses.all().filter(lt("id", sid(ids[2]!))).sort("id", true).list()).map((row) => String(row.id)),
        roundTrip: (await statuses.get(String(ids[0])))!.id === ids[0]
      };
    });
    expect(result).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-7 (test engine) — pg-mem returns each row once for an IN list with repeated values.
//
// Mastodon's semi-joins are built from `pluck`ed ids, which repeat: `Account.where(id:
// statuses.map(&:account_id))` (TagServersMeasure, the status preloader).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("mastodon-7: pg-mem returns each row once for repeated IN values (Account.where(id: statuses.map(&:account_id)))", async () => {
  const { reference, engine: result } = await both("Postgres (pg-mem)", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const accounts = orm.define({ name: "ma_bug7_accounts", properties: { id: text({ unique: true }), domain: nullable(text()) } });
    await orm.ready();
    for (const [i, domain] of [[1, null], [2, "remote.example"], [3, "social.example"]] as const) accounts.save(accounts.createInstance({ uuid: sid(i), id: sid(i), domain }));
    await accounts.persist();
    const authorIds = [sid(1), sid(1), sid(2), sid(1), sid(3)]; // one per status
    const q = accounts.all().filter(inList("id", authorIds));
    return { listed: (await q.list()).length, count: await q.count(), agg: await q.aggregate((a) => ({ accounts: a.count(), servers: a.countDistinct("domain") })) };
  });
  expect(result).toEqual(reference);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-8 — MySQL stores a status text over 64 KB.
//
// StatusLengthValidator caps local posts, but ActivityPub::Activity::Create stores remote content as received;
// long-form servers (WriteFreely, Lemmy) federate articles well past 64 KB of HTML.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("mastodon-8: MySQL stores a federated status whose text is over 64 KB", async () => {
  const backend = await engine("MySQL");
  const orm = new RepositoryManager({ backend });
  const statuses = orm.define({ name: "ma_bug8_statuses", properties: { text: text() } });
  await orm.ready();
  const article = `<p>${"Long-form federated article ✍️ ".repeat(2400)}</p>`; // ≈ 77 KB of UTF-8
  const failure = await threw(async () => {
    statuses.save(statuses.createInstance({ uuid: "1", text: article }));
    await statuses.persist();
  });
  expect(failure).toBe(false);
  expect((await statuses.get("1"))!.text).toBe(article);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-9 (typing) — `Model<typeof repo>` is the row type for a repository defined with `softDelete` or
// `timestamps`, and (9b) a renamed soft-delete marker is typed under its configured name (`deleted_at`).
// The case assigns to those types, so `pnpm run typecheck:fixtures` fails if they regress.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("mastodon-9 (type-level): Model<> of a softDelete repository is its row type, and a renamed marker is typed under its configured name", async () => {
  const orm = new RepositoryManager();
  const statuses = orm.define({ name: "ma_bug9_statuses", softDelete: { field: "deleted_at" }, properties: { text: text() } });
  // mastodon-9: Model<typeof statuses> is the row type, its marker under the configured name
  const typed: Model<typeof statuses> = { uuid: "1", text: "hello", deleted_at: null };
  void typed;
  const row = statuses.createInstance({ uuid: "1", text: "hello" });
  statuses.save(row);
  await statuses.persist();
  statuses.remove(row);
  await statuses.persist();
  const [discarded] = await statuses.all().includeDeleted().list();
  // mastodon-9b: the marker is stored, read and typed as `deleted_at`
  const marker: Date | null = discarded!.deleted_at;
  expect(marker).toBeInstanceOf(Date);
  expect("deletedAt" in discarded!).toBe(false);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-10 — Mongo rolls back a transaction that failed on a unique key.
//
// ActivityPub::Activity::Create#process_status writes the conversation, status and mentions in one
// transaction; when the status's URI already exists (two deliveries of the same Create racing — routine in
// federation), nothing may remain, in particular no orphan conversation.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("mastodon-10: Mongo rolls back the conversation of a Create whose status hit the unique URI (transaction is atomic)", async () => {
  const { reference, engine: mongo } = await both("Mongo", async (backend) => {
    const seed = await seedMastodon(new RepositoryManager({ backend }));
    const w = seed.world;
    const { m, orm } = w;
    const { carol, alice } = seed.a;
    const duplicateUri = seed.s.s3!.uri!; // carol's s3, delivered a second time
    const statusId = snowflakeAt(T0 + 90 * MIN, 1);
    const conversationId = nextId(w, "conversations");
    const mentionId = nextId(w, "mentions");
    const before = { mentions: await m.mentions.all().count(), conversations: await m.conversations.all().count() };
    const failed = await threw(() =>
      orm.transaction(async (tx) => {
        const t = scoped(tx, m);
        t.conversations.save(t.conversations.createInstance({ uuid: conversationId, id: conversationId, parent_status_id: statusId, parent_account_id: carol.id, uri: null, created_at: new Date(T0) }));
        t.statuses.save(
          t.statuses.createInstance({ uuid: statusId, id: statusId, account_id: carol.id, conversation_id: conversationId, text: "@alice welcome!", uri: duplicateUri, created_at: new Date(T0), updated_at: new Date(T0) })
        );
        t.mentions.save(t.mentions.createInstance({ uuid: mentionId, id: mentionId, account_id: alice.id, status_id: statusId, created_at: new Date(T0) }));
      })
    );
    return {
      failed: failed !== false,
      mentionsAdded: (await m.mentions.all().count()) - before.mentions,
      conversationsAdded: (await m.conversations.all().count()) - before.conversations,
      status: (await m.statuses.all().filter(eq("id", statusId)).count())
    };
  });
  expect(mongo).toEqual(reference);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-11 — a write refused by the store is not readable through `get()`.
//
// FavouriteService does `Favourite.find_by(...)` then `create!`; two requests racing past the find both
// insert, and the unique index refuses the second. After the refused `save()` + `persist()`, `get(uuid)` must
// return null, as a query does. Shown on the reference.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("mastodon-11: after a refused insert (duplicate favourite), get(uuid) no longer returns the phantom instance", async () => {
  const orm = new RepositoryManager({ backend: engines.reference() });
  const favourites = orm.define({
    name: "ma_bug11_favourites",
    properties: { account_id: text(), status_id: text() },
    indexes: [{ name: "index_favourites_on_account_id_and_status_id", fields: ["account_id", "status_id"], unique: true }]
  });
  favourites.save(favourites.createInstance({ uuid: sid(1), account_id: sid(10), status_id: sid(20) }));
  await favourites.persist();
  const refused = await threw(async () => {
    favourites.save(favourites.createInstance({ uuid: sid(2), account_id: sid(10), status_id: sid(20) }));
    await favourites.persist();
  });
  expect(refused).not.toBe(false);
  expect(await favourites.all().filter(eq("uuid", sid(2))).count()).toBe(0);
  expect(await favourites.get(sid(2))).toBeNull();
});
