/**
 * Attaches a file diff to its tool row in the chat's display artifacts. The diff row
 * sits right after that tool row, so only a diff for an earlier tool row changes what
 * the panel holds (TRANSCRIPT_SYNC_TAIL_PLAN.md).
 */

import type { ConversationDisplayDiff, ConversationRuntime } from './sessionTypes';
import { attachesBeforeLastMessage, bumpTranscriptEpoch } from './transcriptTail';

export function recordDisplayDiff(conv: ConversationRuntime, diff: ConversationDisplayDiff): void {
  const displayDiffs = conv.displayDiffs ?? (conv.displayDiffs = []);
  displayDiffs.push(diff);
  if (attachesBeforeLastMessage(conv.messages, diff.toolCallId)) bumpTranscriptEpoch(conv);
}
