/**
 * A small, deterministic Nextcloud instance: three storages (two home storages, one external), a file
 * tree with a 5 GB photo, a not-yet-sized folder, LIKE metacharacters / Unicode / emoji / case-twin
 * names and a trashbin; user, group, per-user group override and link shares (one pointing at a
 * deleted file, one into the trashbin); app and user config; users and groups; snowflake-keyed jobs
 * and job runs; file locks; cached mounts; and system tags on files and comments.
 */
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import {
  defineNextcloudModels,
  md5,
  sha256,
  naturalKey,
  parentPath,
  basename,
  adjustStorageId,
  computeGid,
  snowflake,
  bigintKey,
  ShareType,
  ShareStatus,
  Permission,
  ConfigFlag,
  SNOWFLAKE_TS_OFFSET,
  type Nextcloud
} from "./models.ts";

/** "Now" for the fixture: 2025-12-06T05:46:40Z, in Unix seconds as Nextcloud stores it. */
export const T = 1_765_000_000;

export const MIME = {
  httpd: 1,
  folder: 2, // httpd/unix-directory
  text: 3,
  "text/plain": 4,
  "text/markdown": 5,
  image: 6,
  "image/jpeg": 7,
  "image/x-dcraw": 8,
  application: 9,
  "application/pdf": 10
} as const;
const MIME_NAMES: Record<number, string> = {
  1: "httpd",
  2: "httpd/unix-directory",
  3: "text",
  4: "text/plain",
  5: "text/markdown",
  6: "image",
  7: "image/jpeg",
  8: "image/x-dcraw",
  9: "application",
  10: "application/pdf"
};

export const LONG_OBJECT_STORE_ID = "object::store:amazon::nextcloud-primary-bucket-eu-central-1-for-the-whole-organisation";
export const LONG_GROUP_NAME = "Department of Very Long Names and Even Longer Descriptions — Board Room";

type Entry = [fileid: number, storage: number, path: string, mime: keyof typeof MIME, size: number, mtime: number];

/** [fileid, storage, path, mimetype, size, mtime]. Paths are already NFC. */
export const FILES: Entry[] = [
  [1, 1, "", "folder", -1, T],
  [2, 1, "files", "folder", -1, T],
  [3, 1, "files/Documents", "folder", 1_900, T],
  [4, 1, "files/Documents/Übersicht.md", "text/markdown", 1_200, T + 100],
  [5, 1, "files/Documents/readme.md", "text/markdown", 300, T + 300],
  [6, 1, "files/Documents/README.md", "text/markdown", 400, T + 300],
  [7, 1, "files/Photos_2024", "folder", -1, T],
  [8, 1, "files/Photos_2024/IMG_0001.jpg", "image/jpeg", 5_000_000_000, T + 200],
  [9, 1, "files/Photos_2024/IMG_0002.jpg", "image/jpeg", 3_200_000, T + 300],
  [10, 1, "files/Photos_2024/Raw", "folder", -1, T],
  [11, 1, "files/Photos_2024/Raw/DSC_9999.NEF", "image/x-dcraw", 48_000_000, T + 50],
  [12, 1, "files/100%_done", "folder", 250_000, T],
  [13, 1, "files/100%_done/report.pdf", "application/pdf", 250_000, T + 400],
  [14, 1, "files/1000_done", "folder", 42, T],
  [15, 1, "files/1000_done/notes.txt", "text/plain", 42, T + 300],
  [16, 1, "files/日本語フォルダ", "folder", 10, T],
  [17, 1, "files/日本語フォルダ/😀 emoji.txt", "text/plain", 10, T + 10],
  [18, 1, "files_trashbin", "folder", 77, T],
  [19, 1, "files_trashbin/files", "folder", 77, T],
  [20, 1, "files_trashbin/files/old.txt.d1700000000", "text/plain", 77, T - 5_000],
  [21, 2, "", "folder", 555, T],
  [22, 2, "files", "folder", 555, T],
  [23, 2, "files/Notes from bob.txt", "text/plain", 555, T + 500],
  [24, 3, "", "folder", 9_999, T],
  [25, 3, "Team Handbook.pdf", "application/pdf", 9_999, T + 600]
];

