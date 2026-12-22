import type { Context } from "../core/types.ts";
import { byRecord, recordKey, standingChange } from "./merge.ts";
import { notifyAll } from "./notify.ts";
import type {
  SyncChange,
  SyncCursor,
  SyncPullOptions,
  SyncPullResult,
  SyncPushResult,
  SyncTarget,
  SyncChangesListener
} from "../core/SyncTarget.ts";

/**
 * A reference `SyncTarget` server (ARCHITECTURE.md §9): an append-only changelog with last-write-
 * wins by HLC version. Useful as a test/demo "server" that two `SyncBackend` replicas sync through.
 * The cursor is simply the log length at pull time, so a client pulls only what it hasn't seen.
 */
export class InMemorySyncTarget implements SyncTarget {
  private readonly log: SyncChange[] = [];
  private readonly listeners = new Set<SyncChangesListener>();

  async pull(cursor: SyncCursor | null, _ctx: Context, options?: SyncPullOptions): Promise<SyncPullResult> {
    const from = cursor ? Number(cursor) : 0;
    const limit = options?.limit;
    const to = limit !== undefined && limit > 0 ? Math.min(this.log.length, from + limit) : this.log.length;
    const changes = options?.merged ? this.merged(from, to) : this.log.slice(from, to);
    return { changes, cursor: String(to), ...(to < this.log.length ? { hasMore: true } : {}) };
  }

  /** The log's changes from `from` to `to`, the last field-level one of each record as the record stands (`SyncPullOptions.merged`). */
  private merged(from: number, to: number): SyncChange[] {
    const logged = byRecord(this.log);
    const last = new Map(this.log.filter((change) => change.fieldVersions).map((change) => [recordKey(change), change]));
    return this.log.slice(from, to).flatMap((change) => {
      if (!change.fieldVersions) return [change];
      return last.get(recordKey(change)) === change ? [standingChange(logged.get(recordKey(change))!)!] : [];
    });
  }

  async push(changes: SyncChange[], _ctx: Context): Promise<SyncPushResult> {
    const acknowledged: string[] = [];
    const conflicts: SyncChange[] = [];
    const accepted: SyncChange[] = [];

    for (const change of changes) {
      // Field-level changes are never a whole-record conflict — a concurrent edit to a *different*
      // field must not be dropped. Append + acknowledge; clients merge per-field on pull.
      const current = this.latestChange(change.model, change.uuid);
      if (!current || change.fieldVersions || change.version > current.version) {
        this.log.push(change);
        acknowledged.push(change.uuid);
        accepted.push(change);
        // … but a removal counts for all of them: a record its device made anew has to be made past it.
        if (current?.kind === "removed" && change.version <= current.version) conflicts.push(current);
      } else {
        // Server already holds a newer version — report it so the client adopts it.
        conflicts.push(current);
      }
    }
    if (accepted.length) notifyAll(this.listeners, accepted);
    return { acknowledged, conflicts };
  }

  subscribe(listener: SyncChangesListener, _ctx: Context): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async latest(model: string, uuid: string, _ctx: Context): Promise<SyncChange | null> {
    return this.latestChange(model, uuid) ?? null;
  }

  async standing(records: ReadonlyArray<Pick<SyncChange, "model" | "uuid">>, _ctx: Context): Promise<SyncChange[]> {
    const named = new Set(records.map(recordKey));
    return this.log.filter((change) => named.has(recordKey(change)));
  }

  /** The most recent logged change for a record, if any. */
  private latestChange(model: string, uuid: string): SyncChange | undefined {
    let result: SyncChange | undefined;
    for (const change of this.log) {
      if (change.model === model && change.uuid === uuid) {
        if (!result || change.version > result.version) result = change;
      }
    }
    return result;
  }
}
