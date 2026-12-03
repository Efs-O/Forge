/** Incrementally caps streamed output by retaining its head and tail and
 * discarding the middle. Memory stays bounded while pipes continue draining;
 * `text()` marks the omitted section.
 */
export const MAX_FOREGROUND_OUTPUT_CHARS = 200_000;

const HEAD_SHARE = 0.25;

export class RollingOutputCap {
  private readonly headSize: number;
  private readonly tailSize: number;
  private head = '';
  private tail = '';
  private total = 0;

  constructor(maxChars: number = MAX_FOREGROUND_OUTPUT_CHARS) {
    this.headSize = Math.floor(maxChars * HEAD_SHARE);
    this.tailSize = maxChars - this.headSize;
  }

  /** Consume a chunk. The buffer is bounded regardless of how much is fed. */
  append(chunk: string): void {
    this.total += chunk.length;
    if (this.head.length < this.headSize) {
      const take = Math.min(this.headSize - this.head.length, chunk.length);
      this.head += chunk.slice(0, take);
      chunk = chunk.slice(take);
    }
    if (chunk.length > 0) {
      this.tail += chunk;
      if (this.tail.length > this.tailSize) {
        this.tail = this.tail.slice(this.tail.length - this.tailSize);
      }
    }
  }

  /** Characters discarded from the middle. Zero while under the budget. */
  get dropped(): number {
    return Math.max(0, this.total - this.head.length - this.tail.length);
  }

  /** The retained text, with a marker where the middle was dropped. */
  text(): string {
    if (this.dropped <= 0) return this.head + this.tail;
    const marker = `\n[… ${String(this.dropped)} characters dropped …]\n`;
    return this.head + marker + this.tail;
  }
}
