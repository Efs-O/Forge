/**
 * Coalesces the saves a streaming turn asks for, one pending save per chat.
 *
 * A stream mutates the transcript many times a second. Each mutation used to
 * save the chat body at once, and every body write fsyncs: about 520 ms of
 * extension-host time per profile while several chats stream. This delays a
 * chat's save by a trailing debounce, bounded by a max wait so a long stream
 * still saves about once a second rather than only at turn end. Turn end and
 * dispose call `flush`/`flushAll`, which save at once.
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

  constructor(private readonly save: (convId: string) => void) {}

  /** Ask for `convId` to be saved; repeated calls within the window share one save. */
  schedule(convId: string): void {
    const now = Date.now();
    const existing = this.pending.get(convId);
    const firstAt = existing?.firstAt ?? now;
    if (existing) clearTimeout(existing.timer);
    const untilMaxWait = firstAt + TRANSCRIPT_SAVE_MAX_WAIT_MS - now;
    const delay = Math.max(0, Math.min(TRANSCRIPT_SAVE_DEBOUNCE_MS, untilMaxWait));
    const timer = setTimeout(() => this.fire(convId), delay);
    this.pending.set(convId, { firstAt, timer });
  }

  /** Save every chat with a pending save, now. Used on dispose. */
  flushAll(): void {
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
