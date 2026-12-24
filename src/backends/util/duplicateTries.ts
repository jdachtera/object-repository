/** How many tries in a row may find duplicates before the next ones are spaced. */
const FREE_TRIES = 5;

/**
 * When to try again to build a declared unique index over records that share a value of it. That fails once the build
 * has read them, and it is found only so; meanwhile the writers of the table wait (another build of the
 * application, say, that runs on without the index). Tried for by every operation of the model, it would hold them up
 * all the time. So after a few tries in a row the next one waits ten times as long as the last one took.
 */
export class DuplicateTries {
  private readonly models = new Map<string, { tries: number; until: number }>();

  /** Whether the duplicates the last try on `model` found are to be taken as still there. */
  areKnown(model: string): boolean {
    return Date.now() < (this.models.get(model)?.until ?? 0);
  }

  /** A try on `model` that began at `began` (ms) has ended: whether it `found` duplicates. */
  settle(model: string, began: number, found: boolean): void {
    if (!found) return this.forget(model);
    const tries = (this.models.get(model)?.tries ?? 0) + 1;
    const now = Date.now();
    this.models.set(model, { tries, until: tries > FREE_TRIES ? now + 10 * (now - began + 1) : 0 });
  }

  forget(model: string): void {
    this.models.delete(model);
  }
}
