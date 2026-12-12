/**
 * Nextcloud server's core data layer — the file cache, sharing, app/user config, users and groups,
 * background jobs, file locks, mounts and system tags — ported to this ORM. See README.md for the
 * source commit and the pattern → modelling → status table.
 *
 * Modelling decisions (each one a data point, not glossed over):
 *
 * - **Numeric primary keys** (`fileid`, `numeric_id`, share `id`, …) are BIGINT AUTO_INCREMENT in
 *   Nextcloud. Here the uuid is the decimal id and an `integer()` column carries the same value, so
 *   ranges and ORDER BY are numeric. There is no AUTO_INCREMENT (GAP): the app allocates ids
 *   (`nextId`, a racy `max + 1`).
 * - **Composite primary keys** — `appconfig (appid, configkey)`, `preferences (userid, appid,
 *   configkey)`, `group_user (gid, uid)`, `systemtag_object_mapping (objecttype, objectid, systemtagid)`
 *   — become a deterministic uuid derived from the key parts plus a unique index over the columns.
 *   The uuid is the md5 of the parts (`naturalKey`), not a readable `"settings/email"` string,
 *   because MySQL caps the uuid at 64 characters (bug nextcloud-1).
 * - **Snowflake ids** (`jobs.id`, `job_runs.run_id`, Nextcloud 33+) are 64-bit and exceed 2^53, so
 *   they cannot be `integer()`. The uuid is the decimal string and `run_key` a zero-padded 20-digit
 *   copy that orders and range-compares like the number (GAP: no bigint type).
 * - **Booleans** are `integer()` 0/1 where Nextcloud uses SMALLINT (appconfig/preferences `lazy`,
 *   `storages.available`, `jobs.time_sensitive`, `share.accepted/mail_send/hide_download`) — the
 *   portable choice Nextcloud itself made for Oracle. `share.password_by_talk` and `reminder_sent` are
 *   real BOOLEAN columns in Nextcloud and are `boolean()` here.
 * - **path_hash / mount_point_hash** stay as app-computed hashes (md5 of the NFC path, as
 *   `Cache::normalizeData` does; `mount_point_hash` is xxh128 in Nextcloud, md5 here because
 *   node:crypto has no xxh128 — the library never sees the difference).
 * - **Joins** (`share ⋈ filecache ⋈ storages`, `mounts ⋈ filecache`, `preferences ⋈ group_user`)
 *   are semi-joins: one query for the keys, a second `inList`/`getMany` (GAP: no join).
 * - `filecache_extended` is the 1:1 extension table (`fileid` PK) — same uuid as its filecache row.
 * - `share.attributes` (Types::JSON, an array of `{scope,key,value}`) is an opaque `json()` blob;
 *   Nextcloud never queries into it.
 * - Users get one column Nextcloud does not have, `displayname_lower`: the workaround for
 *   `ORDER BY LOWER(displayname)` (GAP: no ORDER BY expression).
 */
import { createHash } from "node:crypto";
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Model, Repository } from "../../repository/Repository.ts";
import { text, integer, boolean, date, json } from "../../properties/factories.ts";
import { field } from "../../expressions/values.ts";

// --- app-side helpers (what Nextcloud's PHP computes before it talks to the database) ----------------

export const md5 = (value: string): string => createHash("md5").update(value).digest("hex");
export const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** A composite primary key as a uuid that fits every engine (see bug nextcloud-1 for why not readable). */
export const naturalKey = (...parts: Array<string | number>): string => md5(JSON.stringify(parts));

/** `Cache::normalize`: Unicode NFC (`\OC_Util::normalizeUnicode`), then trim slashes. */
export const normalizePath = (path: string): string => path.normalize("NFC").replace(/^\/+|\/+$/g, "");

/** PHP `dirname()` as `Cache::getParentPath` uses it: '' for a top-level entry. */
export const parentPath = (path: string): string => {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
};

export const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** `Storage::adjustStorageId`: storage ids longer than 64 bytes are stored as their md5. */
export const adjustStorageId = (storageId: string): string => (Buffer.byteLength(storageId) > 64 ? md5(storageId) : storageId);

/** `Group\Database::computeGid`: display names longer than 64 characters get a sha256 gid. */
export const computeGid = (displayName: string): string => ([...displayName].length > 64 ? sha256(displayName) : displayName);

