import type { Context } from "../core/types.ts";
import { LoggedRecord, isUnaware, recordKey, withTombstone } from "./merge.ts";
import { notifyAll } from "./notify.ts";
import type {
  SyncChange,
  SyncCursor,
  SyncPullOptions,
  SyncPullResult,
  SyncPushOptions,
  SyncPushResult,
  SyncRejection,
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
  /** The logged change of each record with the highest version (`recordKey`). */
  private readonly newest = new Map<string, SyncChange>();
  /** What the log has of each record comes to. */
  private readonly records = new Map<string, LoggedRecord>();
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
    const last = new Map(this.log.filter((change) => change.fieldVersions).map((change) => [recordKey(change), change]));
    return this.log.slice(from, to).flatMap((change) => {
      if (!change.fieldVersions) return [change];
      return last.get(recordKey(change)) === change ? [new LoggedRecord(this.records.get(recordKey(change))!.parts()).standing!] : [];
    });
  }

  /** As `BackendSyncTarget.judges`. */
  get judges(): boolean {
    return this.push === InMemorySyncTarget.prototype.push;
  }

  async push(changes: SyncChange[], _ctx: Context, options?: SyncPushOptions): Promise<SyncPushResult> {
    const acknowledged: string[] = [];
    const conflicts: SyncChange[] = [];
    const rejected: SyncRejection[] = [];
    const accepted: SyncChange[] = [];
    const before = this.log.length;

    try {
      for (const sent of changes.map(withTombstone)) {
        const key = recordKey(sent);
        const record = this.records.get(key) ?? new LoggedRecord();
        const change = options?.judge ? options.judge(sent, record) : sent;
        if (!change) {
          conflicts.push(record.standing!);
          continue;
        }
        if ("code" in change) {
          rejected.push({ model: sent.model, uuid: sent.uuid, ...change });
          continue;
        }
        // Field-level changes are never a whole-record conflict — a concurrent edit to a *different*
        // field must not be dropped. Append + acknowledge; clients merge per-field on pull.
        const current = this.newest.get(key);
        if (!current || change.fieldVersions || change.version > current.version) {
          this.append(change);
          acknowledged.push(change.uuid);
          accepted.push(change);
          if (change.version !== sent.version) conflicts.push(change); // its device is to have it as it is stored
          // … but a removal counts for all of them: a record its device made anew has to be made past it.
          if (current?.kind === "removed" && isUnaware(change, current)) conflicts.push(current);
        } else {
          // Server already holds a newer version — report it so the client adopts it.
          conflicts.push(current);
        }
      }
    } catch (error) {
      // A rule that throws: nothing of the push is stored.
      const log = this.log.splice(0).slice(0, before);
      this.newest.clear();
      this.records.clear();
      for (const change of log) this.append(change);
      throw error;
    }
    if (accepted.length) notifyAll(this.listeners, accepted);
    return { acknowledged, conflicts, ...(rejected.length ? { rejected } : {}) };
  }

  private append(change: SyncChange): void {
    const key = recordKey(change);
    const [newest, record] = [this.newest.get(key), this.records.get(key) ?? new LoggedRecord()];
    this.log.push(change);
    if (!newest || change.version > newest.version) this.newest.set(key, change);
    record.add(change);
    this.records.set(key, record);
  }

  subscribe(listener: SyncChangesListener, _ctx: Context): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async latest(model: string, uuid: string, _ctx: Context): Promise<SyncChange | null> {
    return this.newest.get(recordKey({ model, uuid })) ?? null;
  }

  async standing(records: ReadonlyArray<Pick<SyncChange, "model" | "uuid">>, _ctx: Context): Promise<SyncChange[]> {
    return [...new Set(records.map(recordKey))].flatMap((key) => this.records.get(key)?.parts() ?? []);
  }
}
