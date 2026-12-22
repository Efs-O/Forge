/** Plain-text status and transcript views for the agent bus. */

import type { ForgeExchange } from '../../sidebar/conversation/sessionProjections';
import { describeBudget, describeWork } from '../../remote/RemoteSessionCommands';
import { MAX_VIEW_COUNT, renderExchange } from '../../remote/RemoteTranscriptView';
import { clip, MAX_TOOL_NAME_CHARS, type TurnSnapshot } from './busTurnWatch';

export interface BusStatusInput {
  conversation: {
    id: string;
    title: string;
    activeModel?: string | null | undefined;
    requestCount?: number | undefined;
    toolCallCount?: number | undefined;
    compactCount?: number | undefined;
    activeMs?: number | undefined;
  };
  streaming: boolean;
  queuedFromSender: number;
  budget: { used: number; max: number } | undefined;
  turn: TurnSnapshot | undefined;
  watchAttached: boolean;
  now: number;
  waiting?:
    | { kind: 'approval'; toolName: string; ownerOnly: boolean; raisedAt?: number | undefined }
    | { kind: 'question' };
}

function describeBusState(
  streaming: boolean,
  turn: TurnSnapshot | undefined,
  watchAttached: boolean,
  now: number,
): string {
  if (streaming && turn?.state === 'running') {
    return `busy · turn running ${dur(now - turn.startedAt)} · last activity ${dur(now - turn.lastEventAt)} ago`;
  }
  if (streaming) {
    return watchAttached
      ? 'busy · this turn started before the watcher attached; no live detail'
      : 'busy · live detail unavailable (the watcher is not attached yet)';
  }
  if (turn?.state === 'ended') {
    const outcome =
      turn.endedOutcome === 'stopped'
        ? 'last turn was stopped'
        : `last turn ended ${turn.endedOutcome === 'ok' ? 'ok' : 'with an error'}`;
    return `idle · ${outcome} ${dur(now - (turn.endedAt ?? now))} ago after ${dur((turn.endedAt ?? now) - turn.startedAt)}, ${turn.toolCalls} tool call(s)`;
  }
  return 'idle';
}

/** The Now line for a chat blocked on an approval card: the card's tool and how
 *  long it has been open. A blocked chat is not "working", and a card nobody can
 *  see is the bug this replaced (chat 1ad7d183, 2026-12-21: two cards waited five
 *  minutes and timed out while the read said "working"). Rendered even when the
 *  turn snapshot is missing: the open card, not the watcher, is the fact that
 *  matters to whoever is supervising. */
function describeApprovalWait(
  approval: Extract<NonNullable<BusStatusInput['waiting']>, { kind: 'approval' }>,
  now: number,
): string {
  const toolName = clip(approval.toolName, MAX_TOOL_NAME_CHARS);
  const raised =
    approval.raisedAt !== undefined ? ` · raised ${dur(now - approval.raisedAt)} ago` : '';
  const owner = approval.ownerOnly ? ' · only the owner can answer it' : '';
  return `Now: waiting for approval · ${toolName}${raised}${owner}`;
}

export function renderBusStatus(input: BusStatusInput): string {
  const { conversation, turn, streaming, now } = input;
  const state = describeBusState(streaming, turn, input.watchAttached, now);
  const lines = [
    `Chat: ${conversation.title} · ${conversation.id}`,
    `State: ${state}`,
    `Model: ${conversation.activeModel ?? 'default'}`,
  ];
  const approval = input.waiting?.kind === 'approval' ? input.waiting : undefined;
  if (approval) {
    lines.push(describeApprovalWait(approval, now));
  } else if (streaming && turn?.state === 'running') {
    lines.push(
      `Now: ${turn.phase ?? 'working'} · last tool ${turn.lastTool ?? 'none yet'} · ${turn.toolCalls} tool call(s) this turn`,
    );
  }
  if (input.waiting?.kind === 'question') {
    lines.push('Waiting: a question (ask_user) is open in this chat');
  }
  if (streaming && turn?.lastNarration) lines.push(`Said: ${turn.lastNarration}`);
  if (turn && turn.warnings.length > 0) lines.push(`Warnings: ${turn.warnings.join(' | ')}`);
  lines.push(
    `Context: ${describeBudget(input.budget)}`,
    `Queued from you: ${input.queuedFromSender}`,
    describeWork(conversation),
  );
  return lines.join('\n');
}

function dur(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/**
 * A sender whose messages are accepted but have not started and have no open
 * chat to report yet: a `--new` message opens its own chat when it runs, and a
 * `--to` chat the user has since closed is restored then too, so there is
 * nothing to show before then. `status` answers 200 with this instead of the
 * 404 that `forge.sh wait` reads as a dead endpoint and exits on (audit F3).
 * `State:` describes the queue, not a chat's turn: `wait` completes on
 * `State: idle` with `Queued from you: 0`, and neither is true here.
 */
export function renderQueuedStatus(queued: number): string {
  return [
    'Chat: none yet — your message is accepted and has not started',
    'State: queued',
    `Queued from you: ${queued}`,
  ].join('\n');
}

export function renderBusView(
  exchanges: readonly ForgeExchange[],
  options: { clamped: boolean; streaming: boolean; maxAnswerChars?: number | undefined },
): string {
  const notes = [
    ...(options.clamped ? [`Note: showing the last ${MAX_VIEW_COUNT}, the maximum.`] : []),
    ...(options.streaming ? ['Note: a turn is running; the last entry may be partial.'] : []),
  ];
  const body =
    exchanges.length === 0
      ? 'No answers in this chat yet.'
      : exchanges
          .map((exchange, index) =>
            renderExchange(
              exchange,
              index + 1,
              exchanges.length,
              undefined,
              options.maxAnswerChars,
            ),
          )
          .join('\n\n---\n\n');
  return notes.length > 0 ? `${notes.join('\n')}\n\n${body}` : body;
}
