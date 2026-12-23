/**
 * A flush that a store couldn't even begin (IndexedDB, while another tab keeps the database from opening) goes back on
 * the store's queue, for the next `persist()` to write: the error says so, and invites that. A caller for whom the
 * failure is final (a transaction that has rolled back, a write that is stored at once), or that keeps the flush
 * itself (`Repository.persist`), forgets it by that error, which reaches it through whatever layers are in between.
 */
const kept = new WeakMap<object, () => void>();

/** The error to fail with, for a flush that is back on the queue until `forget` takes it off. */
export function keepingFlush(error: unknown, forget: () => void): unknown {
  if (typeof error !== "object" || error === null) return error;
  // Flushes that waited for one open fail with one error, and each is forgotten by its own.
  const own: object = kept.has(error) ? (Object.create(error) as object) : error;
  kept.set(own, forget);
  return own;
}

/** Whose `persist()` is being called by one that keeps what can't be stored yet itself. */
let keptOf: object | undefined;

/**
 * Begin a flush of `store` (`begin` calls its `persist()`) that the caller itself queues again, or gives up, should the store
 * not be able to begin it. The store isn't to put it back then: before the caller hears of the error, another one would take
 * it off the queue with its own writes, and it would be stored twice, or after all.
 */
export function keptFor<T>(store: object, begin: () => T): T {
  const before = keptOf;
  keptOf = store;
  try {
    return begin();
  } finally {
    keptOf = before;
  }
}

/** For `store`, in the first step of its `persist()`: whether it is called so. */
export const isKeptFor = (store: object): boolean => keptOf === store;

/**
 * For a layer that has set something aside for the flush that failed with `error`: whether that is back on the store's
 * queue. Then `forget` is run with what takes it off.
 */
export function keepAlong(error: unknown, forget: () => void): boolean {
  const first = typeof error === "object" && error !== null ? kept.get(error) : undefined;
  if (!first) return false;
  kept.set(error as object, () => {
    first();
    forget();
  });
  return true;
}

/** The error of a store that couldn't be opened, whatever was asked of it: a flush that ran into it hadn't begun. */
export const notBegun = (error: unknown): unknown => keepingFlush(error, () => undefined);

/** Take the flush that failed with `error` off the queue it went back on; whether it hadn't begun. */
export function forgetFlush(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const forget = kept.get(error);
  kept.delete(error);
  forget?.();
  return forget !== undefined;
}
