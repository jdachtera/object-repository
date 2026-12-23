import type { IncomingMessage, ServerResponse } from "node:http";

type Listener = (req: IncomingMessage, res: ServerResponse) => void;

/** How many requests may wait on a connection before it is left unread. */
const MAX_WAITING = 100;

/**
 * Start a request only once the ones before it on its connection are answered. HTTP/1.1 lets a client send
 * the next without waiting (pipelining), and Node hands each over as it comes; its answer can't be sent
 * before the others, though, so it would lie in memory for as long as the client doesn't read those. Browsers
 * and `fetch` don't pipeline, so theirs never wait here.
 *
 * `stays` is for the listener to say that an answer has no end (a change feed): what comes after it on that
 * connection could never be answered, and the connection is cut.
 */
export function inTurn(listener: (req: IncomingMessage, res: ServerResponse, stays: () => void) => void): Listener {
  const waiting = new WeakMap<object, number>();
  return (req, res) => {
    // Node's own mark of the answer a connection is busy with. A server without it is left to itself.
    const socket = req.socket as (IncomingMessage["socket"] & { _httpMessage?: unknown }) | undefined;
    const stays = () => {
      if (!socket) return;
      if ((waiting.get(socket) ?? 0) > MAX_WAITING) socket.resume(); // or nobody would hear of the client leaving
      waiting.set(socket, Infinity);
    };
    const start = () => listener(req, res, stays);
    if (res.socket !== null || !socket?._httpMessage) return start();
    const count = (waiting.get(socket) ?? 0) + 1;
    if (count === Infinity) return void socket.destroy();
    waiting.set(socket, count);
    // Not at once: Node reads on by itself after each request in what it has just read.
    if (count > MAX_WAITING) {
      setImmediate(() => {
        const now = waiting.get(socket)!;
        if (now > MAX_WAITING && now < Infinity) socket.pause();
      });
    }
    // Node gives a response its socket when its turn has come.
    res.once("socket", () => {
      const left = waiting.get(socket)! - 1;
      waiting.set(socket, left);
      if (left === MAX_WAITING) socket.resume();
      start();
    });
  };
}
