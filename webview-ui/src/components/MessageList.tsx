import React from 'react';
import type { AppMessage } from '../App';
import { rowKey, type ActivityViewMode } from '../activityRows';
import { useRevealedMessages } from '../streamReveal';
import { Message } from './Message';
import { DiffGroup } from './DiffGroup';
import { ThinkingGroup } from './ThinkingGroup';
import { ToolGroup } from './ToolGroup';
import { ActivityRow } from './ActivityRow';
import { ActivityGroup } from './ActivityGroup';
import { QueuedPromptRow } from './QueuedPromptRow';
import { PendingToolCallRow } from './PendingToolCallRow';
import type { PendingToolCall } from '../pendingToolCalls';
import type { ThinkingDisplayMode } from '../../../src/sidebar/activityViewSetting';
import { useTranscriptWindow } from '../useTranscriptWindow';
import { useMessageListScrollState } from './messageListScroll';
import type { OlderRemote } from '../transcriptTailMerge';

interface Props {
  messages: AppMessage[];
  queuedPrompts: Array<{
    id: string;
    text: string;
    attachments: unknown[];
    tell?: boolean;
    sendingNow?: boolean;
  }>;
  onCancelQueuedPrompt: (id: string) => void;
  onSendQueuedPromptNow: (id: string) => void;
  streaming: boolean;
  /** Host-held rows before the webview's transcript (see `transcriptTailMerge.ts`). */
  olderRemote?: OlderRemote | undefined;
  /** Active conversation/tab id. A change means the user switched sessions, which
   *  must jump to the bottom instantly instead of smooth-scrolling the whole
   *  (different) conversation top-to-bottom. */
  conversationId: string;
  /** Rendered in place of the rows when the conversation has nothing to show. */
  emptyState?: React.ReactNode;
  /** "resumed · 3 days ago · 12 msgs" hairline, or null when this is not a resumed tab. */
  resumedNote?: string | null;
  /** Whether this pane is on screen. */
  active: boolean;
  activityView: ActivityViewMode;
  thinkingDisplay: ThinkingDisplayMode;
  /** Tool calls the model is still writing; grouped view keeps these in its live card. */
  pendingToolCalls?: readonly PendingToolCall[] | undefined;
}

function TranscriptRows({
  rows,
  thinkingDisplay,
  streaming,
  visibleMessageCount,
  newerCount,
  conversationId,
  pendingToolCalls,
  pendingInLastGroup,
}: {
  rows: ReturnType<typeof useTranscriptWindow>['rows'];
  thinkingDisplay: ThinkingDisplayMode;
  streaming: boolean;
  visibleMessageCount: number;
  newerCount: number;
  conversationId: string;
  pendingToolCalls: readonly PendingToolCall[];
  pendingInLastGroup: boolean;
}): React.ReactElement[] {
  return rows.map((row, rowIndex) => (
    <div key={rowKey(row)} data-transcript-row={rowKey(row)}>
      {row.kind === 'diffGroup' ? (
        <DiffGroup key={rowKey(row)} diffs={row.diffs} />
      ) : row.kind === 'thinkingGroup' ? (
        <ThinkingGroup
          key={rowKey(row)}
          steps={row.steps}
          displayMode={thinkingDisplay}
          streaming={streaming}
        />
      ) : row.kind === 'toolGroup' ? (
        <ToolGroup key={rowKey(row)} tools={row.tools} />
      ) : row.kind === 'step' ? (
        <ActivityRow key={rowKey(row)} step={row.step} />
      ) : row.kind === 'activityGroup' ? (
        <ActivityGroup
          key={rowKey(row)}
          items={row.items}
          live={streaming && rowIndex === rows.length - 1}
          disclosureId={row.head ? `window-head:${conversationId}` : undefined}
          pendingCalls={
            pendingInLastGroup && rowIndex === rows.length - 1 ? pendingToolCalls : undefined
          }
        />
      ) : row.message.role === 'compaction' ? (
        <div
          key={rowKey(row)}
          className="compaction-divider"
          role="separator"
          data-generation={row.message.compactionGeneration}
        >
          <span>
            {row.message.content} · generation {row.message.compactionGeneration ?? '?'}
            {row.message.compactionSource ? ` · ${row.message.compactionSource}` : ''}
          </span>
        </div>
      ) : (
        <Message
          key={rowKey(row)}
          {...row.message}
          streaming={
            streaming &&
            row.index === visibleMessageCount - newerCount - 1 &&
            row.message.role === 'assistant'
          }
        />
      )}
    </div>
  ));
}

