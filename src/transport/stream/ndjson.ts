/**
 * NDJSON framing and minimal structural stream types shared by `StreamTransport` and
 * `attachStreamServer`. Uses only Web/ES globals (`TextEncoder`, `TextDecoder`, `Uint8Array`) so
 * `object-repository/transport` remains Workers-safe with zero `node:` runtime imports.
 */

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
const decoder = new TextDecoder();

function joinChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function attachLineReader(stream: DuplexLike, handlers: LineReaderHandlers): void {
  const maxFrameBytes = handlers.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  let chunks: Uint8Array[] = [];
  let bufferedBytes = 0;
  let aborted = false;
  let closed = false;

  const finish = () => {
    if (closed) return;
    closed = true;
    // Any incomplete trailing line at EOF is discarded rather than parsed as a partial frame.
    chunks = [];
    bufferedBytes = 0;
    handlers.onClose();
  };

  stream.on("data", (raw) => {
    if (aborted) return;
    const chunk = typeof raw === "string" ? encoder.encode(raw) : raw;
    let start = 0;
    while (start < chunk.byteLength) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl < 0) break;
      const part = chunk.subarray(start, nl);
      if (bufferedBytes + part.byteLength > maxFrameBytes) {
        aborted = true;
        chunks = [];
        bufferedBytes = 0;
        handlers.onOversize();
        return;
      }
      chunks.push(part);
      const full = joinChunks(chunks, bufferedBytes + part.byteLength);
      chunks = [];
      bufferedBytes = 0;
      start = nl + 1;
      const trimmed = full.byteLength > 0 && full[full.byteLength - 1] === 0x0d ? full.subarray(0, -1) : full;
      const line = decoder.decode(trimmed);
      if (line.length > 0) handlers.onLine(line);
    }
    if (start < chunk.byteLength) {
      const rest = chunk.subarray(start);
      if (bufferedBytes + rest.byteLength > maxFrameBytes) {
        aborted = true;
        chunks = [];
        bufferedBytes = 0;
        handlers.onOversize();
        return;
      }
      chunks.push(rest.slice());
      bufferedBytes += rest.byteLength;
    }
  });

  stream.on("end", finish);
  stream.on("close", finish);
  stream.on("error", (error) => {
    handlers.onError?.(error);
  });
}
