/**
 * Nextcloud's data-access code, ported method by method onto the ORM. Each function names the PHP
 * method it ports (nextcloud/server, see README.md for the commit) and keeps its query shape; where the
 * library cannot express the original SQL, the comment says what replaced it.
 */
import { UniqueConstraintError } from "../../backends/memory/InMemoryBackend.ts";
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { and, or, eq, neq, gt, lt, gte, lte, inList, notInList, isNull, startsWith } from "../../expressions/builders.ts";
import { field, lit, add, cond, cmp } from "../../expressions/values.ts";
import { set, inc } from "../../repository/patch.ts";
import {
  md5,
  sha256,
  naturalKey,
  normalizePath,
  parentPath,
  basename,
  adjustStorageId,
  nextId,
  ShareType,
  ShareStatus,
  type Nextcloud,
  type FileCacheRow,
  type ShareRow
} from "./models.ts";

export const FOLDER = 2; // mimetype id of httpd/unix-directory in the fixture

/**
 * Did `error` come from a unique-index violation? Nextcloud asks `$e->getReason() ===
 * REASON_UNIQUE_CONSTRAINT_VIOLATION`, which Doctrine normalises per platform. Here only the in-memory
 * and SQLite backends raise `UniqueConstraintError`; Postgres, MySQL, Mongo and IndexedDB surface their
 * driver's own error (GAP "portable unique violation"), so the port has to recognise all of them.
 */
export function isUniqueViolation(error: unknown): boolean {
  if (error instanceof UniqueConstraintError) return true;
  const e = error as { code?: unknown; errno?: unknown; name?: unknown; message?: unknown };
  return (
    e?.code === "23505" || // Postgres unique_violation
    e?.code === "ER_DUP_ENTRY" || // MySQL 1062
    e?.code === 11000 || // Mongo E11000
    e?.name === "ConstraintError" || // IndexedDB
    /duplicate key|unique constraint|UNIQUE constraint/i.test(String(e?.message ?? ""))
  );
}

// ─── storages ──────────────────────────────────────────────────────────────────────────────────────

/** `Files\Cache\Storage::__construct` + `getNumericId`: look the storage up, or insert it. */
export async function storageNumericId(nc: Nextcloud, storageId: string): Promise<number> {
  const id = adjustStorageId(storageId);
  const [existing] = await nc.storages.all().filter(eq("id", id)).list();
  if (existing) return existing.numeric_id;
  const numeric = await nextId(nc.storages, "numeric_id");
  try {
    nc.storages.save(nc.storages.createInstance({ uuid: String(numeric), id, numeric_id: numeric, available: 1 }));
    await nc.storages.persist();
    return numeric;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // another process inserted it in the meantime: select it
    const [row] = await nc.storages.all().filter(eq("id", id)).list();
    if (!row) throw error;
    return row.numeric_id;
  }
}

// ─── filecache ─────────────────────────────────────────────────────────────────────────────────────

/** `Cache::getId`: `WHERE storage = ? AND path_hash = md5(normalized path)`. */
export async function getId(nc: Nextcloud, storage: number, file: string): Promise<number> {
  const path = normalizePath(file);
  const [row] = await nc.filecache.all().filter(and(eq("storage", storage), eq("path_hash", md5(path)))).list();
  return row ? row.fileid : -1;
}

/** `Cache::get` (by path or id) with `selectFileCache()`'s LEFT JOIN filecache_extended, as a stitch. */
export async function getEntry(nc: Nextcloud, storage: number, file: string | number) {
  const where = typeof file === "string" ? eq("path_hash", md5(normalizePath(file))) : eq("fileid", file);
  const [row] = await nc.filecache.all().filter(and(where, eq("storage", storage))).list();
  if (!row) return null;
  // LEFT JOIN filecache_extended fe ON fe.fileid = filecache.fileid — looked up by the fileid column,
  // not by uuid: an upsert-created extension row may not carry the fileid as its uuid (bug list).
  const [ext] = await nc.filecacheExtended.all().filter(eq("fileid", row.fileid)).list();
  return { ...row, creation_time: ext?.creation_time ?? null, upload_time: ext?.upload_time ?? null, metadata_etag: ext?.metadata_etag ?? null };
}

