import type { JsonObject } from "../core/types.ts";

/** What becomes of the relations of an instance that a read has made, or found to reference others now. */
interface Loading {
  /** The read that is to load them, the one that has begun last. */
  by: Reading;
  /** How many others load them beside that (`Reading.joins`). */
  joined: number;
  /** Of one that has just been made, until they are loaded: the stored record. Where it shows none, that is why. */
  row?: JsonObject;
}
const LOADING = new WeakMap<object, Loading>();
/**
 * How many may load them beside each other. A backend of one's own may ask for a record by the same manager while it is asked for what
 * that references: it is answered at some point. (So, with more reads at once than that of what nobody has loaded yet, one can be answered
 * an instance before its relations are there.)
 */
const MOST_JOINED = 100;

/** The stored record of an instance that has just been made and whose relations aren't loaded yet. */
export const unloadedOf = (instance: object): JsonObject | undefined => LOADING.get(instance)?.row;

/** Its relations are loaded, or all but what `row` still has. */
export function setUnloaded(instance: object, row?: JsonObject): void {
  const loading = LOADING.get(instance);
  if (loading) loading.row = row;
}

/**
 * A read under way of a repository, with all that it loads of other models. Several meet in one identity map, and in one graph: a read
 * goes on with an instance that is there already, which another one may have made a moment ago and not loaded the relations of yet. It
 * doesn't wait for the other, which may be waiting for it, or for an answer that never comes, but loads them as well (`joins`).
 */
export class Reading {
  private isOver = false;
  /** The instances whose relations it loads beside another read that is to, each with that. */
  private readonly joined = new Map<object, Reading>();
  /** Those that it loads the relations of besides, though another read is to. */
  private readonly own = new Set<object>();

  /** Do `read`, the whole of which it is. */
  static async of<T>(read: (reading: Reading) => Promise<T>): Promise<T> {
    const reading = new Reading();
    let isDone = false;
    try {
      const result = await read(reading);
      isDone = true;
      return result;
    } finally {
      reading.isOver = true;
      for (const [instance, by] of reading.joined) {
        const loading = LOADING.get(instance);
        if (loading) loading.joined--;
        if (isDone && loading?.by === by) loading.by = reading; // it has all of its relations now
      }
      reading.joined.clear();
      reading.own.clear();
    }
  }

  /** Whether a read is still to load relations of `instance`, or of what it leads to. */
  static isLoading(instance: object): boolean {
    const loading = LOADING.get(instance);
    return loading !== undefined && !loading.by.isOver && loading.joined < MOST_JOINED;
  }

  /** It has made `instance` of `row`, or found that it references others now, and loads those. */
  loads(instance: object, row?: JsonObject): void {
    const loading = row ? undefined : LOADING.get(instance);
    if (!loading) LOADING.set(instance, { by: this, joined: 0, row });
    else if (loading.by !== this) {
      if (!loading.by.isOver) loading.by.own.add(instance);
      loading.by = this;
    }
  }

  /** It has read `instance`, which was there and references what it did, and loads its relations as those of all it reads. */
  reads(instance: object): void {
    if (LOADING.get(instance)?.by.isOver === false) this.own.add(instance);
  }

  /**
   * It has come across `instance`, which was there. Whether it is to load the relations of that too, for another read isn't done with
   * them.
   */
  joins(instance: object): boolean {
    if (!Reading.isLoading(instance)) return false;
    const loading = LOADING.get(instance)!;
    if (loading.by === this || this.joined.has(instance) || this.own.has(instance)) return false;
    this.joined.set(instance, loading.by);
    loading.joined++;
    return true;
  }
}