function EarlierButton({
  held,
  remote,
  onLoad,
}: {
  /** Rows above the view that are already held: counted as "earlier". */
  held: number;
  /** The host's messages before the held rows: counted as "older messages". */
  remote: { earlier: number; pending: boolean } | undefined;
  onLoad: () => void;
}): React.ReactElement {
  const parts = [
    ...(held > 0 ? [`${held} earlier`] : []),
    ...(remote && remote.earlier > 0 ? [`${remote.earlier} older messages`] : []),
  ];
  return (
    <button className="transcript-earlier" type="button" onClick={onLoad}>
      {remote?.pending
        ? 'Loading earlier messages…'
        : `Load earlier messages (${parts.join(', ')})`}
    </button>
  );
}

export function MessageList({
  messages,
  queuedPrompts,
  onCancelQueuedPrompt,
  onSendQueuedPromptNow,
  streaming,
  conversationId,
  emptyState,
  resumedNote,
  active,
  activityView,
  thinkingDisplay,
  pendingToolCalls = [],
  olderRemote,
}: Props): React.ReactElement {
  // Display-only smoothing: while a turn streams, the last assistant bubble
  // renders the revealed prefix of its text (streamReveal.ts); the stored
  // messages themselves never change.
  const revealedMessages = useRevealedMessages(messages, conversationId);
  const {
    containerRef,
    userScrolledUp,
    rows,
    visibleMessageCount,
    newerCount,
    hiddenCount,
    loadEarlier,
    followTail,
    settleToBottom,
  } = useMessageListScrollState({
    messages: revealedMessages,
    conversationId,
    activityView,
    olderRemote,
    active,
    streaming,
  });
  const isEmpty = rows.length === 0 && queuedPrompts.length === 0 && pendingToolCalls.length === 0;
  const groupedPending = activityView === 'grouped' && pendingToolCalls.length > 0;
  const pendingInLastGroup = groupedPending && rows.at(-1)?.kind === 'activityGroup';

  return (
    <div
      id={active ? 'messages' : undefined}
      className="messages-pane"
      hidden={!active}
      ref={containerRef}
      tabIndex={0}
    >
      {hiddenCount + (olderRemote?.earlier ?? 0) > 0 && (
        <EarlierButton held={hiddenCount} remote={olderRemote} onLoad={loadEarlier} />
      )}
      {isEmpty && emptyState}
      <TranscriptRows
        rows={rows}
        thinkingDisplay={thinkingDisplay}
        streaming={streaming}
        visibleMessageCount={visibleMessageCount}
        newerCount={newerCount}
        conversationId={conversationId}
        pendingToolCalls={pendingToolCalls}
        pendingInLastGroup={Boolean(pendingInLastGroup)}
      />
      {newerCount > 0 && (
        <button
          className="transcript-newer"
          type="button"
          onClick={() => {
            followTail();
            userScrolledUp.current = false;
            settleToBottom();
          }}
        >
          Show latest messages ({newerCount} newer)
        </button>
      )}
      {groupedPending && !pendingInLastGroup && (
        <ActivityGroup items={[]} live pendingCalls={pendingToolCalls} />
      )}
      {!groupedPending &&
        pendingToolCalls.map((call) => (
          <PendingToolCallRow key={call.toolCallId ?? `pending-${call.index}`} call={call} />
        ))}
      {resumedNote && (
        <div className="resumed-marker" role="separator">
          <span>{resumedNote}</span>
        </div>
      )}
      {queuedPrompts.map((prompt) => (
        <QueuedPromptRow
          key={prompt.id}
          text={prompt.text}
          attachmentCount={prompt.attachments.length}
          tell={prompt.tell}
          sendingNow={prompt.sendingNow}
          onSendNow={() => onSendQueuedPromptNow(prompt.id)}
          onCancel={() => onCancelQueuedPrompt(prompt.id)}
        />
      ))}
      <div />
    </div>
  );
}