/** `Cache::insert`: normalise, resolve the parent, insert; on a unique violation fall back to update. */
export async function insertEntry(
  nc: Nextcloud,
  storage: number,
  file: string,
  data: { size: number; mtime: number; mimetype: number; mimepart: number; etag?: string; permissions?: number }
): Promise<number> {
  const path = normalizePath(file);
  const parent = path === "" ? -1 : await getId(nc, storage, parentPath(path));
  if (parent === -1 && path !== "") throw new Error(`Parent folder not in filecache for ${path}`);
  const fileid = await nextId(nc.filecache, "fileid"); // $builder->getLastInsertId() (GAP: no AUTO_INCREMENT)
  try {
    nc.filecache.save(
      nc.filecache.createInstance({
        uuid: String(fileid),
        fileid,
        storage,
        path,
        path_hash: md5(path),
        parent,
        name: basename(path),
        mimetype: data.mimetype,
        mimepart: data.mimepart,
        size: data.size,
        mtime: data.mtime,
        storage_mtime: data.mtime,
        etag: data.etag ?? `e${fileid}`,
        permissions: data.permissions ?? 27
      })
    );
    await nc.filecache.persist();
    return fileid;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // "The file was created in the meantime"
    const id = await getId(nc, storage, path);
    if (id === -1) throw error;
    await updateEntry(nc, storage, id, { size: data.size, mtime: data.mtime });
    return id;
  }
}

type EntryValues = Partial<Pick<FileCacheRow, "path" | "name" | "size" | "mtime" | "storage_mtime" | "etag" | "permissions" | "checksum" | "parent" | "mimetype">>;

/**
 * `Cache::update`: `UPDATE … SET k = v … WHERE fileid = ? AND storage = ? AND (k <> v OR k IS NULL OR …)`
 * — only touches the row when a value actually differs. Returns the number of rows changed.
 */
export async function updateEntry(nc: Nextcloud, storage: number, fileid: number, values: EntryValues): Promise<number> {
  const spec: Record<string, unknown> = { ...values };
  if (values.path !== undefined) {
    spec.path = normalizePath(values.path);
    spec.path_hash = md5(spec.path as string);
  }
  const keys = Object.keys(spec);
  if (keys.length === 0) return 0;
  const changed = or(...keys.map((k) => or(neq(k, spec[k] as string | number), isNull(k))));
  return nc.filecache.patchWhere(and(eq("fileid", fileid), eq("storage", storage), changed), spec as never);
}

/**
 * `Cache::setExtensionValues` for an existing file: insert, or on conflict update. Ported as an upsert
 * keyed on the fileid column. The column defaults (`creation_time`/`upload_time` NOT NULL DEFAULT 0)
 * are spelled out in `setOnInsert` because the native upsert path of SQLite and Mongo does not apply
 * property defaults to the row it inserts (bug nextcloud-3) — and only for the fields `set` doesn't
 * carry, as Mongo used to reject a field named in both (nextcloud-4, fixed: `set` wins).
 */
export async function setExtensionValues(nc: Nextcloud, fileid: number, values: { creation_time?: number; upload_time?: number; metadata_etag?: string }) {
  const defaults = Object.fromEntries(Object.entries({ creation_time: 0, upload_time: 0 }).filter(([k]) => !(k in values)));
  await nc.filecacheExtended.upsert(eq("fileid", fileid), { set: values, setOnInsert: { fileid, ...defaults } });
}

/** `Cache::getFolderContentsById` with the optional mimetype filter ("image" → mimepart, "image/png" → mimetype). */
export async function getFolderContentsById(nc: Nextcloud, storage: number, fileid: number, mimeFilter?: { mimetype?: number; mimepart?: number }) {
  let q = nc.filecache.all().filter(and(eq("parent", fileid), eq("storage", storage)));
  if (mimeFilter?.mimetype !== undefined) q = q.filter(eq("mimetype", mimeFilter.mimetype));
  if (mimeFilter?.mimepart !== undefined) q = q.filter(eq("mimepart", mimeFilter.mimepart));
  return q.sort("fileid").list();
}

/** `Cache::getChildIds`: `path LIKE escapeLikeParameter(path) . '/%'`. */
export async function getChildIds(nc: Nextcloud, storage: number, path: string): Promise<number[]> {
  const rows = await nc.filecache.all().filter(and(eq("storage", storage), startsWith("path", `${path}/`))).sort("fileid").list();
  return rows.map((r) => r.fileid);
}

