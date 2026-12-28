/**
 * The host's window onto a chat's transcript for `sessionSync` (TRANSCRIPT_SYNC_TAIL_PLAN.md).
 *
 * A sync sends only the rows of the last `TRANSCRIPT_SYNC_TAIL_MESSAGES` host messages;
 * older pages are asked for by `loadOlderRows`. `transcriptEpoch` tells the webview
 * whether the messages it holds still line up with the host's: it changes on every
 * write that is not a pure append (see `bumpTranscriptEpoch`). In memory only; it is
 * never persisted.
 */

import type { ChatMessage } from '../../llm/types';
import type { ConversationRuntime } from './sessionTypes';

/** Host messages in the tail that every sync carries for an active or streaming chat. */
export const TRANSCRIPT_SYNC_TAIL_MESSAGES = 200;

/** Largest page `loadOlderRows` may ask for; a larger `count` is clamped to this. */
export const TRANSCRIPT_OLDER_PAGE_MAX = 200;

/** First host message index the tail carries for a chat of `totalMsgs` messages. */
export function transcriptTailStart(totalMsgs: number): number {
  return Math.max(0, totalMsgs - TRANSCRIPT_SYNC_TAIL_MESSAGES);
}

/**
 * The chat's epoch. A runtime never bumped, or rebuilt by a restore, seeds it from the
 * clock on first read, so its epoch is above any epoch an earlier runtime of the chat held.
 */
export function transcriptEpochOf(conv: Pick<ConversationRuntime, 'transcriptEpoch'>): number {
  if (conv.transcriptEpoch === undefined) conv.transcriptEpoch = Date.now();
  return conv.transcriptEpoch;
}

/**
 * Call on every change to the chat's messages or their display artifacts that is not a
 * pure append at the end. Strictly increasing, and seeded from the clock, so an epoch
 * from before a runtime was rebuilt (a restore) cannot equal a new one.
 */
export function bumpTranscriptEpoch(conv: Pick<ConversationRuntime, 'transcriptEpoch'>): void {
  conv.transcriptEpoch = Math.max(transcriptEpochOf(conv) + 1, Date.now());
}

/**
 * True when a row attached to this tool call sits before the chat's last message. A diff
 * or question record for the latest tool call (or for one not yet written) lands at the
 * end, so it is a pure append and needs no bump.
 */
export function attachesBeforeLastMessage(
  messages: readonly ChatMessage[],
  toolCallId: string,
): boolean {
  for (let index = messages.length - 2; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === 'tool' && message.tool_call_id === toolCallId) return true;
  }
  return false;
}
