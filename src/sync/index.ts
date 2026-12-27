/**
 * Offline-first sync (ARCHITECTURE.md §9): a composite backend that delegates to a local store and
 * reconciles with a remote `SyncTarget`, ordering concurrent edits with a hybrid logical clock.
 */
export { SyncBackend, SyncSchemaError } from "./SyncBackend.ts";
export { lastWriteWins } from "./merge.ts";
export type { SyncBackendOptions, SyncConflict, SyncRejectedChange, SyncUniqueConflict, SyncWatchOptions } from "./SyncBackend.ts";
export type { SyncIgnoredFields } from "./SyncBackend.ts";
export { InMemorySyncTarget } from "./InMemorySyncTarget.ts";
export { BackendSyncTarget } from "./BackendSyncTarget.ts";
export type { BackendSyncTargetOptions, CompactOptions, SyncMerge, SyncMergeInput, SyncStampInput } from "./BackendSyncTarget.ts";
export { RemoteSyncTarget } from "./RemoteSyncTarget.ts";
export { HybridLogicalClock } from "./hlc.ts";