const mimepart = (mime: string): number => MIME[mime.split("/")[0] as keyof typeof MIME];

export async function seedNextcloud(nc: Nextcloud): Promise<void> {
  // mimetypes
  for (const [id, mimetype] of Object.entries(MIME_NAMES)) nc.mimetypes.save(nc.mimetypes.createInstance({ uuid: id, id: Number(id), mimetype }));

  // storages
  ["home::alice", "home::bob", "local::/srv/shared/", adjustStorageId(LONG_OBJECT_STORE_ID)].forEach((id, i) =>
    nc.storages.save(nc.storages.createInstance({ uuid: String(i + 1), id, numeric_id: i + 1, available: 1 }))
  );

  // filecache
  const idOf = new Map(FILES.map(([fileid, storage, path]) => [`${storage}:${path}`, fileid]));
  for (const [fileid, storage, path, mime, size, mtime] of FILES) {
    const name = MIME_NAMES[MIME[mime]]!;
    nc.filecache.save(
      nc.filecache.createInstance({
        uuid: String(fileid),
        fileid,
        storage,
        path,
        path_hash: md5(path),
        parent: path === "" ? -1 : idOf.get(`${storage}:${parentPath(path)}`)!,
        name: basename(path),
        mimetype: MIME[mime],
        mimepart: mimepart(name),
        size,
        mtime,
        storage_mtime: mtime,
        etag: `e${fileid}`,
        permissions: mime === "folder" ? Permission.ALL : Permission.ALL - Permission.CREATE,
        ...(fileid === 8 ? { checksum: "SHA1:da39a3ee5e6b4b0d3255bfef95601890afd80709" } : {})
      })
    );
  }
  nc.filecacheExtended.save(nc.filecacheExtended.createInstance({ uuid: "4", fileid: 4, creation_time: T - 1_000, upload_time: T + 100 }));
  nc.filecacheExtended.save(nc.filecacheExtended.createInstance({ uuid: "8", fileid: 8, metadata_etag: "m8", upload_time: T + 200 }));

  // users
  const users: Array<[string, string]> = [
    ["alice", "Alice Liddell"],
    ["bob", "Bob Builder"],
    ["Charlie", "charlie brown"],
    ["jörg", "Jörg Müller"],
    ["zoe", "Zoë"]
  ];
  for (const [uid, displayname] of users) {
    nc.users.save(
      nc.users.createInstance({ uuid: uid, uid, uid_lower: uid.toLowerCase(), displayname, displayname_lower: displayname.toLowerCase(), password: `3|$argon2id$${uid}` })
    );
  }

  // groups + memberships
  const longGid = computeGid(LONG_GROUP_NAME);
  for (const [gid, displayname] of [
    ["admin", "admin"],
    ["staff", "Staff"],
    ["Ärzte", "Ärzte"],
    [longGid, LONG_GROUP_NAME]
  ]) {
    nc.groups.save(nc.groups.createInstance({ uuid: gid, gid, displayname }));
  }
  for (const [gid, uid] of [
    ["admin", "alice"],
    ["staff", "alice"],
    ["staff", "bob"],
    ["staff", "Charlie"],
    ["staff", "jörg"],
    ["Ärzte", "jörg"],
    ["Ärzte", "zoe"],
    [longGid, "bob"]
  ]) {
    nc.groupUser.save(nc.groupUser.createInstance({ uuid: naturalKey(gid!, uid!), gid, uid }));
  }

  // preferences
  const pref = (userid: string, appid: string, configkey: string, configvalue: string, extra: { lazy?: number; flags?: number; type?: number } = {}) =>
    nc.preferences.save(
      nc.preferences.createInstance({
        uuid: naturalKey(userid, appid, configkey),
        userid,
        appid,
        configkey,
        configvalue,
        lazy: extra.lazy ?? 0,
        type: extra.type ?? 0,
        flags: extra.flags ?? 0,
        indexed: (extra.flags ?? 0) & ConfigFlag.INDEXED ? configvalue : ""
      })
    );
  pref("alice", "settings", "email", "alice@example.com", { flags: ConfigFlag.INDEXED });
  pref("bob", "settings", "email", "Bob@Example.COM", { flags: ConfigFlag.INDEXED });
  pref("Charlie", "settings", "email", "charlie@example.com"); // pre-Lexicon row: not indexed
  pref("jörg", "settings", "email", "joerg@example.de", { flags: ConfigFlag.INDEXED | ConfigFlag.SENSITIVE });
  pref("Charlie", "core", "enabled", "false");
  pref("zoe", "core", "enabled", "false");
  pref("jörg", "core", "enabled", "true");
  pref("alice", "login", "lastLogin", String(T + 500));
  pref("bob", "login", "lastLogin", String(T + 900));
  pref("jörg", "login", "lastLogin", String(T + 900));
  pref("zoe", "login", "lastLogin", String(T - 10_000));
  pref("alice", "files", "quota", "10 GB");
  pref("alice", "dashboard", "layout", '["recommendations","spreed","mail","calendar"]', { lazy: 1 });
  pref("bob", "files_sharing", "share_folder", "/Shared");

  // appconfig (type bitmask: SENSITIVE 1, MIXED 2, STRING 4, INT 8, …)
  const app = (appid: string, configkey: string, configvalue: string, type = 2, lazy = 0) =>
    nc.appconfig.save(nc.appconfig.createInstance({ uuid: naturalKey(appid, configkey), appid, configkey, configvalue, type, lazy }));
  app("core", "installedat", "1700000000.1234", 2);
  app("core", "vendor", "nextcloud", 4);
  app("files", "default_quota", "5 GB", 4);
  app("theming", "name", "Cloud", 4);
  app("dashboard", "layout", '["recommendations","spreed"]', 64, 1);
  app("mail", "smtp_password", "hunter2", 4 | 1, 1);
  app("backgroundjob", "lastjob", "42", 8);
  app("files_external", "user_mounting_backends_allowed_for_the_whole_instance_and_all_tenants", "ftp,dav,owncloud,sftp", 4);

  // shares
  const shareRow = (id: number, fields: Record<string, unknown>) =>
    nc.share.save(
      nc.share.createInstance({
        uuid: String(id),
        id,
        item_type: "file",
        uid_owner: "alice",
        uid_initiator: "alice",
        stime: T - 1_000 + id,
        ...fields,
        item_source: String(fields.file_source)
      } as never)
    );
  shareRow(1, { share_type: ShareType.USER, share_with: "bob", item_type: "folder", file_source: 3, file_target: "/Documents", permissions: Permission.ALL, accepted: ShareStatus.ACCEPTED });
  shareRow(2, { share_type: ShareType.GROUP, share_with: "staff", item_type: "folder", file_source: 7, file_target: "/Photos_2024", permissions: Permission.READ | Permission.SHARE });
  shareRow(3, {
    share_type: ShareType.USERGROUP,
    share_with: "bob",
    parent: 2,
    item_type: "folder",
    file_source: 7,
    file_target: "/Shared/Photos_2024",
    permissions: Permission.READ | Permission.SHARE,
    accepted: ShareStatus.ACCEPTED
  });
  shareRow(4, {
    share_type: ShareType.LINK,
    file_source: 4,
    file_target: "/Übersicht.md",
    permissions: Permission.READ,
    token: "Kq9Hh2NbYw7cRe3",
    expiration: new Date("2026-01-01T00:00:00Z"),
    label: "Public notes",
    attributes: [{ scope: "permissions", key: "download", value: true }]
  });
  shareRow(5, {
    share_type: ShareType.LINK,
    item_type: "folder",
    file_source: 12,
    file_target: "/100%_done",
    permissions: Permission.READ,
    token: "aXbY9",
    hide_download: 1,
    password: "3|$argon2id$v=19$link",
    note: "Q4 numbers — don't forward 🙏"
  });
  shareRow(6, { share_type: ShareType.USER, share_with: "Charlie", file_source: 20, file_target: "/old.txt", permissions: Permission.READ, accepted: ShareStatus.ACCEPTED });
  shareRow(7, {
    share_type: ShareType.USER,
    share_with: "alice",
    uid_owner: "bob",
    uid_initiator: "bob",
    file_source: 23,
    file_target: "/Notes from bob.txt",
    permissions: Permission.READ | Permission.UPDATE | Permission.SHARE,
    accepted: ShareStatus.PENDING
  });
  shareRow(8, { share_type: ShareType.USER, share_with: "bob", file_source: 999, file_target: "/ghost.txt", permissions: Permission.READ, accepted: ShareStatus.ACCEPTED });
  shareRow(9, { share_type: ShareType.GROUP, share_with: "Ärzte", file_source: 4, file_target: "/Übersicht.md", permissions: Permission.READ });
  shareRow(10, { share_type: ShareType.USER, share_with: "jörg", file_source: 8, file_target: "/Photos_2024/IMG_0001.jpg", permissions: Permission.READ, accepted: ShareStatus.ACCEPTED });
  shareRow(11, {
    share_type: ShareType.LINK,
    uid_owner: "bob",
    uid_initiator: "bob",
    file_source: 23,
    file_target: "/Notes from bob.txt",
    permissions: Permission.READ,
    token: "bobLink",
    expiration: new Date("2027-01-01T00:00:00Z")
  });

  // jobs (snowflake ids) and job runs
  const job = (sequence: number, cls: string, argument: string, fields: Record<string, number>) => {
    const id = snowflake(T - 86_400 + sequence, 123, 7, 1, sequence);
    nc.jobs.save(nc.jobs.createInstance({ uuid: id, id, class: cls, argument, argument_hash: sha256(argument), ...fields }));
  };
  job(1, "OCA\\Files\\BackgroundJob\\ScanFiles", "null", { time_sensitive: 0, last_checked: T - 100, last_run: T - 3_600 });
  job(2, "OC\\Core\\BackgroundJobs\\CleanupLoginFlowV2", "null", { time_sensitive: 1, last_checked: T - 50 });
  job(3, "OCA\\Files_Sharing\\ExpireSharesJob", "null", { time_sensitive: 1, last_checked: T - 200, reserved_at: T - 60 });
  job(4, "OCA\\Files\\BackgroundJob\\ScanFiles", '{"userId":"alice"}', { time_sensitive: 0, last_checked: T - 100, reserved_at: T - 13 * 3_600 });
  job(5, "OCA\\Text\\BackgroundJob\\Cleanup", "null", { time_sensitive: 1, last_checked: T - 500 });
  job(6, "OCA\\Files_Versions\\BackgroundJob\\ExpireVersions", '{"uid":"bob"}', { time_sensitive: 1, last_checked: T + 1_000 });

  // run ids from the first second after the snowflake epoch to ten months later: 10 to 18 digits
  const runs: Array<[number, number]> = [
    [SNOWFLAKE_TS_OFFSET + 1, 1],
    [SNOWFLAKE_TS_OFFSET + 3_000, 2],
    [SNOWFLAKE_TS_OFFSET + 2_600_000, 1],
    [T - 7_200, 3],
    [T - 60, 0],
    [T, 1]
  ];
  runs.forEach(([when, status], i) => {
    const runId = snowflake(when, i * 7, 7, 1, i);
    nc.jobRuns.save(nc.jobRuns.createInstance({ uuid: runId, run_id: runId, run_key: bigintKey(runId), class_id: "1", pid: 4_000 + i, status, duration: i * 10 }));
  });

  // file locks: free, shared ×2, exclusive, expired
  const lock = (path: string, value: number, ttl: number) => {
    const key = `files/${md5(path)}`;
    nc.fileLocks.save(nc.fileLocks.createInstance({ uuid: key, key, lock: value, ttl }));
  };
  lock("home::alice::files/Documents", 0, T + 3_600);
  lock("home::alice::files/Photos_2024", 2, T + 3_600);
  lock("home::bob::files", -1, T + 3_600);
  lock("home::alice::files/stale", 1, T - 10);

  // cached mounts
  const mount = (id: number, storage_id: number, root_id: number, user_id: string, mount_point: string, cls: string, mount_id?: number) =>
    nc.mounts.save(
      nc.mounts.createInstance({
        uuid: String(id),
        id,
        storage_id,
        root_id,
        user_id,
        mount_point,
        mount_point_hash: md5(mount_point),
        mount_provider_class: cls,
        ...(mount_id === undefined ? {} : { mount_id })
      })
    );
  mount(1, 1, 1, "alice", "/alice/", "OC\\Files\\Mount\\LocalHomeMountProvider");
  mount(2, 2, 21, "bob", "/bob/", "OC\\Files\\Mount\\LocalHomeMountProvider");
  mount(3, 1, 3, "bob", "/bob/files/Documents/", "OCA\\Files_Sharing\\MountProvider");
  mount(4, 3, 24, "alice", "/alice/files/Shared Storage/", "OCA\\Files_External\\Config\\ConfigAdapter", 42);
  mount(5, 3, 24, "bob", "/bob/files/Shared Storage/", "OCA\\Files_External\\Config\\ConfigAdapter", 42);
  mount(6, 1, 7, "jörg", "/jörg/files/Photos_2024/", "OCA\\Files_Sharing\\MountProvider");

  // system tags (UNIQUE name+visibility+editable is case-sensitive: "important" and "Important" coexist)
  [
    [1, "important", 1, 1],
    [2, "confidential", 0, 0],
    [3, "Important", 1, 1],
    [4, "Ärztlich", 1, 1]
  ].forEach(([id, name, visibility, editable]) =>
    nc.systemtag.save(nc.systemtag.createInstance({ uuid: String(id), id: id as number, name: name as string, visibility: visibility as number, editable: editable as number, etag: `t${id}` }))
  );
  for (const [objecttype, objectid, systemtagid] of [
    ["files", "4", 1],
    ["files", "8", 1],
    ["files", "8", 2],
    ["files", "13", 1],
    ["files", "10", 2],
    ["files", "25", 3],
    ["files", "9", 1],
    ["comments", "77", 1]
  ] as const) {
    nc.systemtagObjectMapping.save(
      nc.systemtagObjectMapping.createInstance({ uuid: naturalKey(objecttype, objectid, systemtagid), objecttype, objectid, systemtagid })
    );
  }

  await nc.storages.persist();
}

/** A fresh manager on `backend` with every model defined and the fixture seeded. */
export async function nextcloud(backend: Backend): Promise<{ orm: RepositoryManager; nc: Nextcloud }> {
  const orm = new RepositoryManager({ backend });
  const nc = defineNextcloudModels(orm);
  await orm.ready();
  await seedNextcloud(nc);
  return { orm, nc };
}

/** The models on `backend`, defined but empty (for bug reproductions that seed their own rows). */
export async function emptyNextcloud(backend: Backend): Promise<{ orm: RepositoryManager; nc: Nextcloud }> {
  const orm = new RepositoryManager({ backend });
  const nc = defineNextcloudModels(orm);
  await orm.ready();
  return { orm, nc };
}
