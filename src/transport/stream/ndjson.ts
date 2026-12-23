/**
 * NDJSON framing and minimal structural stream types shared by `StreamTransport` and
 * `attachStreamServer`. Uses only Web/ES globals (`TextEncoder`, `TextDecoder`, `Uint8Array`) so
 * `object-repository/transport` remains Workers-safe with zero `node:` runtime imports.
 */

import { TextGatherer } from "../bytes.ts";

export const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;

export interface DuplexLike {
  write(chunk: string | Uint8Array, sent?: () => void): boolean;
  end?(cb?: () => void): void;
  destroy?(error?: Error): void;
  pause?(): unknown;
  resume?(): unknown;
  /** What was written and not yet read at the other end, or by the system (every Node stream has it). */
  readonly writableLength?: number;
  on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface LineReaderHandlers {
  maxFrameBytes?: number;
  onLine: (line: string) => void;
  onOversize: () => void;
  onClose: () => void;
  onError?: (error: Error) => void;
}

const encoder = new TextEncoder();

export function attachLineReader(stream: DuplexLike, handlers: LineReaderHandlers): void {
  const line = new TextGatherer(handlers.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
  let aborted = false;
  let closed = false;

  const finish = () => {
    if (closed) return;
    closed = true;
    // Any incomplete trailing line at EOF is discarded rather than parsed as a partial frame.
    line.clear();
    handlers.onClose();
  };

  stream.on("data", (raw) => {
    if (aborted) return;
    const chunk = typeof raw === "string" ? encoder.encode(raw) : raw;
    for (let start = 0; start < chunk.byteLength; ) {
      const newline = chunk.indexOf(0x0a, start);
      if (!line.add(chunk.subarray(start, newline < 0 ? undefined : newline))) {
        aborted = true;
        line.clear();
        handlers.onOversize();
        return;
      }
      if (newline < 0) return;
      start = newline + 1;
      const text = line.take().replace(/\r$/, "");
      if (text.length > 0) handlers.onLine(text);
    }
  });

  stream.on("end", finish);
  stream.on("close", finish);
  stream.on("error", (error) => {
    handlers.onError?.(error);
  });
}