/** `IShare::TYPE_*`. */
export const ShareType = { USER: 0, GROUP: 1, USERGROUP: 2, LINK: 3, EMAIL: 4 } as const;
/** `IShare::STATUS_*`. */
export const ShareStatus = { PENDING: 0, ACCEPTED: 1, REJECTED: 2 } as const;
/** `\OCP\Constants::PERMISSION_*`. */
export const Permission = { READ: 1, UPDATE: 2, CREATE: 4, DELETE: 8, SHARE: 16, ALL: 31 } as const;
/** `IUserConfig::FLAG_*`. */
export const ConfigFlag = { SENSITIVE: 1, INDEXED: 2 } as const;
/** `ISnowflakeGenerator::TS_OFFSET` (2025-10-01T00:00:00Z). */
export const SNOWFLAKE_TS_OFFSET = 1759276800;

/** `SnowflakeGenerator::packSnowflakeId` (64-bit branch), as a decimal string like Nextcloud returns it. */
export function snowflake(unixSeconds: number, milliseconds: number, serverId: number, isCli: 0 | 1, sequence: number): string {
  const seconds = BigInt(unixSeconds - SNOWFLAKE_TS_OFFSET) & 0x7fffffffn;
  const low = (BigInt(milliseconds & 0x3ff) << 22n) | (BigInt(serverId) << 13n) | (BigInt(isCli) << 12n) | BigInt(sequence);
  return ((seconds << 32n) | low).toString();
}

/** `SnowflakeGenerator::minForTimeId`. */
export const minForTimeId = (unixSeconds: number): string => snowflake(unixSeconds, 0, 0, 0, 0);

/** The order-preserving text form of an unsigned 64-bit id (20 digits, zero-padded). */
export const bigintKey = (decimal: string): string => decimal.padStart(20, "0");

// --- models -------------------------------------------------------------------------------------

