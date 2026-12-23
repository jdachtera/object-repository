import type { TransportAdapter } from "../core/Transport.ts";
import type { Context } from "../core/types.ts";
import { subscribeSafely } from "./answer.ts";

/** What a host lets one connection make it do and hold; options of every host that has connections of its own. */
export interface ConnectionLimits extends FeedLimits {
  /**
   * How many requests of one connection run at a time (default 32). The others wait for their turn, so none
   * is refused. Raise it where commands of one client wait for each other, more of them than this at once.
   */
  maxConcurrentRequests?: number;
}

export interface FeedLimits {
  /**
   * End a change feed whose client has this many bytes of it still to read (default 16 MiB), with its
   * connection. A client that is only slow reconnects, and resumes or reads again.
   */
  maxFeedBacklogBytes?: number;
}

export const DEFAULT_FEED_BACKLOG = 16 * 1024 * 1024;

/** The connection as a host has it. What its socket doesn't offer is left out. */
export interface Wire {
  /** Write a frame; `sent` is called when it has left the process, by a socket that tells. */
  write(frame: string, sent: () => void): void;
  /** How many bytes of what was written are still here, because the client hasn't read what came before. */
  unsent(): number | undefined;
  /** Stop reading what the client sends, and read on. */
  pause?: () => void;
  resume?: () => void;
  /** Cut the connection, without waiting for the client to read or to agree. */
  end(): void;
}

/** No further request is started while more than this waits to be read. */
const MAX_UNSENT = 1024 * 1024;
/** The socket is left unread while more than this waits for its turn; one that can't be is cut at `MAX_HELD`. */
const MAX_WAITING = 1024 * 1024;
const MAX_HELD = 32 * 1024 * 1024;
/** What a frame takes beside its text, so that very many small ones count too. */
const FRAME_OVERHEAD = 64;
/** How long a refused client has to close its end. */
const LINGER_MS = 1_000;

/**
 * What waits for its turn. Taking the first from an array moves all the others up: of very many tiny frames that
 * arrive at once, each would cost as much as all of them. So the front of the line is held the other way around.
 */
class Line<T> {
  private front: T[] = [];
  private back: T[] = [];

  get length(): number {
    return this.front.length + this.back.length;
  }

  put(item: T): void {
    this.back.push(item);
  }

  putFirst(item: T): void {
    this.front.push(item);
  }

  /** The first in the line, which mustn't be empty. */
  take(): T {
    if (!this.front.length) {
      this.front = this.back.reverse();
      this.back = [];
    }
    return this.front.pop()!;
  }

  /** All of it, in turn, leaving nothing. */
  empty(): T[] {
    const all = [...this.front.reverse(), ...this.back];
    this.front = [];
    this.back = [];
    return all;
  }
}

/**
 * One client's connection to a host of sockets, and what it may take of the server: how many of its requests
 * run at once, how much of what it was sent may wait to be read, how much of what it sent may wait for its
 * turn. A request costs its sender a few bytes, and its answer may be megabytes; so a client that doesn't
 * read is asked to wait, by not reading from it either. Only a feed can't be made to wait, since it is others
 * who write what it carries: one that has fallen too far behind is ended.
 */
export class Connection {
  private serve: ((frame: string) => Promise<unknown> | void) | null = null;
  private waiting = new Line<{ frame: string; done?: () => void }>();
  private held = 0;
  private running = 0;
  private paused = false;
  /** The client is gone, or was sent away. */
  private left = false;
  private over = false;
  private eventsUnsent = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly most: number;
  private readonly backlog: number;

  constructor(
    private readonly wire: Wire,
    limits: ConnectionLimits
  ) {
    this.most = Math.max(1, limits.maxConcurrentRequests ?? 32);
    this.backlog = limits.maxFeedBacklogBytes ?? DEFAULT_FEED_BACKLOG;
  }

  /** Until this is called, frames wait; those that did go to `serve` first. */
  open(serve: (frame: string) => Promise<unknown> | void): void {
    this.serve = serve;
    this.next();
  }

  /** Let frames wait until it is called again, first of all `frame`, the one being served. */
  hold(frame?: string): void {
    this.serve = null;
    if (frame === undefined) return;
    this.waiting.putFirst({ frame });
    this.held += frame.length + FRAME_OVERHEAD;
  }

