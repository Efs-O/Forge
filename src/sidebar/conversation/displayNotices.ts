import type { ConversationRuntime } from './sessionTypes';

/**
 * One durable status row in the conversation's own display transcript.
 *
 * It is saved with the chat and re-rendered from the transcript after a reload,
 * and it never enters the model's history: a host-side fact the owner must be
 * able to read — a turn that died before its prompt was ever committed, a
 * compaction's size — is not something to feed the next answer. `messageIndex`
 * anchors it after everything written so far, which is where a notice raised
 * late belongs.
 *
 * A leaf with type-only imports, so the compaction service can write its notice
 * without importing the host's transcript mutations (check-cycles fence).
 */
export function appendDisplayNotice(conv: ConversationRuntime, message: string): void {
  if (!conv.displayNotices) conv.displayNotices = [];
  conv.displayNotices.push({
    message,
    createdAt: Date.now(),
    messageIndex: conv.messages.length,
  });
}