/** `Propagator::getParents`: every ancestor of `path`, root ('') first. */
export function getParents(path: string): string[] {
  const parts = path.split("/");
  const parents: string[] = [];
  let parent = "";
  for (const part of parts) {
    parents.push(parent);
    parent = `${parent}/${part}`.replace(/^\/+|\/+$/g, "");
  }
  return parents;
}

/**
 * `Propagator::propagateChange`: one UPDATE over every parent —
 *   mtime = GREATEST(mtime, :time), etag = :etag,
 *   size  = CASE WHEN size > -1 THEN GREATEST(size + :diff, -1) ELSE size END
 *   WHERE storage = ? AND path_hash IN (…)
 * GREATEST is `cond(cmp(a, ">", b), a, b)`; the CASE is a nested `cond`.
 */
export async function propagateChange(nc: Nextcloud, storage: number, internalPath: string, time: number, sizeDifference: number, etag: string) {
  const hashes = getParents(internalPath).map(md5).sort();
  const greatest = (a: ReturnType<typeof field>, b: ReturnType<typeof field>) => cond(cmp(a, ">", b), a, b);
  const spec: Record<string, unknown> = {
    mtime: set(greatest(field("mtime"), lit(time))),
    etag
  };
  if (sizeDifference !== 0) {
    spec.size = set(cond(cmp(field("size"), ">", lit(-1)), greatest(add(field("size"), lit(sizeDifference)), lit(-1)), field("size")));
  }
  return nc.filecache.patchWhere(and(eq("storage", storage), inList("path_hash", hashes)), spec as never);
}

/** `Cache::calculateFolderSizeInner`: SUM/MIN over the children, then `update()` when it changed. */
export async function calculateFolderSize(nc: Nextcloud, storage: number, path: string, ignoreUnknown = false): Promise<number> {
  const entry = await getEntry(nc, storage, path);
  if (!entry || entry.mimetype !== FOLDER) return 0;
  let children = nc.filecache.all().filter(and(eq("storage", storage), eq("parent", entry.fileid)));
  if (ignoreUnknown) children = children.filter(gte("size", 0));
  const { n, sum, min } = await children.aggregate((a) => ({ n: a.count(), sum: a.sum("size"), min: a.min("size") }));
  const totalSize = n === 0 ? 0 : min === -1 ? -1 : sum;
  if (entry.size !== totalSize) await updateEntry(nc, storage, entry.fileid, { size: totalSize });
  return totalSize;
}

/** `Cache::correctFolderSize`: recalculate `path` and every parent up to the root. */
export async function correctFolderSize(nc: Nextcloud, storage: number, path: string): Promise<void> {
  await calculateFolderSize(nc, storage, path);
  if (path !== "") await correctFolderSize(nc, storage, parentPath(path));
}

/**
 * `Cache::moveFromCache` within one storage. The original rewrites every descendant in one statement,
 *   UPDATE filecache SET path = CONCAT(:target, SUBSTRING(path, :len + 1)), path_hash = MD5(…)
 *   WHERE storage = ? AND fileid IN (:childIds)
 * which the library cannot express (no SUBSTRING / MD5 value expressions) — GAP. The port reads the
 * descendants and writes each one back from JS, inside one transaction.
 */
export async function moveEntry(orm: RepositoryManager, nc: Nextcloud, storage: number, source: string, target: string): Promise<number> {
  const sourcePath = normalizePath(source);
  const targetPath = normalizePath(target);
  const entry = await getEntry(nc, storage, sourcePath);
  if (!entry) throw new Error(`Source path not found in cache: ${sourcePath}`);
  const newParentId = await getId(nc, storage, parentPath(targetPath));
  let rewritten = 0;
  await orm.transaction(async (tx) => {
    const filecache = tx.repository<Nextcloud["filecache"]>("nc_filecache");
    if (entry.mimetype === FOLDER) {
      const children = await filecache.all().filter(and(eq("storage", storage), startsWith("path", `${sourcePath}/`))).list();
      for (const child of children) {
        const path = targetPath + child.path.slice(sourcePath.length);
        filecache.save({ ...child, path, path_hash: md5(path) });
        rewritten++;
      }
    }
    const self = (await filecache.get(String(entry.fileid)))!;
    filecache.save({ ...self, path: targetPath, path_hash: md5(targetPath), name: basename(targetPath), parent: newParentId });
    await filecache.persist();
  });
  return rewritten;
}

