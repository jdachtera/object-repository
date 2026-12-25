/**
 * Hybrid Logical Clock (ARCHITECTURE.md §9): a per-replica clock that combines physical time with
 * a counter so edits from different devices have a stable causal order even within the same
 * millisecond. Timestamps are formatted as fixed-width, lexicographically sortable strings, so
 * conflict resolution can compare them with plain `<`/`>`.
 */
export class HybridLogicalClock {
  private lastPhysical = 0;
  private counter = 0;

  constructor(private readonly nodeId: string) {}

  /** Produce a new timestamp for a local event. */
  now(): string {
    const physical = Date.now();
    if (physical > this.lastPhysical) {
      this.lastPhysical = physical;
      this.counter = 0;
    } else {
      this.counter += 1;
    }
    return format(this.lastPhysical, this.counter, this.nodeId);
  }

  /**
   * A timestamp for an edit of a record that stands at `version`: now, or just past that version where the
   * clock that wrote it is ahead of this one. An edit is later than what it was made from, whatever the
   * clocks say. It leaves this clock as it is: the stamps of other records don't follow a fast one.
   */
  after(version: string | undefined): string {
    const now = this.now();
    return version === undefined || now > version ? now : (hlcPast(version, this.nodeId) ?? now);
  }

  /**
   * A timestamp for a record that is created, where there is none: below every edit's, and the higher the
   * earlier it is made. A create doesn't overwrite, and the device making it can't know of a record of that
   * uuid it hasn't pulled (the settings an application seeds on every device): so of two creates the first
   * stands, and any edit beats both, in whichever order they reach the server.
   */
  created(): string {
    const { physical, counter } = parse(this.now());
    return format(CREATED - 1 - Math.floor(physical / 100), counter, this.nodeId);
  }

  /**
   * Forget the time this clock has seen, so its next stamp is real time again: after a server refused
   * a stamp as too far ahead (a device clock that ran fast, and was corrected since).
   */
  reset(): void {
    this.lastPhysical = 0;
    this.counter = 0;
  }

  /** Advance the clock to account for a timestamp received from another replica. */
  update(remote: string): void {
    const parsed = parse(remote);
    // A malformed remote stamp (non-numeric physical/counter — e.g. a hostile or buggy peer over the
    // sync API) must not poison the clock: `Math.max(x, NaN)` is `NaN`, which would pin `lastPhysical`
    // to NaN permanently and corrupt every future timestamp. Neither must one no clock shows: past the
    // digits a stamp has for it, our own would sort below everybody else's. Ignore it and keep our own time.
    if (!(parsed.physical + parsed.counter / 10 ** COUNTER_WIDTH < LAST)) return;
    const physical = Date.now();
    const maxPhysical = Math.max(physical, this.lastPhysical, parsed.physical);

    if (maxPhysical === this.lastPhysical && maxPhysical === parsed.physical) {
      this.counter = Math.max(this.counter, parsed.counter) + 1;
    } else if (maxPhysical === this.lastPhysical) {
      this.counter += 1;
    } else if (maxPhysical === parsed.physical) {
      this.counter = parsed.counter + 1;
    } else {
      this.counter = 0;
    }
    this.lastPhysical = maxPhysical;
  }
}

const PHYSICAL_WIDTH = 15;
const COUNTER_WIDTH = 6;

/** The time (ms) every creation's stamp is below (`created`) and every edit's above: September 2001. */
const CREATED = 10 ** 12;
/** A time (ms) after any that a clock shows: in the year 5138. */
const LAST = 10 ** 14;

function format(physical: number, counter: number, nodeId: string): string {
  // A counter of more digits would sort below the shorter ones: it carries over into the time.
  const carried = Math.floor(counter / 10 ** COUNTER_WIDTH);
  return `${pad(physical + carried, PHYSICAL_WIDTH)}:${pad(counter % 10 ** COUNTER_WIDTH, COUNTER_WIDTH)}:${nodeId}`;
}

function parse(timestamp: string): { physical: number; counter: number } {
  const [physical, counter] = timestamp.split(":").map(Number) as [number, number];
  // A counter of more digits is another replica's: up to 3.0.0-rc.9 one could widen, and anybody can send one of twenty
  // digits. The next millisecond is past it already; carried over into the time, it would lead centuries ahead.
  return counter >= 10 ** COUNTER_WIDTH ? { physical: physical + 1, counter: 0 } : { physical, counter };
}

function pad(value: number, width: number): string {
  return value.toString().padStart(width, "0");
}

/**
 * The physical time (ms) of a well-formed HLC timestamp, or `null` for anything else — a version a
 * server can't place in time and so can't bound (see `SyncTargetAdapterOptions.maxClockSkewMs`).
 */
export function hlcPhysicalTime(timestamp: unknown): number | null {
  // The node id after the second colon is the replica's own choice (it may hold colons, or be empty), and
  // 3.0.0-rc.9 and before let the counter widen past six digits after a long burst within one millisecond. What such
  // a one carries over to counts as time: a clock that makes its next timestamp from this one goes there.
  const [, time, counter] = (typeof timestamp === "string" && /^(\d{15}):(\d{6,}):/.exec(timestamp)) || [];
  const physical = Number(time) + Math.floor(Number(counter) / 10 ** COUNTER_WIDTH);
  return Number.isSafeInteger(physical) ? physical : null;
}

/** Whether this is an edit's timestamp, which is above those of what its device did before; a creation's is not. */
export function hlcIsEdit(timestamp: string): boolean {
  return (hlcPhysicalTime(timestamp) ?? 0) >= CREATED;
}

/** The end of a timestamp that says who made it: `:` and the node id. */
export function hlcNode(timestamp: string): string {
  return timestamp.slice(timestamp.indexOf(":", timestamp.indexOf(":") + 1));
}

/** The timestamp just past `version`, by `nodeId`; `null` for a version that isn't a timestamp. */
export function hlcPast(version: string, nodeId: string): string | null {
  const { physical, counter } = parse(version);
  return Number.isFinite(physical) && Number.isFinite(counter) ? format(physical, counter + 1, nodeId) : null;
}

/**
 * A version just past `version` and before any its device makes after that: for what a server stores in place of that
 * device's change, or the device itself, which an edit made since goes over all the same.
 */
export const hlcInPlace = (version: string, nodeId: string): string => `${version}~${nodeId}`;

/** When a timestamp was made (ms), a creation's (`HybridLogicalClock.created`) too; `null` where it doesn't say. */
export function hlcMadeAt(timestamp: string): number | null {
  const physical = hlcPhysicalTime(timestamp);
  return physical === null || physical >= CREATED ? physical : (CREATED - 1 - physical) * 100;
}

/** How long (bytes) a version may be, which a log has in a key together with a record's model and uuid. */
export const MAX_VERSION = 512;
/** What a database has no place for in a text, or stores as another: NUL, and half a character. */
export const NO_TEXT = /\u0000|\p{Cs}/u;

/** Whether a text takes more than `bytes` in UTF-8. */
export const isLonger = (text: string, bytes: number): boolean =>
  text.length > bytes || (text.length * 3 > bytes && encoder.encode(text).length > bytes);
const encoder = new TextEncoder();

/** Whether no server takes a version, whatever time it says. `unfit`: the characters it can't have; without it, as that of a field. */
export const hlcIsUnfit = (version: string, unfit: RegExp = NO_TEXT): boolean => isLonger(version, MAX_VERSION) || unfit.test(version);
