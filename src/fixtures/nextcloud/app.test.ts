/**
 * Nextcloud server's data layer on object-repository: representative operations taken from its query
 * code (nextcloud/server, commit in README.md), each labelled:
 *
 *   SUPPORTED — expressible with the public API; the test runs on every engine and must equal the
 *               in-memory reference.
 *   GAP       — not expressible (or only with a costly workaround); the test pins the workaround that
 *               works today and the comment says what is missing and what it costs.
 *
 * Bugs found on the way are reproduced in bugs.test.ts. The ported PHP methods live in services.ts.
 */
import { describe, expect, it } from "vitest";
import { newDb } from "pg-mem";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { PostgresBackend } from "../../backends/sql/PostgresBackend.ts";
import { UniqueConstraintError } from "../../backends/memory/InMemoryBackend.ts";
import { and, or, eq, neq, gt, lt, gte, inList, isNull, includesText, between } from "../../expressions/builders.ts";
import { field, concat, lit, lower, mod, div, sub } from "../../expressions/values.ts";
import { useEngines, onEveryEngine } from "../../testing/engines.testutil.ts";
import { md5, naturalKey, normalizePath, parentPath, minForTimeId, bigintKey, snowflake, nextId, ShareType, Permission, ConfigFlag, computeGid, type Nextcloud } from "./models.ts";
import { nextcloud, emptyNextcloud, MIME, T, LONG_OBJECT_STORE_ID, LONG_GROUP_NAME } from "./seed.ts";
import {
  storageNumericId,
  getId,
  getEntry,
  insertEntry,
  updateEntry,
  setExtensionValues,
  getFolderContentsById,
  getChildIds,
  propagateChange,
  calculateFolderSize,
  correctFolderSize,
  moveEntry,
  removeEntry,
  getSharedWithUser,
  getSharedWithGroups,
  getSharedWithUserByPath,
  deleteFromSelf,
  moveGroupShare,
  deleteShare,
  getAccessList,
  setAppValue,
  loadAppConfig,
  deleteApp,
  createUser,
  getUser,
  createGroup,
  addToGroup,
  getUserGroupIds,
  hasJob,
  addJob,
  getNextJob,
  DbLocking,
  LOCK_SHARED,
  LOCK_EXCLUSIVE,
  isUniqueViolation
} from "./services.ts";

const engines = useEngines("nc_");

const ids = <R extends { fileid: number }>(rows: R[]) => rows.map((r) => r.fileid);
const outcome = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
    return "ok";
  } catch (error) {
    return isUniqueViolation(error) ? "unique violation" : `error: ${(error as Error).message}`;
  }
};

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Files: storages and the file cache (lib/private/Files/Cache/{Storage,Cache,Propagator}.php)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

