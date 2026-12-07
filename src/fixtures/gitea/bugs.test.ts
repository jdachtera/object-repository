/**
 * Bugs found while porting Gitea — minimal reproductions, each written as `it.fails` so this file stays green
 * while the bug exists (fix the bug and the test turns red: flip it to `it`). Each one was run once as a plain
 * `it` and fails for the reason stated in its comment ("Confirmed: …" quotes the assertion error). Engine-specific
 * bugs open that engine directly; the live engines skip (rather than pass) when unreachable. Controls are plain
 * `it`s that show the same code is right elsewhere.
 *
 * New here: gitea-1 (select() drops the fields of a cond/switch/date expression), gitea-2 (a computed write into
 * an integer() column: three outcomes), gitea-3 (NUL in text refused by Postgres only), gitea-7 (concurrent
 * transactions share one write queue on the batching engines). gitea-5 is a new facet (MySQL) of the raw
 * group-key bug; gitea-4, gitea-6 and gitea-8 were reported by earlier fixtures and are pinned here with the
 * Gitea code path that hits them.
 */
import { describe, expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { integer, text, boolean } from "../../properties/factories.ts";
import { and, eq, inList } from "../../expressions/builders.ts";
import { field, cond, cmp, allOf, mul, div, sub, mod, year, switchExpr } from "../../expressions/values.ts";
import { useEngines } from "../../testing/engines.testutil.ts";

const engines = useEngines("gt_");
const open = async (name: string): Promise<Backend | null> => (name === "reference" ? engines.reference() : engines.list.find((e) => e.name === name)!.open());

const NOW = 1_767_225_600; // 2026-01-01T00:00:00Z in unix seconds

describe("gitea bugs", () => {
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-1 · `select()` with a computed field built from cond / switchExpr / cmp / allOf / anyOf / negate /
  // datePart (year, month, …) / dateToString reads fields that are never fetched, so the expression evaluates
  // against a row without them: a cond falls to its `otherwise`, a field reads null, a year is 1970. On EVERY
  // engine, the reference included. `select()` is projection-driven: `neededFields` → `valueFieldPaths`
  // (src/repository/projection.ts) walks only field/lit/arith/concat/coalesce/neg nodes, so the paths under a
  // vcompare/vand/vor/vnot/cond/switch/datepart/datestring are not requested. (arith works: `add(field("n"), 1)`
  // projects correctly — control below.) Gitea: the "nearduedate" sort key (`CASE WHEN issue.deadline_unix = 0
  // … THEN 253370764800 … END`), milestone completeness `CASE`, the heatmap's date bucket — any computed column
  // a port would project instead of sorting in the database. Confirmed as a plain `it`: "expected [ null, null ]
  // to deeply equal [ 253370764800, 1767225600 ]".
  for (const engine of ["reference", "SQLite", "Postgres"]) {
    it(`gitea-1: select({ key: cond(…) }) evaluates without the fields it reads [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const issues = orm.define({ name: "gt_issue", properties: { id: integer(), deadline_unix: integer() } });
      await orm.ready();
      issues.save(issues.createInstance({ uuid: "1", id: 1, deadline_unix: 0 }));
      issues.save(issues.createInstance({ uuid: "2", id: 2, deadline_unix: NOW }));
      await issues.persist();
      const rows = await issues.all().sort("id").select({ key: cond(cmp(field("deadline_unix"), "=", 0), 253_370_764_800, field("deadline_unix")) });
      expect(rows.map((r) => r.key)).toEqual([253_370_764_800, NOW]);
    });
  }

  // Confirmed as a plain `it`: "expected [ 1970, 1970 ] to deeply equal [ 1970, 2026 ]" (datePart) and, with the
  // first assertion removed, "expected [ 2, 2 ] to deeply equal [ 1, 2 ]" (switchExpr over allOf).
  it("gitea-1: select({ y: year(…) }) and select({ k: switchExpr(…) }) read missing fields [reference]", async () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    const milestones = orm.define({ name: "gt_milestone", properties: { id: integer(), is_closed: boolean(), num_issues: integer(), deadline_unix: integer() } });
    milestones.save(milestones.createInstance({ uuid: "1", id: 1, is_closed: true, num_issues: 0, deadline_unix: 0 }));
    milestones.save(milestones.createInstance({ uuid: "2", id: 2, is_closed: false, num_issues: 3, deadline_unix: NOW }));
    await milestones.persist();
    const years = await milestones.all().sort("id").select({ y: year(mul(field("deadline_unix"), 1000)) });
    const kinds = await milestones.all().sort("id").select({ k: switchExpr([[allOf(cmp(field("is_closed"), "=", true), cmp(field("num_issues"), "=", 0)), 1]], 2) });
    expect(years.map((r) => r.y)).toEqual([1970, 2026]);
    expect(kinds.map((r) => r.k)).toEqual([1, 2]);
  });

  it("gitea-1 (control): an arithmetic computed field projects the field it reads", async () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    const issues = orm.define({ name: "gt_issue", properties: { id: integer(), num_comments: integer() } });
    issues.save(issues.createInstance({ uuid: "1", id: 1, num_comments: 2 }));
    await issues.persist();
    const [row] = await issues.all().select({ n: mul(field("num_comments"), 10) });
    expect(row!.n).toBe(20);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-2 · A computed write (`patch`/`patchWhere` with a value expression) into an `integer()` column was
  // neither validated nor coerced, so a non-integer result had three different fates: the reference, SQLite,
  // IndexedDB and Mongo stored 66.66666666666667 in the integer column; MySQL rounded it to 67 (BIGINT
  // assignment); Postgres and pg-mem refused the whole UPDATE ("invalid input syntax for type bigint"). A
  // literal `set` is validated (`integer()`'s schema rejects 66.6); `setExpr` skipped `encodePatchOps`'
  // validation and the SQL backends bound the computed result into a BIGINT column. Gitea:
  // UpdateMilestoneCounters' `completeness = 100*num_closed_issues/(CASE WHEN num_issues > 0 THEN num_issues
  // ELSE 1 END)` — integer division in every Gitea database (2 of 3 closed → 66); `div` is float division by
  // design, so the literal port writes 66.67/67/error. Expected, and now the case: one outcome on every engine —
  // the computed value is held to the field's schema like a literal, so 66.67 is refused with "Expected an
  // integer" and nothing is written (the reference was wrong to store it). Confirmed as plain `it`s before the
  // fix: "expected false to be true" (reference: Number.isInteger(66.666…)), "expected 67 to be
  // 66.66666666666667" (MySQL), and 'invalid input syntax for type bigint: "66.66666666666667"' (Postgres).
  async function completenessAfterPatch(backend: Backend): Promise<{ outcome: string; stored: number }> {
    const orm = new RepositoryManager({ backend });
    const milestones = orm.define({ name: "gt_milestone", properties: { id: integer(), is_closed: boolean(), num_issues: integer(), num_closed_issues: integer(), completeness: integer() } });
    await orm.ready();
    milestones.save(milestones.createInstance({ uuid: "1", id: 1, is_closed: false, num_issues: 3, num_closed_issues: 2, completeness: 33 }));
    await milestones.persist();
    let outcome = "written";
    try {
      await milestones.patchWhere(eq("id", 1), {
        completeness: cond(
          allOf(cmp(field("is_closed"), "=", true), cmp(field("num_issues"), "=", 0)),
          100,
          div(mul(100, field("num_closed_issues")), cond(cmp(field("num_issues"), ">", 0), field("num_issues"), 1))
        )
      });
    } catch (error) {
      outcome = `refused: ${(error as Error).name}: ${(error as Error).message}`;
    }
    const fresh = new RepositoryManager({ backend }).define({ name: "gt_milestone", properties: { completeness: integer() } });
    return { outcome, stored: (await fresh.get("1"))!.completeness };
  }

  const refused = { outcome: "refused: ValidationError: Expected an integer", stored: 33 };

  it("gitea-2: a computed patch of 66.666… into an integer() column is refused [reference]", async () => {
    expect(await completenessAfterPatch(engines.reference())).toEqual(refused);
  });

  it("gitea-2: the same computed patch is refused, not rounded to 67 [MySQL]", async (context) => {
    const backend = await open("MySQL");
    if (!backend) return context.skip();
    expect(await completenessAfterPatch(backend)).toEqual(refused);
  });

  it("gitea-2: the same computed patch is refused by the schema, not by the database [Postgres]", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    expect(await completenessAfterPatch(backend)).toEqual(refused);
  });

  for (const engine of ["SQLite", "IndexedDB", "Postgres (pg-mem)", "Mongo"]) {
    it(`gitea-2: the same computed patch is refused [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      expect(await completenessAfterPatch(backend)).toEqual(refused);
    });
  }

  // The workaround the port uses (and the integer division Gitea means): truncate via `x - x % n`, which every
  // engine but pg-mem (no trunc(): osticket-9) computes to a whole number — shown on the reference and MySQL.
  for (const engine of ["reference", "MySQL"]) {
    it(`gitea-2 (control): integer division as (x - x % n) / n writes 66 [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const milestones = orm.define({ name: "gt_milestone", properties: { id: integer(), num_issues: integer(), num_closed_issues: integer(), completeness: integer() } });
      await orm.ready();
      milestones.save(milestones.createInstance({ uuid: "1", id: 1, num_issues: 3, num_closed_issues: 2, completeness: 0 }));
      await milestones.persist();
      const x = mul(100, field("num_closed_issues"));
      await milestones.patchWhere(eq("id", 1), { completeness: div(sub(x, mod(x, field("num_issues"))), field("num_issues")) });
      const fresh = new RepositoryManager({ backend }).define({ name: "gt_milestone", properties: { completeness: integer() } });
      expect((await fresh.get("1"))!.completeness).toBe(66);
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-3 · A `text()` value containing U+0000 is stored and read back by the reference, SQLite, IndexedDB,
  // pg-mem, MySQL and Mongo, but live Postgres refuses the whole write: 'invalid byte sequence for encoding
  // "UTF8": 0x00' (Postgres text cannot hold NUL). Gitea hit exactly this — go-gitea/gitea#28890 and #40003 —
  // and now strips NUL in Issue.BeforeInsert/BeforeUpdate (sanitizeDatabaseStringContent: "postgresql doesn't
  // like \x00"); any title/body/comment pasted from a binary file or a terminal used to 500 on Postgres only.
  // Expected: one behaviour everywhere — reject NUL in `text()` validation on every engine (so the app learns
  // on SQLite in development), or store it portably. Confirmed as a plain `it`: 'invalid byte sequence for
  // encoding "UTF8": 0x00'.
  // Fixed by refusing it everywhere: text() validation refuses NUL on every engine (a ValidationError at
  // createInstance, before any store sees the write, so the rest of the batch is kept), and a search for a
  // NUL string answers (nothing) instead of failing on Postgres.
  const nulTitle = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const issues = orm.define({ name: "gt_issue", properties: { name: text() } });
    await orm.ready();
    issues.save(issues.createInstance({ uuid: "0", name: "clean" }));
    let refused = "accepted";
    try {
      issues.save(issues.createInstance({ uuid: "1", name: "pasted from a log\u0000 file" }));
    } catch (error) {
      refused = (error as Error).name;
    }
    await issues.persist();
    const fresh = new RepositoryManager({ backend }).define({ name: "gt_issue", properties: { name: text() } });
    const stored = (await fresh.all().list()).map((issue) => issue.name);
    return { refused, stored, search: await fresh.all().filter(eq("name", "pasted from a log\u0000 file")).count() };
  };
  it("gitea-3: an issue title containing NUL cannot be stored [Postgres]", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    expect(await nulTitle(backend)).toEqual({ refused: "ValidationError", stored: ["clean"], search: 0 });
  });

  it("gitea-3 (control): the same NUL title is refused alike on SQLite and the reference", async () => {
    expect(await nulTitle((await open("SQLite"))!)).toEqual(await nulTitle(engines.reference()));
    expect(await nulTitle(engines.reference())).toEqual({ refused: "ValidationError", stored: ["clean"], search: 0 });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-4 · (same root cause as wordpress-4 / redmine-5 / discourse-7 / mastodon-8) `text()` is a MySQL TEXT
  // column (65,535 bytes). Gitea declares issue.content, comment.content and comment.patch LONGTEXT: a 70 KB issue
  // body (a pasted log, a long RFC-style proposal, a 25,000-character CJK description) or a review comment's
  // diff hunk is refused with "Data too long for column 'content'" on MySQL only. Confirmed as a plain `it`:
  // "Data too long for column 'content' at row 1".
  it.fails("gitea-4: a 70 KB issue body is refused [MySQL]", async (context) => {
    const backend = await open("MySQL");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const issues = orm.define({ name: "gt_issue", properties: { content: text() } });
    await orm.ready();
    const body = "panic: runtime error: index out of range [3] with length 3\n".repeat(1_200); // ~70 KB
    issues.save(issues.createInstance({ uuid: "1", content: body }));
    await issues.persist();
    const fresh = new RepositoryManager({ backend }).define({ name: "gt_issue", properties: { content: text() } });
    expect((await fresh.get("1"))!.content.length).toBe(body.length);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-5 · `groupByExpr` over a NUMERIC value expression returns the key as a string on Postgres (numeric →
  // pg string) and MySQL (DECIMAL → mysql2 string), a number on the reference/SQLite/IndexedDB/Mongo. A new facet
  // of the raw group-key bug (wordpress-6 / discourse-5: column keys; here a computed key, and MySQL's DECIMAL).
  // Gitea: getUserHeatmapData's `created_unix / 900 * 900 AS timestamp` (MySQL `DIV`) — the bucket is the
  // timestamp the client plots; a string "1767225600" makes `timestamp - offset` arithmetic in the caller go wrong
  // (`"1767225600" + 900` concatenates). Confirmed as plain `it`s: "expected '1767225600' to be type of 'number'".
  for (const engine of ["Postgres", "MySQL"]) {
    it(`gitea-5: heatmap bucket keys (x - x % 900) come back as strings [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const actions = orm.define({ name: "gt_action", properties: { user_id: integer(), created_unix: integer() } });
      await orm.ready();
      actions.save(actions.createInstance({ uuid: "1", user_id: 3, created_unix: NOW + 100 }));
      actions.save(actions.createInstance({ uuid: "2", user_id: 3, created_unix: NOW + 899 }));
      await actions.persist();
      const [bucket] = await actions.all().filter(eq("user_id", 3)).groupByExpr(sub(field("created_unix"), mod(field("created_unix"), 900)), (a) => ({ n: a.count() }));
      expect(bucket!.key).toBeTypeOf("number");
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-6 · (same root cause as discourse-4 / mastodon-5 / redmine-8 / osticket-6 / zammad-7, still present)
  // On SQLite — Gitea's default database — any `patch`/`patchWhere` carrying a boolean throws "Provided value
  // cannot be bound to SQLite parameter 1". Gitea's two hottest boolean writes: SetIssueAsClosed's guarded
  // `UPDATE issue SET is_closed = true, closed_unix = ? WHERE id = ? AND is_closed = false` (every close/reopen/
  // merge) and deleteTimes' `UPDATE tracked_time SET deleted = true WHERE …`. The port uses read + save().
  // Confirmed as plain `it`s: "Provided value cannot be bound to SQLite parameter 1."
  it.fails("gitea-6: closing an issue with a guarded boolean patch throws [SQLite]", async () => {
    const orm = new RepositoryManager({ backend: (await open("SQLite"))! });
    const issues = orm.define({ name: "gt_issue", properties: { is_closed: boolean(), closed_unix: integer() } });
    issues.save(issues.createInstance({ uuid: "1", is_closed: false, closed_unix: 0 }));
    await issues.persist();
    const closed = await issues.patch("1", { is_closed: true, closed_unix: NOW }, { where: eq("is_closed", false) });
    expect(closed?.is_closed).toBe(true);
  });

  it.fails("gitea-6: deleteTimes' patchWhere({ deleted: true }) throws [SQLite]", async () => {
    const orm = new RepositoryManager({ backend: (await open("SQLite"))! });
    const times = orm.define({ name: "gt_tracked_time", properties: { issue_id: integer(), user_id: integer(), time: integer(), deleted: boolean() } });
    times.save(times.createInstance({ uuid: "1", issue_id: 1, user_id: 3, time: 3600, deleted: false }));
    await times.persist();
    expect(await times.patchWhere(and(eq("issue_id", 1), eq("user_id", 3), eq("deleted", false)), { deleted: true })).toBe(1);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-7 · Concurrent `orm.transaction()` calls are not isolated from each other on the batching engines
  // (reference, SQLite, IndexedDB, Mongo): the callback's `save()`/`remove()` calls go into the BACKEND's single
  // write queue, and the transaction ends with `backend.discardPending()` (on throw) or `backend.persist()` (on
  // success) — of the whole queue. So (a) a transaction that throws discards the writes another, still-running
  // transaction has queued; that one then resolves normally and commits nothing; and (b) a transaction that
  // succeeds commits another in-flight transaction's half-done writes, which stay even though that one then
  // throws. Separate RepositoryManagers over one backend (a manager per request) share the queue too. Postgres
  // and MySQL are right (each interactive transaction runs on its own connection) — control below.
  // RepositoryManager.transaction (src/repository/RepositoryManager.ts:284-297) + the per-backend queue.
  // Gitea is a web server: two requests at once — one creating an issue (NewIssue's transaction awaits several
  // reads), one whose transaction fails (a reaction or label refused) — and the issue, its index, counters and
  // comments silently vanish while the request reports success; or a half-applied failed request (e.g. index
  // bumped, issue never inserted) is committed by its neighbour. SQLite is Gitea's DEFAULT database.
  // README promises: "everything the callback queues commits together … or rolls back and re-throws — nothing is
  // persisted". Confirmed as plain `it`s: the diff shows `stored: []` where `[ "A" ]` was expected (a), and
  // `stored: [ "A", "B" ]` where `[ "B" ]` was expected (b); both transactions report the expected outcome.
  async function interleaved(backend: Backend, aFails: boolean): Promise<{ a: string; b: string; stored: string[] }> {
    const defineComments = (orm: RepositoryManager) => orm.define({ name: "gt_comment", properties: { issue_id: integer(), content: text() } });
    const orm = new RepositoryManager({ backend });
    const comments = defineComments(orm);
    await orm.ready();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => (releaseA = resolve));
    // request A: queues its comment, then awaits more work (Gitea's NewIssue reads milestone, labels, …)
    const a = orm.transaction(async (tx) => {
      const r = tx.repository<typeof comments>("gt_comment");
      r.save(r.createInstance({ uuid: "A", issue_id: 1, content: "from request A" }));
      await gateA;
      if (aFails) throw new Error("A fails");
    });
    // request B: queues its comment, then fails (or succeeds) while A is still running
    const b = orm.transaction(async (tx) => {
      const r = tx.repository<typeof comments>("gt_comment");
      r.save(r.createInstance({ uuid: "B", issue_id: 1, content: "from request B" }));
      if (!aFails) throw new Error("B fails");
    });
    const bOutcome = await b.then(() => "committed", () => "rolled back");
    releaseA();
    const aOutcome = await a.then(() => "committed", () => "rolled back");
    const stored = (await defineComments(new RepositoryManager({ backend })).all().list()).map((c) => c.uuid).sort();
    return { a: aOutcome, b: bOutcome, stored };
  }

  for (const engine of ["reference", "SQLite", "IndexedDB", "Mongo"]) {
    it(`gitea-7: a failing transaction discards a concurrent committed transaction's writes [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      expect(await interleaved(backend, false)).toEqual({ a: "committed", b: "rolled back", stored: ["A"] });
    });
  }

  for (const engine of ["reference", "SQLite"]) {
    it(`gitea-7: a committing transaction persists a concurrent failed transaction's writes [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      expect(await interleaved(backend, true)).toEqual({ a: "rolled back", b: "committed", stored: ["B"] });
    });
  }

  for (const engine of ["Postgres", "MySQL"]) {
    it(`gitea-7 (control): interleaved transactions are isolated [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      expect(await interleaved(backend, false)).toEqual({ a: "committed", b: "rolled back", stored: ["A"] });
      const again = await open(engine);
      expect(await interleaved(again!, true)).toEqual({ a: "rolled back", b: "committed", stored: ["B"] });
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-8 · (same root cause as wordpress-1 / redmine-6 / discourse-11 / zammad-1) Text ORDER BY follows the
  // live Postgres database collation (en_US.utf8) instead of code-unit order: GetOrgsCanCreateRepoByUserID's
  // `ORDER BY user.name` lists Alice's organizations "acme, Go-Gitea" on Postgres and "Go-Gitea, acme" on every
  // other engine — the "New Repository → Owner" dropdown and every `ORDER BY name` user/org/repo list (explore
  // pages, keyset cursors over names) differ by store. Confirmed as a plain `it`: "expected [ 'acme', 'Go-Gitea' ]
  // to deeply equal [ 'Go-Gitea', 'acme' ]".
  it.fails("gitea-8: organizations ordered by name follow the database collation [Postgres]", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const users = orm.define({ name: "gt_user", properties: { id: integer(), name: text(), type: integer() } });
    await orm.ready();
    users.save(users.createInstance({ uuid: "5", id: 5, name: "Go-Gitea", type: 1 }));
    users.save(users.createInstance({ uuid: "6", id: 6, name: "acme", type: 1 }));
    await users.persist();
    const names = (await users.all().filter(inList("id", [5, 6])).sort("name").list()).map((u) => u.name);
    expect(names).toEqual(["Go-Gitea", "acme"]);
  });
});

