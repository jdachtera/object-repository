/**
 * Bugs found while porting Nextcloud, kept as regression tests: each case asserts the correct behaviour.
 * Engine-specific cases open that engine directly and hold it to the in-memory reference.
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
// nextcloud-1 · MySQL accepts a uuid longer than 64 characters.
// Nextcloud's config and membership tables have composite primary keys — preferences (userid, appid,
// configkey), group_user (gid, uid), … — and the natural deterministic uuid is the key parts themselves.
// userid and configkey are VARCHAR(64) each (LDAP backends use 36-character UUIDs as uids), so the key easily
// passes 64 characters.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("nextcloud-1: a composite-key uuid over 64 characters is stored, as on the reference [MySQL]", async (ctx) => {
  await agrees("MySQL", () => ctx.skip(), async (backend) => {
    const { nc } = await emptyNextcloud(backend);
    const userid = "8f3a6f10-1d4c-4bde-9b3e-2a6d0e5c7f11"; // an LDAP entryUUID as Nextcloud uid
    const key = JSON.stringify([userid, "files_sharing", "default_accept"]);
    const write = await outcome(async () => {
      nc.preferences.save(nc.preferences.createInstance({ uuid: key, userid, appid: "files_sharing", configkey: "default_accept", configvalue: "yes" }));
      await nc.preferences.persist();
    });
    // read back through a query rather than `get(key)`, which could answer from the identity map
    const [stored] = await nc.preferences.all().filter(eq("userid", userid)).list();
    return { length: key.length, write, value: stored?.configvalue ?? null };
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-2 · A comparand of the wrong JSON type gets the reference's type-exact answer on every engine.
// Nextcloud mixes the two and lets the database coerce: SystemTagObjectMapper::haveTag() binds a string tag
// id to the INT column systemtagid; systemtag_object_mapping.objectid is a VARCHAR compared with
// filecache.fileid. A port that passes `eq("systemtagid", "1")` must not match on SQL and miss elsewhere.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "Postgres (pg-mem)", "Postgres", "MySQL"]) {
  it(`nextcloud-2: a string comparand on an integer column (and vice versa) matches type-exactly, as on the reference [${name}]`, async (ctx) => {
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
// nextcloud-3 · `upsert()` applies the properties' defaults to the row it inserts, on every engine.
// Cache::setExtensionValues inserts a filecache_extended row (creation_time / upload_time are NOT NULL
// DEFAULT 0) or updates it; ported as `upsert(eq("fileid", id), { set: { upload_time }, setOnInsert:
// { fileid } })`.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "Mongo"]) {
  it(`nextcloud-3: a row inserted by upsert() gets the property defaults [${name}]`, async (ctx) => {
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
// nextcloud-4 · Mongo's upsert accepts a field in both `set` and `setOnInsert` (`set` wins on insert).
// The natural setExtensionValues port spells the column defaults in setOnInsert and the changed value in
// set (`set: { upload_time }, setOnInsert: { fileid, creation_time: 0, upload_time: 0 }`).
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("nextcloud-4: upsert with a field in both set and setOnInsert applies the documented merge [Mongo]", async (ctx) => {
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
// nextcloud-5 · Live Postgres orders text in code-point order, as the other engines do.
// Group\Database::usersInGroup pages through members with `ORDER BY uid LIMIT/OFFSET`; uids are
// case-sensitive, so "Charlie" sorts before "alice".
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("nextcloud-5: usersInGroup ORDER BY uid pages as on the reference (code-point order) [Postgres]", async (ctx) => {
  await agrees("Postgres", () => ctx.skip(), async (backend) => {
    const { nc } = await nextcloud(backend);
    return (await nc.groupUser.all().filter(eq("gid", "staff")).sort("uid").slice(0, 2).list()).map((m) => m.uid);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-6 · `upsert(…, { setOnInsert: { uuid } })` keeps the caller's uuid on SQLite and Mongo.
// filecache_extended is 1:1 with filecache (PK fileid), so the port keys the row by the fileid and
// Cache::get's LEFT JOIN becomes `getMany(fileids)`.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "Mongo"]) {
  it(`nextcloud-6: setExtensionValues' upsert keeps the uuid given in setOnInsert [${name}]`, async (ctx) => {
    await agrees(name, () => ctx.skip(), async (backend) => {
      const { nc } = await emptyNextcloud(backend);
      await nc.filecacheExtended.upsert(eq("fileid", 5), { set: { upload_time: T }, setOnInsert: { uuid: "5", fileid: 5, creation_time: 0 } });
      return (await nc.filecacheExtended.getMany(["5"])).map((r) => [r.fileid, r.upload_time]);
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-7 · `orm.transaction` is atomic on Mongo. Cache::moveFromCache rewrites the descendants'
// paths and updates the folder row in one transaction; when the target path already exists, the folder's
// update violates UNIQUE (storage, path_hash) and the children must stay where they were. (pg-mem does not
// roll back a failed transaction, so it is not part of this case.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("nextcloud-7: a failed moveFromCache transaction rolls back the whole subtree [Mongo]", async (ctx) => {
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
// nextcloud-8 · `patch`/`patchWhere` with a boolean value works on SQLite. The files_sharing reminder job
// runs `UPDATE share SET reminder_sent = true WHERE id = ?`.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("nextcloud-8: patchWhere setting a boolean column writes it [SQLite]", async (ctx) => {
  await agrees("SQLite", () => ctx.skip(), async (backend) => {
    const { nc } = await nextcloud(backend);
    const changed = await outcome(() => nc.share.patchWhere(and(eq("share_type", 0), eq("id", 1)), { reminder_sent: true }));
    return { changed, reminded: (await nc.share.all().filter(eq("reminder_sent", true)).list()).map((s) => s.id) };
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// nextcloud-9 · `groupBy` on an integer column returns numeric keys on live Postgres.
// CacheQueryBuilder::selectTagUsage counts files per tag (`GROUP BY systemtag.id`).
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("nextcloud-9: groupBy over an integer column returns number keys [Postgres]", async (ctx) => {
  await agrees("Postgres", () => ctx.skip(), async (backend) => {
    const { nc } = await nextcloud(backend);
    const usage = await nc.systemtagObjectMapping.all().filter(eq("objecttype", "files")).groupBy("systemtagid", (a) => ({ files: a.count() }));
    return usage.map((g) => [g.key, g.files]).sort((a, b) => Number(a[0]) - Number(b[0]));
  });
});
