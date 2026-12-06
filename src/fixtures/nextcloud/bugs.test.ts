/**
 * Bugs found while porting Nextcloud (see README.md). Each is a minimal reproduction written as
 * `it.fails`, asserting the CORRECT behaviour — the file stays green while the bug exists and turns red
 * once it is fixed (then flip it to `it`). Engine-specific bugs open that engine directly and hold it to
 * the in-memory reference. Every reproduction was run once as a plain `it`; the comment above it quotes
 * how it failed.
 *
 * nextcloud-1 … nextcloud-4 are new. nextcloud-5 … nextcloud-9 were reported by earlier fixtures and are
 * re-confirmed here in the Nextcloud code path that hits them.
 */
import { expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { and, eq, gt, inList, isNull, startsWith } from "../../expressions/builders.ts";
import { useEngines } from "../../testing/engines.testutil.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { defineNextcloudModels, md5 } from "./models.ts";
import { nextcloud, emptyNextcloud, T } from "./seed.ts";
import { moveEntry, isUniqueViolation } from "./services.ts";

const engines = useEngines("nc_");

type Scenario = (backend: Backend) => Promise<unknown>;

/** The named engine, fresh and empty; skips the case when it isn't reachable. */
async function open(name: string, skip: () => void): Promise<Backend> {
  const engine = engines.list.find((e) => e.name === name);
  if (!engine) throw new Error(`no engine named ${name}`);
  const backend = await engine.open();
  if (!backend) skip();
  return backend!;
}

/** Run `scenario` on the reference and on `name`, and require they agree. */
async function agrees(name: string, skip: () => void, scenario: Scenario): Promise<void> {
  const expected = await scenario(engines.reference());
  const backend = await open(name, skip);
  try {
    expect(await scenario(backend)).toEqual(expected);
  } finally {
    (backend as Partial<{ close(): void }>).close?.();
  }
}

const outcome = async (write: () => Promise<unknown>): Promise<string> => {
  try {
    await write();
    return "ok";
  } catch (error) {
    return isUniqueViolation(error) ? "unique violation" : `error: ${String((error as Error).message).slice(0, 70)}`;
  }
};

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-1 (NEW) · MySQL refuses a uuid longer than 64 characters.
// Nextcloud's config and membership tables have composite primary keys — preferences (userid,
// appid, configkey), appconfig (appid, configkey), group_user (gid, uid), systemtag_object_mapping
// (objecttype, objectid, systemtagid). The README invites a deterministic uuid ("you may set it
// yourself, e.g. a deterministic key"), and the natural one is the key parts themselves. userid and
// configkey are VARCHAR(64) each in Nextcloud (LDAP/SAML backends use 36-character UUIDs as uids), so
// the key easily passes 64 characters. The MySQL dialect declares the uuid column `varchar(64)`
// ("a 32-char uuid PK", dialect.ts MYSQL_TYPES.uuid) and strict mode rejects the row; every other engine
// stores it. Nothing documents a length limit, and createInstance accepts any non-empty string.
// Plain-`it` run: write "error: Data too long for column 'uuid' at row 1", value null (reference: "ok", "yes").
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("nextcloud-1: a composite-key uuid over 64 characters is refused by MySQL only [MySQL]", async (ctx) => {
  await agrees("MySQL", () => ctx.skip(), async (backend) => {
    const { nc } = await emptyNextcloud(backend);
    const userid = "8f3a6f10-1d4c-4bde-9b3e-2a6d0e5c7f11"; // an LDAP entryUUID as Nextcloud uid
    const key = JSON.stringify([userid, "files_sharing", "default_accept"]);
    const write = await outcome(async () => {
      nc.preferences.save(nc.preferences.createInstance({ uuid: key, userid, appid: "files_sharing", configkey: "default_accept", configvalue: "yes" }));
      await nc.preferences.persist();
    });
    // read back through a query: `get(key)` would answer from the identity map, which keeps the
    // never-stored instance after the failed flush (recurring: mastodon-11, magento)
    const [stored] = await nc.preferences.all().filter(eq("userid", userid)).list();
    return { length: key.length, write, value: stored?.configvalue ?? null };
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-2 (NEW) · A comparand of the wrong JSON type matches differently on every engine.
// Nextcloud mixes the two on purpose and lets the database coerce: SystemTagObjectMapper::haveTag()
// binds a *string* tag id to the INT column systemtagid (ISystemTag ids are strings), share.item_source
// is a VARCHAR holding the file id that the code writes from an int, systemtag_object_mapping.objectid
// is a VARCHAR compared with filecache.fileid. A port that passes the id as it gets it —
// `eq("systemtagid", tagId)` with tagId "1" — is accepted by `filter()` (only `where()` is typed), and
// then:
//   reference, IndexedDB, Mongo: type-exact → no row;
//   Postgres / pg-mem: the parameter is cast to the column type → '1' = 1 matches, 12 = '12' matches;
//   MySQL: numeric coercion → also '012' = 12 matches;
//   SQLite: equality stays type-exact, but `gt(text, 9)` matches every string (TEXT sorts after INTEGER).
// ARCHITECTURE.md §11: "A backend can change a query's performance, never its result." The property
// knows its type, so the comparand could be validated/encoded like patch values are (or rejected).
// Plain-`it` runs: Postgres/pg-mem received intEqString [1], textEqNumber [1], textInNumbers [1];
// MySQL additionally textEqNumber [1, 2] and textGtNumber [1, 2]; SQLite received textGtNumber [1, 2];
// the reference returns [] for all four.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "Postgres (pg-mem)", "Postgres", "MySQL"]) {
  it.fails(`nextcloud-2: a string comparand on an integer column (and vice versa) is coerced here, type-exact on the reference [${name}]`, async (ctx) => {
    await agrees(name, () => ctx.skip(), async (backend) => {
      const { nc } = await emptyNextcloud(backend);
      nc.systemtagObjectMapping.save(nc.systemtagObjectMapping.createInstance({ uuid: "a", objecttype: "files", objectid: "12", systemtagid: 1 }));
      nc.systemtagObjectMapping.save(nc.systemtagObjectMapping.createInstance({ uuid: "b", objecttype: "files", objectid: "012", systemtagid: 2 }));
      await nc.systemtagObjectMapping.persist();
      const tags = async (where: ReturnType<typeof eq>) => (await nc.systemtagObjectMapping.all().filter(where).sort("systemtagid").list()).map((r) => r.systemtagid);
      return {
        intEqString: await tags(eq("systemtagid", "1")), // haveTag($objIds, 'files', '1')
        textEqNumber: await tags(eq("objectid", 12)), // objectid = fileid (int)
        textInNumbers: await tags(inList("objectid", [12])),
        textGtNumber: await tags(gt("objectid", 9))
      };
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-3 (NEW) · `upsert()` inserts without the properties' defaults on SQLite and Mongo.
// Cache::setExtensionValues inserts a filecache_extended row (creation_time / upload_time are NOT
// NULL DEFAULT 0) or updates it. Ported as `upsert(eq("fileid", id), { set: { upload_time },
// setOnInsert: { fileid } })`, the reference and the read-then-write engines (IndexedDB, Postgres,
// MySQL) insert through createInstance, which applies `integer({ default: 0 })`; the native upsert path
// (Repository.upsert → encodeFields(setOnInsert) + encodeFields(set)) skips defaults, so on SQLite and
// Mongo the new row has no creation_time at all — `isNull("creation_time")` matches it, a
// `creation_time >= x` search (SearchBuilder supports creation_time comparisons) treats it as NULL.
// Plain-`it` run: received `creation_time: undefined` / isNull [5], expected 0 / [].
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "Mongo"]) {
  it.fails(`nextcloud-3: a row inserted by upsert() lacks the property defaults [${name}]`, async (ctx) => {
    await agrees(name, () => ctx.skip(), async (backend) => {
      const { nc } = await emptyNextcloud(backend);
      await nc.filecacheExtended.upsert(eq("fileid", 5), { set: { upload_time: T }, setOnInsert: { fileid: 5 } });
      const [row] = await nc.filecacheExtended.all().filter(eq("fileid", 5)).list();
      return {
        creation_time: row?.creation_time,
        nullCreationTime: (await nc.filecacheExtended.all().filter(isNull("creation_time")).list()).map((r) => r.fileid)
      };
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-4 (NEW) · Mongo's upsert fails when a field is in both `set` and `setOnInsert`.
// Repository.upsert documents "otherwise a new record is created from setOnInsert + set" — on insert
// `set` wins, on update only `set` applies. The natural setExtensionValues port spells the column
// defaults in setOnInsert and the changed value in set (`set: { upload_time }, setOnInsert: { fileid,
// creation_time: 0, upload_time: 0 }`). Every engine does the documented merge; MongoBackend.upsert
// sends the field under both `$set` and `$setOnInsert`, which the server refuses.
// Plain-`it` run: "MongoServerError: Updating the path 'upload_time' would create a conflict at
// 'upload_time'".
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("nextcloud-4: upsert with a field in both set and setOnInsert throws [Mongo]", async (ctx) => {
  await agrees("Mongo", () => ctx.skip(), async (backend) => {
    const { nc } = await emptyNextcloud(backend);
    const setExtensionValues = (fileid: number, values: { upload_time: number }) =>
      nc.filecacheExtended.upsert(eq("fileid", fileid), { set: values, setOnInsert: { fileid, creation_time: 0, upload_time: 0 } });
    await setExtensionValues(8, { upload_time: T });
    await setExtensionValues(8, { upload_time: T + 1 });
    return (await nc.filecacheExtended.all().list()).map((r) => [r.fileid, r.creation_time, r.upload_time]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-5 (recurring: wordpress-1, redmine-6, zammad-1) · Live Postgres orders text by the
// database collation. Group\Database::searchInGroup / usersInGroup page through members with `ORDER BY
// uid LIMIT/OFFSET`; uids are case-sensitive ("Charlie" next to "alice"). The reference orders by UTF-16
// code unit ("Charlie" first); Postgres with lc_collate en_US.utf8 puts it third, so page 1 of the
// member list differs and OFFSET paging shows different users per engine. (Nextcloud itself inherits
// each database's collation; the library promises one order.)
// Plain-`it` run: expected [ "Charlie", "alice" ], received [ "alice", "bob" ].
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("nextcloud-5: usersInGroup ORDER BY uid pages differently on live Postgres [Postgres]", async (ctx) => {
  await agrees("Postgres", () => ctx.skip(), async (backend) => {
    const { nc } = await nextcloud(backend);
    return (await nc.groupUser.all().filter(eq("gid", "staff")).sort("uid").slice(0, 2).list()).map((m) => m.uid);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-6 (recurring: wordpress-5) · `upsert(…, { setOnInsert: { uuid } })` drops the uuid on
// SQLite and Mongo. filecache_extended is 1:1 with filecache (PK fileid), so the port keys the row by
// the fileid — and Cache::get's LEFT JOIN becomes `getMany(fileids)`. On the native-upsert engines the
// inserted row gets a generated uuid (`encodedInsert.uuid = this.generateId()`), and the stitch finds
// nothing. (app.test.ts works around it by joining on the fileid column.)
// Plain-`it` run: expected [ [ 5, 1765000000 ] ], received [].
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "Mongo"]) {
  it.fails(`nextcloud-6: setExtensionValues' upsert ignores the uuid given in setOnInsert [${name}]`, async (ctx) => {
    await agrees(name, () => ctx.skip(), async (backend) => {
      const { nc } = await emptyNextcloud(backend);
      await nc.filecacheExtended.upsert(eq("fileid", 5), { set: { upload_time: T }, setOnInsert: { uuid: "5", fileid: 5, creation_time: 0 } });
      return (await nc.filecacheExtended.getMany(["5"])).map((r) => [r.fileid, r.upload_time]);
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-7 (recurring: discourse-8, osticket-3, zammad-14) · `orm.transaction` is not atomic on
// Mongo. Cache::moveFromCache moves a folder: the descendants' paths are rewritten and the folder row
// itself updated, in one transaction. When the target path already exists, the folder's own update
// violates UNIQUE (storage, path_hash) and the transaction throws — on Mongo the children have already
// been moved under a folder that stayed where it was (paths "files/dst/a.txt" whose parent is
// "files/src"): a corrupted tree that the scanner then "repairs" by deleting entries. Every other engine
// rolls back. (pg-mem does not roll back either — a harness limitation, osticket README.)
// Plain-`it` run: children received "files/dst/a.txt", "files/dst/b.txt", expected "files/src/…".
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("nextcloud-7: a failed moveFromCache transaction leaves the subtree half-moved [Mongo]", async (ctx) => {
  await agrees("Mongo", () => ctx.skip(), async (backend) => {
    const { orm, nc } = await emptyNextcloud(backend);
    const put = (id: number, path: string, parent: number, folder: boolean) =>
      nc.filecache.save(nc.filecache.createInstance({ uuid: String(id), fileid: id, storage: 1, path, path_hash: md5(path), parent, name: path.split("/").pop()!, mimetype: folder ? 2 : 4, mimepart: folder ? 1 : 3 }));
    put(1, "files", -1, true);
    put(2, "files/src", 1, true);
    put(3, "files/src/a.txt", 2, false);
    put(4, "files/src/b.txt", 2, false);
    put(5, "files/dst", 1, true); // the move target exists already
    await nc.filecache.persist();
    const move = await outcome(() => moveEntry(orm, nc, 1, "files/src", "files/dst"));
    const fresh = defineNextcloudModels(new RepositoryManager({ backend }));
    return { move, children: (await fresh.filecache.all().filter(startsWith("path", "files/")).sort("fileid").list()).map((f) => f.path) };
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-8 (recurring: discourse-4, osticket-6, redmine-8, zammad-7) · `patch`/`patchWhere` with a
// boolean value throws on SQLite. share.reminder_sent and password_by_talk are BOOLEAN columns; the
// files_sharing reminder job runs `UPDATE share SET reminder_sent = true WHERE id = ?`.
// Plain-`it` run: "TypeError: Provided value cannot be bound to SQLite parameter 1."
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("nextcloud-8: patchWhere setting a boolean column throws [SQLite]", async (ctx) => {
  await agrees("SQLite", () => ctx.skip(), async (backend) => {
    const { nc } = await nextcloud(backend);
    const changed = await outcome(() => nc.share.patchWhere(and(eq("share_type", 0), eq("id", 1)), { reminder_sent: true }));
    return { changed, reminded: (await nc.share.all().filter(eq("reminder_sent", true)).list()).map((s) => s.id) };
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-9 (recurring: wordpress-6, zammad-5) · `groupBy` on an integer column returns string keys
// on live Postgres. CacheQueryBuilder::selectTagUsage counts files per tag (`GROUP BY systemtag.id`);
// the port's `groupBy("systemtagid")` yields `key: "1"` on Postgres and `1` elsewhere, so a
// `Map<number, count>` built from it misses every tag on Postgres only.
// Plain-`it` run: expected [ [ 1, 4 ], [ 2, 2 ], [ 3, 1 ] ], received keys "1", "2", "3".
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("nextcloud-9: groupBy over an integer column returns string keys [Postgres]", async (ctx) => {
  await agrees("Postgres", () => ctx.skip(), async (backend) => {
    const { nc } = await nextcloud(backend);
    const usage = await nc.systemtagObjectMapping.all().filter(eq("objecttype", "files")).groupBy("systemtagid", (a) => ({ files: a.count() }));
    return usage.map((g) => [g.key, g.files]).sort((a, b) => Number(a[0]) - Number(b[0]));
  });
});
