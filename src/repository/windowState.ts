/**
 * Which compatibility windows have closed — the one predicate provisioning, the Repository and the
 * migration runner all consult (ARCHITECTURE.md §13).
 *
 * A window is closed when the contract that ends it has run: the rename's `dropField` of the legacy
 * field is journalled as applied (or the rename ran whole, which never opened a window at all). Not
 * when the floor is raised. Between raising the floor and releasing the contract the legacy field is
 * still the authoritative copy: the release's re-copy is what makes the canonical field current. Any
 * layer deciding "closed" earlier stops writing the legacy field that the release is about to copy
 * from, and any layer deciding it later keeps mirroring into a field that no longer exists. So every
 * layer asks this, and nothing else.
 */
import type { JournalRow } from "../migrations/journal.ts";

const key = (model: string, legacy: string): string => `${model}\0${legacy}`;

export class WindowState {
  private closed = new Set<string>();
  private withheld = new Set<string>();
  private generation = 0;
  /** Settles once the store's journal has been read; until then every declared window counts as open. */
  ready: Promise<void> = Promise.resolve();
  /**
   * False while the journal is being read. A model declaring a window is neither registered nor written
   * until then: registered with every window open, a SQL store would re-create a legacy column a
   * released contract dropped, and a write would put values back into it.
   */
  known = true;
  /**
   * Saves made while the journal was being read, in order, each ready to write itself once it has
   * been. Shared by every repository of a manager: a save cascades across models (an inverse relation
   * queues the related record on its own repository), and any one `persist` must write them all.
   */
  private readonly held = new Map<object, () => void>();

  hold(instance: object, write: () => void): void {
    if (!this.held.has(instance)) this.held.set(instance, write);
  }

  /** Once the journal is read, hand every held save to the backend. */
  async release(): Promise<void> {
    if (this.held.size === 0 && this.known) return;
    // Unknown yet: wait, even with nothing held — a hard remove isn't held, and persisting it now
    // would reach a model that isn't registered until the journal has been read.
    await this.ready;
    const writes = [...this.held.values()];
    this.held.clear();
    for (const write of writes) write();
  }

  isClosed(model: string, legacy: string): boolean {
    return this.closed.has(key(model, legacy));
  }

  /**
   * Whether a released contract still owes this unique index: a gated `addIndex` with `unique` that the
   * journal holds as pending. Provisioning leaves such an index to the contract that builds it, so an
   * older build still running isn't refused writes it may legitimately make.
   */
  isWithheld(model: string, index: string): boolean {
    return this.withheld.has(key(model, index));
  }

  /** Bumped on every change, so a consumer can cache what it derived from the state. */
  get version(): number {
    return this.generation;
  }

  /** Replace the known state. Returns the models whose windows changed. */
  update(rows: JournalRow[]): Set<string> {
    const next = closedWindows(rows);
    const nextWithheld = withheldUniqueIndexes(rows);
    const changed = new Set<string>();
    for (const [before, after] of [
      [this.closed, next],
      [this.withheld, nextWithheld]
    ] as const) {
      for (const entry of new Set([...after, ...before])) {
        if (after.has(entry) !== before.has(entry)) changed.add(entry.split("\0")[0]!);
      }
    }
    this.closed = next;
    this.withheld = nextWithheld;
    if (changed.size) this.generation += 1;
    return changed;
  }
}

/** The windows the journal says have closed: `model\0legacyField`. */
export function closedWindows(rows: JournalRow[]): Set<string> {
  const closed = new Set<string>();
  for (const row of rows) {
    if (row.status !== "applied") continue;
    for (const op of row.ops) {
      if (op.kind === "dropField" && op.closes) closed.add(key(op.model, op.field));
      if (op.kind === "renameField") closed.add(key(op.model, op.from));
    }
  }
  return closed;
}

/** The unique indexes a pending (withheld) contract still owes: `model\0indexName`. */
export function withheldUniqueIndexes(rows: JournalRow[]): Set<string> {
  const withheld = new Set<string>();
  for (const row of rows) {
    if (row.status !== "pending" || row.phase !== "contract") continue;
    for (const op of row.ops) if (op.kind === "addIndex" && op.index.unique) withheld.add(key(op.model, op.index.name));
  }
  return withheld;
}
