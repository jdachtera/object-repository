const decoder = new TextDecoder();

/**
 * Text gathered from the pieces it arrives in, up to `limit` bytes, in one buffer that grows as they come: kept
 * each on its own, a million pieces of one byte would hold a hundred times their size.
 */
export class TextGatherer {
  private bytes = new Uint8Array(0);
  private size = 0;

  constructor(private readonly limit: number) {}

  /** Take a copy of `piece`; false, and nothing taken, where it goes over the limit. */
  add(piece: Uint8Array): boolean {
    const size = this.size + piece.byteLength;
    if (size > this.limit) return false;
    if (size > this.bytes.byteLength) {
      const grown = new Uint8Array(Math.max(size, Math.min(this.limit, Math.max(1024, 2 * this.bytes.byteLength))));
      grown.set(this.bytes.subarray(0, this.size));
      this.bytes = grown;
    }
    this.bytes.set(piece, this.size);
    this.size = size;
    return true;
  }

  /** The text so far, leaving nothing. */
  take(): string {
    const text = decoder.decode(this.bytes.subarray(0, this.size));
    this.clear();
    return text;
  }

  clear(): void {
    this.size = 0;
    if (this.bytes.byteLength > 4_096) this.bytes = new Uint8Array(0); // one long text is no reason to hold as much for good
  }
}