  /** A frame of the client's; `done` is called when it has been served. An `urgent` one takes no request's place. */
  receive(frame: string, urgent = false, done?: () => void): void {
    if (this.over) return done?.();
    if (urgent && this.serve && this.unsent() <= MAX_UNSENT) return void this.run(frame).then(done);
    this.waiting.put({ frame, done });
    this.held += frame.length + FRAME_OVERHEAD;
    this.next();
    if (this.wire.pause) {
      if (this.paused || this.held <= MAX_WAITING) return;
      this.paused = true;
      this.wire.pause();
    } else if (this.held > MAX_HELD) {
      this.drop();
      this.wire.end();
    }
  }

  /** Send a frame; `false` when the socket won't take it. */
  send(frame: string, sent: () => void = () => {}): boolean {
    try {
      this.wire.write(frame, () => {
        sent();
        this.next();
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Send a frame of the change feed; `false` when it is over: the client is gone, or too far behind. */
  event(frame: string): boolean {
    if (this.over) return false;
    const unsent = this.unsent();
    if (unsent === 0) this.eventsUnsent = 0; // for a socket that doesn't tell when a frame has left
    // Of what is unsent, an answer the client is still reading is no fault of its feed.
    if (Math.min(unsent, this.eventsUnsent) > this.backlog) {
      this.over = true;
      this.wire.end();
      return false;
    }
    this.eventsUnsent += frame.length;
    return this.send(frame, () => (this.eventsUnsent = Math.max(0, this.eventsUnsent - frame.length)));
  }

  /** The client is gone. What it asked for before it left is still done, one after the other; nobody waits for it. */
  leave(): void {
    this.left = true;
    if (this.serve) this.next();
    else this.drop();
  }

  /** Nothing more is taken from the client, and nothing kept of what it sent. */
  drop(): void {
    this.over = true;
    this.serve = null;
    for (const { done } of this.waiting.empty()) done?.();
    this.held = 0;
    this.next(); // reads on, or it would never hear of the client closing its end
  }

  /** The client was refused, and told so: it is cut if it doesn't go. */
  refuse(): void {
    this.drop();
    const timer = setTimeout(() => this.wire.end(), LINGER_MS);
    (timer as { unref?: () => void }).unref?.();
  }

  private unsent(): number {
    return this.left ? 0 : (this.wire.unsent() ?? 0);
  }

  /** Serve what waits, as far as there is a place for it and the client reads. */
  private next(): void {
    while (this.serve && this.waiting.length && this.running < (this.left ? 1 : this.most)) {
      if (this.unsent() > MAX_UNSENT) return this.lookAgain();
      const { frame, done } = this.waiting.take();
      this.held -= frame.length + FRAME_OVERHEAD;
      this.running++;
      void this.run(frame).then(() => {
        this.running--;
        done?.();
        this.next();
      });
    }
    if (this.paused && !this.waiting.length) {
      this.paused = false;
      this.wire.resume?.();
    }
  }

  /** A socket tells when it has sent a frame. One that doesn't is asked. */
  private lookAgain(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.next();
    }, 50);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** One client's malformed frame, or a send that failed, must not become an unhandled rejection. */
  private async run(frame: string): Promise<void> {
    try {
      await this.serve!(frame);
    } catch {
      // contained: the frame gets no answer
    }
  }
}

/** The change feed a connection has. */
export type Feed = ReturnType<NonNullable<TransportAdapter["subscribe"]>>;

/** Give a feed up for good: whoever had it is served another, or refused, and won't come back for it. */
export function endFeed(feed: Feed | null | undefined): void {
  if (feed?.end) feed.end();
  else feed?.();
}

/**
 * The feed of a client that asks to resume one, in place of the one its connection has: it has one at a time,
 * and one that is replaced is not kept. Where it asks for the one it has, that goes on, and nothing is sent
 * again: it has had every event of it on this very connection.
 */
export function replaceFeed(
  adapter: TransportAdapter,
  feed: Feed | null | undefined,
  deliver: (event: unknown, id?: string) => void,
  ctx: Context,
  resume?: string
): Feed | null {
  if (feed?.session && resume?.startsWith(`${feed.session}.`)) {
    feed.resumed = true;
    return feed;
  }
  if (!feed?.end) feed?.(); // of an adapter that can't resume any
  const next = subscribeSafely(adapter, deliver, ctx, resume);
  feed?.end?.();
  return next;
}
