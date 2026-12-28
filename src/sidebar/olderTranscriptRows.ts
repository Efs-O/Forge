/**
 * Answers the webview's `loadOlderRows`: one page of rows from before the tail the
 * panel holds (TRANSCRIPT_SYNC_TAIL_PLAN.md, phase 2a). A refused request is answered
 * with an `error`, never silently dropped, so the panel can clear its in-flight state.
 */

import type { ConversationRuntime, SidebarRuntime } from './conversation/sessionTypes';
import { attachmentsRootUri, type AttachmentAccess } from './attachmentAccess';
import type { SessionSyncRowTracker } from './sessionSyncRowTracker';
import { indexedTranscriptRowsOf } from './conversation/sessionProjections';
import { TRANSCRIPT_OLDER_PAGE_MAX, transcriptEpochOf } from './conversation/transcriptTail';
import type { LoadOlderRowsMsg, OlderRowsMsg } from './messageBridge';

/** The reply to one `loadOlderRows`, computed from the chat as it is now. */
export function answerLoadOlderRows(
  conv: ConversationRuntime | undefined,
  req: LoadOlderRowsMsg,
  attachmentsRoot: string | undefined,
): OlderRowsMsg {
  const base = {
    type: 'olderRows' as const,
    conversationId: req.conversationId,
    beforeMsg: req.beforeMsg,
  };
  if (!conv) {
    return {
      ...base,
      firstMsg: req.beforeMsg,
      totalMsgs: 0,
      epoch: req.epoch,
      rows: [],
      error: 'unknown-chat',
    };
  }
  const totalMsgs = conv.messages.length;
  const epoch = transcriptEpochOf(conv);
  if (req.epoch !== epoch) {
    return { ...base, firstMsg: req.beforeMsg, totalMsgs, epoch, rows: [], error: 'stale' };
  }
  if (req.beforeMsg < 0 || req.beforeMsg > totalMsgs) {
    return { ...base, firstMsg: req.beforeMsg, totalMsgs, epoch, rows: [], error: 'range' };
  }
  const count = Math.min(TRANSCRIPT_OLDER_PAGE_MAX, Math.max(1, req.count));
  const firstMsg = Math.max(0, req.beforeMsg - count);
  const rows = indexedTranscriptRowsOf(conv)
    .filter(({ msgIndex }) => msgIndex >= firstMsg && msgIndex < req.beforeMsg)
    .map(({ row, msgIndex }) => ({ ...row, msgIndex }));
  return {
    ...base,
    firstMsg,
    totalMsgs,
    epoch,
    ...(attachmentsRoot ? { attachmentsRoot } : {}),
    rows,
  };
}

export interface OlderRowsDeps {
  sidebar: () => SidebarRuntime;
  attachments: AttachmentAccess;
  post: (msg: OlderRowsMsg) => void;
  /** The panel's held rows; a stale request forgets this chat's so the next sync sends them. */
  rows: SessionSyncRowTracker;
  /** Sends a fresh sync, so the next tail carries the chat's current epoch. */
  resync: () => void;
}

/** Reply to one `loadOlderRows`; a stale one also gets a fresh tail for its chat. */
export function handleLoadOlderRows(deps: OlderRowsDeps, req: LoadOlderRowsMsg): void {
  const sidebar = deps.sidebar();
  const conv = [...sidebar.conversations, ...sidebar.history].find(
    (c) => c.id === req.conversationId,
  );
  const reply = answerLoadOlderRows(conv, req, attachmentsRootUri(deps.attachments));
  deps.post(reply);
  if (reply.error === 'stale') {
    deps.rows.forget(req.conversationId);
    deps.resync();
  }
}
