/**
 * Which chats' transcript rows the sidebar panel already holds, so a sync can leave
 * out rows the panel would discard. A streaming chat the panel holds keeps its live
 * rows (`sessionSyncReducer`), so re-sending them every round only costs time.
 *
 * In memory only, owned by `SidebarProvider` and passed to its sync path. A reload or
 * a new webview starts empty and the first sync sends every row again.
 */

export class SessionSyncRowTracker {
  /** Rows of each chat last sent to the view. */
  private readonly sentRowCounts = new Map<string, number>();
  /** Chats with a mid-turn tell consumed since their rows were last sent. */
  private readonly tellMarks = new Set<string>();

  /** A tell for this chat went into the turn: the next sync carries its rows. */
  markTellConsumed(conversationId: string): void {
    this.tellMarks.add(conversationId);
  }

  /**
   * True when a sync may leave this chat's rows out: it is streaming, the panel holds
   * rows for it, it is still open, and no tell is waiting to clear.
   */
  omitsRows(
    conversationId: string,
    streamingIds: ReadonlySet<string>,
    openIds: ReadonlySet<string>,
  ): boolean {
    return (
      streamingIds.has(conversationId) &&
      (this.sentRowCounts.get(conversationId) ?? 0) > 0 &&
      openIds.has(conversationId) &&
      !this.tellMarks.has(conversationId)
    );
  }

  /** Forget every chat that is no longer open, so it is sent in full if it comes back. */
  retainOpen(openIds: ReadonlySet<string>): void {
    for (const id of [...this.sentRowCounts.keys()]) {
      if (!openIds.has(id)) this.sentRowCounts.delete(id);
    }
    for (const id of [...this.tellMarks]) {
      if (!openIds.has(id)) this.tellMarks.delete(id);
    }
  }

  /** The panel's rows for this chat are out of date: the next sync sends them in full. */
  forget(conversationId: string): void {
    this.sentRowCounts.delete(conversationId);
  }

  /** Record the rows a sync delivered to a view. Call only when a view received it. */
  recordSent(rowsById: Readonly<Record<string, readonly unknown[]>>): void {
    for (const [id, rows] of Object.entries(rowsById)) {
      this.sentRowCounts.set(id, rows.length);
      this.tellMarks.delete(id);
    }
  }

  /** The view is gone or the webview reloaded: nothing is held any more. */
  reset(): void {
    this.sentRowCounts.clear();
    this.tellMarks.clear();
  }
}

/**
 * Wrap the view post so counts are recorded only when a view received the sync.
 * With no view the message is dropped by `post`, so nothing may be recorded.
 */
export function recordingSessionSyncPost<T extends { messagesById: Record<string, unknown[]> }>(
  tracker: SessionSyncRowTracker,
  hasView: () => boolean,
  post: (msg: T) => void,
): (msg: T) => void {
  return (msg) => {
    if (!hasView()) return;
    post(msg);
    tracker.recordSent(msg.messagesById);
  };
}
