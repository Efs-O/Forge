/**
 * Coalesces the body saves a streaming turn asks for, one pending save per chat.
 *
 * A stream mutates the transcript many times a second. Each mutation used to
 * save the chat body at once, and every body write fsyncs: about 520 ms of
 * extension-host time per profile while several chats stream. This delays a
 * chat's save by a trailing debounce, bounded by a max wait so a long stream
 * still saves about once a second rather than only at turn end.
 *
 * - `cancel` drops a chat's pending save when the caller is about to run a full
 *   save that covers it (turn end does, and it skips unchanged bodies).
 * - `dispose` saves everything still pending and makes later mutations save at
 *   once, so no timer outlives the loop (a CLI turn can report after dispose).
 *
 * Only the body save is delayed. The session log and the webview sync stay
 * immediate in `agentLoopWiring.ts`.
 */

/** Quiet time after the last mutation before a chat is saved. */
export const TRANSCRIPT_SAVE_DEBOUNCE_MS = 250;
/** Longest a chat's save may wait while mutations keep arriving. */
export const TRANSCRIPT_SAVE_MAX_WAIT_MS = 1_000;

interface PendingSave {
  firstAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export class TranscriptSaveCoalescer {
  private readonly pending = new Map<string, PendingSave>();
  private closed = false;

  constructor(private readonly save: (convId: string) => void) {}

  /** Ask for `convId` to be saved; repeated calls within the window share one save. */
  schedule(convId: string): void {
    if (this.closed) {
      this.save(convId);
      return;
    }
    const now = Date.now();
    const existing = this.pending.get(convId);
    const firstAt = existing?.firstAt ?? now;
    if (existing) clearTimeout(existing.timer);
    const untilMaxWait = firstAt + TRANSCRIPT_SAVE_MAX_WAIT_MS - now;
    const delay = Math.max(0, Math.min(TRANSCRIPT_SAVE_DEBOUNCE_MS, untilMaxWait));
    const timer = setTimeout(() => this.fire(convId), delay);
    this.pending.set(convId, { firstAt, timer });
  }

  /** Drop `convId`'s pending save without writing it. The caller must run a save that covers the chat. */
  cancel(convId: string): void {
    const entry = this.pending.get(convId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(convId);
  }

  /** Save every pending chat now; later mutations save at once, with no timer. */
  dispose(): void {
    this.closed = true;
    for (const convId of [...this.pending.keys()]) this.flush(convId);
  }

  private flush(convId: string): void {
    const entry = this.pending.get(convId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(convId);
    this.save(convId);
  }

  private fire(convId: string): void {
    this.pending.delete(convId);
    this.save(convId);
  }
}
