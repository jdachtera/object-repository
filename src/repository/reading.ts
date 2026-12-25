import { QueryCache } from "./QueryCache.ts";

/** Which read loads the relations of an instance, the one that has begun last. */
const LOADING = new WeakMap<object, Reading>();

/**
 * A read under way of a repository, with all that it loads of other models. Several meet in one identity map, and in one graph: a read
 * goes on with an instance that is there already, which another one may have made a moment ago and not loaded the relations of yet. While
 * they load they can't wait for each other, for each may need what the other has made. So each loads its own first, and is over once those
 * are done too that it has met.
 */
export class Reading {
  /** At which change event it has begun (`QueryCache.events`): what is told of after that is later than what it finds. */
  readonly since: number = QueryCache.events;
  private readonly met = new Set<Reading>();
  private isOver = false;
  private loaded!: () => void;
  private readonly own = new Promise<void>((resolve) => (this.loaded = resolve));

  /** Do `read`, the whole of which it is. */
  static async of<T>(read: (reading: Reading) => Promise<T>): Promise<T> {
    const reading = new Reading();
    QueryCache.underWay++;
    try {
      return await read(reading);
    } finally {
      QueryCache.underWay--;
      reading.loaded();
      if (reading.met.size) await reading.over();
      reading.isOver = true;
      reading.met.clear();
    }
  }

  /** One that is still loading relations of `instance`, or of what it leads to, if any is. */
  static loading(instance: object): Reading | undefined {
    const reading = LOADING.get(instance);
    return reading?.isOver ? undefined : reading;
  }

  /** It has made `instance`, or found that it references others now, and loads those. */
  loads(instance: object): void {
    this.meets(instance);
    LOADING.set(instance, this);
  }

  /** It has come across `instance`, which was there. */
  meets(instance: object): void {
    const other = Reading.loading(instance);
    if (other && other !== this) this.met.add(other);
  }

  /** Once it has loaded all it was to, and those have that it has met, and so on. */
  async over(): Promise<void> {
    const all = new Set<Reading>([this]);
    for (const reading of all) {
      await reading.own;
      for (const other of reading.met) all.add(other);
    }
  }
}
