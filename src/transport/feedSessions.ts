import type { ChangeEvent, Unsubscribe } from "../core/Backend.ts";
import type { Context } from "../core/types.ts";

/** How long, and how far back, a dropped change feed can be resumed (`BackendAdapterOptions.feedResume`). */
export interface FeedResumeOptions {
  /** How long a dropped subscriber's session is kept for it to resume (default 30 s). */
  windowMs?: number;
  /** The most recent events a session keeps to replay (default 500): a resume from further back starts over. */
  maxEvents?: number;
  /**
   * What those events may come to as JSON, in characters (default 4 MiB for each session): a resume from
   * further back starts over. All sessions together keep up to eight times as much.
   */
  maxBytes?: number;
  /**
   * How many dropped subscribers are kept at a time (default 2,000), of one identity no more than 20. The
   * one that dropped first makes room, an anonymous one before others, and starts over if it comes back.
   */
  maxDropped?: number;
}

/**
 * A subscription a transport holds; `resumed` tells whether it continues a dropped one without a gap, and
 * `session` is what the ids of its events begin with. Calling it drops the subscription, which may be resumed;
 * `end` gives it up for good.
 */
export type FeedSubscription = Unsubscribe & { resumed?: boolean; session?: string; end?: () => void };

interface Session {
  id: string;
  /** The context it was opened in, spelled out: only an equal one may resume it. `null`: none is, and nothing is kept. */
  owner: string | null;
  /** Who dropped sessions are counted for. */
  caller: string | undefined;
  /** The number of the last event. */
  seq: number;
  /** The last events, up to `seq`, and what they come to. */
  recent: ChangeEvent[];
  bytes: number;
  /** Where events go while a transport holds the session, and its handle; undefined while it is parked. */
  deliver?: (event: ChangeEvent, id: string) => void;
  holder?: FeedSubscription;
  /** The number of the last event a parked session delivered. */
  delivered: number;
  parkedTimer?: ReturnType<typeof setTimeout>;
  stop: Unsubscribe;
}

const MAX_DROPPED_OF_ONE = 20;
/** What all sessions keep together, in `maxBytes`. */
const SHARES = 8;

/**
 * The adapter's change-feed sessions. Every subscription is a session with an id no client can guess,
 * which numbers the events it delivers (`<session>.<seq>`, the event id a transport sends with each)
 * and keeps the last few. When the transport drops it, the session is parked: still listening, through
 * the same context — so the read policy filters what it keeps exactly as it filtered what it sent —
 * for `windowMs`. A transport that reconnects with the last id it saw, in an equal context, gets the
 * events after it and the session continues as the new context's; anything else (expired, too far back, a
 * user whose tenant or roles have changed, an id it never issued) starts a new session, and the client
 * refetches as on any reconnect.
 *
 * What is kept is bounded, since it is a client that decides how many feeds it opens and drops, and
 * often one that writes what they carry.
 */
export class FeedSessions {
  private readonly sessions = new Map<string, Session>();
  /** The dropped ones, the first dropped first. */
  private readonly parked = new Set<Session>();
  /** What each event comes to, and how many sessions keep it: one event is kept once, however many hear of it. */
  private readonly kept = new WeakMap<ChangeEvent, { bytes: number; by: number }>();
  private bytes = 0;
  private readonly windowMs: number;
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly maxDropped: number;

  constructor(
    private readonly listen: (listener: (event: ChangeEvent) => void, ctx: Context) => Unsubscribe,
    options: FeedResumeOptions = {}
  ) {
    this.windowMs = options.windowMs ?? 30_000;
    this.maxEvents = options.maxEvents ?? 500;
    this.maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
    this.maxDropped = options.maxDropped ?? 2_000;
  }

  subscribe(onEvent: (event: ChangeEvent, id: string) => void, ctx: Context, resume?: string): FeedSubscription {
    const owner = this.windowMs > 0 ? spelledOut(ctx) : null;
    const resumed = resume && owner !== null ? this.resume(resume, owner, onEvent, ctx) : null;
    if (resumed) return resumed;
    const session: Session = {
      id: randomId(),
      owner,
      caller: ctx.identity?.id,
      seq: 0,
      recent: [],
      bytes: 0,
      deliver: onEvent,
      delivered: 0,
      stop: () => {}
    };
    this.sessions.set(session.id, session);
    try {
      session.stop = this.listen((event) => this.record(session, event), ctx);
    } catch (error) {
      this.end(session);
      throw error;
    }
    return this.handle(session, false);
  }

  /** Stop every session (the adapter is shutting down). */
  close(): void {
    for (const session of this.sessions.values()) this.end(session);
  }

  private resume(token: string, owner: string, onEvent: (event: ChangeEvent, id: string) => void, ctx: Context): FeedSubscription | null {
    const dot = token.lastIndexOf(".");
    const session = dot > 0 ? this.sessions.get(token.slice(0, dot)) : undefined;
    const seen = Number(token.slice(dot + 1));
    if (!session || session.owner !== owner || session.deliver || !Number.isSafeInteger(seen) || seen > session.seq) return null;
    const first = session.seq - session.recent.length + 1;
    if (seen < first - 1) return null; // some of what it missed is no longer kept
    // From here on it is the new context that listens, not the one of a connection that is gone.
    const stop = this.listen((event) => this.record(session, event), ctx);
    this.unpark(session);
    session.stop();
    session.stop = stop;
    session.deliver = onEvent;
    const handle = this.handle(session, true);
    [...session.recent].forEach((event, index) => {
      if (first + index > seen) onEvent(event, `${session.id}.${first + index}`);
    });
    return handle;
  }