/**
 * `Cache::remove` + `removeChildren`: walk the tree depth-first by `parent`, delete the extension rows
 * of every child, then `DELETE FROM filecache WHERE storage = ? AND parent IN (…)`. No delete-by-filter
 * exists, so each row is loaded and removed (one transaction).
 */
export async function removeEntry(orm: RepositoryManager, nc: Nextcloud, storage: number, file: string): Promise<number[]> {
  const entry = await getEntry(nc, storage, file);
  if (!entry) return [];
  const deleted: number[] = [entry.fileid];
  await orm.transaction(async (tx) => {
    const filecache = tx.repository<Nextcloud["filecache"]>("nc_filecache");
    const extended = tx.repository<Nextcloud["filecacheExtended"]>("nc_filecache_extended");
    const queue = entry.mimetype === FOLDER ? [entry.fileid] : [];
    const doomed: FileCacheRow[] = [(await filecache.get(String(entry.fileid)))!];
    while (queue.length) {
      const id = queue.pop()!;
      const children = await filecache.all().filter(and(eq("storage", storage), eq("parent", id))).list();
      for (const child of children) {
        doomed.push(child);
        deleted.push(child.fileid);
        if (child.mimetype === FOLDER) queue.push(child.fileid);
      }
    }
    for (const ext of await extended.all().filter(inList("fileid", doomed.map((d) => d.fileid))).list()) extended.remove(ext);
    for (const row of doomed) filecache.remove(row);
    await filecache.persist();
  });
  return deleted.sort((a, b) => a - b);
}

// ─── sharing ───────────────────────────────────────────────────────────────────────────────────────

const FILE_OR_FOLDER = inList("item_type", ["file", "folder"]);

/** `DefaultShareProvider::isAccessibleResult` over the LEFT JOINed filecache/storages columns. */
function isAccessible(file: FileCacheRow | undefined, storageStringId: string | undefined): boolean {
  if (!file) return false; // deleted file entry: f.fileid IS NULL
  const [first, rest] = [file.path.split("/")[0], file.path.split("/").slice(1).join("/")];
  if (first !== "files" && (storageStringId?.startsWith("home::") || storageStringId?.startsWith("object::user"))) return false;
  if (first === "__groupfolders" && rest.startsWith("trash/")) return false;
  return true;
}

/**
 * The `share s LEFT JOIN filecache f ON s.file_source = f.fileid LEFT JOIN storages st ON f.storage =
 * st.numeric_id` of `_getSharedWith`, as two semi-join look-ups (GAP: no join).
 */
async function joinFiles(nc: Nextcloud, shares: ShareRow[]) {
  const files = await nc.filecache.all().filter(inList("fileid", [...new Set(shares.map((s) => s.file_source))])).list();
  const byId = new Map(files.map((f) => [f.fileid, f]));
  const storages = await nc.storages.all().filter(inList("numeric_id", [...new Set(files.map((f) => f.storage))])).list();
  const storageIds = new Map(storages.map((s) => [s.numeric_id, s.id]));
  return shares.map((share) => {
    const file = byId.get(share.file_source);
    return { share, file, storage_string_id: file ? storageIds.get(file.storage) : undefined };
  });
}

/** `DefaultShareProvider::getSharedWith($userId, TYPE_USER, null, $limit, $offset)`. */
export async function getSharedWithUser(nc: Nextcloud, userId: string, limit = -1, offset = 0) {
  let q = nc.share.all().filter(and(eq("share_type", ShareType.USER), eq("share_with", userId), FILE_OR_FOLDER));
  if (offset !== 0 || limit !== -1) q = q.sort("id");
  if (limit !== -1) q = q.slice(offset, offset + limit);
  else if (offset !== 0) q = q.slice(offset);
  const joined = await joinFiles(nc, await q.list());
  return joined.filter((j) => isAccessible(j.file, j.storage_string_id)).map((j) => ({ ...j.share, path: j.file!.path }));
}