describe("file cache", () => {
  // SUPPORTED — Storage::__construct / getNumericId / adjustStorageId: get-or-create a storage by its
  // string id, md5'd when longer than 64 bytes; `storages_id_index` (UNIQUE id) refuses a duplicate.
  onEveryEngine(engines, "SUPPORTED storage get-or-create by string id (md5 when > 64 bytes)", async (backend) => {
    const { nc } = await nextcloud(backend);
    const alice = await storageNumericId(nc, "home::alice");
    const carol = await storageNumericId(nc, "home::carol");
    const carolAgain = await storageNumericId(nc, "home::carol");
    const longExisting = await storageNumericId(nc, LONG_OBJECT_STORE_ID);
    const longNew = await storageNumericId(nc, `${LONG_OBJECT_STORE_ID}-replica`);
    // a second process that inserts the same id under another numeric id is refused by the store
    const duplicate = await outcome(async () => {
      nc.storages.save(nc.storages.createInstance({ uuid: "99", id: "home::carol", numeric_id: 99 }));
      await nc.storages.persist();
    });
    const rows = (await nc.storages.all().sort("numeric_id").list()).map((s) => [s.numeric_id, s.id, s.available]);
    return { alice, carol, carolAgain, longExisting, longNew, duplicate, rows };
  });

  // SUPPORTED — Cache::insert / put / getId / getParentId with Cache::normalize (Unicode NFC, trim
  // slashes): parents resolved by path_hash, UNIQUE (storage, path_hash), a second insert of the same
  // path falls back to an update, case-twins ("ReadMe.md" next to "readme.md") are separate files,
  // NFD input finds the NFC entry, CJK/emoji/250-character names round-trip.
  onEveryEngine(engines, "SUPPORTED Cache::insert/put/getId — NFC, case-sensitive names, unique (storage, path_hash)", async (backend) => {
    const { nc } = await nextcloud(backend);
    const mime = { mimetype: MIME["text/markdown"], mimepart: MIME.text };
    const nfd = "files/Documents/Neuigkeiten über Ärzte.md".normalize("NFD");
    const neu = await insertEntry(nc, 1, `/${nfd}/`, { size: 10, mtime: T, ...mime });
    const twin = await insertEntry(nc, 1, "files/Documents/ReadMe.md", { size: 20, mtime: T, ...mime });
    const longName = `${"長".repeat(120)}${"😀".repeat(60)}.txt`; // 250 UTF-16 units, as Nextcloud's name column allows
    const long = await insertEntry(nc, 1, `files/日本語フォルダ/${longName}`, { size: 1, mtime: T, ...mime });
    // put() of an existing path: getId() finds it → update(); a raced insert hits the unique index → update
    const again = await insertEntry(nc, 1, "files/Documents/readme.md", { size: 333, mtime: T + 1, ...mime });
    const orphan = await outcome(() => insertEntry(nc, 1, "files/Missing/x.txt", { size: 1, mtime: T, ...mime }));
    const conflict = await outcome(async () => {
      const path = "files/Documents/README.md";
      nc.filecache.save(nc.filecache.createInstance({ uuid: "500", fileid: 500, storage: 1, path, path_hash: md5(path), parent: 3, name: "README.md" }));
      await nc.filecache.persist();
    });
    const sameNameOtherStorage = await insertEntry(nc, 2, "files/readme.md", { size: 5, mtime: T, ...mime });
    return {
      neu,
      nfcStored: (await getEntry(nc, 1, neu))?.path === normalizePath(nfd) && normalizePath(nfd) !== nfd,
      foundByNfd: await getId(nc, 1, nfd),
      foundByNfc: await getId(nc, 1, nfd.normalize("NFC")),
      twin,
      twins: (await nc.filecache.all().filter(and(eq("parent", 3), includesText("name", "readme", { caseInsensitive: true }))).sort("fileid").list()).map((f) => [f.fileid, f.name, f.size]),
      long: [long, (await getEntry(nc, 1, long))?.name === longName],
      again,
      orphan,
      conflict,
      sameNameOtherStorage,
      parentOfNew: (await getEntry(nc, 1, neu))?.parent
    };
  });

  // SUPPORTED — Cache::get (by path and by id) with selectFileCache()'s LEFT JOIN filecache_extended,
  // and getFolderContentsById with the mimetype filter ("image" → mimepart, "image/jpeg" → mimetype).
  onEveryEngine(engines, "SUPPORTED Cache::get + LEFT JOIN filecache_extended; getFolderContents with mime filter", async (backend) => {
    const { nc } = await nextcloud(backend);
    const byPath = await getEntry(nc, 1, "/files/Documents/Übersicht.md");
    const byId = await getEntry(nc, 1, 8);
    const noExtension = await getEntry(nc, 1, 5);
    const wrongStorage = await getEntry(nc, 2, 8);
    const photos = await getId(nc, 1, "files/Photos_2024");
    return {
      byPath: byPath && [byPath.fileid, byPath.mimetype, byPath.creation_time, byPath.upload_time],
      byId: byId && [byId.path, byId.size, byId.checksum, byId.metadata_etag, byId.upload_time],
      noExtension: noExtension && [noExtension.creation_time, noExtension.upload_time],
      wrongStorage,
      all: ids(await getFolderContentsById(nc, 1, photos)),
      images: ids(await getFolderContentsById(nc, 1, photos, { mimepart: MIME.image })),
      jpegs: ids(await getFolderContentsById(nc, 1, photos, { mimetype: MIME["image/jpeg"] })),
      folders: ids(await getFolderContentsById(nc, 1, photos, { mimetype: MIME.folder })),
      root: ids(await getFolderContentsById(nc, 1, 1))
    };
  });

  // SUPPORTED — Cache::update: `SET … WHERE fileid = ? AND storage = ? AND (k <> v OR k IS NULL …)`,
  // so an unchanged write touches nothing; patchWhere reports the rows actually changed.
  onEveryEngine(engines, "SUPPORTED Cache::update only when a value differs (neq OR IS NULL guard)", async (backend) => {
    const { nc } = await nextcloud(backend);
    const first = await updateEntry(nc, 1, 5, { size: 301, etag: "e5b" });
    const unchanged = await updateEntry(nc, 1, 5, { size: 301, etag: "e5b" });
    const nullColumn = await updateEntry(nc, 1, 5, { checksum: "MD5:abc" }); // checksum was NULL
    const nullAgain = await updateEntry(nc, 1, 5, { checksum: "MD5:abc" });
    const otherStorage = await updateEntry(nc, 2, 5, { size: 1 });
    const renamed = await updateEntry(nc, 1, 15, { path: "files/1000_done/Notes.TXT", name: "Notes.TXT" });
    const row = await getEntry(nc, 1, 5);
    return {
      first,
      unchanged,
      nullColumn,
      nullAgain,
      otherStorage,
      renamed,
      row: row && [row.size, row.etag, row.checksum],
      renamedFound: await getId(nc, 1, "files/1000_done/Notes.TXT"),
      oldGone: await getId(nc, 1, "files/1000_done/notes.txt")
    };
  });

  // SUPPORTED — Cache::setExtensionValues: insert the filecache_extended row, or update it when it
  // exists ("a failed insert in a transaction aborts the transaction on some platforms, so we can't
  // rely on that behavior to do an upsert" — the ORM's upsert does it). Read back by the fileid column.
  onEveryEngine(engines, "SUPPORTED Cache::setExtensionValues (1:1 extension row upsert)", async (backend) => {
    const { nc } = await nextcloud(backend);
    await setExtensionValues(nc, 5, { upload_time: T + 5 }); // insert
    await setExtensionValues(nc, 4, { metadata_etag: "m4" }); // update, keeps creation/upload time
    await setExtensionValues(nc, 4, { upload_time: T + 444 });
    const rows = await nc.filecacheExtended.all().sort("fileid").list();
    return rows.map((r) => [r.fileid, r.metadata_etag ?? null, r.creation_time, r.upload_time]);
  });

  // SUPPORTED — Propagator::propagateChange: one UPDATE over every parent of the changed path,
  // `mtime = GREATEST(mtime, :t)`, new etag, `size = CASE WHEN size > -1 THEN GREATEST(size + :diff, -1)
  // ELSE size END`, `WHERE storage = ? AND path_hash IN (…)` — GREATEST and CASE are `cond`/`cmp`
  // value expressions (computed server-side where the engine has a native set-update).
  onEveryEngine(engines, "SUPPORTED Propagator::propagateChange (GREATEST / CASE over path_hash IN parents)", async (backend) => {
    const { nc } = await nextcloud(backend);
    // a 1 KB edit of files/Documents/readme.md at T+250
    const changed = await propagateChange(nc, 1, "files/Documents/readme.md", T + 250, 1_024, "etagA");
    // a deletion inside a not-yet-sized folder (-1 stays -1), at a time older than the folder's mtime
    await propagateChange(nc, 1, "files/Photos_2024/Raw/DSC_9999.NEF", T - 999, -48_000_000, "etagB");
    // a shrink below zero clamps to -1 (GREATEST(size + diff, -1))
    await propagateChange(nc, 2, "files/Notes from bob.txt", T + 1, -10_000, "etagC");
    const rows = await nc.filecache.all().filter(inList("fileid", [1, 2, 3, 5, 7, 10, 21, 22])).sort("fileid").list();
    return { changed, rows: rows.map((r) => [r.fileid, r.mtime - T, r.size, r.etag]) };
  });

  // SUPPORTED — Cache::calculateFolderSize / correctFolderSize: SUM and MIN of the children's sizes
  // (a -1 child makes the folder -1; `ignoreUnknown` filters `size >= 0`), written back with update()
  // and propagated up to the root — sizes beyond 2^32 (a 5 GB photo) stay exact.
  onEveryEngine(engines, "SUPPORTED Cache::calculateFolderSize / correctFolderSize (SUM/MIN, bigint sizes)", async (backend) => {
    const { nc } = await nextcloud(backend);
    const before = await calculateFolderSize(nc, 1, "files/Photos_2024"); // Raw is still -1
    const ignoring = await calculateFolderSize(nc, 1, "files/Photos_2024", true);
    await updateEntry(nc, 1, 7, { size: -1 });
    await correctFolderSize(nc, 1, "files/Photos_2024/Raw");
    const empty = await insertEntry(nc, 1, "files/Empty", { size: -1, mtime: T, mimetype: MIME.folder, mimepart: MIME.httpd });
    const emptySize = await calculateFolderSize(nc, 1, "files/Empty");
    const sizes = await nc.filecache.all().filter(inList("fileid", [1, 2, 7, 10])).sort("fileid").list();
    return { before, ignoring, empty: [empty > 25, emptySize], sizes: sizes.map((r) => [r.fileid, r.size]) };
  });

  // SUPPORTED — Cache::getIncompleteChildrenCount (`COUNT(*) WHERE parent = ? AND size = -1`) and
  // Cache::getIncomplete (`WHERE size = -1 ORDER BY fileid DESC LIMIT 1`, the background scanner).
  onEveryEngine(engines, "SUPPORTED Cache::getIncomplete / getIncompleteChildrenCount", async (backend) => {
    const { nc } = await nextcloud(backend);
    const incomplete = async () =>
      (await nc.filecache.all().filter(and(eq("storage", 1), eq("size", -1))).sort("fileid", true).slice(0, 1).list())[0]?.path ?? false;
    const counts = [];
    for (const parent of [1, 2, 7, 3]) counts.push(await nc.filecache.all().filter(and(eq("parent", parent), eq("storage", 1), eq("size", -1))).count());
    const first = await incomplete();
    await updateEntry(nc, 1, 10, { size: 48_000_000 });
    const second = await incomplete();
    return { counts, first, second };
  });

  // SUPPORTED — Cache::getChildIds: `path LIKE escapeLikeParameter($path) . '/%'`. Folder names carry
  // LIKE metacharacters ("100%_done", "Photos_2024"); an unescaped LIKE would also match the decoy
  // "1000_done". startsWith() matches literally on every engine (on Postgres/MySQL that part is checked in
  // memory; see the partial push-down case).
  onEveryEngine(engines, "SUPPORTED Cache::getChildIds — path prefix with literal % and _", async (backend) => {
    const { nc } = await nextcloud(backend);
    return {
      percent: await getChildIds(nc, 1, "files/100%_done"),
      underscore: await getChildIds(nc, 1, "files/Photos_2024"),
      unicode: await getChildIds(nc, 1, "files/日本語フォルダ"),
      notAPrefixOfSiblings: await getChildIds(nc, 1, "files/Documents/readme"),
      root: (await getChildIds(nc, 1, "files")).length
    };
  });

  // GAP — Cache::moveFromCache. Nextcloud rewrites the whole subtree in one statement:
  //   UPDATE filecache SET path = CONCAT(:target, SUBSTRING(path, :len + 1)), path_hash = MD5(<same>)
  //   WHERE storage = ? AND fileid IN (:children)
  // The value language has concat() but no SUBSTRING / string length / MD5, so the new path can't be
  // computed by the store. Workaround pinned here: read every descendant, compute path + path_hash in
  // JS, save each one back in one transaction — O(subtree) rows over the wire twice instead of one
  // statement, and on write-batching engines (reference, SQLite, IndexedDB, Mongo) the reads inside the
  // transaction don't see the transaction's own writes.
  onEveryEngine(engines, "GAP Cache::moveFromCache — subtree path rewrite (no SUBSTRING/MD5 set-update)", async (backend) => {
    const { orm, nc } = await nextcloud(backend);
    const rewritten = await moveEntry(orm, nc, 1, "files/Photos_2024", "files/Documents/Fotos 2024");
    await moveEntry(orm, nc, 1, "files/Documents/readme.md", "files/readme (moved).md");
    // what the store *can* compute: the prefix half of the CONCAT, not the SUBSTRING/MD5 half
    const concatOnly = await nc.filecache
      .all()
      .filter(eq("fileid", 8))
      .select({ fileid: true, preview: concat(lit("files/Documents/Fotos 2024/"), field("name")) });
    const tree = await nc.filecache.all().filter(eq("storage", 1)).sort("fileid").list();
    const consistent = tree.every((f) => f.path_hash === md5(f.path) && (f.path === "" || f.name === f.path.split("/").pop()));
    return {
      rewritten,
      concatOnly,
      consistent,
      moved: tree.filter((f) => [7, 8, 9, 10, 11, 5].includes(f.fileid)).map((f) => [f.fileid, f.path, f.parent]),
      lookup: [await getId(nc, 1, "files/Documents/Fotos 2024/Raw/DSC_9999.NEF"), await getId(nc, 1, "files/Photos_2024/Raw/DSC_9999.NEF")]
    };
  });

  // SUPPORTED — Cache::remove + removeChildren: depth-first walk by `parent`, delete the children's
  // filecache_extended rows, then the filecache rows, in one transaction. (Delete-by-filter is missing —
  // every row is loaded and removed one by one; see the GAP on Storage::removeFileCacheEntries.)
  onEveryEngine(engines, "SUPPORTED Cache::remove (recursive folder delete, extension rows too)", async (backend) => {
    const { orm, nc } = await nextcloud(backend);
    const deleted = await removeEntry(orm, nc, 1, "files/Photos_2024");
    const single = await removeEntry(orm, nc, 1, "files/Documents/Übersicht.md");
    const missing = await removeEntry(orm, nc, 1, "files/does-not-exist");
    return {
      deleted,
      single,
      missing,
      left: ids(await nc.filecache.all().filter(eq("storage", 1)).sort("fileid").list()),
      extended: (await nc.filecacheExtended.all().list()).map((e) => e.fileid)
    };
  });

  // GAP — Storage::removeFileCacheEntries / cleanByMountId: `DELETE FROM filecache WHERE storage = ?
  // AND fileid IN (…)` in chunks of 1000 until nothing is left, then the storages and mounts rows, in
  // one transaction. `removeWhere` is refused inside a transaction on the batching engines, so every row
  // is fetched and removed individually. Pinned: the transaction works (and rolls back when the callback
  // throws, on every engine); the cost is one full read of the storage's file tree.
  onEveryEngine(engines, "GAP Storage::cleanByMountId — delete by filter in a transaction (load + remove each)", async (backend) => {
    const { orm, nc } = await nextcloud(backend);
    const cleanByMountId = async (mountId: number, failAfter = false) =>
      orm.transaction(async (tx) => {
        const mounts = tx.repository<Nextcloud["mounts"]>("nc_mounts");
        const storages = tx.repository<Nextcloud["storages"]>("nc_storages");
        const filecache = tx.repository<Nextcloud["filecache"]>("nc_filecache");
        const mountRows = await mounts.all().filter(eq("mount_id", mountId)).list();
        const storageIds = [...new Set(mountRows.map((m) => m.storage_id))];
        for (const f of await filecache.all().filter(inList("storage", storageIds)).list()) filecache.remove(f);
        for (const s of await storages.all().filter(inList("numeric_id", storageIds)).list()) storages.remove(s);
        for (const m of mountRows) mounts.remove(m);
        if (failAfter) throw new Error("storage backend went away");
        await mounts.persist();
      });
    const failed = await outcome(() => cleanByMountId(42, true));
    const afterFailure = [await nc.filecache.all().filter(eq("storage", 3)).count(), await nc.mounts.all().filter(eq("mount_id", 42)).count()];
    await cleanByMountId(42);
    return {
      failed,
      afterFailure,
      files: await nc.filecache.all().filter(eq("storage", 3)).count(),
      storages: (await nc.storages.all().sort("numeric_id").list()).map((s) => s.numeric_id),
      mounts: (await nc.mounts.all().sort("id").list()).map((m) => m.id)
    };
  });

  // SUPPORTED — file search (QuerySearchHelper / SearchBuilder): `name ILIKE '%term%'` (COMPARE_LIKE →
  // iLike), `mimetype LIKE 'image/%'` → `mimepart = id`, `mtime >= ?`, ORDER BY mtime DESC with fileid
  // as tiebreaker, LIMIT/OFFSET — plus the same order walked with keyset `page()`. ASCII case folding.
  onEveryEngine(engines, "SUPPORTED file search: ILIKE name + mimepart + mtime range, ORDER BY mtime DESC, paging", async (backend) => {
    const { nc } = await nextcloud(backend);
    const search = (where: ReturnType<typeof and>) => nc.filecache.all().filter(and(inList("storage", [1, 3]), where)).sort("mtime", true).sort("fileid", true);
    const byName = await search(includesText("name", "README", { caseInsensitive: true })).list();
    const images = search(and(eq("mimepart", MIME.image), gte("mtime", T + 100)));
    const pages = [await images.slice(0, 1).list(), await images.slice(1, 2).list(), await images.slice(2, 3).list()];
    const recent = search(and(neq("mimetype", MIME.folder), between("mtime", T + 50, T + 400)));
    const keyset: number[][] = [];
    let page = await recent.page({ limit: 3 });
    keyset.push(ids(page.items));
    while (page.hasMore) {
      page = await recent.page({ limit: 3, after: page.nextCursor });
      keyset.push(ids(page.items));
    }
    const offsetPaging: number[][] = [];
    const total = await recent.count();
    for (let o = 0; o < total; o += 3) offsetPaging.push(ids(await recent.slice(o, o + 3).list()));
    return {
      byName: byName.map((f) => [f.fileid, f.name]),
      pages: pages.map(ids),
      keyset,
      sameAsOffset: JSON.stringify(keyset) === JSON.stringify(offsetPaging),
      pdfs: ids(await search(includesText("name", ".PDF", { caseInsensitive: true })).list())
    };
  });

  // GAP — case-insensitive search beyond ASCII. Nextcloud's file and user search is ILIKE on Postgres
  // and a utf8mb4 collation on MySQL, so "übersicht" finds "Übersicht.md" and "jörg" finds "JÖRG". The
  // library folds ASCII only (documented), so `includesText(…, { caseInsensitive })` misses every
  // accented / Cyrillic / Greek capital. Workaround pinned: fetch the candidates and fold in JS — a
  // full read of the user's file tree per search (or an app-maintained lower-cased shadow column).
  onEveryEngine(engines, "GAP Unicode case-insensitive search (ILIKE) — ASCII-only folding", async (backend) => {
    const { nc } = await nextcloud(backend);
    const library = await nc.filecache.all().filter(and(eq("storage", 1), includesText("name", "übersicht", { caseInsensitive: true }))).list();
    const candidates = await nc.filecache.all().filter(eq("storage", 1)).sort("fileid").list();
    const folded = candidates.filter((f) => f.name.toLocaleLowerCase("und").includes("übersicht"));
    const groups = await nc.groups.all().filter(includesText("displayname", "ärzte", { caseInsensitive: true })).list();
    return { library: ids(library), workaround: ids(folded), candidatesRead: candidates.length, groups: groups.map((g) => g.gid) };
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Sharing (lib/private/Share20/DefaultShareProvider.php)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

describe("sharing", () => {
  // SUPPORTED — getSharedWith($uid, TYPE_USER, …): the polymorphic share row (share_with is a uid
  // because share_type = 0) LEFT JOIN filecache LEFT JOIN storages, as semi-joins; isAccessibleResult
  // drops a share whose file entry is gone (file_source 999) and one into the home trashbin; with a
  // limit it is ORDER BY s.id LIMIT/OFFSET.
  onEveryEngine(engines, "SUPPORTED getSharedWith(user) — share ⋈ filecache ⋈ storages, isAccessibleResult, paging", async (backend) => {
    const { nc } = await nextcloud(backend);
    const forBob = await getSharedWithUser(nc, "bob");
    const forCharlie = await getSharedWithUser(nc, "Charlie");
    const forAlice = await getSharedWithUser(nc, "alice");
    const page1 = await getSharedWithUser(nc, "bob", 1, 0);
    const page2 = await getSharedWithUser(nc, "bob", 1, 1);
    return {
      bob: forBob.map((s) => [s.id, s.file_target, s.path]).sort(),
      charlie: forCharlie.map((s) => s.id),
      alicePending: forAlice.map((s) => [s.id, s.accepted, s.uid_owner]),
      pages: [page1.map((s) => s.id), page2.map((s) => s.id)]
    };
  });

  // SUPPORTED — getSharedWith($uid, TYPE_GROUP) + resolveGroupShares: the user's groups from group_user
  // (many-to-many), the GROUP shares with any of them, then the USERGROUP children (share_type 2,
  // parent = the group share) override permissions / status / target for that one user.
  onEveryEngine(engines, "SUPPORTED getSharedWith(group) — group_user membership, USERGROUP overrides", async (backend) => {
    const { nc } = await nextcloud(backend);
    const view = async (uid: string) => (await getSharedWithGroups(nc, uid)).map((s) => [s.id, s.share_with, s.file_target, s.permissions, s.accepted]);
    return { bob: await view("bob"), jorg: await view("jörg"), zoe: await view("zoe"), nobody: await view("ghost") };
  });

  // SUPPORTED — deleteFromSelf / move / restore for a group share: the first per-user change inserts a
  // USERGROUP row (permissions 0 to hide the share, or a new file_target), later ones update it.
  onEveryEngine(engines, "SUPPORTED group share deleteFromSelf / move / restore via USERGROUP rows", async (backend) => {
    const { nc } = await nextcloud(backend);
    const groupShare = (await nc.share.get("2"))!;
    await deleteFromSelf(nc, groupShare, "Charlie"); // no override yet → insert with permissions 0
    await deleteFromSelf(nc, groupShare, "bob"); // existing override → permissions 0
    await moveGroupShare(nc, groupShare, "jörg", "/Bilder/2024");
    await moveGroupShare(nc, groupShare, "bob", "/Photos (staff)");
    // restore(): copy the group share's permissions back onto the recipient's USERGROUP row
    await nc.share.patchWhere(and(eq("parent", 2), eq("share_type", ShareType.USERGROUP), eq("share_with", "bob")), { permissions: groupShare.permissions });
    const children = await nc.share.all().filter(and(eq("parent", 2), eq("share_type", ShareType.USERGROUP))).sort("id").list();
    return {
      children: children.map((c) => [c.share_with, c.permissions, c.file_target, c.accepted]),
      charlieSees: (await getSharedWithGroups(nc, "Charlie")).map((s) => [s.id, s.permissions]),
      newIds: children.map((c) => c.id).sort((a, b) => a - b)
    };
  });

  // SUPPORTED — getSharedWithByPath(forChildren): `file_target LIKE escapeLike($path) . '/_%'` (a
  // prefix plus at least one more character) and the non-child variant `file_target = $path`.
  onEveryEngine(engines, "SUPPORTED getSharedWithByPath — file_target prefix '/_%' and exact", async (backend) => {
    const { nc } = await nextcloud(backend);
    const s = async (uid: string, path: string, children: boolean) => (await getSharedWithUserByPath(nc, uid, path, children)).map((r) => r.id);
    return {
      jorgChildren: await s("jörg", "/Photos_2024", true),
      jorgExact: await s("jörg", "/Photos_2024", false),
      bobRoot: await s("bob", "", true),
      bobDocs: await s("bob", "/Documents", false),
      noLooseMatch: await s("jörg", "/Photos", true)
    };
  });

  // SUPPORTED — getAccessList($nodes, $currentAccess): share_type IN, file_source IN, item_type IN and
  // `(share_type <> USER AND share_type <> USERGROUP) OR accepted = 1`; groups expanded through
  // group_user; with currentAccess the USERGROUP exceptions replace their parent and the shallowest
  // file_target wins (filterSharesOfUser).
  onEveryEngine(engines, "SUPPORTED getAccessList — composite OR, group expansion, exceptions", async (backend) => {
    const { nc } = await nextcloud(backend);
    await deleteFromSelf(nc, (await nc.share.get("2"))!, "Charlie");
    return {
      photos: await getAccessList(nc, [7, 8], false),
      photosCurrent: await getAccessList(nc, [7, 8], true),
      notes: await getAccessList(nc, [23], true), // bob → alice is still pending; the link makes it public
      doc: await getAccessList(nc, [4], false)
    };
  });

  // SUPPORTED — delete (`WHERE id = ? OR parent = ?` for a group share), groupDeleted (two steps:
  // USERGROUP children of the group's shares, then the group shares) and userDeleted(TYPE_USER)
  // (`share_type = 0 AND (uid_owner = ? OR share_with = ?)`).
  onEveryEngine(engines, "SUPPORTED share delete with children, groupDeleted, userDeleted", async (backend) => {
    const { nc } = await nextcloud(backend);
    await moveGroupShare(nc, (await nc.share.get("9"))!, "zoe", "/Notes for zoe.md");
    const deletedGroupShare = await deleteShare(nc, (await nc.share.get("2"))!);
    // groupDeleted("Ärzte")
    const groupShares = await nc.share.all().filter(and(eq("share_type", ShareType.GROUP), eq("share_with", "Ärzte"))).list();
    const children = await nc.share.all().filter(and(eq("share_type", ShareType.USERGROUP), inList("parent", groupShares.map((s) => s.id)))).list();
    for (const row of [...children, ...groupShares]) nc.share.remove(row);
    await nc.share.persist();
    // userDeleted("bob", TYPE_USER)
    const bobs = await nc.share.all().filter(and(eq("share_type", ShareType.USER), or(eq("uid_owner", "bob"), eq("share_with", "bob")))).list();
    for (const row of bobs) nc.share.remove(row);
    await nc.share.persist();
    return {
      deletedGroupShare,
      groupDeleted: [...children, ...groupShares].map((s) => s.id).sort((a, b) => a - b),
      userDeleted: bobs.map((s) => s.id).sort((a, b) => a - b),
      left: (await nc.share.all().sort("id").list()).map((s) => s.id)
    };
  });

  // SUPPORTED — getShareByToken (`share_type = 3 AND token = ?`), link expiry (a `datetime` column:
  // `expiration < now`, NULL = never expires), the JSON attributes blob, a long note with emoji.
  onEveryEngine(engines, "SUPPORTED link shares: token lookup, expiration ranges with NULL, attributes JSON", async (backend) => {
    const { nc } = await nextcloud(backend);
    const byToken = async (token: string) => (await nc.share.all().filter(and(eq("share_type", ShareType.LINK), eq("token", token), inList("item_type", ["file", "folder"]))).list())[0] ?? null;
    const now = new Date("2026-06-01T00:00:00Z").getTime();
    const link = await byToken("Kq9Hh2NbYw7cRe3");
    const other = await byToken("aXbY9");
    return {
      link: link && [link.id, link.label, link.attributes, link.expiration?.toISOString()],
      other: other && [other.id, other.hide_download, other.password !== undefined, other.note, other.expiration ?? null],
      caseMatters: await byToken("kq9hh2nbyw7cre3"),
      expired: (await nc.share.all().filter(and(eq("share_type", ShareType.LINK), lt("expiration", now))).list()).map((s) => s.id),
      neverExpires: (await nc.share.all().filter(and(eq("share_type", ShareType.LINK), isNull("expiration"))).sort("id").list()).map((s) => s.id),
      stillValid: (await nc.share.all().filter(and(eq("share_type", ShareType.LINK), or(isNull("expiration"), gte("expiration", now)))).sort("id").list()).map((s) => s.id)
    };
  });

  // GAP — permission and flag bitmasks. Share permissions are a bitmask (READ 1 … SHARE 16) and
  // UserConfig searches `(flags & FLAG_INDEXED) <> FLAG_INDEXED`; the value language has no bitwise AND.
  // Workaround pinned: enumerate the values that have the bit (`inList`, 16 of 32 for a share
  // permission) — fine for 5-bit masks, unworkable for wide ones. (`mod(field, 2^(k+1)) >= 2^k` also
  // works.)
  onEveryEngine(engines, "GAP bitmask filters (permissions & SHARE, flags & INDEXED) — enumerated values", async (backend) => {
    const { nc } = await nextcloud(backend);
    const withBit = (bit: number, width: number) => Array.from({ length: 1 << width }, (_, v) => v).filter((v) => (v & bit) === bit);
    const resharable = await nc.share.all().filter(inList("permissions", withBit(Permission.SHARE, 5))).sort("id").list();
    const notIndexed = await nc.preferences.all().filter(and(eq("appid", "settings"), eq("configkey", "email"), inList("flags", withBit(0, 2).filter((v) => (v & ConfigFlag.INDEXED) === 0)))).list();
    return { resharable: resharable.map((s) => s.id), notIndexed: notIndexed.map((p) => p.userid).sort(), listSize: withBit(Permission.SHARE, 5).length };
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// App and user configuration (lib/private/AppConfig.php, lib/private/Config/UserConfig.php)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

describe("configuration", () => {
  // SUPPORTED — AppConfig with its composite PK (appid, configkey) as a deterministic uuid: set (insert
  // or update value/lazy/type, refusing a type change unless the stored type is MIXED, keeping
  // SENSITIVE), loadConfig(lazy: false) = `WHERE lazy = 0`, the lazy-only load, getApps (sorted
  // distinct appids), deleteKey, deleteApp, and a configkey of the full 64 characters.
  onEveryEngine(engines, "SUPPORTED AppConfig set/load(lazy)/getApps/deleteKey/deleteApp on a composite key", async (backend) => {
    const { nc } = await nextcloud(backend);
    const results = [
      await setAppValue(nc, "files", "default_quota", "7 GB", 4), // update
      await setAppValue(nc, "files", "default_quota", "7 GB", 4), // unchanged → false
      await setAppValue(nc, "core", "installedat", "1700000001", 8), // stored MIXED → may become INT
      await outcome(() => setAppValue(nc, "theming", "name", "42", 8)), // STRING → INT refused
      await setAppValue(nc, "mail", "smtp_password", "hunter3", 4, true), // keeps SENSITIVE
      await setAppValue(nc, "spreed", "x".repeat(64), "1", 4) // new app, 64-character key
    ];
    const fast = await loadAppConfig(nc, false);
    const lazy = await loadAppConfig(nc, true);
    const apps = [...new Set((await nc.appconfig.all().list()).map((r) => r.appid))].sort();
    const distinct = (await nc.appconfig.all().distinct("appid")).sort();
    const removedKey = await nc.appconfig.get(naturalKey("theming", "name"));
    if (removedKey) {
      nc.appconfig.remove(removedKey);
      await nc.appconfig.persist();
    }
    const deleted = await deleteApp(nc, "core");
    return {
      results,
      fast,
      lazy,
      apps,
      distinctAgrees: JSON.stringify(apps) === JSON.stringify(distinct),
      sensitive: (await nc.appconfig.get(naturalKey("mail", "smtp_password")))?.type,
      deleted,
      remainingApps: [...new Set((await nc.appconfig.all().list()).map((r) => r.appid))].sort()
    };
  });

  // SUPPORTED — UserConfig::searchUsersByValueString($app, $key, $value, caseInsensitive: true):
  //   WHERE appid = ? AND configkey = ? AND (LOWER(indexed) = LOWER(?) OR
  //         ((flags & FLAG_INDEXED) <> FLAG_INDEXED AND LOWER(configvalue) = LOWER(?)))
  // `lower()` folds both sides in the database; the flag bit is `floor(flags / 2) mod 2` (no bitwise AND):
  // `mod(div(sub(flags, mod(flags, 2)), 2), 2)`. `lower()` folds ASCII only, where PHP's `mb_strtolower`
  // folds Unicode: fine for e-mail addresses, not for arbitrary values.
  // getValuesByUsers (userid IN chunks of 50) and getUserIds (GROUP BY userid) are SUPPORTED.
  onEveryEngine(engines, "SUPPORTED UserConfig search by value, case-insensitive (lower()), getValuesByUsers, getUserIds", async (backend) => {
    const { nc } = await nextcloud(backend);
    const indexedBit = mod(div(sub(field("flags"), mod(field("flags"), ConfigFlag.INDEXED)), ConfigFlag.INDEXED), 2);
    const search = async (value: string) => {
      const v = value.toLowerCase();
      const matches = or(eq(lower(field("indexed")), v), and(eq(indexedBit, 0), eq(lower(field("configvalue")), v)));
      return (await nc.preferences.all().filter(and(eq("appid", "settings"), eq("configkey", "email"), matches)).list()).map((r) => r.userid).sort();
    };
    const userIds = ["alice", "bob", "Charlie", "nobody"];
    const values: Record<string, string> = {};
    for (let i = 0; i < userIds.length; i += 50) {
      const chunk = userIds.slice(i, i + 50);
      for (const r of await nc.preferences.all().filter(and(eq("appid", "settings"), eq("configkey", "email"), inList("userid", chunk))).list()) values[r.userid] = r.configvalue!;
    }
    return {
      bob: await search("bob@example.com"),
      charlie: await search("CHARLIE@example.com"),
      exactPushdown: (await nc.preferences.all().filter(and(eq("appid", "settings"), eq("configkey", "email"), eq("indexed", "bob@example.com"))).list()).length,
      values: Object.entries(values).sort(),
      loginUsers: (await nc.preferences.all().filter(eq("appid", "login")).groupBy("userid", (a) => ({ n: a.count() }))).map((g) => g.key).sort()
    };
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Users and groups (lib/private/User/Database.php, lib/private/Group/Database.php, User/Manager.php)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

describe("users and groups", () => {
  // SUPPORTED — createUser / getUser / userExists: uid is case-sensitive, logins are not
  // (`uid_lower = mb_strtolower(?)`); the unique uid_lower index refuses "ALICE" next to "alice";
  // Unicode lower-casing ("JÖRG") is done by the app, exactly as Nextcloud's mb_strtolower.
  onEveryEngine(engines, "SUPPORTED createUser/getUser — case-insensitive login via uid_lower", async (backend) => {
    const { nc } = await nextcloud(backend);
    const created = [await createUser(nc, "dave", "Dave"), await createUser(nc, "ALICE", "Impostor"), await createUser(nc, "dave", "Dave 2")];
    const raced = await outcome(async () => {
      nc.users.save(nc.users.createInstance({ uid: "Dave", uid_lower: "dave", displayname: "x", displayname_lower: "x" }));
      await nc.users.persist();
    });
    const lookups = [];
    for (const login of ["alice", "ALICE", "charlie", "JÖRG", "Jörg", "nobody"]) lookups.push((await getUser(nc, login))?.uid ?? null);
    return { created, raced, lookups, count: await nc.users.all().count(), alice: (await getUser(nc, "alice"))?.displayname };
  });

  // GAP — User\Database::getDisplayNames($search): `uid ILIKE ? OR displayname ILIKE ? OR (email pref)
  // ILIKE ?` (LEFT JOIN preferences) `ORDER BY LOWER(displayname), uid_lower LIMIT/OFFSET`, and
  // User\Manager::getLastLoggedInUsers: `ORDER BY configvalue DESC, LOWER(userid)`. getLastLoggedInUsers is
  // SUPPORTED: `sort(lower(field("userid")))`. getDisplayNames stays a GAP: Nextcloud lower-cases display
  // names with `mb_strtolower` (Unicode) and `lower()` folds ASCII only, so the port keeps its
  // app-maintained `displayname_lower` shadow column (every display-name write must update it); the email
  // match is a semi-join.
  onEveryEngine(engines, "GAP getDisplayNames (Unicode LOWER via a shadow column) / SUPPORTED getLastLoggedInUsers ORDER BY lower()", async (backend) => {
    const { nc } = await nextcloud(backend);
    const getDisplayNames = async (search: string, limit: number, offset: number) => {
      const byEmail = (await nc.preferences.all().filter(and(eq("appid", "settings"), eq("configkey", "email"), includesText("configvalue", search, { caseInsensitive: true }))).list()).map((p) => p.userid);
      return (
        await nc.users
          .all()
          .filter(or(includesText("uid", search, { caseInsensitive: true }), includesText("displayname", search, { caseInsensitive: true }), inList("uid", byEmail)))
          .sort("displayname_lower")
          .sort("uid_lower")
          .slice(offset, offset + limit)
          .list()
      ).map((u) => [u.uid, u.displayname]);
    };
    const lastLoggedIn = await nc.preferences.all().filter(and(eq("appid", "login"), eq("configkey", "lastLogin"))).sort("configvalue", true).sort(lower(field("userid"))).slice(0, 3).list();
    return {
      all: await getDisplayNames("", 10, 0),
      example: await getDisplayNames("EXAMPLE", 2, 0),
      examplePage2: await getDisplayNames("EXAMPLE", 2, 2),
      r: await getDisplayNames("r", 10, 0),
      lastLoggedIn: lastLoggedIn.map((p) => p.userid)
    };
  });

  // SUPPORTED — groups: createGroup (UNIQUE gid; a duplicate insert → null; a display name longer than
  // 64 characters gets a sha256 gid), addToGroup on the composite key (gid, uid) — idempotent —,
  // removeFromGroup, getUserGroups, usersInGroup `ORDER BY uid LIMIT/OFFSET`, countUsersInGroup with
  // `uid LIKE %search%`, and countDisabledInGroup = COUNT(DISTINCT uid) over preferences ⋈ group_user
  // (a semi-join + countDistinct).
  onEveryEngine(engines, "SUPPORTED groups: create/add/remove/list/count, COUNT(DISTINCT) over a semi-join", async (backend) => {
    const { nc } = await nextcloud(backend);
    const created = [await createGroup(nc, "editors", "Editors"), await createGroup(nc, "staff", "Staff again"), await createGroup(nc, computeGid(`${LONG_GROUP_NAME} II`), `${LONG_GROUP_NAME} II`)];
    const added = [await addToGroup(nc, "zoe", "editors"), await addToGroup(nc, "zoe", "editors"), await addToGroup(nc, "jörg", "editors")];
    const removed = await nc.groupUser.get(naturalKey("staff", "Charlie"));
    if (removed) {
      nc.groupUser.remove(removed);
      await nc.groupUser.persist();
    }
    const usersInGroup = async (gid: string, limit: number, offset: number) => (await nc.groupUser.all().filter(eq("gid", gid)).sort("uid").slice(offset, offset + limit).list()).map((m) => m.uid);
    const countDisabledInGroup = async (gid: string) => {
      const members = (await nc.groupUser.all().filter(eq("gid", gid)).list()).map((m) => m.uid);
      const { n } = await nc.preferences.all().filter(and(eq("appid", "core"), eq("configkey", "enabled"), eq("configvalue", "false"), inList("userid", members))).aggregate((a) => ({ n: a.countDistinct("userid") }));
      return n;
    };
    return {
      created: created.map((g) => (g === null ? null : g.length)),
      staffDisplayName: (await nc.groups.all().filter(eq("gid", "staff")).list()).map((g) => g.displayname),
      added,
      editors: await usersInGroup("editors", 10, 0),
      aerztePage: [await usersInGroup("Ärzte", 1, 0), await usersInGroup("Ärzte", 1, 1)],
      bobGroups: (await getUserGroupIds(nc, "bob")).map((g) => g.length),
      charlieGroups: await getUserGroupIds(nc, "Charlie"),
      countStaff: [await nc.groupUser.all().filter(eq("gid", "staff")).count(), await nc.groupUser.all().filter(and(eq("gid", "staff"), includesText("uid", "o"))).count()],
      disabled: [await countDisabledInGroup("Ärzte"), await countDisabledInGroup("staff"), await countDisabledInGroup("editors")]
    };
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Background jobs (lib/private/BackgroundJob/{JobList,JobRuns}.php)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

describe("background jobs", () => {
  // SUPPORTED — JobList::add/has (class + sha256 argument_hash, snowflake ids as decimal strings),
  // getNext (reserved_at <= now - 12h, last_checked <= now, class NOT IN excluded, ORDER BY
  // last_checked LIMIT 1), the optimistic reservation `UPDATE … WHERE id = ? AND reserved_at = ? AND
  // last_checked = ?` (a guarded patch: a stale runner gets null), onlyTimeSensitive, countByClass
  // (`GROUP BY class ORDER BY count` — the ORDER BY over the aggregate is done in JS), remove.
  onEveryEngine(engines, "SUPPORTED JobList add/has/getNext/reserve/countByClass", async (backend) => {
    const { nc } = await nextcloud(backend);
    const excluded = ["OCA\\Text\\BackgroundJob\\Cleanup"];
    const has = [await hasJob(nc, "OCA\\Files\\BackgroundJob\\ScanFiles", { userId: "alice" }), await hasJob(nc, "OCA\\Files\\BackgroundJob\\ScanFiles", { userId: "bob" })];
    await addJob(nc, snowflake(T, 1, 7, 0, 99), "OCA\\Files\\BackgroundJob\\ScanFiles", { userId: "bob" }, T - 400);
    await addJob(nc, snowflake(T, 2, 7, 0, 98), "OCA\\Files\\BackgroundJob\\ScanFiles", { userId: "alice" }, T - 300); // exists → reset
    const order: string[] = [];
    for (let i = 0; i < 6; i++) {
      const job = await getNextJob(nc, T, { excluded });
      if (!job) break;
      order.push(`${job.class.split("\\").pop()}:${job.argument}`);
    }
    // a runner holding a stale row loses the optimistic reservation
    const [stale] = await nc.jobs.all().filter(eq("class", "OCA\\Text\\BackgroundJob\\Cleanup")).list();
    const first = await nc.jobs.patch(stale!.uuid, { reserved_at: T, last_checked: T }, { where: and(eq("reserved_at", stale!.reserved_at), eq("last_checked", stale!.last_checked)) });
    const second = await nc.jobs.patch(stale!.uuid, { reserved_at: T, last_checked: T }, { where: and(eq("reserved_at", stale!.reserved_at), eq("last_checked", stale!.last_checked)) });
    const timeSensitive = await getNextJob(nc, T + 2 * 86_400, { onlyTimeSensitive: true, excluded });
    const countByClass = (await nc.jobs.all().groupBy("class", (a) => ({ count: a.count() })))
      .map((g) => ({ class: String(g.key).split("\\").pop(), count: g.count }))
      .sort((a, b) => a.count - b.count || (a.class! < b.class! ? -1 : 1));
    // JobList::MAX_ARGUMENT_JSON_LENGTH = 32000: arguments up to that size (json_encode escapes non-ASCII,
    // so it is ASCII) must round-trip — `argument` became TEXT in Version34000Date20260318095645
    const bigArgument = { fileIds: Array.from({ length: 3_990 }, (_, i) => 1_000_000 + i) };
    await addJob(nc, snowflake(T, 3, 7, 0, 97), "OCA\\Files\\BackgroundJob\\TransferOwnership", bigArgument, T + 5_000);
    const [big] = await nc.jobs.all().filter(eq("class", "OCA\\Files\\BackgroundJob\\TransferOwnership")).list();
    const bigRoundTrip = [big!.argument.length, JSON.parse(big!.argument).fileIds.length, await hasJob(nc, "OCA\\Files\\BackgroundJob\\TransferOwnership", bigArgument)];
    const removedCount = (await nc.jobs.all().filter(eq("class", "OCA\\Files\\BackgroundJob\\ScanFiles")).list()).length;
    for (const j of await nc.jobs.all().filter(eq("class", "OCA\\Files\\BackgroundJob\\ScanFiles")).list()) nc.jobs.remove(j);
    await nc.jobs.persist();
    return {
      has,
      order,
      reservation: [first !== null, second],
      timeSensitive: timeSensitive && timeSensitive.class.split("\\").pop(),
      countByClass,
      removedCount,
      bigRoundTrip,
      left: await nc.jobs.all().count(),
      idsAreStrings: (await nc.jobs.all().list()).every((j) => typeof j.id === "string" && BigInt(j.id) > BigInt(Number.MAX_SAFE_INTEGER))
    };
  });

  // GAP — 64-bit snowflake ids (jobs.id, job_runs.run_id; Nextcloud 33+): BIGINT values ~1.3e17, far
  // beyond 2^53. There is no bigint property type: `integer()` would round them, and their decimal text
  // sorts wrong (a 10-digit id sorts after an 18-digit one). JobRuns::deleteBefore is `run_id <
  // minForTimeId($t)` and completedJobs is `ORDER BY run_id DESC`. Workaround pinned: keep the decimal
  // string as uuid and a zero-padded 20-digit `run_key` for ranges and ordering — two columns per id.
  onEveryEngine(engines, "GAP snowflake ids > 2^53 — zero-padded text key for ORDER BY / range", async (backend) => {
    const { nc } = await nextcloud(backend);
    const rawTextOrder = (await nc.jobRuns.all().sort("run_id", true).list()).map((r) => r.run_id.length);
    const numericOrder = (await nc.jobRuns.all().sort("run_key", true).list()).map((r) => r.run_id.length);
    const completed = await nc.jobRuns.all().filter(inList("status", [1, 2, 3])).sort("run_key", true).slice(0, 3).list();
    const cutoff = minForTimeId(T - 3_600);
    const precisionLost = Number(completed[0]!.run_id) === Number(completed[0]!.run_id) + 1;
    const doomed = await nc.jobRuns.all().filter(lt("run_key", bigintKey(cutoff))).list();
    const rawWouldDelete = await nc.jobRuns.all().filter(lt("run_id", cutoff)).count();
    for (const r of doomed) nc.jobRuns.remove(r);
    await nc.jobRuns.persist();
    return {
      rawTextOrder,
      numericOrder,
      completed: completed.map((r) => r.status),
      precisionLost,
      deleted: doomed.length,
      rawWouldDelete,
      left: (await nc.jobRuns.all().sort("run_key").list()).map((r) => r.status),
      byId: (await nc.jobRuns.get(completed[0]!.run_id))?.pid ?? null
    };
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Locking, mounts, system tags
// ═════════════════════════════════════════════════════════════════════════════════════════════════

describe("locking, mounts and tags", () => {
  // SUPPORTED (single process) — DBLockingProvider: initLockField (insert that must not overwrite →
  // generated uuid + UNIQUE key), shared `lock = lock + 1 WHERE lock >= 0`, exclusive `lock = -1 WHERE
  // lock = 0`, release, changeLock, isLocked, cleanExpiredLocks (`ttl < now`). Counters via inc().
  onEveryEngine(engines, "SUPPORTED DBLockingProvider — counters with guarded updates", async (backend) => {
    const { nc } = await nextcloud(backend);
    const locking = new DbLocking(nc, () => T);
    const k = (path: string) => `files/${md5(path)}`;
    const docs = k("home::alice::files/Documents");
    const fresh = k("home::alice::files/new");
    const steps: Array<[string, unknown]> = [];
    const step = async (label: string, run: () => Promise<unknown>) => steps.push([label, await run()]);
    await step("shared docs", () => locking.acquireLock(docs, LOCK_SHARED));
    await step("shared docs again", () => locking.acquireLock(docs, LOCK_SHARED));
    await step("exclusive docs (refused)", () => locking.acquireLock(docs, LOCK_EXCLUSIVE));
    await step("isLocked shared", () => locking.isLocked(docs, LOCK_SHARED));
    await step("release shared", () => locking.releaseLock(docs, LOCK_SHARED));
    await step("change shared (1) to exclusive", () => locking.changeLock(docs, LOCK_EXCLUSIVE));
    await step("isLocked exclusive", () => locking.isLocked(docs, LOCK_EXCLUSIVE));
    await step("shared while exclusive (refused)", () => locking.acquireLock(docs, LOCK_SHARED));
    await step("change back to shared", () => locking.changeLock(docs, LOCK_SHARED));
    await step("exclusive on a new key (insert)", () => locking.acquireLock(fresh, LOCK_EXCLUSIVE));
    await step("exclusive on it again (insert conflicts, update refused)", () => locking.acquireLock(fresh, LOCK_EXCLUSIVE));
    await step("release exclusive", () => locking.releaseLock(fresh, LOCK_EXCLUSIVE));
    await step("clean expired", () => locking.cleanExpiredLocks());
    const rows = (await nc.fileLocks.all().list()).map((r) => [r.key === docs ? "docs" : r.key === fresh ? "fresh" : "other", r.lock]).sort();
    return { steps, rows };
  });

  // SUPPORTED — UserMountCache: registerMounts' diff (rows keyed by user_id + root_id +
  // mount_point_hash, UNIQUE), getMountForPath (`mount_point_hash IN (hashes of every ancestor)`,
  // deepest wins), getMountsForFileId (`f.path || '/' = SUBSTRING(:internalPath, 1, LENGTH(f.path) + 1)`
  // → the ancestors of the internal path, enumerated in JS, joined to filecache by root_id), and
  // getUsedSpaceForUsers (mounts ⋈ filecache ON storage AND path_hash = md5('files')).
  onEveryEngine(engines, "SUPPORTED UserMountCache — path-hash ancestors, reverse-prefix joins, used space", async (backend) => {
    const { nc } = await nextcloud(backend);
    const getMountForPath = async (user: string, path: string) => {
      const searchPaths: string[] = [];
      let current = path.replace(/\/+$/, "");
      while (current !== "") {
        searchPaths.push(`${current}/`);
        current = current.includes("/") ? current.slice(0, current.lastIndexOf("/")) : "";
      }
      const rows = await nc.mounts.all().filter(and(eq("user_id", user), inList("mount_point_hash", searchPaths.map(md5)))).list();
      const byPoint = new Map(rows.map((m) => [m.mount_point, m]));
      return searchPaths.map((p) => byPoint.get(p)).find(Boolean)?.id ?? null;
    };
    const getMountsForFileId = async (fileId: number) => {
      const file = (await nc.filecache.all().filter(eq("fileid", fileId)).list())[0];
      if (!file) return [];
      const ancestors = new Set([file.path, ...getParentsOf(file.path)]);
      const roots = await nc.filecache.all().filter(and(eq("storage", file.storage), inList("path", [...ancestors]))).list();
      const mounts = await nc.mounts.all().filter(and(eq("storage_id", file.storage), inList("root_id", roots.map((r) => r.fileid)))).list();
      return mounts.map((m) => [m.id, m.user_id]).sort();
    };
    const getParentsOf = (p: string) => {
      const out: string[] = [];
      while (p !== "") {
        p = parentPath(p);
        out.push(p);
      }
      return out;
    };
    const usedSpace = async (uids: string[]) => {
      const mounts = await nc.mounts.all().filter(and(inList("mount_point_hash", uids.map((u) => md5(`/${u}/`))), inList("user_id", uids))).list();
      const homes = await nc.filecache.all().filter(and(inList("storage", mounts.map((m) => m.storage_id)), eq("path_hash", md5("files")))).list();
      const size = new Map(homes.map((f) => [f.storage, f.size]));
      return Object.fromEntries(mounts.map((m) => [m.user_id, size.get(m.storage_id)]).sort());
    };
    // registerMounts for bob: the share of Documents went away, a new one appeared
    const bobCached = await nc.mounts.all().filter(eq("user_id", "bob")).list();
    const wanted = new Set([`21:/bob/`, `24:/bob/files/Shared Storage/`, `4:/bob/files/Übersicht.md/`]);
    for (const m of bobCached) if (!wanted.has(`${m.root_id}:${m.mount_point}`)) nc.mounts.remove(m);
    const id = await nextId(nc.mounts, "id");
    nc.mounts.save(nc.mounts.createInstance({ uuid: String(id), id, storage_id: 1, root_id: 4, user_id: "bob", mount_point: "/bob/files/Übersicht.md/", mount_point_hash: md5("/bob/files/Übersicht.md/"), mount_provider_class: "OCA\\Files_Sharing\\MountProvider" }));
    await nc.mounts.persist();
    const duplicate = await outcome(async () => {
      nc.mounts.save(nc.mounts.createInstance({ uuid: "dup", id: 99, storage_id: 1, root_id: 4, user_id: "bob", mount_point: "/bob/files/Übersicht.md/", mount_point_hash: md5("/bob/files/Übersicht.md/") }));
      await nc.mounts.persist();
    });
    return {
      mountForPath: [await getMountForPath("alice", "/alice/files/Shared Storage/Team Handbook.pdf"), await getMountForPath("alice", "/alice/files/Documents/x"), await getMountForPath("jörg", "/jörg/files/Photos_2024/Raw/DSC_9999.NEF")],
      mountsForFile8: await getMountsForFileId(8),
      mountsForFile25: await getMountsForFileId(25),
      bobMounts: (await nc.mounts.all().filter(eq("user_id", "bob")).sort("id").list()).map((m) => m.mount_point),
      duplicate,
      usedSpace: await usedSpace(["alice", "bob", "zoe"])
    };
  });

  // SUPPORTED — SystemTagObjectMapper: the polymorphic many-to-many (objecttype, objectid, systemtagid)
  // — getTagIdsForObjects (`objectid IN … ORDER BY objectid, systemtagid`), getObjectIdsForTags
  // (DISTINCT objectid, keyset `objectid > :offset ORDER BY objectid LIMIT n` over the VARCHAR — text
  // order, as in Nextcloud), assignTags (skip existing pairs), haveTag(all: COUNT = n), unassign, and
  // "files with tag X" joined to filecache through `CAST(objectid AS INT)` (Number() in the app).
  onEveryEngine(engines, "SUPPORTED system tags: polymorphic mapping, DISTINCT + keyset over VARCHAR ids, haveTag", async (backend) => {
    const { nc } = await nextcloud(backend);
    const m = nc.systemtagObjectMapping;
    const tagIdsFor = async (objIds: string[], type: string) => {
      const rows = await m.all().filter(and(inList("objectid", objIds), eq("objecttype", type))).sort("objectid").sort("systemtagid").list();
      const out: Record<string, number[]> = Object.fromEntries(objIds.map((o) => [o, []]));
      for (const r of rows) out[r.objectid]!.push(r.systemtagid);
      return out;
    };
    const objectIdsForTag = async (tagId: number, type: string, limit: number, offset: string) => {
      let q = m.all().filter(and(eq("systemtagid", tagId), eq("objecttype", type)));
      if (offset !== "") q = q.filter(gt("objectid", offset));
      return (await q.sort("objectid").slice(0, limit).list()).map((r) => r.objectid);
    };
    const assign = async (objId: string, type: string, tagIds: number[]) => {
      const existing = (await m.all().filter(and(inList("systemtagid", tagIds), eq("objecttype", type), eq("objectid", objId))).list()).map((r) => r.systemtagid);
      for (const t of tagIds.filter((t) => !existing.includes(t))) m.save(m.createInstance({ uuid: naturalKey(type, objId, t), objectid: objId, objecttype: type, systemtagid: t }));
      await m.persist();
      return tagIds.filter((t) => !existing.includes(t));
    };
    const haveTag = async (objIds: string[], type: string, tagId: number) => (await m.all().filter(and(inList("objectid", objIds), eq("objecttype", type), eq("systemtagid", tagId))).count()) === objIds.length;
    const tagIds = await tagIdsFor(["8", "4", "1"], "files");
    const page1 = await objectIdsForTag(1, "files", 2, "");
    const page2 = await objectIdsForTag(1, "files", 2, page1[page1.length - 1]!);
    const assigned = await assign("5", "files", [1, 3]);
    const assignedAgain = await assign("5", "files", [1, 3, 4]);
    const unassign = await m.all().filter(and(eq("objectid", "8"), eq("objecttype", "files"), inList("systemtagid", [2]))).list();
    for (const r of unassign) m.remove(r);
    await m.persist();
    const tagged = (await m.all().filter(and(eq("systemtagid", 1), eq("objecttype", "files"))).list()).map((r) => Number(r.objectid));
    const files = await nc.filecache.all().filter(inList("fileid", tagged)).sort("fileid").list();
    const usage = (await m.all().filter(eq("objecttype", "files")).groupBy("systemtagid", (a) => ({ files: a.count() }))).map((g) => [Number(g.key), g.files]).sort();
    return {
      tagIds,
      page1,
      page2,
      assigned,
      assignedAgain,
      haveAll: [await haveTag(["4", "8", "13"], "files", 1), await haveTag(["4", "5"], "files", 3), await haveTag(["77"], "comments", 1)],
      taggedFiles: files.map((f) => f.name),
      usage,
      distinctTypes: (await m.all().distinct("objecttype")).sort()
    };
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Cross-cutting gaps
// ═════════════════════════════════════════════════════════════════════════════════════════════════

describe("cross-cutting gaps", () => {
  // AUTO_INCREMENT. Every Nextcloud insert into filecache, share, mounts, storages, systemtag … reads
  // `$qb->getLastInsertId()`. Allocating `MAX(id) + 1` (one aggregate per insert) collides: two processes
  // allocating at the same time get the same id, and the second insert fails on the unique id index.
  // `orm.sequence(…)` hands out each id once, across processes — both inserts go through.
  onEveryEngine(
    engines,
    "AUTO_INCREMENT — MAX(id)+1 collides between processes; orm.sequence() does not",
    async (backend) => {
      const { orm, nc } = await nextcloud(backend);
      const [naiveA, naiveB] = await Promise.all([nextId(nc.filecache, "fileid"), nextId(nc.filecache, "fileid")]);
      const fileids = orm.sequence("oc_filecache.fileid", { start: naiveA });
      const other = new RepositoryManager({ backend }).sequence("oc_filecache.fileid", { start: naiveA }); // a second process
      const [a, b] = await Promise.all([fileids.next(), other.next()]);
      const save = (fileid: number, path: string) => async () => {
        nc.filecache.save(nc.filecache.createInstance({ uuid: `n${path}`, fileid, storage: 1, path, path_hash: md5(path), parent: 2, name: path }));
        await nc.filecache.persist();
      };
      expect(naiveA).toBe(naiveB);
      expect(a).not.toBe(b);
      return { naiveCollides: naiveA === naiveB, ids: [a, b].sort((x, y) => x - y), first: await outcome(save(a, "files/a.txt")), second: await outcome(save(b, "files/b.txt")) };
    },
    undefined,
    { "Postgres (pg-mem)": "pg-mem has no row locks: two concurrent guarded updates both win (real Postgres locks the row)" }
  );

  // Insert-only writes and a portable unique-violation error. Nextcloud's idiom is "INSERT, and on
  // REASON_UNIQUE_CONSTRAINT_VIOLATION do something else" (Cache::insert, Storage, createGroup, assignTags,
  // AppConfig, insertIgnoreConflict for locks). `create(…, { onConflict })` expresses it on every engine
  // (`capabilities.insertOnly`), and a unique index's violation is `UniqueConstraintError` everywhere, the
  // driver's error as its `cause` — which `isUniqueViolation()` still recognizes.
  for (const engine of [{ name: "reference", open: async (): Promise<Backend | null> => engines.reference() }, ...engines.list]) {
    it(`insert-only / unique-violation error shape [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      try {
        const { nc } = await emptyNextcloud(backend);
        const createOnly = await outcome(async () => {
          await nc.groups.create({ uuid: "admin", gid: "admin", displayname: "admin" }, { onConflict: "fail" });
        });
        nc.groups.save(nc.groups.createInstance({ gid: "staff", displayname: "Staff" }));
        await nc.groups.persist();
        let error: unknown;
        try {
          nc.groups.save(nc.groups.createInstance({ gid: "staff", displayname: "Other" }));
          await nc.groups.persist();
        } catch (e) {
          error = e;
        }
        expect(createOnly).toBe("ok");
        expect(error).toBeDefined();
        expect(error instanceof UniqueConstraintError).toBe(true);
        expect(isUniqueViolation(error)).toBe(true);
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    });
  }

  // GAP — concurrency of guarded updates. DBLockingProvider (the default file locking without Redis)
  // relies on `UPDATE file_locks SET lock = -1 WHERE key = ? AND lock = 0` being atomic, JobList::getNext
  // on `… WHERE reserved_at = ? AND last_checked = ?`, the Propagator on `size = size + ?`. A guarded
  // `patch`/`patchWhere` (and `inc`) is atomic on every engine: a native set-update (SQLite, Mongo), rows
  // locked for the write (Postgres, MySQL), one step (the reference) or one readwrite transaction
  // (IndexedDB). pg-mem has no real locks, so there both still win. Pinned
  // deterministically: two app servers race for the same exclusive lock with their reads forced to
  // happen before either write (a read barrier wrapped around the backend) — both are granted the lock
  // where the guard is read-then-write; exactly one where it is a single statement.
  for (const engine of [{ name: "reference", open: async (): Promise<Backend | null> => engines.reference() }, ...engines.list]) {
    it(`GAP concurrent exclusive lock: both processes win where a guarded update is read-then-write [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      try {
        const setup = await emptyNextcloud(backend);
        const key = `files/${md5("home::alice::files/Documents")}`;
        setup.nc.fileLocks.save(setup.nc.fileLocks.createInstance({ uuid: key, key, lock: 0, ttl: T + 60 }));
        await setup.nc.fileLocks.persist();
        const gated = withReadBarrier(backend, "nc_file_locks", 2);
        const a = await emptyNextcloud(gated);
        const b = await emptyNextcloud(gated);
        // acquireLock(LOCK_EXCLUSIVE) on an existing row: UPDATE file_locks SET lock = -1 WHERE key = ? AND lock = 0
        const exclusive = (nc: Nextcloud) => nc.fileLocks.patchWhere(and(eq("key", key), eq("lock", 0)), { lock: -1, ttl: T + 3_600 });
        const results = await Promise.all([exclusive(a.nc), exclusive(b.nc)]);
        const atomic = engine.name !== "Postgres (pg-mem)";
        expect(results.filter((changed) => changed === 1).length).toBe(atomic ? 1 : 2);
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    });
  }

  // SUPPORTED — partial push-down, measured on the SQL the Postgres backend emits (pg-mem, through a
  // logging client — the documented "inject any pg client" seam). When part of a filter can't be compiled,
  // the compilable conjuncts still narrow the read (`WHERE storage = ?`) and the rest is checked in memory
  // rather than the whole query becoming `SELECT * FROM table`. In Nextcloud the non-compilable parts are
  //   - getChildIds of any folder whose name has `_`, `%` or `\` ("Photos_2024");
  //   - every case-insensitive search (file search, user/group search) — ILIKE never pushes down;
  //   - any equality on a boolean column (share.reminder_sent / password_by_talk);
  // and oc_filecache / oc_share are the largest tables of an instance. No warning is logged for the
  // in-memory part.
  it("SUPPORTED partial push-down: a non-pushable conjunct no longer drops the pushable ones [Postgres dialect]", async () => {
    const statements: string[] = [];
    const pool = new (newDb().adapters.createPg().Pool)();
    const client = {
      query: (sql: string, params: unknown[]) => {
        statements.push(sql);
        return pool.query(sql, params);
      }
    };
    const { nc } = await nextcloud(new PostgresBackend(client));
    const run = async (q: Promise<unknown>) => {
      statements.length = 0;
      await q;
      return statements.filter((s) => s.startsWith("SELECT")).map((s) => s.replace(/"/g, ""));
    };
    expect(await run(getChildIds(nc, 1, "files/Documents"))).toEqual(["SELECT * FROM nc_filecache WHERE (storage = $1 AND path LIKE $2) ORDER BY fileid ASC NULLS FIRST"]);
    expect(await run(getChildIds(nc, 1, "files/Photos_2024"))).toEqual(["SELECT * FROM nc_filecache WHERE (storage = $1)"]);
    expect(await run(nc.filecache.all().filter(and(eq("storage", 1), includesText("name", "readme", { caseInsensitive: true }))).list())).toEqual(["SELECT * FROM nc_filecache WHERE (storage = $1)"]);
    // A count takes only what the filter names from each row.
    expect(await run(nc.share.all().filter(and(eq("share_type", ShareType.USER), eq("reminder_sent", false))).count())).toEqual([
      "SELECT uuid, share_type, reminder_sent, _extra FROM nc_share WHERE (share_type = $1)"
    ]);
    expect(await run(nc.share.all().filter(and(eq("share_type", ShareType.USER), eq("share_with", "bob"))).count())).toEqual(["SELECT COUNT(*) AS n FROM nc_share WHERE (share_type = $1 AND share_with = $2)"]);
  });
});

/**
 * A backend whose `query()` for `model` holds every result until `parties` reads have arrived — so two
 * "processes" sharing it both read before either writes, deterministically. Everything else passes
 * through to `inner` (bound, so capability checks like `isMultiPatching` see the real backend).
 */
function withReadBarrier(inner: Backend, model: string, parties: number): Backend {
  let waiting: Array<() => void> = [];
  let arrived = 0;
  return new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "query") {
        return async (...args: Parameters<Backend["query"]>) => {
          const rows = await target.query(...args);
          if (args[0].model === model && arrived < parties) {
            arrived++;
            if (arrived === parties) waiting.forEach((release) => release());
            else await new Promise<void>((release) => waiting.push(release));
            if (arrived === parties) waiting = [];
          }
          return rows;
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}