export function defineNextcloudModels(orm: RepositoryManager) {
  /** oc_storages — one row per storage backend; `id` is the storage's string id ("home::alice"). */
  const storages = orm.define({
    name: "nc_storages",
    properties: {
      id: text(),
      numeric_id: integer(),
      available: integer({ default: 1 }),
      last_checked: integer()
    },
    indexes: [
      { name: "storages_id_index", fields: ["id"], unique: true },
      { name: "storages_numeric", fields: ["numeric_id"], unique: true }
    ]
  });

  /** oc_mimetypes — "httpd/unix-directory", "image", "image/png", … mapped to ids. */
  const mimetypes = orm.define({
    name: "nc_mimetypes",
    properties: { id: integer(), mimetype: text() },
    indexes: [
      { name: "mimetype_id_index", fields: ["mimetype"], unique: true },
      { name: "mimetypes_id", fields: ["id"], unique: true }
    ]
  });

  /** oc_filecache — the file tree of every storage. */
  const filecache = orm.define({
    name: "nc_filecache",
    properties: {
      fileid: integer(),
      storage: integer(),
      path: text(),
      path_hash: text(),
      parent: integer(),
      name: text(),
      mimetype: integer(),
      mimepart: integer(),
      size: integer(), // BIGINT; -1 = not yet calculated
      mtime: integer(),
      storage_mtime: integer(),
      encrypted: integer({ default: 0 }),
      unencrypted_size: integer({ default: 0 }),
      etag: text(),
      permissions: integer({ default: 0 }),
      checksum: text()
    },
    indexes: [
      { name: "fs_fileid", fields: ["fileid"], unique: true },
      { name: "fs_storage_path_hash", fields: ["storage", "path_hash"], unique: true },
      { name: "fs_parent_name_hash", fields: ["parent", "name"] },
      { name: "fs_storage_mimetype", fields: ["storage", "mimetype"] },
      { name: "fs_storage_mimepart", fields: ["storage", "mimepart"] },
      { name: "fs_storage_size", fields: ["storage", "size", "fileid"] },
      { name: "fs_parent", fields: ["parent"] },
      { name: "fs_name_hash", fields: ["name"] },
      { name: "fs_mtime", fields: ["mtime"] },
      { name: "fs_size", fields: ["size"] },
      { name: "fs_storage_path_prefix", fields: ["storage", "path"] }
    ]
  });

  /** oc_filecache_extended — 1:1 with filecache (PK fileid). */
  const filecacheExtended = orm.define({
    name: "nc_filecache_extended",
    properties: {
      fileid: integer(),
      metadata_etag: text(),
      creation_time: integer({ default: 0 }),
      upload_time: integer({ default: 0 })
    },
    indexes: [
      { name: "fce_fileid", fields: ["fileid"], unique: true },
      { name: "fce_ctime_idx", fields: ["creation_time"] },
      { name: "fce_utime_idx", fields: ["upload_time"] }
    ]
  });

  /** oc_mounts — the cached mount points of every user. */
  const mounts = orm.define({
    name: "nc_mounts",
    properties: {
      id: integer(),
      storage_id: integer(),
      root_id: integer(),
      user_id: text(),
      mount_point: text(),
      mount_point_hash: text(),
      mount_id: integer(),
      mount_provider_class: text()
    },
    indexes: [
      { name: "mounts_user_path_root_index", fields: ["user_id", "mount_point_hash", "root_id"], unique: true },
      { name: "mounts_storage_index", fields: ["storage_id"] },
      { name: "mounts_root_index", fields: ["root_id"] },
      { name: "mounts_mount_id_index", fields: ["mount_id"] },
      { name: "mounts_class_index", fields: ["mount_provider_class"] },
      { name: "mount_user_storage", fields: ["storage_id", "user_id"] }
    ]
  });

  /** oc_share — user, group, per-user group overrides (USERGROUP) and link shares in one table. */
  const share = orm.define({
    name: "nc_share",
    properties: {
      id: integer(),
      share_type: integer(),
      share_with: text(), // a uid, a gid, an e-mail … depending on share_type
      password: text(),
      uid_owner: text(),
      uid_initiator: text(),
      parent: integer(), // a USERGROUP row points at its GROUP share
      item_type: text(), // "file" | "folder"
      item_source: text(), // VARCHAR holding the file id (Nextcloud writes the int into a string column)
      item_target: text(),
      file_source: integer(),
      file_target: text(),
      permissions: integer({ default: 0 }),
      stime: integer({ default: 0 }),
      accepted: integer({ default: 0 }),
      expiration: date(),
      token: text(),
      mail_send: integer({ default: 0 }),
      label: text(),
      note: text(),
      hide_download: integer({ default: 0 }),
      attributes: json<Array<{ scope: string; key: string; value: unknown }>>(),
      password_by_talk: boolean({ default: false }),
      reminder_sent: boolean({ default: false })
    },
    indexes: [
      { name: "share_id", fields: ["id"], unique: true },
      { name: "item_share_type_index", fields: ["item_type", "share_type"] },
      { name: "file_source_index", fields: ["file_source"] },
      { name: "token_index", fields: ["token"] },
      { name: "share_with_index", fields: ["share_with"] },
      { name: "share_with_file_target_index", fields: ["share_with", "file_target"] },
      { name: "parent_index", fields: ["parent"] },
      { name: "owner_index", fields: ["uid_owner"] },
      { name: "initiator_index", fields: ["uid_initiator"] }
    ]
  });

  /** oc_appconfig — PK (appid, configkey). `type` is a bitmask (VALUE_SENSITIVE = 1, …); `lazy` 0/1. */
  const appconfig = orm.define({
    name: "nc_appconfig",
    properties: {
      appid: text(),
      configkey: text(),
      configvalue: text(),
      type: integer({ default: 2 }),
      lazy: integer({ default: 0 })
    },
    indexes: [
      { name: "appconfig_pk", fields: ["appid", "configkey"], unique: true },
      { name: "ac_lazy_i", fields: ["lazy"] }
    ]
  });

  /** oc_preferences — PK (userid, appid, configkey); `flags` bitmask, `indexed` searchable copy. */
  const preferences = orm.define({
    name: "nc_preferences",
    properties: {
      userid: text(),
      appid: text(),
      configkey: text(),
      configvalue: text(),
      lazy: integer({ default: 0 }),
      type: integer({ default: 0 }),
      flags: integer({ default: 0 }),
      indexed: text({ default: "" })
    },
    indexes: [
      { name: "preferences_pk", fields: ["userid", "appid", "configkey"], unique: true },
      { name: "prefs_uid_lazy_i", fields: ["userid", "lazy"] },
      { name: "prefs_app_key_ind_fl_i", fields: ["appid", "configkey", "indexed", "flags"] }
    ]
  });

  /** oc_users — PK uid (case-sensitive); `uid_lower` carries case-insensitive identity. */
  const users = orm.define({
    name: "nc_users",
    properties: {
      uid: text(),
      uid_lower: text(),
      displayname: text(),
      displayname_lower: text(), // not in Nextcloud — the ORDER BY LOWER(displayname) workaround
      password: text({ default: "" })
    },
    indexes: [
      { name: "users_uid", fields: ["uid"], unique: true },
      // Nextcloud indexes uid_lower without UNIQUE and checks userExists() in PHP first; the port can
      // let the store enforce case-insensitive uniqueness through the shadow column.
      { name: "user_uid_lower", fields: ["uid_lower"], unique: true }
    ]
  });

  /** oc_groups — PK gid. */
  const groups = orm.define({
    name: "nc_groups",
    properties: { gid: text(), displayname: text() },
    indexes: [{ name: "groups_gid", fields: ["gid"], unique: true }]
  });

  /** oc_group_user — PK (gid, uid): the users ⇄ groups many-to-many. */
  const groupUser = orm.define({
    name: "nc_group_user",
    properties: { gid: text(), uid: text() },
    indexes: [
      { name: "group_user_pk", fields: ["gid", "uid"], unique: true },
      { name: "gu_uid_index", fields: ["uid"] }
    ]
  });

  /** oc_jobs — the background job queue; `id` is a snowflake (> 2^53) since Nextcloud 33. */
  const jobs = orm.define({
    name: "nc_jobs",
    properties: {
      id: text(), // decimal snowflake
      class: text(),
      argument: text(),
      argument_hash: text(),
      last_run: integer({ default: 0 }),
      last_checked: integer({ default: 0 }),
      reserved_at: integer({ default: 0 }),
      execution_duration: integer({ default: 0 }),
      time_sensitive: integer({ default: 1 })
    },
    indexes: [
      { name: "job_class_index", fields: ["class"] },
      { name: "job_lastcheck_reserved", fields: ["last_checked", "reserved_at"] },
      { name: "job_argument_hash", fields: ["class", "argument_hash"] },
      { name: "jobs_time_sensitive", fields: ["time_sensitive"] }
    ]
  });

  /** oc_job_runs (Nextcloud 34) — PK run_id, a snowflake; deleted by `run_id < minForTimeId(t)`. */
  const jobRuns = orm.define({
    name: "nc_job_runs",
    properties: {
      run_id: text(), // decimal snowflake, as Nextcloud hands it around
      run_key: text(), // zero-padded 20-digit copy: the order-preserving form (GAP: no bigint type)
      class_id: text(),
      pid: integer(),
      status: integer(),
      duration: integer({ default: 0 }),
      ram_peak_usage: integer({ default: 0 })
    },
    indexes: [
      { name: "job_runs_key", fields: ["run_key"], unique: true },
      { name: "status", fields: ["status"] }
    ]
  });

  /** oc_file_locks — the database locking provider: `lock` > 0 shared count, -1 exclusive. */
  const fileLocks = orm.define({
    name: "nc_file_locks",
    properties: { key: text(), lock: integer({ default: 0 }), ttl: integer({ default: -1 }) },
    indexes: [
      { name: "lock_key_index", fields: ["key"], unique: true },
      { name: "lock_ttl_index", fields: ["ttl"] }
    ]
  });

  /** oc_systemtag — UNIQUE (name, visibility, editable). */
  const systemtag = orm.define({
    name: "nc_systemtag",
    properties: {
      id: integer(),
      name: text(),
      visibility: integer({ default: 1 }),
      editable: integer({ default: 1 }),
      etag: text(),
      color: text()
    },
    indexes: [
      { name: "systemtag_id", fields: ["id"], unique: true },
      { name: "tag_ident", fields: ["name", "visibility", "editable"], unique: true }
    ]
  });

  /** oc_systemtag_object_mapping — PK (objecttype, objectid, systemtagid): a polymorphic many-to-many. */
  const systemtagObjectMapping = orm.define({
    name: "nc_systemtag_object_mapping",
    properties: {
      objectid: text(), // VARCHAR(64): a file id for objecttype "files", anything for other types
      objecttype: text(),
      systemtagid: integer()
    },
    indexes: [
      { name: "som_pk", fields: ["objecttype", "objectid", "systemtagid"], unique: true },
      { name: "systag_by_tagid", fields: ["systemtagid", "objecttype"] },
      { name: "systag_by_objectid", fields: ["objectid"] },
      { name: "systag_objecttype", fields: ["objecttype"] }
    ]
  });

  return {
    storages,
    mimetypes,
    filecache,
    filecacheExtended,
    mounts,
    share,
    appconfig,
    preferences,
    users,
    groups,
    groupUser,
    jobs,
    jobRuns,
    fileLocks,
    systemtag,
    systemtagObjectMapping
  };
}

export type Nextcloud = ReturnType<typeof defineNextcloudModels>;
export type FileCacheRow = Model<Nextcloud["filecache"]>;
export type ShareRow = Model<Nextcloud["share"]>;
export type JobRow = Model<Nextcloud["jobs"]>;

/**
 * AUTO_INCREMENT stand-in: `MAX(col) + 1`. Racy between processes — two inserts can pick the same id
 * (the unique index on the id column then rejects the second). See the GAP test "AUTO_INCREMENT".
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function nextId(repo: Repository<any>, column: string): Promise<number> {
  const { top } = await repo.all().aggregate((a) => ({ top: a.max(field(column)) }));
  return top + 1;
}