/** `IGroupManager::getUserGroupIds` over group_user. */
export async function getUserGroupIds(nc: Nextcloud, uid: string): Promise<string[]> {
  return (await nc.groupUser.all().filter(eq("uid", uid)).list()).map((m) => m.gid).sort();
}

/** `resolveGroupShares`: USERGROUP rows of `userId` override permissions / status / target per parent. */
async function resolveGroupShares(nc: Nextcloud, shares: ShareRow[], userId: string) {
  let q = nc.share.all().filter(and(eq("share_with", userId), eq("share_type", ShareType.USERGROUP), FILE_OR_FOLDER));
  if (shares.length === 1) q = q.filter(eq("parent", shares[0]!.id));
  const overrides = new Map((await q.list()).map((o) => [o.parent, o]));
  return shares.map((s) => {
    const o = overrides.get(s.id);
    return o ? { ...s, permissions: o.permissions, accepted: o.accepted, file_target: o.file_target, parent: o.parent } : s;
  });
}

/** `DefaultShareProvider::getSharedWith($userId, TYPE_GROUP, …)`: shares with any of the user's groups. */
export async function getSharedWithGroups(nc: Nextcloud, userId: string) {
  const groups = await getUserGroupIds(nc, userId);
  if (groups.length === 0) return [];
  const shares = await nc.share.all().filter(and(eq("share_type", ShareType.GROUP), inList("share_with", groups), FILE_OR_FOLDER)).sort("id").list();
  const accessible = (await joinFiles(nc, shares)).filter((j) => isAccessible(j.file, j.storage_string_id)).map((j) => j.share);
  return resolveGroupShares(nc, accessible, userId);
}

/**
 * `getSharedWithByPath($userId, TYPE_USER, $path, forChildren: true)`: `file_target LIKE
 * escapeLike($path) . '/_%'` — a prefix plus "at least one more character".
 */
export async function getSharedWithUserByPath(nc: Nextcloud, userId: string, path: string, forChildren: boolean) {
  const target = forChildren ? and(startsWith("file_target", `${path}/`), neq("file_target", `${path}/`)) : eq("file_target", path === "" ? "/" : path);
  return nc.share.all().filter(and(eq("share_type", ShareType.USER), eq("share_with", userId), FILE_OR_FOLDER, target)).sort("id").list();
}

/** `createUserSpecificGroupShare`: the per-recipient USERGROUP row under a group share. */
async function createUserSpecificGroupShare(nc: Nextcloud, share: ShareRow, recipient: string, fields: Partial<ShareRow>): Promise<number> {
  const id = await nextId(nc.share, "id");
  nc.share.save(
    nc.share.createInstance({
      uuid: String(id),
      id,
      share_type: ShareType.USERGROUP,
      share_with: recipient,
      uid_owner: share.uid_owner,
      uid_initiator: share.uid_initiator,
      parent: share.id,
      item_type: share.item_type,
      item_source: share.item_source,
      file_source: share.file_source,
      file_target: share.file_target,
      permissions: share.permissions,
      stime: share.stime,
      ...fields
    })
  );
  await nc.share.persist();
  return id;
}

async function userGroupShare(nc: Nextcloud, share: ShareRow, recipient: string) {
  const [row] = await nc.share
    .all()
    .filter(and(eq("share_type", ShareType.USERGROUP), eq("share_with", recipient), eq("parent", share.id), FILE_OR_FOLDER))
    .list();
  return row;
}

/** `DefaultShareProvider::deleteFromSelf` for a group share: per-user override with permissions 0. */
export async function deleteFromSelf(nc: Nextcloud, share: ShareRow, recipient: string) {
  const existing = await userGroupShare(nc, share, recipient);
  const id = existing ? existing.id : await createUserSpecificGroupShare(nc, share, recipient, {});
  const permissions = existing ? existing.permissions : share.permissions;
  if (permissions !== 0) await nc.share.patchWhere(eq("id", id), { permissions: 0 });
}

/** `DefaultShareProvider::move` for a group share: create or update the recipient's USERGROUP row. */
export async function moveGroupShare(nc: Nextcloud, share: ShareRow, recipient: string, target: string) {
  const existing = await userGroupShare(nc, share, recipient);
  if (!existing) await createUserSpecificGroupShare(nc, share, recipient, { file_target: target, accepted: ShareStatus.ACCEPTED });
  else await nc.share.patchWhere(eq("id", existing.id), { file_target: target });
}

