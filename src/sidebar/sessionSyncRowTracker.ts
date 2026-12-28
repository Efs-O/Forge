/**
 * Which chats' transcript rows the sidebar panel already holds, so a sync can leave
 * out rows the panel would discard. A chat the panel holds keeps its rows until they
 * change: a streaming chat keeps its live rows (`sessionSyncReducer`), and an idle one
 * is only re-sent when its signature moves (`rowSignatureOf`).
 *
 * In memory only, owned by `SidebarProvider` and passed to its sync path. A reload or
 * a new webview starts empty and the first sync sends every row again.
 */

import type { SidebarRuntime } from './conversation/sessionTypes';
import { transcriptEpochOf } from './conversation/transcriptTail';

/**
 * What a chat's rows depend on, as one string. The epoch covers every change that is
 * not a pure append; the lengths cover the appends. Undefined when the chat is not open.
 */
export function rowSignatureOf(
  sidebar: SidebarRuntime,
  conversationId: string,
): string | undefined {
  const conv = [...sidebar.conversations, ...sidebar.history].find((c) => c.id === conversationId);
  if (!conv) return undefined;
  return [
    transcriptEpochOf(conv),
    conv.messages.length,
    conv.displayDiffs?.length ?? 0,
    conv.displayNotices?.length ?? 0,
    conv.displayQuestionRecords?.length ?? 0,
  ].join(':');
}

interface HeldChat {
  /** Rows of this chat last sent to the view. */
  rows: number;
  /** `rowSignatureOf` at the time those rows were sent. */
  signature: string | undefined;
}

export class SessionSyncRowTracker {
  /** Rows and signature of each chat last sent to the view. */
  private readonly held = new Map<string, HeldChat>();
  /** Chats with a mid-turn tell consumed since their rows were last sent. */
  private readonly tellMarks = new Set<string>();

  /** A tell for this chat went into the turn: the next sync carries its rows. */
  markTellConsumed(conversationId: string): void {
    this.tellMarks.add(conversationId);
  }

  /**
   * True when a sync may leave this chat's rows out. The panel must hold rows for it,
   * it must still be open, and no tell may be waiting to clear. A streaming chat is
   * left out whatever its signature; any other chat only while the signature holds.
   */
  omitsRows(
    conversationId: string,
    streamingIds: ReadonlySet<string>,
    openIds: ReadonlySet<string>,
    signature: string | undefined,
  ): boolean {
    const held = this.held.get(conversationId);
    if (!held || held.rows === 0) return false;
    if (!openIds.has(conversationId) || this.tellMarks.has(conversationId)) return false;
    if (streamingIds.has(conversationId)) return true;
    return signature !== undefined && held.signature === signature;
  }

  /** Forget every chat that is no longer open, so it is sent in full if it comes back. */
  retainOpen(openIds: ReadonlySet<string>): void {
    for (const id of [...this.held.keys()]) {
      if (!openIds.has(id)) this.held.delete(id);
    }
    for (const id of [...this.tellMarks]) {
      if (!openIds.has(id)) this.tellMarks.delete(id);
    }
  }

  /** The panel's rows for this chat are out of date: the next sync sends them in full. */
  forget(conversationId: string): void {
    this.held.delete(conversationId);
  }

  /**
   * Record the rows a sync delivered to a view, with each chat's signature at that
   * moment. Call only when a view received it.
   */
  recordSent(
    rowsById: Readonly<Record<string, readonly unknown[]>>,
    signatureOf: (conversationId: string) => string | undefined,
  ): void {
    for (const [id, rows] of Object.entries(rowsById)) {
      this.held.set(id, { rows: rows.length, signature: signatureOf(id) });
      this.tellMarks.delete(id);
    }
  }

  /** The view is gone or the webview reloaded: nothing is held any more. */
  reset(): void {
    this.held.clear();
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
  signatureOf: (conversationId: string) => string | undefined,
  post: (msg: T) => void,
): (msg: T) => void {
  return (msg) => {
    if (!hasView()) return;
    post(msg);
    tracker.recordSent(msg.messagesById, signatureOf);
  };
}

/** A reloaded webview holds no rows: its ready message clears the tracker, so the next sync sends them all. */
export function forgetHeldRowsOnReady(tracker: SessionSyncRowTracker, msg: { type: string }): void {
  if (msg.type === 'webviewReady') tracker.reset();
}
