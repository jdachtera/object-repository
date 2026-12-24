/**
 * Who of this process writes which documents, on a server without transactions. A flush of several is written one by one there,
 * and one that is refused half way puts back what it has written: what somebody else had written on top of that meanwhile would be
 * lost, though they were told that it is stored. So a flush (`inPlace`) begins once the writes under way of its documents are done, and a
 * write that comes after it waits for it; writes that are atomic by themselves (`atomic`) don't wait for each other.
 */
export class DocumentTurns {
  private static readonly byClient = new WeakMap<object, DocumentTurns>();
  /** By document, the last flush that writes it, and the other writes begun since that one was. */
  private readonly flushes = new Map<string, Promise<void>>();
  private readonly writes = new Map<string, Set<Promise<void>>>();

  /** Those of the backends over `client`, the driver's. */
  static of(client: object): DocumentTurns {
    const turns = this.byClient.get(client) ?? new DocumentTurns();
    this.byClient.set(client, turns);
    return turns;
  }

  inPlace<T>(documents: Iterable<string>, write: () => Promise<T>): Promise<T> {
    return this.after(new Set(documents), true, write);
  }

  atomic<T>(documents: Iterable<string>, write: () => Promise<T>): Promise<T> {
    return this.after(new Set(documents), false, write);
  }

  /** (Each notes all its documents in the turn it is called in: no two of them can wait for each other.) */
  private async after<T>(documents: ReadonlySet<string>, isFlush: boolean, write: () => Promise<T>): Promise<T> {
    const before = new Set<Promise<void>>();
    let done!: () => void;
    const turn = new Promise<void>((resolve) => (done = resolve));
    for (const document of documents) {
      const [flush, others] = [this.flushes.get(document), this.writes.get(document)];
      if (flush) before.add(flush);
      if (isFlush) {
        for (const other of others ?? []) before.add(other);
        this.writes.delete(document);
        this.flushes.set(document, turn);
      } else if (others) others.add(turn);
      else this.writes.set(document, new Set([turn]));
    }
    try {
      if (before.size) await Promise.all(before);
      return await write();
    } finally {
      for (const document of documents) {
        if (this.flushes.get(document) === turn) this.flushes.delete(document);
        const others = this.writes.get(document);
        if (others?.delete(turn) && !others.size) this.writes.delete(document);
      }
      done();
    }
  }
}