/** `DefaultShareProvider::delete`: `WHERE id = ? [OR parent = ?]` — loaded and removed (no delete-by-filter). */
export async function deleteShare(nc: Nextcloud, share: ShareRow) {
  const where = share.share_type === ShareType.GROUP ? or(eq("id", share.id), eq("parent", share.id)) : eq("id", share.id);
  const rows = await nc.share.all().filter(where).list();
  for (const row of rows) nc.share.remove(row);
  await nc.share.persist();
  return rows.map((r) => r.id).sort((a, b) => a - b);
}

/** `DefaultShareProvider::getAccessList($nodes, $currentAccess)`. */
export async function getAccessList(nc: Nextcloud, fileIds: number[], currentAccess: boolean) {
  const types: number[] = [ShareType.USER, ShareType.GROUP, ShareType.LINK];
  if (currentAccess) types.push(ShareType.USERGROUP);
  const rows = await nc.share
    .all()
    .filter(
      and(
        inList("share_type", types),
        inList("file_source", fileIds),
        FILE_OR_FOLDER,
        or(and(neq("share_type", ShareType.USER), neq("share_type", ShareType.USERGROUP)), eq("accepted", ShareStatus.ACCEPTED))
      )
    )
    .sort("id")
    .list();
  const users = new Map<string, Map<number, ShareRow>>();
  let pub = false;
  const add_ = (uid: string, row: ShareRow) => users.set(uid, (users.get(uid) ?? new Map()).set(row.id, row));
  for (const row of rows) {
    if (row.share_type === ShareType.USER) add_(row.share_with!, row);
    else if (row.share_type === ShareType.GROUP) {
      for (const m of await nc.groupUser.all().filter(eq("gid", row.share_with!)).list()) add_(m.uid, row);
    } else if (row.share_type === ShareType.LINK) pub = true;
    else if (row.share_type === ShareType.USERGROUP && currentAccess) add_(row.share_with!, row);
  }
  if (!currentAccess) return { users: [...users.keys()].sort(), public: pub };
  // filterSharesOfUser: drop parents with a user exception, exceptions with permissions 0; keep the shallowest
  const best: Record<string, { node_id: number; node_path: string }> = {};
  for (const [uid, shares] of [...users].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const [id, s] of shares) {
      if (s.share_type === ShareType.USERGROUP) {
        shares.delete(s.parent!);
        if (s.permissions === 0) shares.delete(id);
      }
    }
    let depth = Infinity;
    for (const s of shares.values()) {
      const d = (s.file_target ?? "").split("/").length - 1;
      if (d < depth) {
        depth = d;
        best[uid] = { node_id: s.file_source, node_path: s.file_target! };
      }
    }
  }
  return { users: best, public: pub };
}

// ─── config ────────────────────────────────────────────────────────────────────────────────────────

/**
 * `AppConfig::setTypedValue`: insert, or — the key exists — refuse a type change (unless the stored
 * type is MIXED) and update value, lazy and type. The composite PK is the record's uuid, so the save
 * is an insert-or-replace by key.
 */
export async function setAppValue(nc: Nextcloud, appid: string, configkey: string, value: string, type: number, lazy = false): Promise<boolean> {
  const uuid = naturalKey(appid, configkey);
  const existing = await nc.appconfig.get(uuid);
  if (existing) {
    if (existing.configvalue === value && existing.lazy === (lazy ? 1 : 0)) return false;
    const SENSITIVE = 1;
    const MIXED = 2;
    if ((existing.type & ~SENSITIVE) !== MIXED && (type | SENSITIVE) !== (existing.type | SENSITIVE)) {
      throw new Error(`conflict between new type (${type}) and old type (${existing.type})`);
    }
    if (existing.type & SENSITIVE) type |= SENSITIVE;
  }
  nc.appconfig.save(nc.appconfig.createInstance({ uuid, appid, configkey, configvalue: value, type, lazy: lazy ? 1 : 0 }));
  await nc.appconfig.persist();
  return true;
}

