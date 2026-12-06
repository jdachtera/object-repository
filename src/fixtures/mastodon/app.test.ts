/**
 * Mastodon on object-repository — the application's own data-layer operations, replayed on every engine
 * (in-memory reference, SQLite, IndexedDB, pg-mem, live Postgres, live MySQL 8, live Mongo).
 *
 * Each case ports one code path of Mastodon (mastodon/mastodon @ 230877f62396a1fdc0b0f71fa6fd56a0f56e1ef8;
 * the Ruby file and method are named above the case) against the models in models.ts, the write paths
 * in services.ts and the instance in seed.ts, and is labelled the way docs/QUERY_SURFACE.md does:
 *
 *   SUPPORTED — expressible with the public API; `onEveryEngine` holds every engine to the reference, and
 *               the reference is also held to the answer Mastodon itself gives for the seed.
 *   GAP       — not expressible (or only with an unreasonable workaround). The test pins the workaround
 *               that does work on every engine; the comment says what is missing and what it costs.
 *
 * Bugs (expressible, but an engine or the reference is wrong) are reproduced in bugs.test.ts with
 * `it.fails`; where a case here steps around one, the comment names it (mastodon-N).
 */
import { expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { InMemoryBackend } from "../../backends/memory/InMemoryBackend.ts";
import {
  and,
  or,
  not,
  eq,
  neq,
  gt,
  gte,
  lt,
  lte,
  between,
  inList,
  notInList,
  contains,
  isNull,
  isNotNull,
  size,
  startsWith,
  includesText
} from "../../expressions/builders.ts";
import { field } from "../../expressions/values.ts";
import { inc, push, pull, addToSet } from "../../repository/patch.ts";
import { integer, text } from "../../properties/factories.ts";
import { useEngines, onEveryEngine } from "../../testing/engines.testutil.ts";
import { VISIBILITY, sid, apiId, snowflakeAt, snowflakeTime, deletedAt, type StatusRow, type AccountRow } from "./models.ts";
import {
  createAccount,
  findRemote,
  postStatus,
  reblog,
  favourite,
  unfavourite,
  follow,
  unfollow,
  requestFollow,
  notify,
  nextId,
  scoped,
  updateAccountCount,
  incrementStatusCount,
  decrementStatusCount,
  normalizeHashtag,
  findOrCreateTags,
  T0,
  MIN,
  HOUR,
  DAY,
  type World
} from "./services.ts";
import { seedMastodon, LONG_NOTE, type Seed } from "./seed.ts";

const engines = useEngines("ma_");

// --- helpers --------------------------------------------------------------------------------------

async function seeded(backend: Backend): Promise<Seed> {
  return seedMastodon(new RepositoryManager({ backend }));
}

/** Reverse lookup: padded id → the seed's name for it (`s1`, `alice`, …), or the API id. */
function namer(seed: Seed, extra: Record<string, { id: string }> = {}) {
  const names = new Map<string, string>();
  for (const [k, v] of Object.entries(seed.a)) names.set(v.id, k);
  for (const [k, v] of Object.entries(seed.s)) names.set(v.id, k);
  for (const [k, v] of Object.entries(extra)) names.set(v.id, k);
  return (id: string | null | undefined): string | null => (id == null ? null : (names.get(id) ?? apiId(id)));
}

async function threw(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

/** Paginable#paginate_by_max_id / paginate_by_min_id / to_a_paginated_by_id over a status query. */
async function paginated(
  query: ReturnType<World["m"]["statuses"]["all"]>,
  limit: number,
  options: { max_id?: string; since_id?: string; min_id?: string } = {}
): Promise<StatusRow[]> {
  if (options.min_id) {
    let q = query.filter(gt("id", options.min_id));
    if (options.max_id) q = q.filter(lt("id", options.max_id));
    return (await q.sort("id").slice(0, limit).list()).reverse();
  }
  let q = query;
  if (options.max_id) q = q.filter(lt("id", options.max_id));
  if (options.since_id) q = q.filter(gt("id", options.since_id));
  return q.sort("id", true).slice(0, limit).list();
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — the seeded instance itself: PostStatusService + Status callbacks, ReblogService,
// FavouriteService, follow!, counter caches (Account::Counters, Status#increment_count!).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED PostStatusService + callbacks: conversations, carried-over reply account, mentions, tags, media, counters", async (backend) => {
  const seed = await seeded(backend);
  const { m } = seed.world;
  const n = namer(seed);
  const { s } = seed;
  const reread = async (key: keyof Seed["s"] & string) => (await m.statuses.get(seed.s[key]!.id))!;

  const thread = await Promise.all(["s1", "s3", "s4", "s5"].map(reread));
  const conversations = (await m.conversations.all().sort("id").list()).map((c) => ({
    parent_status: n(c.parent_status_id),
    parent_account: n(c.parent_account_id),
    statuses: [] as string[]
  }));
  const byConversation = new Map<string, string[]>();
  for (const st of await m.statuses.all().filter(isNotNull("conversation_id")).sort("id").list()) {
    byConversation.set(st.conversation_id!, [...(byConversation.get(st.conversation_id!) ?? []), n(st.id)!]);
  }
  (await m.conversations.all().sort("id").list()).forEach((c, i) => (conversations[i]!.statuses = byConversation.get(c.id) ?? []));

  const stats = Object.fromEntries(
    (await m.accountStats.all().list()).map((row) => [n(row.account_id), [row.statuses_count, row.following_count, row.followers_count, row.last_status_at?.getTime() ?? null]])
  );
  const statusStats = Object.fromEntries(
    (await m.statusStats.all().list()).map((row) => [n(row.status_id), [row.replies_count, row.reblogs_count, row.favourites_count]])
  );
  const tagNames = (await m.tags.all().list()).map((t) => [t.name, t.display_name]).sort();
  const s6 = await reread("s6");
  const media = (await m.mediaAttachments.all().filter(eq("status_id", s6.id)).list()).map((row) => row.id).sort();
  const result = {
    thread: thread.map((st) => [n(st.id), n(st.in_reply_to_id), n(st.in_reply_to_account_id), st.reply, st.local]),
    conversations,
    stats,
    statusStats,
    tagNames,
    // Status#ordered_media_attachments: the stored order (video first), not the id order.
    orderedMedia: s6.ordered_media_attachment_ids?.map((id) => seed.media.indexOf(id)),
    attached: media.map((id) => seed.media.indexOf(id)),
    // a reblog is its own status, with no conversation (`set_conversation` is skipped: no thread)
    reblog: [n(s.s11!.reblog_of_id), s.s11!.text, s.s11!.conversation_id]
  };
  // What Mastodon itself records for the seed:
  expect(result.thread).toEqual([
    ["s1", null, null, false, true],
    ["s3", "s1", "alice", true, false],
    ["s4", "s3", "carol", true, true],
    // alice replying to her own reply carries over the account *it* replied to
    ["s5", "s4", "carol", true, true]
  ]);
  expect(result.stats.alice).toEqual([5, 1, 3, T0 + 6 * MIN]); // s0 s1 s4 s5 s6 (s10 is direct: not counted)
  expect(result.statusStats.s1).toEqual([1, 1, 3]);
  expect(result.orderedMedia).toEqual([1, 0]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// GAP — 64-bit snowflake ids. lib/mastodon/snowflake.rb `id_at`: (ms << 16) + sequence. Every id minted
// since 1970-01-04 is above 2^53 (today's are ~1.2e17), and the library has no 64-bit integer type:
// `integer()` is a JS number, its validator accepts unsafe integers, and two statuses minted in the same
// millisecond collapse to one value. The workaround the port uses everywhere: a 19-digit zero-padded
// decimal string (`sid`), whose string order is numeric order on every engine — so `sort("id", true)`,
// `lt("id", max_id)` and keyset `page()` push down unchanged. Cost: 19-byte keys, the app pads every
// comparand, and id arithmetic (`id_at`, `id + rand(100)` on a collision) happens in BigInt in the app.
// (The documented BigInt route, `scalar()` with a text codec, can't be filtered on Postgres/MySQL —
// bugs.test.ts mastodon-6.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "GAP 64-bit snowflake ids: integer() loses them; padded text sorts, ranges and pages like bigint", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const asNumber = orm.define({ name: "ma_ids_as_integer", properties: { id: integer({ unique: true }), text: text() } });
  const asText = orm.define({ name: "ma_ids_as_text", properties: { id: text({ unique: true }), text: text() } });
  await orm.ready();

  const at = Date.UTC(2026, 10, 1, 12, 0, 0, 123);
  const a = (BigInt(at) << 16n) + 1n; // two statuses in the same millisecond
  const b = a + 1n;
  // integer(): Number(a) === Number(b) — the second insert collides with the first on the unique index.
  asNumber.save(asNumber.createInstance({ uuid: a.toString(), id: Number(a), text: "first" }));
  await asNumber.persist();
  const collided = await threw(async () => {
    asNumber.save(asNumber.createInstance({ uuid: b.toString(), id: Number(b), text: "second" }));
    await asNumber.persist();
  });
  const stored = (await asNumber.all().list()).map((row) => BigInt(row.id) === a);

  // padded text: a page of a timeline across a power-of-ten boundary and mixed widths
  const ids = [a, b, 999_999_999_999_999n, 1_000_000_000_000_000n, 9_223_372_036_854_775_807n, 42n];
  for (const id of ids) asText.save(asText.createInstance({ uuid: sid(id), id: sid(id), text: String(id) }));
  await asText.persist();
  const desc = (await asText.all().sort("id", true).list()).map((row) => apiId(row.id));
  const below = (await asText.all().filter(lt("id", sid(b))).sort("id", true).slice(0, 2).list()).map((row) => apiId(row.id));
  const window = (await asText.all().filter(between("id", sid(42n), sid(1_000_000_000_000_000n))).count());
  let page = await asText.all().sort("id", true).page({ limit: 4 });
  const pages = [page.items.map((row) => apiId(row.id))];
  while (page.hasMore) {
    page = await asText.all().sort("id", true).page({ limit: 4, after: page.nextCursor });
    pages.push(page.items.map((row) => apiId(row.id)));
  }
  const result = {
    collided,
    exact: stored,
    numberCollapses: Number(a) === Number(b),
    desc,
    below,
    window,
    pages,
    // Mastodon::Snowflake.to_time
    time: snowflakeTime(snowflakeAt(at, 7)) === at
  };
  expect(result.numberCollapses).toBe(true);
  expect(result.collided).toBe(true);
  expect(result.desc).toEqual([String(9_223_372_036_854_775_807n), String(b), String(a), "1000000000000000", "999999999999999", "42"]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// GAP — Account::FinderConcern.find_remote / find_local and UniqueUsernameValidator, backed by
// `index_accounts_on_username_and_domain_lower`: UNIQUE (lower(username), COALESCE(lower(domain), '')).
// There is no expression (or case-insensitive) unique index, so the port stores the expression's value in
// a shadow column `acct_key` with the unique constraint and keeps it in sync in the app. It works on
// every engine; the cost is a denormalised column that every username/domain write must maintain.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "GAP find_remote / find_local + UNIQUE (lower(username), COALESCE(lower(domain), '')) via a shadow column", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const n = namer(seed);
  const found = {
    local: n((await findRemote(w, "ALICE", null))?.id), // Account.find_local
    remote: n((await findRemote(w, "Carol", "REMOTE.example"))?.id),
    remoteAsLocal: (await findRemote(w, "carol", null))?.id ?? null,
    localAsRemote: (await findRemote(w, "alice", "remote.example"))?.id ?? null
  };
  // A second local "Alice" violates the index; alice@remote.example does not (different domain).
  const duplicateLocal = await threw(() => createAccount(w, { username: "Alice", at: T0 + HOUR }));
  const duplicateRemote = await threw(() => createAccount(w, { username: "CAROL", domain: "remote.example", at: T0 + HOUR }));
  const other = await createAccount(w, { username: "alice", domain: "Remote.Example", at: T0 + 2 * HOUR });
  const alices = (await w.m.accounts.all().filter(eq("username_lower", "alice")).sort("id").list()).map((row) => row.domain);
  const result = { found, duplicateLocal, duplicateRemote, other: other.acct_key, alices };
  expect(result.found).toEqual({ local: "alice", remote: "carol", remoteAsLocal: null, localAsRemote: null });
  expect([result.duplicateLocal, result.duplicateRemote]).toEqual([true, true]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — Account scopes (app/models/account.rb, account_stat.rb): `local` (domain IS NULL), `remote`,
// `without_suspended` (suspended_at IS NULL), `without_silenced`, `matches_username`
// (`lower(username) LIKE lower('al%')`), `discoverable` (tri-state boolean: `where(discoverable: true)`),
// `dormant` (`joins(:account_stat).where(last_status_at: [nil, ...1.month.ago])`) and `by_recent_status`
// (`ORDER BY account_stats.last_status_at DESC NULLS LAST`). Joins are semi-joins in the app.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED Account scopes: local/remote, without_suspended/silenced, matches_username, dormant, by_recent_status", async (backend) => {
  const seed = await seeded(backend);
  const { m } = seed.world;
  const n = namer(seed);
  const names = async (q: ReturnType<typeof m.accounts.all>) => (await q.sort("id").list()).map((row) => n(row.id));
  const now = T0 + DAY;

  const local = await names(m.accounts.all().filter(isNull("domain")));
  const remote = await names(m.accounts.all().filter(isNotNull("domain")));
  const searchable = await names(m.accounts.all().filter(and(isNull("suspended_at"), isNull("silenced_at"), isNull("moved_to_account_id"))));
  const matches = await names(m.accounts.all().filter(startsWith("username_lower", "Ca".toLowerCase())));
  const discoverable = await names(m.accounts.all().filter(eq("discoverable", true)));
  const undecided = await names(m.accounts.all().filter(isNull("discoverable")));

  // dormant: stats rows with no status, or none in the last month — then the accounts.
  const dormantStats = await m.accountStats.all().filter(or(isNull("last_status_at"), lt("last_status_at", now - 30 * DAY))).list();
  const dormant = (await names(m.accounts.all().filter(inList("id", dormantStats.map((row) => row.account_id))))).sort();
  // by_recent_status — NULLS LAST on a descending sort, ties broken by account_id
  const recent = (await m.accountStats.all().sort("last_status_at", true).sort("account_id").list()).map((row) => n(row.account_id));

  const result = { local, remote, searchable, matches, discoverable, undecided, dormant, recent };
  expect(result.local).toEqual(["alice", "bob", "eve", "frank"]);
  expect(result.searchable).toEqual(["alice", "bob", "carol", "zoe", "frank"]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// GAP — Account.search_for (app/models/concerns/account/search.rb): `to_tsquery('simple', …) @@
// setweight(to_tsvector(display_name),'A') || …(username,'B') || …(domain,'C')`, ranked by `ts_rank_cd`
// times a reputation/activity BOOST. The library has no runtime full-text search or rank (a `text: true`
// index is built only on Mongo, and nothing queries it). The workaround pinned here: OR'ed
// case-insensitive substring/prefix filters, then rank in the app with the account_stats counts. Its
// limit, pinned: case folding is ASCII-only, so "ZOË" does not find "Zoë" (Postgres' to_tsvector folds
// it) — and there is no stemming, weighting or index.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "GAP Account.search_for (tsvector + ts_rank_cd): substring filters ranked in the app; Unicode case folding missing", async (backend) => {
  const seed = await seeded(backend);
  const { m } = seed.world;
  const n = namer(seed);
  const search = async (term: string) => {
    const hits = await m.accounts
      .all()
      .filter(
        and(
          or(
            includesText("display_name", term, { caseInsensitive: true }),
            startsWith("username_lower", term.toLowerCase()),
            includesText("domain", term, { caseInsensitive: true })
          ),
          isNull("suspended_at"),
          isNull("moved_to_account_id")
        )
      )
      .list();
    const stats = new Map((await m.accountStats.all().filter(inList("account_id", hits.map((h) => h.id))).list()).map((row) => [row.account_id, row]));
    // BOOST ≈ followers / (following + 1); weight A (display name) over B (username) over C (domain)
    const score = (row: AccountRow) => {
      const st = stats.get(row.id);
      const boost = (Math.max(0, st?.followers_count ?? 0) + 1) / (Math.max(0, st?.following_count ?? 0) + 1);
      const weight = row.display_name.toLowerCase().includes(term.toLowerCase()) ? 3 : row.username_lower.startsWith(term.toLowerCase()) ? 2 : 1;
      return weight * boost;
    };
    return hits.sort((x, y) => score(y) - score(x) || (x.id < y.id ? -1 : 1)).map((row) => n(row.id));
  };
  const result = {
    a: await search("a"),
    remote: await search("REMOTE"),
    zoe: await search("Zoë"),
    zoeUpper: await search("ZOË"), // ASCII-only folding: misses
    emoji: await search("🌸"),
    suspended: await search("dave")
  };
  expect(result.zoe).toEqual(["zoe"]);
  expect(result.zoeUpper).toEqual([]); // the GAP: Postgres' to_tsvector('simple') would fold Ë → ë
  expect(result.suspended).toEqual([]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — profile data: `accounts.fields` jsonb (an array of {name, value, verified_at} with NULLs),
// a long note with emoji, AccountAlias#set_aliases (`account.update(also_known_as: also_known_as + [uri])`,
// and `reject { |x| x == uri }` on unalias) as array patch ops, and ActivityPub::Activity::Move's check
// `target_account.also_known_as.include?(origin_account.uri)` as an array-membership filter.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED profile fields (jsonb), long Unicode note, also_known_as aliases (array push/pull/contains)", async (backend) => {
  const seed = await seeded(backend);
  const { m } = seed.world;
  const n = namer(seed);
  const { alice, carol, zoe } = seed.a;
  // carol moves to zoe's server: zoe's new account lists carol's old URI as an alias.
  await m.accounts.patch(zoe.id, { also_known_as: addToSet(carol.uri!) });
  await m.accounts.patch(zoe.id, { also_known_as: addToSet(carol.uri!, "https://old.example/users/zoe") });
  const movable = (await m.accounts.all().filter(contains("also_known_as", carol.uri!)).list()).map((row) => n(row.id));
  await m.accounts.patch(zoe.id, { also_known_as: pull("https://old.example/users/zoe") });
  // moved_to_account_id is set on carol by the Move
  await m.accounts.patch(carol.id, { moved_to_account_id: zoe.id });
  const moved = (await m.accounts.all().filter(isNotNull("moved_to_account_id")).list()).map((row) => [n(row.id), n(row.moved_to_account_id)]);

  const back = (await m.accounts.get(alice.id))!;
  const verified = (await m.accounts.get(alice.id))!.fields.filter((f) => f.verified_at !== null).map((f) => f.name);
  const result = {
    movable,
    aliases: (await m.accounts.get(zoe.id))!.also_known_as,
    moved,
    fields: back.fields,
    verified,
    noteIntact: back.note === LONG_NOTE,
    noteLength: back.note.length,
    display: [back.display_name, (await m.accounts.get(zoe.id))!.display_name]
  };
  expect(result.movable).toEqual(["zoe"]);
  expect(result.aliases).toEqual([carol.uri]);
  expect(result.noteIntact).toBe(true);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// GAP — Account::Counters#updated_account_stat: one atomic statement,
//   AccountStat.upsert({ account_id:, key => 1, last_status_at: }, unique_by: :account_id,
//     on_duplicate: "key = account_stats.key + 1, last_status_at = GREATEST(account_stats.last_status_at, ?)")
// `upsert` can't increment (its `set` is an assignment; the insert seeds only from set/setOnInsert) and
// `patch` can't insert, so services.ts#updateAccountCount does get-or-create + `patch({ key: inc(1),
// last_status_at: cond(...) })`. On the SQL engines and Mongo the patch is one atomic UPDATE; on the
// in-memory store and IndexedDB `patch` is read-modify-write (documented), so two concurrent increments
// lose one — pinned on the reference below. Mastodon bumps these counters on every post, follow and
// favourite, from many Sidekiq threads at once.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "GAP AccountStat upsert-increment + GREATEST(last_status_at): get-or-create, then an atomic patch", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { frank, alice } = seed.a;
  // frank has no account_stats row yet (never followed/posted): the "insert" branch.
  const before = await w.m.accountStats.get(frank.id);
  await updateAccountCount(w, frank.id, "statuses_count", 1, T0 + DAY, T0 + DAY);
  // a backdated status (an import) must not move last_status_at backwards: GREATEST
  await updateAccountCount(w, frank.id, "statuses_count", 1, T0 + 2 * DAY, T0 - 50 * DAY);
  // a status "from the future" is clamped to now
  await updateAccountCount(w, alice.id, "statuses_count", 1, T0 + 3 * DAY, T0 + 9 * DAY);
  await updateAccountCount(w, frank.id, "followers_count", -1, T0 + 3 * DAY); // may go negative; reads clamp
  const read = async (id: string) => {
    const row = (await w.m.accountStats.get(id))!;
    // AccountStat#followers_count: `[attributes['followers_count'], 0].max`
    return [row.statuses_count, Math.max(row.followers_count, 0), row.followers_count, row.last_status_at?.getTime() ?? null];
  };
  const result = { before: before === null, frank: await read(frank.id), alice: await read(alice.id) };
  expect(result.frank).toEqual([2, 0, -1, T0 + DAY]);
  expect(result.alice).toEqual([6, 3, 3, T0 + 3 * DAY]);
  return result;
});

it("GAP AccountStat increments are read-modify-write on the in-memory store: concurrent bumps lose one (reference)", async () => {
  const orm = new RepositoryManager({ backend: new InMemoryBackend() });
  const seed = await seedMastodon(orm);
  const { alice } = seed.a;
  const stats = seed.world.m.accountStats;
  const start = (await stats.get(alice.id))!.followers_count;
  await Promise.all([stats.patch(alice.id, { followers_count: inc(1) }), stats.patch(alice.id, { followers_count: inc(1) })]);
  // Postgres would hold start + 2 (`SET followers_count = followers_count + 1` twice).
  expect((await stats.get(alice.id))!.followers_count).toBe(start + 1);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — AccountStatusesFilter#results (app/lib/account_statuses_filter.rb) + Paginable
// (`paginate_by_max_id` / `paginate_by_min_id` / `to_a_paginated_by_id`), i.e. GET
// /api/v1/accounts/:id/statuses: anonymous → `distributable_visibility` (public, unlisted); the author →
// everything; a follower → `list_eligible_visibility` OR mentioned (`left_outer_joins(:mentions)…or(
// where(mentions: { account_id: current }))`); `exclude_replies` → `without_replies` (`reply = false OR
// in_reply_to_account_id = account_id`: a column-to-column comparison); `exclude_reblogs`; `only_media`
// (`without_empty_attachments` — `ordered_media_attachment_ids IS NULL OR <> '{}'` — joined to media);
// `tagged`. Paging is by snowflake id: max_id / since_id descending, min_id ascending then reversed.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED AccountStatusesFilter + Paginable: visibility per viewer, exclude_replies (column compare), only_media, max/since/min_id", async (backend) => {
  const seed = await seeded(backend);
  const { m } = seed.world;
  const n = namer(seed);
  const { alice, bob, carol } = seed.a;
  const names = (rows: StatusRow[]) => rows.map((row) => n(row.id));

  const accountStatuses = async (account: AccountRow, viewer: AccountRow | null, params: { exclude_replies?: boolean; exclude_reblogs?: boolean; only_media?: boolean; tagged?: string } = {}) => {
    let q = m.statuses.all().filter(eq("account_id", account.id));
    if (viewer === null) q = q.filter(inList("visibility", [VISIBILITY.public, VISIBILITY.unlisted]));
    else if (viewer.id !== account.id) {
      const following = (await m.follows.all().filter(and(eq("account_id", viewer.id), eq("target_account_id", account.id))).count()) > 0;
      const visible = following ? [VISIBILITY.public, VISIBILITY.unlisted, VISIBILITY.private] : [VISIBILITY.public, VISIBILITY.unlisted];
      const mentioned = (await m.mentions.all().filter(eq("account_id", viewer.id)).list()).map((row) => row.status_id);
      q = q.filter(or(inList("visibility", visible), inList("id", mentioned)));
    }
    if (params.exclude_replies) q = q.filter(or(eq("reply", false), eq(field("in_reply_to_account_id"), field("account_id"))));
    if (params.exclude_reblogs) q = q.filter(isNull("reblog_of_id"));
    if (params.only_media) {
      const withMedia = (await m.mediaAttachments.all().filter(and(eq("account_id", account.id), isNotNull("status_id"))).list()).map((row) => row.status_id!);
      q = q.filter(and(or(isNull("ordered_media_attachment_ids"), not(size("ordered_media_attachment_ids", 0))), inList("id", withMedia)));
    }
    if (params.tagged) {
      const [tag] = await m.tags.all().filter(eq("name_lower", normalizeHashtag(params.tagged))).list();
      const tagged = tag ? (await m.statusesTags.all().filter(eq("tag_id", tag.id)).list()).map((row) => row.status_id) : [];
      q = q.filter(inList("id", tagged));
    }
    return q;
  };

  const anonymous = names(await paginated(await accountStatuses(alice, null), 20));
  const author = names(await paginated(await accountStatuses(alice, alice), 20));
  const asBob = names(await paginated(await accountStatuses(alice, bob), 20)); // follower + mentioned in s10
  const asCarol = names(await paginated(await accountStatuses(bob, carol), 20)); // carol only *requested* to follow bob
  const noReplies = names(await paginated(await accountStatuses(alice, null, { exclude_replies: true }), 20));
  const bobNoReblogs = names(await paginated(await accountStatuses(bob, bob, { exclude_reblogs: true }), 20));
  const onlyMedia = names(await paginated(await accountStatuses(alice, null, { only_media: true }), 20));
  const tagged = names(await paginated(await accountStatuses(alice, null, { tagged: "MASTODON" }), 20));

  // Paging through alice's author view, 2 at a time, both directions.
  const base = await accountStatuses(alice, alice);
  const page1 = await paginated(base, 2);
  const page2 = await paginated(base, 2, { max_id: page1[page1.length - 1]!.id });
  const newer = await paginated(base, 2, { min_id: page2[0]!.id }); // the two right above page2, newest first
  const since = await paginated(base, 2, { since_id: page2[0]!.id }); // the newest two above the cutoff
  const result = {
    anonymous,
    author,
    asBob,
    asCarol,
    noReplies,
    bobNoReblogs,
    onlyMedia,
    tagged,
    pages: [names(page1), names(page2), names(newer), names(since)]
  };
  expect(result.anonymous).toEqual(["s6", "s5", "s4", "s1", "s0"]);
  expect(result.asBob).toEqual(["s10", "s6", "s5", "s4", "s1", "s0"]);
  expect(result.noReplies).toEqual(["s6", "s1", "s0"]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — PublicFeed#get (app/models/public_feed.rb), GET /api/v1/timelines/public:
// `Status.public_visibility.joins(:account).merge(Account.without_suspended.without_silenced)`, plus
// `without_replies`, `without_reblogs`, `local` (`local = true OR uri IS NULL`) / `remote`
// (`local = false AND uri IS NOT NULL`), `only_media`, `language IN chosen_languages`, and the viewer's
// `not_excluded_by_account` (blocks both ways + mutes) and `not_domain_blocked_by_account`
// (`domain IS NULL OR domain NOT IN (…)`), paginated by id.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED PublicFeed#get: account joins, local/remote, without_replies/reblogs, language, viewer exclusions, paging", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const n = namer(seed);
  const { alice, carol, dave, eve, zoe } = seed.a;
  // The viewer (alice) blocks dave, mutes eve, and blocks the domain social.example.
  const blockId = nextId(w, "blocks");
  const muteId = nextId(w, "mutes");
  m.blocks.save(m.blocks.createInstance({ uuid: blockId, id: blockId, account_id: alice.id, target_account_id: dave.id, uri: null, created_at: new Date(T0) }));
  m.mutes.save(m.mutes.createInstance({ uuid: muteId, id: muteId, account_id: alice.id, target_account_id: eve.id, expires_at: null, created_at: new Date(T0) }));
  await m.blocks.persist();
  await m.mutes.persist();
  // more public posts
  await postStatus(w, carol, { text: "Guten Tag", at: T0 + 40 * MIN, language: "de", uri: "https://remote.example/users/carol/statuses/40" });
  await postStatus(w, zoe, { text: "Bonjour", at: T0 + 41 * MIN, language: "fr", uri: "https://social.example/users/zoe/statuses/41" });

  const visibleAccounts = (await m.accounts.all().filter(and(isNull("suspended_at"), isNull("silenced_at"))).list()).map((row) => row.id);
  const publicFeed = async (viewer: AccountRow | null, options: { with_replies?: boolean; with_reblogs?: boolean; local?: boolean; remote?: boolean; languages?: string[]; domainBlocks?: string[] } = {}, limit = 20, max_id?: string) => {
    let q = m.statuses.all().filter(and(eq("visibility", VISIBILITY.public), inList("account_id", visibleAccounts)));
    if (!options.with_replies) q = q.filter(or(eq("reply", false), eq(field("in_reply_to_account_id"), field("account_id"))));
    if (!options.with_reblogs) q = q.filter(isNull("reblog_of_id"));
    if (options.local) q = q.filter(or(eq("local", true), isNull("uri")));
    if (options.remote) q = q.filter(and(eq("local", false), isNotNull("uri")));
    if (options.languages) q = q.filter(inList("language", options.languages));
    if (viewer) {
      const excluded = [
        ...(await m.blocks.all().filter(eq("account_id", viewer.id)).list()).map((row) => row.target_account_id),
        ...(await m.blocks.all().filter(eq("target_account_id", viewer.id)).list()).map((row) => row.account_id),
        ...(await m.mutes.all().filter(eq("account_id", viewer.id)).list()).map((row) => row.target_account_id)
      ];
      q = q.filter(notInList("account_id", excluded));
      if (options.domainBlocks?.length) {
        const allowed = (await m.accounts.all().filter(or(isNull("domain"), notInList("domain", options.domainBlocks))).list()).map((row) => row.id);
        q = q.filter(inList("account_id", allowed));
      }
    }
    return (await paginated(q, limit, max_id ? { max_id } : {})).map((row) => n(row.id));
  };
  const result = {
    anonymous: await publicFeed(null),
    withReplies: await publicFeed(null, { with_replies: true }),
    withReblogs: await publicFeed(null, { with_reblogs: true }),
    local: await publicFeed(null, { local: true }),
    remote: await publicFeed(null, { remote: true }),
    german: await publicFeed(null, { languages: ["de"], with_replies: true }),
    asAlice: await publicFeed(alice, { with_reblogs: true, domainBlocks: ["social.example"] }),
    page2: await publicFeed(null, {}, 2, seed.s.s7!.id)
  };
  expect(result.local).toEqual(["s1", "s0"]);
  expect(result.page2).toEqual(["s1", "s0"]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — TagFeed#get (app/models/tag_feed.rb), GET /api/v1/timelines/tag/:hashtag?any[]&all[]&none[]:
// `tagged_with` (JOIN statuses_tags … tag_id IN), `tagged_with_all` (one EXISTS per tag),
// `tagged_with_none` (NOT EXISTS … tag_id IN), tags resolved with `Tag.matching_name` (lower(name) IN),
// and the cursor on `statuses_tags.status_id`. Semi-/anti-joins through the join table in the app.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED TagFeed#get: any / all / none over statuses_tags, matching_name, paging", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const { carol, zoe, bob } = seed.a;
  const s13 = await postStatus(w, carol, { text: "#Mastodon #ActivityPub", at: T0 + 40 * MIN, tags: ["Mastodon", "ActivityPub"], uri: "https://remote.example/s/13" });
  const s14 = await postStatus(w, zoe, { text: "#ｃａｆé", at: T0 + 41 * MIN, tags: ["ｃａｆé"], uri: "https://social.example/s/14" }); // fullwidth + accent → "cafe"
  const s15 = await postStatus(w, bob, { text: "#mastodon (private)", at: T0 + 42 * MIN, tags: ["mastodon"], visibility: "private" });
  const n = namer(seed, { s13, s14, s15 });

  const tagIds = async (names: string[]) => (await m.tags.all().filter(inList("name_lower", names.map(normalizeHashtag))).list()).map((t) => t.id);
  const taggedWith = async (ids: string[]) => [...new Set((await m.statusesTags.all().filter(inList("tag_id", ids)).list()).map((row) => row.status_id))];
  const tagFeed = async (tag: string, options: { any?: string[]; all?: string[]; none?: string[] } = {}, limit = 20, max_id?: string) => {
    let q = m.statuses.all().filter(eq("visibility", VISIBILITY.public));
    q = q.filter(inList("id", await taggedWith(await tagIds([tag, ...(options.any ?? [])]))));
    for (const id of await tagIds(options.all ?? [])) q = q.filter(inList("id", await taggedWith([id])));
    if (options.none?.length) q = q.filter(notInList("id", await taggedWith(await tagIds(options.none))));
    return (await paginated(q, limit, max_id ? { max_id } : {})).map((row) => n(row.id));
  };
  const result = {
    mastodon: await tagFeed("MASTODON"),
    anyCafe: await tagFeed("mastodon", { any: ["café", "日本語"] }),
    all: await tagFeed("mastodon", { all: ["activitypub"] }),
    none: await tagFeed("mastodon", { none: ["ActivityPub"] }),
    cafe: await tagFeed("CAFÉ"),
    paged: await tagFeed("mastodon", {}, 1, s13.id)
  };
  expect(result.mastodon).toEqual(["s13", "s1"]); // s6 is unlisted, s15 private
  expect(result.cafe).toEqual(["s14", "s7"]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// GAP — Status::ThreadingConcern (app/models/concerns/status/threading_concern.rb), GET
// /api/v1/statuses/:id/context. `ancestor_statuses` and `descendant_ids` are recursive CTEs that walk
// `in_reply_to_id`, carry the id path (`ARRAY[id] … path || statuses.id`, cycle guard `NOT id = ANY(path)`),
// stop at a depth, and `ORDER BY path` (a pre-order walk with siblings by id); `descendants` then promotes
// self-replies (`promote_by!`). The CTE reads the raw table, so a deleted status's replies are still
// reached, and `permitted_statuses_from_ids` drops the deleted ones afterwards. The library has no
// recursive query, so the port walks one level per query (`inList("in_reply_to_id", frontier)`, including
// soft-deleted rows) and builds the path order in the app: one round trip per level of the thread
// instead of one statement — Mastodon threads can be hundreds deep.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "GAP Status context: recursive ancestors/descendants (path order, depth, cycles) walked level by level", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const { alice, bob, zoe } = seed.a;
  const { s1, s3 } = seed.s;
  const r6 = await postStatus(w, bob, { text: "late reply to s1", at: T0 + 50 * MIN, inReplyTo: s1!, visibility: "public" });
  const r7 = await postStatus(w, zoe, { text: "reply to s3", at: T0 + 51 * MIN, inReplyTo: s3!, uri: "https://social.example/s/r7" });
  const r8 = await postStatus(w, alice, { text: "self-reply to s1", at: T0 + 52 * MIN, inReplyTo: s1! });
  const r9 = await postStatus(w, bob, { text: "reply to r7", at: T0 + 53 * MIN, inReplyTo: r7, visibility: "public" });
  // zoe deletes r7; its reply r9 is still part of the context
  m.statuses.remove((await m.statuses.get(r7.id))!);
  await m.statuses.persist();
  const n = namer(seed, { r6, r7, r8, r9 });

  const ancestors = async (status: StatusRow, limit: number) => {
    const ids: string[] = [];
    let next = status.in_reply_to_id;
    while (next && ids.length < limit && !ids.includes(next)) {
      ids.push(next);
      const [row] = await m.statuses.all().includeDeleted().filter(eq("id", next)).list();
      next = row?.in_reply_to_id ?? null;
    }
    const live = new Set((await m.statuses.all().filter(inList("id", ids)).list()).map((row) => row.id));
    return ids.reverse().filter((id) => live.has(id));
  };
  const descendants = async (status: StatusRow, limit: number, depth?: number) => {
    const children = new Map<string, StatusRow[]>();
    let frontier = [status.id];
    const seen = new Set(frontier);
    for (let level = 1; frontier.length && (depth === undefined || level <= depth); level++) {
      const rows = await m.statuses.all().includeDeleted().filter(inList("in_reply_to_id", frontier)).sort("id").list();
      frontier = [];
      for (const row of rows) {
        if (seen.has(row.id)) continue; // NOT statuses.id = ANY(path)
        seen.add(row.id);
        children.set(row.in_reply_to_id!, [...(children.get(row.in_reply_to_id!) ?? []), row]);
        frontier.push(row.id);
      }
    }
    const order: StatusRow[] = [];
    const walk = (id: string) => {
      for (const child of children.get(id) ?? []) {
        order.push(child);
        walk(child.id);
      }
    };
    walk(status.id);
    const picked = order.slice(0, limit);
    const live = new Set((await m.statuses.all().filter(inList("id", picked.map((row) => row.id))).list()).map((row) => row.id));
    const kept = picked.filter((row) => live.has(row.id));
    // promote_by! { |s| s.in_reply_to_account_id == s.account_id }
    const self = (row: StatusRow) => row.in_reply_to_account_id === row.account_id;
    let insertAt = kept.findIndex((row) => !self(row));
    if (insertAt >= 0) {
      for (let i = insertAt + 1; i < kept.length; i++) {
        if (self(kept[i]!)) kept.splice(insertAt++, 0, kept.splice(i, 1)[0]!);
      }
    }
    return kept.map((row) => n(row.id));
  };
  const s5 = seed.s.s5!;
  const result = {
    ancestorsOfS5: (await ancestors(s5, 40)).map(n),
    ancestorsOfR9: (await ancestors(r9, 40)).map(n), // r7 is deleted: skipped, but s3 and s1 are still reached
    nearestTwo: (await ancestors(s5, 2)).map(n),
    descendantsOfS1: await descendants(s1!, 60),
    depth1: await descendants(s1!, 60, 1),
    limited: await descendants(s1!, 3)
  };
  expect(result.ancestorsOfS5).toEqual(["s1", "s3", "s4"]);
  expect(result.ancestorsOfR9).toEqual(["s1", "s3"]);
  expect(result.descendantsOfS1).toEqual(["r8", "s3", "s4", "s5", "r9", "r6"]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — the relationship presenters: Status.favourites_map / reblogs_map (`unscoped.select(
// :reblog_of_id).where(reblog_of_id: ids, account_id:)`) for StatusRelationshipsPresenter, and
// Account::Mappings (following_map with its payload, followed_by_map, blocking_map, blocked_by_map,
// muting_map with expires_at, requested_map) for GET /api/v1/accounts/relationships — each one
// `WHERE target_account_id IN (…) AND account_id = ?` on a table with a compound unique key.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED relationship maps: favourites_map, reblogs_map, following/followed_by/blocking/muting/requested_map", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const n = namer(seed);
  const { alice, bob, carol, dave, eve, zoe } = seed.a;
  const blockId = nextId(w, "blocks");
  const muteId = nextId(w, "mutes");
  m.blocks.save(m.blocks.createInstance({ uuid: blockId, id: blockId, account_id: alice.id, target_account_id: dave.id, uri: null, created_at: new Date(T0) }));
  m.mutes.save(m.mutes.createInstance({ uuid: muteId, id: muteId, account_id: alice.id, target_account_id: eve.id, hide_notifications: false, expires_at: new Date(T0 + 7 * DAY), created_at: new Date(T0) }));
  await m.blocks.persist();

  const statusIds = ["s1", "s3", "s6", "s7", "s12"].map((k) => seed.s[k]!.id);
  const favouritesMap = async (accountId: string) =>
    (await m.favourites.all().filter(and(inList("status_id", statusIds), eq("account_id", accountId))).list()).map((row) => n(row.status_id)).sort();
  const reblogsMap = async (accountId: string) =>
    (await m.statuses.all().includeDeleted().filter(and(inList("reblog_of_id", statusIds), eq("account_id", accountId))).list()).map((row) => n(row.reblog_of_id)).sort();

  const targets = [bob, carol, dave, eve, zoe].map((a) => a.id);
  const followingMap = Object.fromEntries(
    (await m.follows.all().filter(and(inList("target_account_id", targets), eq("account_id", alice.id))).list()).map((row) => [
      n(row.target_account_id),
      { reblogs: row.show_reblogs, notify: row.notify, languages: row.languages }
    ])
  );
  const followedByMap = (await m.follows.all().filter(and(inList("account_id", targets), eq("target_account_id", alice.id))).list()).map((row) => n(row.account_id)).sort();
  const blockingMap = (await m.blocks.all().filter(and(inList("target_account_id", targets), eq("account_id", alice.id))).list()).map((row) => n(row.target_account_id));
  const blockedByMap = (await m.blocks.all().filter(and(inList("account_id", targets), eq("target_account_id", alice.id))).list()).map((row) => n(row.account_id));
  const mutingMap = Object.fromEntries(
    (await m.mutes.all().filter(and(inList("target_account_id", targets), eq("account_id", alice.id))).list()).map((row) => [
      n(row.target_account_id),
      { notifications: row.hide_notifications, expires_at: row.expires_at?.toISOString() ?? null }
    ])
  );
  const requestedMap = (await m.followRequests.all().filter(and(inList("target_account_id", [alice.id, bob.id]), eq("account_id", carol.id))).list()).map((row) => n(row.target_account_id));
  const result = {
    bobFavourites: await favouritesMap(bob.id),
    aliceFavourites: await favouritesMap(alice.id),
    bobReblogs: await reblogsMap(bob.id),
    carolReblogs: await reblogsMap(carol.id),
    followingMap,
    followedByMap,
    blockingMap,
    blockedByMap,
    mutingMap,
    requestedMap
  };
  expect(result.followingMap).toEqual({ carol: { reblogs: false, notify: false, languages: null } });
  expect(result.followedByMap).toEqual(["bob", "carol", "zoe"]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — FavouriteService / UnfavouriteService and FavouritesController#index. `Favourite.find_by`
// first (idempotent); `index_favourites_on_account_id_and_status_id` UNIQUE rejects a racing duplicate on
// every engine (the error class differs per engine unless `uniquePreCheck` is on — documented, so the
// test only asserts that it throws); `Status#decrement_count!` clamps at 0 (`[x - 1, 0].max`, here a
// server-side CASE). The favourites list pages by *favourites.id* (`account.favourites
// .to_a_paginated_by_id`), then maps to statuses.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED favourite/unfavourite: idempotent, compound unique key, clamped counter, favourites list paged by favourites.id", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const n = namer(seed);
  const { bob, carol } = seed.a;
  const { s1, s6, s7, s11 } = seed.s;
  const again = await favourite(w, bob, s1!, T0 + HOUR); // already favourited: same row
  const viaReblog = await favourite(w, carol, s11!, T0 + HOUR); // s11 is bob's reblog of s1: carol already ♥ s1
  const fresh = await favourite(w, bob, s7!, T0 + HOUR);
  // a racing second INSERT for (bob, s7) — what the unique index is for
  const duplicate = await threw(async () => {
    const id = nextId(w, "favourites");
    m.favourites.save(m.favourites.createInstance({ uuid: id, id, account_id: bob.id, status_id: s7!.id, created_at: new Date(T0 + HOUR) }));
    await m.favourites.persist();
  });
  await unfavourite(w, carol, s1!, T0 + 2 * HOUR);
  await unfavourite(w, carol, s1!, T0 + 2 * HOUR); // nothing left to remove
  await decrementStatusCount(w, s6!.id, "favourites_count", T0 + 2 * HOUR);
  await decrementStatusCount(w, s6!.id, "favourites_count", T0 + 2 * HOUR); // clamps at 0
  const counts = Object.fromEntries((await m.statusStats.all().filter(inList("status_id", [s1!.id, s6!.id, s7!.id])).list()).map((row) => [n(row.status_id), row.favourites_count]));

  // GET /api/v1/favourites for bob, limit 1, following the Link header (max_id = favourite id)
  const favPage = async (max_id?: string) => {
    let q = m.favourites.all().filter(eq("account_id", bob.id));
    if (max_id) q = q.filter(lt("id", max_id));
    const favs = await q.sort("id", true).slice(0, 2).list();
    const statuses = new Map((await m.statuses.all().filter(inList("id", favs.map((f) => f.status_id))).list()).map((row) => [row.id, row]));
    return { statuses: favs.map((f) => n(statuses.get(f.status_id)?.id)), next: favs[favs.length - 1]?.id };
  };
  const p1 = await favPage();
  const p2 = await favPage(p1.next);
  const result = { idempotent: [again === viaReblog, typeof fresh], duplicate, counts, pages: [p1.statuses, p2.statuses] };
  expect(result.duplicate).toBe(true);
  expect(result.counts).toEqual({ s1: 2, s6: 0, s7: 2 });
  expect(result.pages).toEqual([["s7", "s6"], ["s1"]]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — ReblogService (idempotent `account.statuses.find_by(reblog:)`; `set_reblog` resolves a
// reblog of a reblog to the original; a private original keeps its visibility) and the soft delete of
// `Status#discard_with_reblogs` / RemoveStatusService: `Status.unscoped.where(reblog_of_id: id,
// deleted_at: [nil, deleted_at]).update_all(deleted_at: now)` then `update_attribute(:deleted_at, now)`;
// `default_scope { kept }` hides them, `with_discarded` (reports, admin) still sees them. `patchWhere`
// is not narrowed by the live filter (like `unscoped`), so it reaches already-discarded reblogs too —
// which is what Mastodon's `deleted_at: [nil, deleted_at]` asks for. `remove()` stamps the wall clock and
// takes no timestamp, so one `discard_time` shared by a status and its reblogs is written with `patch`.
// Not ported: Status::SafeReblogInsert makes the reblog INSERT conditional on the original still being
// live (`INSERT … SELECT … WHERE id = reblog_of_id AND deleted_at IS NULL`); the library has no
// conditional insert, so the port reads the original first (a race window against a concurrent delete).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED reblogs + discard_with_reblogs: soft delete of a status and its reblogs, with_discarded, counters", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const { alice, carol, zoe, eve } = seed.a;
  const { s1, s2, s11 } = seed.s;
  const again = await reblog(w, seed.a.bob, s1!, T0 + HOUR); // bob already reblogged s1
  const r2 = await reblog(w, carol, s11!, T0 + HOUR); // a reblog of bob's reblog → reblogs s1
  const r3 = await reblog(w, zoe, s1!, T0 + HOUR + MIN);
  const r4 = await reblog(w, eve, s2!, T0 + HOUR + 2 * MIN); // bob's private status keeps `private`
  const n = namer(seed, { r2, r3, r4 });
  // zoe discards her reblog first (DELETE /api/v1/statuses/:id/unreblog → `@status.discard`)
  m.statuses.remove((await m.statuses.get(r3.id))!);
  await m.statuses.persist();
  const r3DeletedAt = deletedAt((await m.statuses.all().includeDeleted().filter(eq("id", r3.id)).list())[0]!);

  // alice deletes s1: discard_with_reblogs
  const now = new Date(T0 + 2 * HOUR);
  const reblogsTouched = await m.statuses.patchWhere(and(eq("reblog_of_id", s1!.id), or(isNull("deleted_at"), eq("deleted_at", r3DeletedAt!.getTime()))), { deleted_at: now } as never);
  // `update_attribute(:deleted_at, discard_time)` — the same instant as the reblogs. `remove()` would stamp
  // its own `new Date()` (it takes no timestamp), so the original is discarded with a patch of the marker.
  await m.statuses.patch(s1!.id, { deleted_at: now } as never);
  // decrement_counter_caches for the original
  await updateAccountCount(w, alice.id, "statuses_count", -1, now.getTime());

  const live = (await m.statuses.all().filter(eq("account_id", alice.id)).sort("id").list()).map((row) => n(row.id));
  const withDiscarded = (await m.statuses.all().includeDeleted().filter(or(eq("id", s1!.id), eq("reblog_of_id", s1!.id))).sort("id").list()).map((row) => [n(row.id), deletedAt(row)?.getTime() ?? null]);
  const result = {
    idempotent: n(again.id),
    resolved: n(r2.reblog_of_id),
    visibility: r4.visibility,
    reblogsTouched,
    live,
    withDiscarded,
    get: await m.statuses.get(s1!.id), // default scope: gone
    count: await m.statuses.all().filter(eq("reblog_of_id", s1!.id)).count(),
    statusesCount: (await m.accountStats.get(alice.id))!.statuses_count
  };
  expect(result.idempotent).toBe("s11");
  expect(result.resolved).toBe("s1");
  expect(result.visibility).toBe(VISIBILITY.private);
  expect(result.reblogsTouched).toBe(3); // s11, r2, and the already-discarded r3 (same deleted_at)
  expect(result.get).toBeNull();
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — the follow lifecycle: Account::Interactions#follow! (`create_with(...).find_or_create_by!`,
// then only changed attributes are saved), FollowRequest#authorize! (follow! + destroy!, in
// AuthorizeFollowService) and reject!, unfollow!, and the counter caches. AuthorizeFollowService runs
// the follow + the request's destroy in one `orm.transaction`.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED follow!/unfollow!, FollowRequest#authorize! in a transaction, reject!, counters", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m, orm } = w;
  const n = namer(seed);
  const { alice, bob, carol, zoe, frank } = seed.a;

  // follow! again with new options: same row, attributes updated (languages is a string[] column)
  const first = await follow(w, carol, alice, T0 + HOUR, { reblogs: false, languages: ["de"] });
  // AuthorizeFollowService: bob accepts carol's request
  const [request] = await m.followRequests.all().filter(and(eq("account_id", carol.id), eq("target_account_id", bob.id))).list();
  const followId = nextId(w, "follows");
  await orm.transaction(async (tx) => {
    const t = scoped(tx, m);
    t.follows.save(
      t.follows.createInstance({
        uuid: followId,
        id: followId,
        account_id: request!.account_id,
        target_account_id: request!.target_account_id,
        show_reblogs: request!.show_reblogs,
        notify: request!.notify,
        languages: request!.languages,
        uri: request!.uri,
        created_at: new Date(T0 + HOUR),
        updated_at: new Date(T0 + HOUR)
      })
    );
    t.followRequests.remove(request!);
  });
  await updateAccountCount(w, carol.id, "following_count", 1, T0 + HOUR);
  await updateAccountCount(w, bob.id, "followers_count", 1, T0 + HOUR);
  // zoe requests bob, bob rejects (RejectFollowService → follow_request.reject! = destroy!)
  await requestFollow(w, zoe, bob, T0 + HOUR);
  const [zoeRequest] = await m.followRequests.all().filter(eq("account_id", zoe.id)).list();
  m.followRequests.remove(zoeRequest!);
  await m.followRequests.persist();
  // frank follows and unfollows alice
  await follow(w, frank, alice, T0 + HOUR);
  await unfollow(w, frank, alice, T0 + 2 * HOUR);
  const unfollowAgain = await unfollow(w, frank, alice, T0 + 2 * HOUR);

  const follows = (await m.follows.all().list()).map((row) => `${n(row.account_id)}→${n(row.target_account_id)}${row.show_reblogs ? "" : " (no reblogs)"}${row.languages ? ` [${row.languages.join(",")}]` : ""}`).sort();
  const counts = Object.fromEntries((await m.accountStats.all().filter(inList("account_id", [alice.id, bob.id, carol.id, frank.id])).list()).map((row) => [n(row.account_id), [row.following_count, row.followers_count]]));
  const result = {
    sameRow: first,
    follows,
    requests: (await m.followRequests.all().count()),
    counts,
    unfollowAgain,
    // the follower list of alice, newest follow first (`has_many :followers, -> { order(follows: { id: :desc }) }`)
    followersOfAlice: (await m.follows.all().filter(eq("target_account_id", alice.id)).sort("id", true).list()).map((row) => n(row.account_id))
  };
  expect(result.follows).toContain("carol→bob");
  expect(result.follows).toContain("carol→alice (no reblogs) [de]");
  expect(result.requests).toBe(0);
  expect(result.counts.frank).toEqual([0, 0]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — BlockService#call: unfollow both ways, reject a pending request, then `block!`
// (`block_relationships.create_with(uri:).find_or_create_by!`) in a transaction; and mutes with expiry:
// `mute!(..., duration:)` sets `expires_at`, Expireable `scope :expired, -> { where.not(expires_at:
// nil).where(expires_at: ...now) }` finds the ones DeleteMuteWorker removes, `muting_notifications?`.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED BlockService (unfollow both ways, reject request, block! in a transaction) + mutes with expires_at", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m, orm } = w;
  const n = namer(seed);
  const { alice, bob, carol, eve, zoe, frank } = seed.a;
  // alice follows bob and carol follows alice; carol also has a pending request to bob
  await follow(w, alice, bob, T0 + HOUR);
  // alice blocks carol: carol → alice and alice → carol are unfollowed
  await unfollow(w, alice, carol, T0 + 2 * HOUR);
  await unfollow(w, carol, alice, T0 + 2 * HOUR);
  const blockId = nextId(w, "blocks");
  await orm.transaction(async (tx) => {
    const t = scoped(tx, m);
    t.blocks.save(t.blocks.createInstance({ uuid: blockId, id: blockId, account_id: alice.id, target_account_id: carol.id, uri: null, created_at: new Date(T0 + 2 * HOUR) }));
  });
  const blockAgain = await threw(async () => {
    const id = nextId(w, "blocks");
    m.blocks.save(m.blocks.createInstance({ uuid: id, id, account_id: alice.id, target_account_id: carol.id, uri: null, created_at: new Date(T0 + 3 * HOUR) }));
    await m.blocks.persist();
  });
  // mutes: eve forever (hide notifications), zoe for one day, frank for an hour (notifications shown)
  const mute = async (target: AccountRow, hide: boolean, durationMs: number | null) => {
    const id = nextId(w, "mutes");
    m.mutes.save(
      m.mutes.createInstance({ uuid: id, id, account_id: alice.id, target_account_id: target.id, hide_notifications: hide, expires_at: durationMs === null ? null : new Date(T0 + durationMs), created_at: new Date(T0) })
    );
    await m.mutes.persist();
  };
  await mute(eve, true, null);
  await mute(zoe, true, DAY);
  await mute(frank, false, HOUR);
  const now = new Date(T0 + 2 * HOUR);
  const expired = (await m.mutes.all().filter(and(isNotNull("expires_at"), lt("expires_at", now.getTime()))).list()).map((row) => n(row.target_account_id));
  const mutingNotifications = (await m.mutes.all().filter(and(eq("account_id", alice.id), eq("hide_notifications", true))).sort("id").list()).map((row) => n(row.target_account_id));
  // a notification from carol to alice is now dropped (NotifyService#drop? → blocking?)
  const dropped = await notify(w, alice.id, "mention", { type: "Mention", id: sid(999), account_id: carol.id, at: T0 + 3 * HOUR });
  const droppedMuted = await notify(w, alice.id, "mention", { type: "Mention", id: sid(998), account_id: eve.id, at: T0 + 3 * HOUR });
  const result = {
    follows: (await m.follows.all().list()).map((row) => `${n(row.account_id)}→${n(row.target_account_id)}`).sort(),
    blocks: (await m.blocks.all().list()).map((row) => `${n(row.account_id)}⊘${n(row.target_account_id)}`),
    blockAgain,
    expired,
    mutingNotifications,
    dropped: [dropped, droppedMuted]
  };
  expect(result.follows).not.toContain("carol→alice");
  expect(result.blockAgain).toBe(true);
  expect(result.expired).toEqual(["frank"]);
  expect(result.dropped).toEqual([null, null]);
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — GET /api/v1/notifications: Notification.browserable(types:, exclude_types:,
// from_account_id:, include_filtered:) + `paginate_by_max_id`, then the polymorphic target:
// `belongs_to :activity, polymorphic: true` (activity_type ∈ Status/Favourite/Follow/Mention/…) resolved
// by `preload_cache_collection_target_statuses`, which preloads each type separately — one `IN` query per
// activity type, dispatched in the app (a `relationToOne` names a single model, so it can't express it).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED Notification.browserable + paginate_by_max_id + polymorphic target_status per activity_type", async (backend) => {
  const seed = await seeded(backend);
  const { m } = seed.world;
  const n = namer(seed);
  const { alice, carol } = seed.a;

  const browserable = async (accountId: string, o: { types?: string[]; exclude_types?: string[]; from_account_id?: string; include_filtered?: boolean } = {}, limit = 40, max_id?: string) => {
    let q = m.notifications.all().filter(eq("account_id", accountId));
    if (!o.include_filtered && !o.from_account_id) q = q.filter(eq("filtered", false));
    if (o.from_account_id) q = q.filter(eq("from_account_id", o.from_account_id));
    if (o.types?.length) q = q.filter(inList("type", o.types));
    if (o.exclude_types?.length) q = q.filter(notInList("type", o.exclude_types));
    if (max_id) q = q.filter(lt("id", max_id));
    return q.sort("id", true).slice(0, limit).list();
  };
  // Notification#target_status, preloaded per activity_type
  const targets = async (rows: Awaited<ReturnType<typeof browserable>>) => {
    const byType = new Map<string, string[]>();
    for (const row of rows) byType.set(row.activity_type, [...(byType.get(row.activity_type) ?? []), row.activity_id]);
    const statusOf = new Map<string, string | null>();
    for (const [type, ids] of byType) {
      if (type === "Status") {
        // type :reblog → status.reblog; :status/:update → status
        for (const st of await m.statuses.all().includeDeleted().filter(inList("id", ids)).list()) statusOf.set(`Status:${st.id}`, st.reblog_of_id ?? st.id);
      } else if (type === "Favourite") {
        for (const f of await m.favourites.all().filter(inList("id", ids)).list()) statusOf.set(`Favourite:${f.id}`, f.status_id);
      } else if (type === "Mention") {
        for (const mn of await m.mentions.all().filter(inList("id", ids)).list()) statusOf.set(`Mention:${mn.id}`, mn.status_id);
      } else {
        for (const id of ids) statusOf.set(`${type}:${id}`, null); // follow, follow_request: no status
      }
    }
    return rows.map((row) => [row.type, n(row.from_account_id), n(statusOf.get(`${row.activity_type}:${row.activity_id}`) ?? null)]);
  };
  const all = await browserable(alice.id);
  const page1 = await browserable(alice.id, {}, 3);
  const page2 = await browserable(alice.id, {}, 3, page1[2]!.id);
  const result = {
    all: await targets(all),
    pages: [(await targets(page1)).map((t) => t[0]), (await targets(page2)).map((t) => t[0])],
    favouritesOnly: (await targets(await browserable(alice.id, { types: ["favourite"] }))).map((t) => t[1]),
    excludeFollows: (await targets(await browserable(alice.id, { exclude_types: ["follow", "favourite"] }))).map((t) => t[0]),
    fromCarol: (await targets(await browserable(alice.id, { from_account_id: carol.id }))).map((t) => t[0]),
    withFiltered: (await browserable(alice.id, { include_filtered: true })).length,
    bob: await targets(await browserable(seed.a.bob.id))
  };
  // newest first: bob ♥ s6 (+34 min) … the follows (+20…+23) … carol's mention in s3 (+3 min)
  expect(result.all[0]).toEqual(["favourite", "bob", "s6"]);
  expect(result.all.at(-1)).toEqual(["mention", "carol", "s3"]);
  expect(result.favouritesOnly).toEqual(["bob", "zoe", "carol", "bob"]);
  expect(result.withFiltered).toBe(result.all.length + 1); // zoe's filtered follow
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// GAP — grouped notifications, GET /api/v2/notifications: Notification::Groups#paginate_groups_by_max_id
// is a recursive CTE with a LATERAL subquery that walks notifications by id, keeping at most one per
// `COALESCE(group_key, 'ungrouped-' || id)` until `limit` groups are found; NotificationGroup
// .load_groups_data then runs, per group key, the latest id, `array(SELECT from_account_id … ORDER BY id
// DESC LIMIT 8)` (sample accounts) and `count(*)`. No recursive/lateral query, no per-group LIMIT, no
// array_agg: the port scans id-descending pages in the app until it has `limit` groups (unbounded reads
// for a busy account), then `groupBy("group_key")` for the counts and one query per group for the samples.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "GAP grouped notifications: one per group_key walked in the app, groupBy counts, sample accounts per group", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const n = namer(seed);
  const { alice, bob, dave, eve, frank } = seed.a;
  const { s1 } = seed.s;
  // more favourites of s1 in the same hour, and a favourite of s1 in a later hour (a new group)
  for (const [who, at] of [[eve, T0 + 35 * MIN], [frank, T0 + 36 * MIN]] as const) await favourite(w, who, s1!, at);
  await reblog(w, frank, s1!, T0 + 37 * MIN);
  await favourite(w, dave, s1!, T0 + 3 * HOUR);

  const groupKey = (row: { id: string; group_key: string | null }) => row.group_key ?? `ungrouped-${BigInt(row.id)}`;
  const grouped = async (limit: number, max_id?: string) => {
    const picked: Array<{ id: string; group_key: string | null; type: string }> = [];
    const seen = new Set<string>();
    let cursor = max_id;
    while (picked.length < limit) {
      let q = m.notifications.all().filter(and(eq("account_id", alice.id), eq("filtered", false)));
      if (cursor) q = q.filter(lt("id", cursor));
      const batch = await q.sort("id", true).slice(0, limit * 2).list();
      if (!batch.length) break;
      for (const row of batch) {
        if (picked.length >= limit) break;
        if (!seen.has(groupKey(row))) {
          seen.add(groupKey(row));
          picked.push(row);
        }
      }
      cursor = batch[batch.length - 1]!.id;
    }
    const keys = picked.filter((row) => row.group_key !== null).map((row) => row.group_key!);
    const counts = new Map(
      (await m.notifications.all().filter(and(eq("account_id", alice.id), inList("group_key", keys))).groupBy("group_key", (a) => ({ count: a.count() }))).map((g) => [g.key, g.count])
    );
    const groups = [];
    for (const row of picked) {
      const samples = row.group_key
        ? (await m.notifications.all().filter(and(eq("account_id", alice.id), eq("group_key", row.group_key))).sort("id", true).slice(0, 8).list()).map((r) => n(r.from_account_id))
        : null;
      groups.push({ type: row.type, count: row.group_key ? counts.get(row.group_key) : 1, samples, ungrouped: row.group_key === null });
    }
    return groups;
  };
  const result = { page: await grouped(4), small: await grouped(2) };
  expect(result.page[0]).toEqual({ type: "favourite", count: 1, samples: ["dave"], ungrouped: false });
  expect(result.page[1]).toEqual({ type: "reblog", count: 2, samples: ["frank", "bob"], ungrouped: false });
  expect(result.page[2]).toEqual({ type: "favourite", count: 5, samples: ["frank", "eve", "zoe", "carol", "bob"], ungrouped: false });
  void bob;
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// GAP — AccountConversation.add_status / remove_status (app/models/account_conversation.rb), the direct
// messages inbox: `find_or_initialize_by(account:, conversation_id:, participant_account_ids: [sorted
// ids])` — equality on a `bigint[]` column, which is also part of `index_unique_conversations`; then
// `status_ids << id` / `status_ids.delete(id)` (destroy when empty), `last_status_id = status_ids.last`,
// optimistic locking (`lock_version`, `rescue StaleObjectError; retry`), paged by `last_status_id`.
// Missing: whole-array equality (eq on an array field disagrees across engines — bugs.test.ts
// mastodon-3) and a unique index over an array (Mongo indexes it per element — mastodon-2). Workaround:
// a `participant_key` text column (the sorted ids joined) for the lookup and the unique key; the array
// is kept for display. `push`/`pull` patch ops and a conditional `patch(…, { where: eq("lock_version",
// v) })` do the rest.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "GAP AccountConversation add/remove_status: array-equality lookup via participant_key, push/pull, lock_version CAS", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const { alice, bob, frank } = seed.a;
  const dm1 = await postStatus(w, alice, { text: "@bob @frank hi", at: T0 + HOUR, visibility: "direct", mentions: [bob, frank] });
  const dm2 = await postStatus(w, bob, { text: "@alice @frank hey", at: T0 + HOUR + MIN, visibility: "direct", mentions: [alice, frank], inReplyTo: dm1 });
  const dm3 = await postStatus(w, alice, { text: "@bob just you", at: T0 + HOUR + 2 * MIN, visibility: "direct", mentions: [bob], inReplyTo: dm2 });
  const n = namer(seed, { dm1, dm2, dm3 });

  const participantsFrom = async (recipient: AccountRow, status: StatusRow) => {
    const mentioned = (await m.mentions.all().filter(eq("status_id", status.id)).list()).map((row) => row.account_id);
    return [...new Set([...mentioned, status.account_id])].filter((id) => id !== recipient.id).sort();
  };
  const addStatus = async (recipient: AccountRow, status: StatusRow) => {
    const participants = await participantsFrom(recipient, status);
    const key = participants.join(",");
    for (let attempt = 0; attempt < 3; attempt++) {
      const [conv] = await m.accountConversations.all().filter(and(eq("account_id", recipient.id), eq("conversation_id", status.conversation_id!), eq("participant_key", key))).list();
      if (!conv) {
        const id = nextId(w, "account_conversations");
        m.accountConversations.save(
          m.accountConversations.createInstance({ uuid: id, id, account_id: recipient.id, conversation_id: status.conversation_id!, participant_account_ids: participants, participant_key: key, status_ids: [status.id], last_status_id: status.id, unread: status.account_id !== recipient.id, lock_version: 0 })
        );
        await m.accountConversations.persist();
        return;
      }
      if (conv.status_ids.includes(status.id)) return;
      const updated = await m.accountConversations.patch(
        conv.id,
        { status_ids: push(status.id), last_status_id: [...conv.status_ids, status.id].sort().at(-1)!, lock_version: inc(1) },
        { where: eq("lock_version", conv.lock_version) }
      );
      if (updated) {
        // `unread` is a boolean: a patch carrying one throws on SQLite (bugs.test.ts mastodon-5), so the
        // flag is written with a save() of the re-read row instead of inside the CAS.
        updated.unread = status.account_id !== recipient.id;
        m.accountConversations.save(updated);
        await m.accountConversations.persist();
        return;
      } // else StaleObjectError → retry
    }
    throw new Error("StaleObjectError");
  };
  const removeStatus = async (recipient: AccountRow, status: StatusRow) => {
    const key = (await participantsFrom(recipient, status)).join(",");
    const [conv] = await m.accountConversations.all().filter(and(eq("account_id", recipient.id), eq("conversation_id", status.conversation_id!), eq("participant_key", key))).list();
    if (!conv) return;
    const rest = conv.status_ids.filter((id) => id !== status.id);
    if (rest.length === 0) {
      m.accountConversations.remove(conv);
      await m.accountConversations.persist();
    } else {
      await m.accountConversations.patch(conv.id, { status_ids: pull(status.id), last_status_id: rest.sort().at(-1)!, lock_version: inc(1) }, { where: eq("lock_version", conv.lock_version) });
    }
  };
  for (const st of [dm1, dm2, dm3]) {
    const mentioned = (await m.mentions.all().filter(eq("status_id", st.id)).list()).map((row) => row.account_id);
    for (const recipient of [alice, bob, frank]) if (mentioned.includes(recipient.id) || st.account_id === recipient.id) await addStatus(recipient, st);
  }
  // a stale writer: the CAS refuses an update made against an old lock_version
  const [aliceGroup] = await m.accountConversations.all().filter(and(eq("account_id", alice.id), eq("participant_key", [bob.id, frank.id].sort().join(",")))).list();
  const stale = await m.accountConversations.patch(aliceGroup!.id, { last_status_id: null }, { where: eq("lock_version", aliceGroup!.lock_version - 1) });
  await removeStatus(frank, dm1);
  const inbox = async (account: AccountRow, max_id?: string) => {
    let q = m.accountConversations.all().filter(eq("account_id", account.id));
    if (max_id) q = q.filter(lt("last_status_id", max_id));
    return (await q.sort("last_status_id", true).list()).map((c) => ({ with: c.participant_account_ids.map(n), statuses: c.status_ids.map(n), last: n(c.last_status_id), unread: c.unread, v: c.lock_version }));
  };
  const result = { alice: await inbox(alice), bob: await inbox(bob), frank: await inbox(frank), stale };
  expect(result.alice).toEqual([
    { with: ["bob"], statuses: ["dm3"], last: "dm3", unread: false, v: 0 },
    { with: ["bob", "frank"], statuses: ["dm1", "dm2"], last: "dm2", unread: true, v: 1 }
  ]);
  expect(result.frank).toEqual([{ with: ["alice", "bob"], statuses: ["dm2"], last: "dm2", unread: true, v: 2 }]);
  expect(result.stale).toBeNull();
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// GAP — Tag.find_or_create_by_names (HashtagNormalizer: NFKC, downcase, ASCII folding; `matching_name`
// = `lower(name) IN (…)`; `rescue RecordNotUnique` → find), `index_tags_on_name_lower_btree` UNIQUE
// lower(name), and Tag.search_for: `lower(name) LIKE lower('term%')` + `listable` (`where(listable:
// [true, nil])`, a tri-state boolean) ordered `by_name_length` = `ORDER BY LENGTH(name), name`. There
// is no expression index and no ORDER BY expression, so `name_lower` and `name_length` are shadow columns
// written by the app. Hashtags are Unicode (#日本語, #café); the normalizer runs in JS, so case folding
// beyond ASCII is the app's, not the store's.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "GAP Tag.find_or_create_by_names + Tag.search_for: lower(name) unique and LENGTH(name) order via shadow columns", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const created = await findOrCreateTags(w, ["#MASTODON", "Mastodons", "mastodonART", "ＭａｓｔｏｄｏｎＪＰ", "Mästødon", "日本語", "Mastodon"], T0 + HOUR);
  // a racing create! of an existing name — the unique key on name_lower refuses it
  const race = await threw(async () => {
    const id = nextId(w, "tags");
    m.tags.save(m.tags.createInstance({ uuid: id, id, name: "MASTODON", name_lower: "mastodon", name_length: 8, display_name: null, usable: null, listable: null, trendable: null, last_status_at: null, created_at: new Date(T0) }));
    await m.tags.persist();
  });
  // mastodonart is reviewed as not listable
  const [art] = await m.tags.all().filter(eq("name_lower", "mastodonart")).list();
  // (a boolean patch throws on SQLite — mastodon-5 — so the review is a save of the row)
  art!.listable = false;
  m.tags.save(art!);
  await m.tags.persist();
  const search = async (term: string, limit = 5) =>
    (await m.tags.all().filter(and(startsWith("name_lower", normalizeHashtag(term)), or(eq("listable", true), isNull("listable")))).sort("name_length").sort("name").slice(0, limit).list()).map((t) => t.name);
  const result = {
    created: created.map((t) => t.name),
    race,
    total: await m.tags.all().count(),
    search: await search("MAST"),
    unicode: await search("日本"),
    folded: await search("mäst")
  };
  // "#MASTODON", "Mästødon" and "Mastodon" all normalize to one tag; the fullwidth one NFKC-folds
  expect(result.created).toEqual(["mastodon", "mastodons", "mastodonart", "mastodonjp", "日本語"]);
  expect(result.race).toBe(true);
  expect(result.search).toEqual(["mastodon", "mastodons", "mastodonjp"]); // LENGTH(name), then name
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — snowflake ids as time: Tag.recently_used (`statuses.id >= Snowflake.id_at(1.year.ago)`,
// `LIMIT 1000`, `GROUP BY tags.id ORDER BY count(*) DESC`, plus `having('count(statuses.id) > 1')` for
// suggestions) and Admin::Metrics::Measure::TagServersMeasure (`statuses.id BETWEEN id_at(start) AND
// id_at(end)` + `count('distinct accounts.domain')`, which ignores NULL — local accounts don't count).
// groupBy + countDistinct; HAVING and ORDER BY count in the app.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED Tag.recently_used + TagServersMeasure: snowflake-id time windows, groupBy, count(distinct domain)", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const { alice, carol, zoe } = seed.a;
  await postStatus(w, alice, { text: "#mastodon again", at: T0 + HOUR, tags: ["mastodon"] });
  await postStatus(w, alice, { text: "#fediverse #mastodon", at: T0 + 2 * HOUR, tags: ["fediverse", "mastodon"] });
  await postStatus(w, alice, { text: "#fediverse from long ago", at: T0 - 400 * DAY, tags: ["fediverse"] });
  await postStatus(w, carol, { text: "#mastodon", at: T0 + 3 * HOUR, tags: ["mastodon"], uri: "https://remote.example/s/x" });
  await postStatus(w, zoe, { text: "#Mastodon", at: T0 + 4 * HOUR, tags: ["Mastodon"], uri: "https://social.example/s/x" });
  await postStatus(w, zoe, { text: "#mastodon later", at: T0 + 30 * DAY, tags: ["mastodon"], uri: "https://social.example/s/y" });

  const now = T0 + DAY;
  // recently_used(alice)
  const recentIds = (await m.statuses.all().filter(and(eq("account_id", alice.id), gte("id", snowflakeAt(now - 365 * DAY)))).sort("id", true).slice(0, 1000).list()).map((row) => row.id);
  const usage = await m.statusesTags.all().filter(inList("status_id", recentIds)).groupBy("tag_id", (a) => ({ uses: a.count() }));
  const tagNames = new Map((await m.tags.all().list()).map((t) => [t.id, t.name]));
  const recentlyUsed = usage.sort((x, y) => y.uses - x.uses || tagNames.get(x.key)!.localeCompare(tagNames.get(y.key)!)).map((g) => [tagNames.get(g.key), g.uses]);
  const suggestions = recentlyUsed.filter(([, uses]) => (uses as number) > 1).map(([name]) => name);

  // TagServersMeasure for #mastodon over [T0, T0 + 1 day]
  const [tag] = await m.tags.all().filter(eq("name_lower", "mastodon")).list();
  const taggedIds = (await m.statusesTags.all().filter(eq("tag_id", tag!.id)).list()).map((row) => row.status_id);
  const inWindow = await m.statuses.all().filter(and(inList("id", taggedIds), between("id", snowflakeAt(T0), snowflakeAt(T0 + DAY)))).list();
  // `joins(:account)`: the semi-join list is deduplicated first — pg-mem returns a row per repeated IN
  // value (bugs.test.ts mastodon-7)
  const authors = [...new Set(inWindow.map((row) => row.account_id))];
  const servers = await m.accounts.all().filter(inList("id", authors)).aggregate((a) => ({ servers: a.countDistinct("domain"), accounts: a.count() }));
  const result = { recentlyUsed, suggestions, inWindow: inWindow.length, servers };
  expect(result.suggestions).toEqual(["mastodon"]);
  expect(result.servers).toEqual({ servers: 2, accounts: 3 });
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — AccountStatusesCleanupPolicy#statuses_to_delete (app/models/account_statuses_cleanup_policy.rb),
// the automated post deletion: `old_enough_scope` (`id <= Snowflake.id_at(min_status_age.ago,
// with_random: false)`), `without_popular_scope` (LEFT JOIN status_stats … `COALESCE(reblogs_count, 0)
// < min_reblogs` / favourites), `without_self_fav_scope` / `without_pinned_scope` (correlated NOT EXISTS on
// account_id *and* status_id), `without_media_scope` (NOT EXISTS media), `without_direct_scope`,
// `without_poll_scope`, ordered `id ASC LIMIT n`; and `compute_cutoff_id` (`SELECT MAX(id) FROM (… ORDER
// BY id LIMIT 100)`). Anti-joins and the LEFT JOIN + COALESCE are done with id lists in the app.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED AccountStatusesCleanupPolicy#statuses_to_delete: snowflake age cutoff, LEFT JOIN + COALESCE, NOT EXISTS keeps", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const { alice, bob } = seed.a;
  // more old posts of alice's: one popular, one she favourited herself, one with media, one direct
  const old = async (text: string, daysAgo: number, extra: Partial<Parameters<typeof postStatus>[2]> = {}) => postStatus(w, alice, { text, at: T0 - daysAgo * DAY, ...extra });
  const o1 = await old("popular", 60);
  for (let i = 0; i < 3; i++) await incrementStatusCount(w, o1.id, "reblogs_count", T0);
  const o2 = await old("self-faved", 50);
  await favourite(w, alice, o2, T0);
  const o3 = await old("dm", 40, { visibility: "direct", mentions: [bob] });
  const mediaId = nextId(w, "media_attachments");
  m.mediaAttachments.save(m.mediaAttachments.createInstance({ uuid: mediaId, id: mediaId, account_id: alice.id, status_id: null, description: null, shortcode: null, created_at: new Date(T0 - 30 * DAY) }));
  await m.mediaAttachments.persist();
  const o4 = await old("with media", 30, { mediaIds: [mediaId] });
  const o5 = await old("plain", 20);
  const n = namer(seed, { o1, o2, o3, o4, o5 });

  const policy = { min_status_age: 14 * DAY, min_reblogs: 2, min_favs: 5, keep_direct: true, keep_self_fav: true, keep_media: true };
  const now = T0;
  const statusesToDelete = async (limit: number, max_id?: string, min_id?: string) => {
    const snowflake = snowflakeAt(now - policy.min_status_age); // id_at(min_status_age.seconds.ago, with_random: false)
    const cutoff = max_id && max_id < snowflake ? max_id : snowflake;
    let q = m.statuses.all().filter(and(eq("account_id", alice.id), lte("id", cutoff)));
    if (min_id) q = q.filter(gte("id", min_id));
    // without_popular_scope: LEFT JOIN status_stats → a missing row counts as 0
    const popular = (await m.statusStats.all().filter(or(gte("reblogs_count", policy.min_reblogs), gte("favourites_count", policy.min_favs))).list()).map((row) => row.status_id);
    q = q.filter(notInList("id", popular));
    if (policy.keep_direct) q = q.filter(neq("visibility", VISIBILITY.direct));
    if (policy.keep_self_fav) {
      // NOT EXISTS (favourites.account_id = statuses.account_id AND favourites.status_id = statuses.id)
      const selfFaved = (await m.favourites.all().filter(eq("account_id", alice.id)).list()).map((row) => row.status_id);
      q = q.filter(notInList("id", selfFaved));
    }
    if (policy.keep_media) {
      const withMedia = (await m.mediaAttachments.all().filter(and(eq("account_id", alice.id), isNotNull("status_id"))).list()).map((row) => row.status_id!);
      q = q.filter(notInList("id", withMedia));
    }
    q = q.filter(isNull("poll_id"));
    return q.sort("id").slice(0, limit).list();
  };
  const batch = await statusesToDelete(10);
  // compute_cutoff_id: MAX(id) of the first EARLY_SEARCH_CUTOFF candidates (here 2)
  const early = await m.statuses.all().filter(and(eq("account_id", alice.id), lte("id", snowflakeAt(now - policy.min_status_age)))).sort("id").slice(0, 2).list();
  const cutoffId = early.at(-1)!.id;
  const result = {
    batch: batch.map((row) => n(row.id)),
    cutoff: n(cutoffId),
    afterCutoff: (await statusesToDelete(10, undefined, cutoffId)).map((row) => n(row.id)),
    beforeCutoff: (await statusesToDelete(10, cutoffId)).map((row) => n(row.id))
  };
  expect(result.batch).toEqual(["s0", "o5"]);
  void o3;
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — UpdateStatusService / ActivityPub::ProcessStatusUpdateService: an edit rewrites text and
// spoiler, stamps `edited_at` (a nullable timestamp), swaps media
// (`MediaAttachment.where(id: added).update_all(status_id: @status.id)` and the removed ones detached),
// re-orders `ordered_media_attachment_ids`, and silences mentions that were dropped
// (`@status.mentions.where.not(account_id: currently_mentioned).update_all(silent: true)`) so they stop
// showing in the recipient's mentions. `patchWhere` does the two `update_all`s; the boolean one throws on
// SQLite (bugs.test.ts mastodon-5), so the port saves those rows one by one.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED status edit: edited_at, media swap via patchWhere, ordered ids, mentions silenced on removal", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const { alice, bob, carol, frank } = seed.a;
  const { s6 } = seed.s;
  const post = await postStatus(w, alice, { text: "@bob @carol @frank hi", at: T0 + HOUR, mentions: [bob, carol, frank] });
  // edit: drop carol, keep bob and frank
  const editedAt = new Date(T0 + 2 * HOUR);
  const current = [bob.id, frank.id];
  for (const mention of await m.mentions.all().filter(and(eq("status_id", post.id), notInList("account_id", current))).list()) {
    mention.silent = true;
    m.mentions.save(mention);
  }
  await m.mentions.persist();
  await m.statuses.patch(post.id, { text: "@bob @frank hi (edited)", edited_at: editedAt, updated_at: editedAt });
  // media swap on s6: detach the image, attach a new one, new order
  const newMedia = nextId(w, "media_attachments");
  m.mediaAttachments.save(m.mediaAttachments.createInstance({ uuid: newMedia, id: newMedia, account_id: alice.id, status_id: null, description: "ünïcödé alt 🖼️", shortcode: null, created_at: editedAt }));
  await m.mediaAttachments.persist();
  const detached = await m.mediaAttachments.patchWhere(and(eq("status_id", s6!.id), notInList("id", [seed.media[1]!])), { status_id: null });
  const attached = await m.mediaAttachments.patchWhere(inList("id", [newMedia]), { status_id: s6!.id });
  await m.statuses.patch(s6!.id, { ordered_media_attachment_ids: [newMedia, seed.media[1]!], edited_at: editedAt });

  const reread = (await m.statuses.get(post.id))!;
  const n = namer(seed);
  const result = {
    text: reread.text,
    edited: reread.edited_at?.getTime(),
    neverEdited: (await m.statuses.get(seed.s.s1!.id))!.edited_at,
    activeMentions: (await m.mentions.all().filter(and(eq("status_id", post.id), eq("silent", false))).list()).map((row) => n(row.account_id)).sort(),
    silenced: (await m.mentions.all().filter(and(eq("status_id", post.id), eq("silent", true))).list()).map((row) => n(row.account_id)),
    detached,
    attached,
    s6Media: (await m.mediaAttachments.all().filter(eq("status_id", s6!.id)).list()).map((row) => row.description).sort(),
    order: (await m.statuses.get(s6!.id))!.ordered_media_attachment_ids!.map((id) => (id === newMedia ? "new" : seed.media.indexOf(id))),
    edits: await m.statuses.all().filter(isNotNull("edited_at")).count()
  };
  expect(result.activeMentions).toEqual(["bob", "frank"]);
  expect(result.silenced).toEqual(["carol"]);
  expect(result.neverEdited).toBeNull();
  return result;
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// SUPPORTED — what remote content looks like: ActivityPub::Activity::Create stores whatever another server
// sends (StatusLengthValidator only checks local posts). Mixed scripts, RTL, combining marks, emoji ZWJ
// sequences and astral-plane characters in `text`/`spoiler_text`, a ~60 KB body, and a substring search
// over it (`includesText`). (Above 64 KB, MySQL's TEXT column rejects it — bugs.test.ts mastodon-8.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "SUPPORTED remote status with long Unicode text (≈60 KB), spoiler, substring search", async (backend) => {
  const seed = await seeded(backend);
  const w = seed.world;
  const { m } = w;
  const { zoe } = seed.a;
  const chunk = "Ünïcødé ✓ — مرحبا بالعالم — 👩‍👩‍👧‍👦 𝔘𝔫𝔦𝔠𝔬𝔡𝔢 — ｆｕｌｌｗｉｄｔｈ — é ";
  const body = `<p>${chunk.repeat(Math.floor(30_000 / chunk.length))}</p><p>needle-𝔫𝔢𝔢𝔡𝔩𝔢</p>`;
  const st = await postStatus(w, zoe, { text: body, at: T0 + HOUR, spoiler_text: "CW: ✨ long ✨", uri: "https://social.example/s/long", language: null });
  const back = (await m.statuses.get(st.id))!;
  const result = {
    intact: back.text === body,
    length: back.text.length,
    spoiler: back.spoiler_text,
    language: back.language,
    found: (await m.statuses.all().filter(includesText("text", "needle-𝔫𝔢𝔢𝔡𝔩𝔢")).list()).map((row) => row.id === st.id),
    rtl: await m.statuses.all().filter(includesText("text", "مرحبا")).count()
  };
  expect(result.intact).toBe(true);
  expect(Buffer.byteLength(body)).toBeLessThan(65_535);
  return result;
});
