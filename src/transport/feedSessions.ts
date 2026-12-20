import type { ChangeEvent, Unsubscribe } from "../core/Backend.ts";
import type { Context } from "../core/types.ts";

/** How long, and how far back, a dropped change feed can be resumed (`BackendAdapterOptions.feedResume`). */
export interface FeedResumeOptions {
  /** How long a dropped subscriber's session is kept for it to resume (default 30 s). */
  windowMs?: number;
  /** The most recent events a session keeps to replay (default 500): a resume from further back starts over. */
  maxEvents?: number;
}

/** A subscription a transport holds; `resumed` tells whether it continues a dropped one without a gap. */
export type FeedSubscription = Unsubscribe & { resumed?: boolean };

interface Session {
  id: string;
  /** The subscriber's identity, as JSON: only the same identity may resume the session. */
  owner: string;
  seq: number;
  /** The last `maxEvents` events, with their numbers. */
  recent: Array<{ seq: number; event: ChangeEvent }>;
  /** Where events go while a transport holds the session; undefined while it is parked. */
  deliver?: (event: ChangeEvent, id: string) => void;
  parkedTimer?: ReturnType<typeof setTimeout>;
  stop: Unsubscribe;
}

/**
 * The adapter's change-feed sessions. Every subscription is a session with an id no client can guess,
 * which numbers the events it delivers (`<session>.<seq>`, the event id a transport sends with each)
 * and keeps the last few. When the transport drops it, the session is parked: still listening, through
 * the same context — so the read policy filters what it keeps exactly as it filtered what it sent —
 * for `windowMs`. A transport that reconnects with the last id it saw, for the same identity, gets the
 * events after it and the session continues; anything else (expired, too far back, another identity, an
 * id it never issued) starts a new session, and the client refetches as on any reconnect.
 */
export class FeedSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly windowMs: number;
  private readonly maxEvents: number;

  constructor(
    private readonly listen: (listener: (event: ChangeEvent) => void, ctx: Context) => Unsubscribe,
    options: FeedResumeOptions = {}
  ) {
    this.windowMs = options.windowMs ?? 30_000;
    this.maxEvents = options.maxEvents ?? 500;
  }

  subscribe(onEvent: (event: ChangeEvent, id: string) => void, ctx: Context, resume?: string): FeedSubscription {
    const owner = JSON.stringify(ctx.identity ?? null);
    const resumed = resume ? this.resume(resume, owner, onEvent) : null;
    if (resumed) return resumed;
    const session: Session = { id: randomId(), owner, seq: 0, recent: [], deliver: onEvent, stop: () => {} };
    session.stop = this.listen((event) => this.record(session, event), ctx);
    this.sessions.set(session.id, session);
    return this.handle(session, false);
  }

  /** Stop every session (the adapter is shutting down). */
  close(): void {
    for (const session of this.sessions.values()) this.end(session);
  }

  private resume(token: string, owner: string, onEvent: (event: ChangeEvent, id: string) => void): FeedSubscription | null {
    const dot = token.lastIndexOf(".");
    const session = dot > 0 ? this.sessions.get(token.slice(0, dot)) : undefined;
    const seen = Number(token.slice(dot + 1));
    if (!session || session.owner !== owner || session.deliver || !Number.isSafeInteger(seen) || seen > session.seq) return null;
    const first = session.recent[0]?.seq ?? session.seq + 1;
    if (seen < first - 1) return null; // some of what it missed is no longer kept
    if (session.parkedTimer) clearTimeout(session.parkedTimer);
    session.parkedTimer = undefined;
    session.deliver = onEvent;
    for (const { seq, event } of session.recent) if (seq > seen) onEvent(event, `${session.id}.${seq}`);
    return this.handle(session, true);
  }

  private record(session: Session, event: ChangeEvent): void {
    const seq = ++session.seq;
    session.recent.push({ seq, event });
    if (session.recent.length > this.maxEvents) session.recent.shift();
    session.deliver?.(event, `${session.id}.${seq}`);
  }

  /** The transport's handle: dropping it parks the session for `windowMs`. */
  private handle(session: Session, resumed: boolean): FeedSubscription {
    const deliver = session.deliver;
    const unsubscribe: FeedSubscription = () => {
      if (session.deliver !== deliver) return; // already dropped, or taken over by a resume
      session.deliver = undefined;
      if (this.windowMs <= 0) return this.end(session);
      session.parkedTimer = setTimeout(() => this.end(session), this.windowMs);
      (session.parkedTimer as { unref?: () => void }).unref?.();
    };
    unsubscribe.resumed = resumed;
    return unsubscribe;
  }

  private end(session: Session): void {
    if (session.parkedTimer) clearTimeout(session.parkedTimer);
    session.deliver = undefined;
    session.stop();
    this.sessions.delete(session.id);
  }
}

function randomId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