/** `AppConfig::loadConfig(lazy: false)` / `(lazy: true, loadLazyOnly)`: the fast or lazy cache. */
export async function loadAppConfig(nc: Nextcloud, lazy: boolean) {
  const rows = await nc.appconfig.all().filter(eq("lazy", lazy ? 1 : 0)).list();
  const cache: Record<string, Record<string, string>> = {};
  for (const r of rows.sort((a, b) => (a.appid + "\0" + a.configkey < b.appid + "\0" + b.configkey ? -1 : 1))) {
    (cache[r.appid] ??= {})[r.configkey] = r.configvalue ?? "";
  }
  return cache;
}

/** `AppConfig::deleteApp`: `DELETE FROM appconfig WHERE appid = ?` (load + remove each). */
export async function deleteApp(nc: Nextcloud, appid: string): Promise<number> {
  const rows = await nc.appconfig.all().filter(eq("appid", appid)).list();
  for (const r of rows) nc.appconfig.remove(r);
  await nc.appconfig.persist();
  return rows.length;
}

// ─── users & groups ────────────────────────────────────────────────────────────────────────────────

/** `User\Database::createUser` (after `userExists`): the store refuses a second uid_lower. */
export async function createUser(nc: Nextcloud, uid: string, displayname: string): Promise<boolean> {
  if (await getUser(nc, uid)) return false;
  try {
    nc.users.save(
      // generated uuid + unique uid / uid_lower: a racing second createUser fails instead of replacing
      nc.users.createInstance({ uid, uid_lower: uid.toLowerCase(), displayname, displayname_lower: displayname.toLowerCase(), password: `3|${sha256(uid)}` })
    );
    await nc.users.persist();
    return true;
  } catch (error) {
    if (isUniqueViolation(error)) return false;
    throw error;
  }
}

/** `User\Database::getUser`: `WHERE uid_lower = mb_strtolower($loginName)`. */
export async function getUser(nc: Nextcloud, loginName: string) {
  const [row] = await nc.users.all().filter(eq("uid_lower", loginName.toLowerCase())).list();
  return row ?? null;
}

/** `Group\Database::createGroup`: INSERT; a unique violation means "exists" → null. */
export async function createGroup(nc: Nextcloud, gid: string, displayname: string): Promise<string | null> {
  try {
    // a generated uuid: `save()` with uuid = gid would silently replace an existing group (it is an
    // insert-or-replace), so the unique index on gid is what must refuse the duplicate
    nc.groups.save(nc.groups.createInstance({ gid, displayname }));
    await nc.groups.persist();
    return gid;
  } catch (error) {
    if (isUniqueViolation(error)) return null;
    throw error;
  }
}

/** `Group\Database::addToGroup`: `inGroup` check, then INSERT the (gid, uid) pair. */
export async function addToGroup(nc: Nextcloud, uid: string, gid: string): Promise<boolean> {
  const uuid = naturalKey(gid, uid);
  if (await nc.groupUser.get(uuid)) return false;
  nc.groupUser.save(nc.groupUser.createInstance({ uuid, gid, uid }));
  await nc.groupUser.persist();
  return true;
}

// ─── background jobs ───────────────────────────────────────────────────────────────────────────────

/** `JobList::has`: `WHERE class = ? AND argument_hash = sha256(json_encode($argument)) LIMIT 1`. */
export async function hasJob(nc: Nextcloud, cls: string, argument: unknown): Promise<boolean> {
  return (await nc.jobs.all().filter(and(eq("class", cls), eq("argument_hash", sha256(JSON.stringify(argument))))).slice(0, 1).list()).length > 0;
}

/** `JobList::add`: insert with a fresh snowflake id, or reset an existing (class, argument) job. */
export async function addJob(nc: Nextcloud, id: string, cls: string, argument: unknown, firstCheck: number) {
  const json = JSON.stringify(argument);
  if (!(await hasJob(nc, cls, argument))) {
    nc.jobs.save(nc.jobs.createInstance({ uuid: id, id, class: cls, argument: json, argument_hash: sha256(json), last_run: 0, last_checked: firstCheck }));
    await nc.jobs.persist();
  } else {
    await nc.jobs.patchWhere(and(eq("class", cls), eq("argument_hash", sha256(json))), { reserved_at: 0, last_checked: firstCheck, last_run: 0 });
  }
}

/**
 * `JobList::getNext`: the oldest-checked job that is not reserved (or whose reservation is older than
 * 12 h), then reserve it with an optimistic `UPDATE … WHERE id = ? AND reserved_at = ? AND
 * last_checked = ?` — retry when another runner won.
 */
