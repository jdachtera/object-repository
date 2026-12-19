/**
 * `object-repository/sqlite` — SQLite as a columnar SQL store (a typed column per scalar field, the rest in
 * `_extra`), and its Cloudflare **D1** preset. Both run over the same async-tolerant `SqliteDatabase` seam,
 * so `node:sqlite` on the server and D1 on the edge share one implementation.
 */
export { SQLiteBackend } from "./SQLiteBackend.ts";
export type { SqliteBackendOptions, SqliteDatabase, SqliteStatement, SqliteWrite, Awaitable } from "./SQLiteBackend.ts";
export { D1Backend } from "./D1Backend.ts";
export type { D1Database, D1PreparedStatement } from "./D1Backend.ts";
export { sqliteColumnsSql, sqliteLibraryModels } from "./blobLayout.ts";
export type { ModelLayout } from "./blobLayout.ts";
export { SqliteBlobLayoutError } from "../sql/SqlBackend.ts";
