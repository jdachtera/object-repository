/**
 * Bugs found while porting Mastodon (see README.md). Each case is a minimal reproduction written as
 * `it.fails`: it asserts the *correct* behaviour, so the file stays green while the bug exists and turns
 * red (flip it to `it`) once it is fixed. Every reproduction was also run once as a plain `it` and failed
 * for the reason stated in its comment. mastodon-9 is a type-level bug: it is pinned with
 * `@ts-expect-error` (the fixture's typecheck fails once it is fixed), not with `it.fails`.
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
// mastodon-1 (high) — Mongo can't build a partial index declared `where: isNotNull(x)`.
//
// Mastodon's schema has ten-odd `WHERE x IS NOT NULL` indexes; the unique ones are what keep federation
// idempotent: `index_statuses_on_uri` (UNIQUE uri WHERE uri IS NOT NULL — an incoming Create for a status
// already stored must hit it), `index_conversations_on_uri`, `…_on_parent_status_id`,
// `index_media_attachments_on_shortcode`. The literal port is `{ fields: ["uri"], unique: true, where:
// isNotNull("uri") }`. MongoBackend.provisionIndexes compiles `where` with the query compiler, which
// turns `isNotNull` into `{ uri: { $ne: null } }`; Mongo refuses it ("Expression not supported in partial
// index: $not", code 67), so `orm.ready()` rejects, the index does not exist, and a duplicate URI is
// stored. Fix: compile a partial-index `isNotNull` as `{ $exists: true }` / `{ $type: [...] }` (the
// backend already does the latter for plain unique indexes). Workaround in models.ts: drop the `where`
// (a plain unique index is already NULL-distinct on every engine).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("BUG mastodon-1: Mongo rejects a `where: isNotNull(uri)` partial unique index (statuses.uri) — ready() rejects, duplicates stored", async () => {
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
  // Observed: provisioned = "Error in specification { name: \"index_statuses_on_uri\" … $not", duplicate = false
  expect({ provisioned, duplicateRejected: duplicate !== false }).toEqual({ provisioned: "ok", duplicateRejected: true });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-2 (medium) — Mongo enforces a unique index over an array field per *element*.
//
// `index_unique_conversations` is UNIQUE (account_id, conversation_id, participant_account_ids) — the
// direct-message inbox keeps one row per distinct participant set in a conversation (AccountConversation
// .add_status). On Mongo an index over an array field is multikey: uniqueness applies to each element, so
// alice's second group in the same conversation ([bob, frank] after [bob, carol]) collides on "bob" and is
// refused. Every other engine (and the reference) compares the whole array. Workaround in models.ts: a
// `participant_key` text column carries the unique key.
// FIXED (C36), as decided for this cluster: Mongo has no index over a whole array, so MongoBackend
// refuses a unique index over an `array()` field at define() — ready() rejects naming the field and the
// workaround, and the model's writes fail with it — instead of enforcing it per element. Every other
// engine compares the whole array. The contract is now: whole-array uniqueness, or a loud refusal; the
// second participant set is never refused for sharing one id.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("BUG mastodon-2: Mongo refuses a second participant set that shares one id (unique index over an array is per element)", async () => {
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
    refused: expect.stringMatching(/"participant_account_ids" is an array\(\) field.*Keep the key in a text\(\) field/),
    write: expect.stringMatching(/"participant_account_ids" is an array\(\) field/)
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-3 (medium) — `eq(arrayField, [...])` (whole-array equality) disagrees across engines.
//
// AccountConversation.add_status looks its row up with `find_or_initialize_by(…, participant_account_ids:
// [sorted ids])` — equality on a `bigint[]` column. Ported as `eq("participant_account_ids", ids)`:
// SQLite (JSON text equality) and Mongo (exact array match) find the row; the reference compares with
// `===` (object identity), so it — and IndexedDB, pg-mem, Postgres and MySQL with it — never matches. A
// model that works on SQLite silently creates a duplicate conversation row per message elsewhere.
// docs/QUERY_SURFACE.md lists "array-value exact match" as open; the bug is that engines answer it
// differently instead of one answer (or a refusal) everywhere.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

for (const name of ["SQLite", "Mongo"]) {
  it(`BUG mastodon-3: ${name} matches eq(array, [...]) (find_or_initialize_by participant_account_ids), the reference never does`, async () => {
    const { reference, engine: result } = await both(name, async (backend) => {
      const orm = new RepositoryManager({ backend });
      const inbox = orm.define({ name: "ma_bug3_account_conversations", properties: { participant_account_ids: array<string>() } });
      await orm.ready();
      inbox.save(inbox.createInstance({ uuid: "1", participant_account_ids: [sid(2), sid(3)] }));
      inbox.save(inbox.createInstance({ uuid: "2", participant_account_ids: [sid(2)] }));
      await inbox.persist();
      return inbox.all().filter(eq("participant_account_ids", [sid(2), sid(3)])).listUuids();
    });
    // reference: []; SQLite and Mongo: ["1"]
    expect(result).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-4 (medium) — `cmp(x, "=", null)` inside a value expression disagrees across engines.
//
// Account::Counters writes `last_status_at = GREATEST(account_stats.last_status_at, ?)`; the natural port
// of GREATEST over a NULL-able column is `cond(cmp(field("last_status_at"), "=", null), t, …)` in a
// `patch`. The reference evaluates `null === null` → true for both an explicit null and an absent field.
// SQLite compiles `(last_status_at = ?)` with a NULL parameter → SQL NULL → false for both; Mongo compiles
// `$eq: ["$last_status_at", null]` → true for an explicit null but false for a missing field. A new
// account's first post leaves last_status_at NULL on SQLite (and on Mongo for rows that never had the
// field). Postgres/MySQL/IndexedDB/pg-mem agree with the reference. Workaround in services.ts:
// `cmp(coalesce(field, 0), "<", t)`.
// FIXED (C29): SQLite, Mongo and the columnar SQL compilers now compare a null or missing operand as the
// reference does (`=`/`<=`/`>=` hold for two nulls, `!=` is the negation, `<`/`>` are false), in
// patches, `expr` filters and aggregates alike. (This case also runs in JS now: `nullable()` carries a
// schema of its own, so a computed patch into it is read, computed and checked on every engine — C43.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────

for (const name of ["SQLite", "Mongo"]) {
  it(`BUG mastodon-4: ${name} evaluates cmp(field, "=", null) in a patch differently from the reference (GREATEST over NULL last_status_at)`, async () => {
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
    // reference: [T0, T0]; SQLite: [null, null]; Mongo: [T0, undefined] (the absent field stays absent)
    expect(result).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-5 (high) — SQLite can't bind a boolean in `patch` / `patchWhere` / a conditional patch.
//
// Same defect as zammad-7 / osticket-6, still present. Mastodon flips booleans set-wise all the time:
// ProcessStatusUpdateService `mentions.where.not(account_id: …).update_all(silent: true)`,
// Trends::StatusBatch `statuses.update_all(trendable: true)`, AccountConversation `unread`, a tag review
// (`listable: false`), `Follow#notify`. On SQLite each throws "Provided value cannot be bound to SQLite
// parameter N"; save() binds them as 0/1 and works.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("BUG mastodon-5: SQLite patchWhere({ silent: true }) / patch({ unread }) throw 'cannot be bound' (mentions update_all(silent: true))", async () => {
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
  // Observed: each is "Provided value cannot be bound to SQLite parameter 1." (or 3 for the guarded one)
  expect(errors).toEqual({ patchWhere: false, patch: false, guarded: false });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-6 (high for this app) — the documented BigInt route can't be filtered on Postgres/MySQL.
//
// factories.ts recommends `scalar()` for "a BigInt stored as text" — exactly what a snowflake id needs.
// The SQL backends store a `scalar` column JSON-encoded (`"0117…"` with quotes, dialect.ts encodeValue)
// but bind a filter's comparand raw, so `eq("id", "0117…")` matches nothing on Postgres, MySQL and
// pg-mem, and `lt("id", max_id)` compares against the quote character (every row is "less"), so
// paginate_by_max_id returns the wrong page. The reference, SQLite, IndexedDB and Mongo answer correctly.
// Same defect as zammad-9, still present. Workaround in models.ts: padded ids in a plain `text()`.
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
  it(`BUG mastodon-6: ${name} can't filter a scalar() BigInt snowflake id (Status.find, paginate_by_max_id)`, async () => {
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
    // reference: find [ids[1]], olderThanNewest [ids[1], ids[0]]; Postgres/MySQL: find [], olderThanNewest all three
    expect(result).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-7 (low — test engine) — pg-mem returns one row per repeated value of an IN list.
//
// Mastodon's semi-joins are built from `pluck`ed ids, which repeat: `Account.where(id:
// statuses.map(&:account_id))` (TagServersMeasure, the status preloader, relationship presenters). On
// pg-mem `uuid IN ('a','a','b','a')` yields `a` three times — in `list()`, `count()` and every aggregate
// (a domain count of 6 for 3 accounts). Live Postgres and every other engine return each row once. The
// library could deduplicate IN lists before binding (also fewer parameters). Workaround: dedupe in the app.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("BUG mastodon-7: pg-mem repeats rows for repeated IN values (Account.where(id: statuses.map(&:account_id)))", async () => {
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
  // reference: { listed: 3, count: 3, agg: { accounts: 3, servers: 2 } }; pg-mem: 5 / 5 / 5
  expect(result).toEqual(reference);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-8 (high) — MySQL rejects a status text over 64 KB.
//
// `statuses.text` and `accounts.note` are Postgres `text` (1 GB). StatusLengthValidator caps *local*
// posts at 500 characters, but ActivityPub::Activity::Create stores remote content as received — long-form
// servers (WriteFreely, Pleroma/Akkoma with raised limits, Lemmy posts) federate articles well past 64 KB
// of HTML. `text()` is a MySQL TEXT column (65,535 bytes), so the insert fails with "Data too long for
// column 'text'" and the status is dropped. Same defect as zammad-6 / osticket-7, still present.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("BUG mastodon-8: MySQL rejects a federated status whose text is over 64 KB ('Data too long for column text')", async () => {
  const backend = await engine("MySQL");
  const orm = new RepositoryManager({ backend });
  const statuses = orm.define({ name: "ma_bug8_statuses", properties: { text: text() } });
  await orm.ready();
  const article = `<p>${"Long-form federated article ✍️ ".repeat(2400)}</p>`; // ≈ 77 KB of UTF-8
  const failure = await threw(async () => {
    statuses.save(statuses.createInstance({ uuid: "1", text: article }));
    await statuses.persist();
  });
  // Observed: "Data too long for column 'text' at row 1"
  expect(failure).toBe(false);
  expect((await statuses.get("1"))!.text).toBe(article);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-9 (low — typing) — `Model<typeof repo>` is `never` for a repository defined with
// `softDelete` or `timestamps`, and (9b) a renamed soft-delete marker is still typed `deletedAt`.
//
// The README names `Model<>` as the way to name a model's type. `define()` returns
// `Repository<P & SoftDeleteProperties>` / `Repository<P & TimestampProperties>` for those options, and
// `Model<R> = R extends Repository<infer P> ? … : never` fails to infer through the intersection, so the
// type of every Mastodon status (soft-deleted via `deleted_at`) is `never`. And `softDelete: { field:
// "deleted_at" }` stores and reads the marker as `deleted_at` while `SoftDeleteProperties` types it as
// `deletedAt` (which is always undefined at runtime). Mastodon's Discard column is `deleted_at`, like
// every Rails column. models.ts works around both (`RowOf<>` from `get()`, a `deletedAt(row)` accessor).
// Pinned with `@ts-expect-error`: when fixed, those lines stop erroring and the fixture's typecheck fails.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("BUG mastodon-9 (type-level, pinned by @ts-expect-error): Model<> of a softDelete repository is never; a renamed marker is typed deletedAt", async () => {
  const orm = new RepositoryManager();
  const statuses = orm.define({ name: "ma_bug9_statuses", softDelete: { field: "deleted_at" }, properties: { text: text() } });
  // mastodon-9 (fixed): Model<typeof statuses> is the row type, its marker under the configured name
  const typed: Model<typeof statuses> = { uuid: "1", text: "hello", deleted_at: null };
  void typed;
  const row = statuses.createInstance({ uuid: "1", text: "hello" });
  statuses.save(row);
  await statuses.persist();
  statuses.remove(row);
  await statuses.persist();
  const [discarded] = await statuses.all().includeDeleted().list();
  // mastodon-9b (fixed): the marker is stored, read and typed as `deleted_at`
  const marker: Date | null = discarded!.deleted_at;
  expect(marker).toBeInstanceOf(Date);
  expect("deletedAt" in discarded!).toBe(false);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-10 (high) — Mongo keeps part of a transaction that failed on a unique key.
//
// ActivityPub::Activity::Create#process_status writes the status, its mentions and tags in one
// `ApplicationRecord.transaction`; when the status's URI already exists (two deliveries of the same
// Create racing — routine in federation), the unique index raises and nothing may remain. On Mongo the
// manager's write-batching flushes model by model without a session transaction: the conversation
// (written before the status) is stored, the status is refused, and the conversation is left as an orphan
// whose `parent_status_id` points at a status that doesn't exist (the next status that tries to start a
// conversation with that parent then collides with it). Every other engine stores nothing. Same defect as
// zammad-14 / osticket-3, still present.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("BUG mastodon-10: Mongo keeps the conversation of a Create whose status hit the unique URI (transaction not atomic)", async () => {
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
  // reference: { failed: true, mentionsAdded: 0, conversationsAdded: 0, status: 0 }; Mongo: conversationsAdded 1
  expect(mongo).toEqual(reference);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// mastodon-11 (medium) — a write refused by the store stays readable through `get()`.
//
// FavouriteService does `Favourite.find_by(...)` then `create!`; two requests racing past the find both
// insert, and `index_favourites_on_account_id_and_status_id` refuses the second (Tag.find_or_create_by_names
// rescues the same RecordNotUnique). After the refused `save()` + `persist()`, the repository's identity
// map still holds the new instance: `get(uuid)` returns a favourite that does not exist, while a query
// for the same uuid returns nothing. `create()`/`queueCreate()` evict their instance on failure
// (`evictPendingCreates`); `save()` does not. Shown on the reference — every engine behaves the same.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

it("BUG mastodon-11: after a refused insert (duplicate favourite), get(uuid) still returns the phantom instance", async () => {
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
  // Observed: the phantom `{ uuid: "…2", account_id: "…10", status_id: "…20" }`
  expect(await favourites.get(sid(2))).toBeNull();
});