export async function getNextJob(nc: Nextcloud, now: number, options: { onlyTimeSensitive?: boolean; jobClasses?: string[]; excluded?: string[] } = {}) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const where: Expression[] = [lte("reserved_at", now - 12 * 3_600), lte("last_checked", now)];
    if (options.onlyTimeSensitive) where.push(eq("time_sensitive", 1));
    if (options.jobClasses?.length) where.push(or(...options.jobClasses.map((c) => eq("class", c))));
    if (options.excluded?.length) where.push(notInList("class", options.excluded));
    // ORDER BY last_checked ASC LIMIT 1 (+ id, so ties resolve the same way on every engine)
    const [row] = await nc.jobs.all().filter(and(...where)).sort("last_checked").sort("id").slice(0, 1).list();
    if (!row) return null;
    const reserved = await nc.jobs.patch(row.uuid, { reserved_at: now, last_checked: now }, { where: and(eq("reserved_at", row.reserved_at), eq("last_checked", row.last_checked)) });
    if (reserved) return reserved;
  }
  return null;
}

// ─── file locks ────────────────────────────────────────────────────────────────────────────────────

export const LOCK_SHARED = 1;
export const LOCK_EXCLUSIVE = 2;

/**
 * `DBLockingProvider`. `initLockField` is `insertIgnoreConflict`: an insert that must not overwrite.
 * `save()` with a natural uuid would *replace* a concurrent holder's row, and `create(…, { onConflict:
 * "ignore" })` exists only on the in-memory and SQLite backends (GAP), so a lock row gets a generated
 * uuid and the unique index on `key` is what refuses the second insert.
 */
export class DbLocking {
  constructor(
    private readonly nc: Nextcloud,
    private readonly now: () => number,
    private readonly ttl = 3_600
  ) {}

  private async initLockField(key: string, lock: number): Promise<number> {
    try {
      this.nc.fileLocks.save(this.nc.fileLocks.createInstance({ key, lock, ttl: this.now() + this.ttl }));
      await this.nc.fileLocks.persist();
      return 1;
    } catch (error) {
      if (isUniqueViolation(error)) return 0;
      throw error;
    }
  }

  private guarded(key: string, guard: Expression, spec: Parameters<Nextcloud["fileLocks"]["patchWhere"]>[1]): Promise<number> {
    return this.nc.fileLocks.patchWhere(and(eq("key", key), guard), spec);
  }

  async isLocked(key: string, type: number): Promise<boolean> {
    const [row] = await this.nc.fileLocks.all().filter(eq("key", key)).list();
    const value = row?.lock ?? 0;
    return type === LOCK_SHARED ? value > 0 : value === -1;
  }

  async acquireLock(key: string, type: number): Promise<boolean> {
    const expire = this.now() + this.ttl;
    if (type === LOCK_SHARED) {
      if ((await this.initLockField(key, 1)) > 0) return true;
      return (await this.guarded(key, gte("lock", 0), { lock: inc(1), ttl: expire })) === 1;
    }
    if ((await this.initLockField(key, -1)) > 0) return true;
    return (await this.guarded(key, eq("lock", 0), { lock: -1, ttl: expire })) === 1;
  }

  async releaseLock(key: string, type: number): Promise<void> {
    if (type === LOCK_EXCLUSIVE) await this.guarded(key, eq("lock", -1), { lock: 0 });
    else await this.guarded(key, gt("lock", 0), { lock: inc(-1) });
  }

  async changeLock(key: string, targetType: number): Promise<boolean> {
    const expire = this.now() + this.ttl;
    const changed =
      targetType === LOCK_SHARED
        ? await this.guarded(key, eq("lock", -1), { lock: 1, ttl: expire })
        : await this.guarded(key, eq("lock", 1), { lock: -1, ttl: expire });
    return changed === 1;
  }

  /** `cleanExpiredLocks`: `DELETE FROM file_locks WHERE ttl < now`. */
  async cleanExpiredLocks(): Promise<string[]> {
    const expired = await this.nc.fileLocks.all().filter(lt("ttl", this.now())).list();
    for (const row of expired) this.nc.fileLocks.remove(row);
    await this.nc.fileLocks.persist();
    return expired.map((r) => r.key).sort();
  }
}