  private record(session: Session, event: ChangeEvent): void {
    if (!this.sessions.has(session.id)) return; // it ended while the store was telling its listeners
    const seq = ++session.seq;
    if (session.owner !== null) this.keep(session, event);
    session.deliver?.(event, `${session.id}.${seq}`);
  }

  private keep(session: Session, event: ChangeEvent): void {
    let kept = this.kept.get(event);
    if (!kept) this.kept.set(event, (kept = { bytes: sizeOf(event), by: 0 }));
    if (kept.by++ === 0) this.bytes += kept.bytes;
    session.recent.push(event);
    session.bytes += kept.bytes;
    let old = 0;
    for (let bytes = session.bytes; session.recent.length - old > this.maxEvents || bytes > this.maxBytes; old++) {
      bytes -= this.kept.get(session.recent[old]!)!.bytes;
    }
    this.forget(session, old);
    for (const each of this.sessions.values()) {
      if (this.bytes <= this.maxBytes * SHARES) break;
      // It goes to the end of the line: what it keeps from here on is the newest.
      this.sessions.delete(each.id);
      this.sessions.set(each.id, each);
      this.forget(each, each.recent.length);
    }
  }

  /** Give up the `count` oldest events a session keeps; one nobody can resume any more ends. */
  private forget(session: Session, count: number): void {
    for (const event of session.recent.splice(0, count)) {
      const kept = this.kept.get(event)!;
      session.bytes -= kept.bytes;
      if (--kept.by === 0) this.bytes -= kept.bytes;
    }
    if (count > 0 && this.parked.has(session) && session.seq - session.recent.length > session.delivered) this.end(session);
  }

  /** The transport's handle: dropping it parks the session for `windowMs`. */
  private handle(session: Session, resumed: boolean): FeedSubscription {
    // Dropped already, or taken over by a resume: the session is no longer this handle's.
    const held = () => session.holder === handle;
    const handle: FeedSubscription = () => {
      if (held()) this.park(session);
    };
    handle.end = () => {
      if (held()) this.end(session);
    };
    handle.resumed = resumed;
    handle.session = session.id;
    session.holder = handle;
    return handle;
  }

  private park(session: Session): void {
    if (session.owner === null) return this.end(session);
    session.deliver = session.holder = undefined;
    session.delivered = session.seq;
    session.parkedTimer = setTimeout(() => this.end(session), this.windowMs);
    (session.parkedTimer as { unref?: () => void }).unref?.();
    this.parked.add(session);
    const { caller } = session;
    const own = caller === undefined ? [] : [...this.parked].filter((each) => each.caller === caller);
    if (own.length > MAX_DROPPED_OF_ONE) this.end(own[0]!);
    // One of nobody in particular goes first: anyone can open and drop as many as they like.
    if (this.parked.size > this.maxDropped) this.end([...this.parked].find((each) => each.caller === undefined) ?? [...this.parked][0]!);
  }

  private unpark(session: Session): void {
    if (session.parkedTimer) clearTimeout(session.parkedTimer);
    session.parkedTimer = undefined;
    this.parked.delete(session);
  }

  private end(session: Session): void {
    this.unpark(session);
    session.deliver = session.holder = undefined;
    session.stop();
    this.sessions.delete(session.id);
    this.forget(session, session.recent.length);
  }
}

/** What an event comes to; more than is ever kept for one that can't be written, which is no failure of the write it tells of. */
function sizeOf({ record, ...told }: ChangeEvent): number {
  try {
    let size = JSON.stringify(told).length;
    for (const name in record) size += name.length + 4 + sizeOfValue(record[name]);
    return size;
  } catch {
    return 2 ** 50;
  }
}

/** What the lists and objects in records come to. A reader some fields are hidden from gets a copy of the record, of the same values. */
const sizes = new WeakMap<object, number>();

function sizeOfValue(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return JSON.stringify(value)?.length ?? 0;
  let size = sizes.get(value);
  if (size === undefined) sizes.set(value, (size = JSON.stringify(value)?.length ?? 0));
  return size;
}

/**
 * A context as text that is the same for equal ones only, whatever the order of their keys; `null` for one
 * that holds what can't be compared by value (a function, a `Map`, an instance of a class), which
 * `JSON.stringify` would leave out or write as `{}`. `requestId` differs with every request, and says
 * nothing about what a caller may see.
 */
function spelledOut(ctx: Context): string | null {
  try {
    return spell(ctx, "requestId");
  } catch {
    return null; // or one that holds itself
  }
}

function spell(value: unknown, except?: string): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return String(value);
  const own = typeof value === "object" ? Reflect.ownKeys(value) : [];
  if (Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype && own.length === value.length + 1) {
    return `[${value.map((item) => spell(item)).join()}]`;
  }
  const prototype = typeof value === "object" ? (Object.getPrototypeOf(value) as unknown) : undefined;
  const names = Object.keys(value as object);
  if ((prototype !== Object.prototype && prototype !== null) || own.length !== names.length) throw new Error("Not a plain value.");
  const fields = names.filter((name) => name !== except).sort();
  return `{${fields.map((name) => `${JSON.stringify(name)}:${spell((value as Record<string, unknown>)[name])}`).join()}}`;
}

function randomId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
