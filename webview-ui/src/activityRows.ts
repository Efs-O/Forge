import type { AppMessage } from './messageOps';
import type { ActivityViewMode } from '../../src/sidebar/activityViewSetting';
import { splitThoughtAndAnswer } from './messageOps';
import { groupActivity } from './activityGroups';

export type { ActivityViewMode };

/** One round of tool calls. Thinking messages stay in separate transcript rows. */
export interface StepAttempt {
  /** One round's tool rows: one for a single call, several for a parallel round. */
  tools: AppMessage[];
}

/** One logical step of agent activity (compact view; plan § Proposal A). */
export interface ActivityStep {
  /**
   * Attempts of the same call, oldest first. More than one means a retry or a
   * plain repeat (×N). The step's first tool message anchors its `rowKey`.
   */
  attempts: StepAttempt[];
  /** Diff rows produced by this step's calls, matched by `toolCallId`. */
  diffs: AppMessage[];
}

/** A tool step inside an `activityGroup`; thinking rows stay at transcript level. */
export interface ActivityGroupItem {
  kind: 'step';
  step: ActivityStep;
}

export type Row =
  | { kind: 'message'; message: AppMessage; index: number }
  | { kind: 'diffGroup'; diffs: AppMessage[] }
  | { kind: 'thinkingGroup'; steps: AppMessage[] }
  | { kind: 'toolGroup'; tools: AppMessage[] }
  | { kind: 'step'; step: ActivityStep }
  | {
      kind: 'activityGroup';
      items: ActivityGroupItem[];
      /**
       * Set on the group cut by the transcript window's top edge. While a long
       * turn streams, that group's first visible message changes with every new
       * message, so `rowKey` gives the row an id that does not move with the
       * window, and the reader's open/closed choice survives.
       */
      head?: true;
    };

/** Every tool and diff message in a step, in chronological order. */
export function stepMessages(step: ActivityStep): AppMessage[] {
  return [...step.attempts.flatMap((a) => a.tools), ...step.diffs];
}

/** All tool rows in a step, across attempts. */
export function stepTools(step: ActivityStep): AppMessage[] {
  return step.attempts.flatMap((a) => a.tools);
}

/** Every message in a group, in order. */
export function groupMessages(items: ActivityGroupItem[]): AppMessage[] {
  return items.flatMap((item) => stepMessages(item.step));
}

/**
 * The React key of a row: its first message's id. Must not change while a
 * step grows (a retry appends) or across a turn-end sync (plan § Expand state).
 * The exception is the group cut by the transcript window's top edge, whose
 * first visible message moves as the window follows the tail; that row keys on
 * `window-head` so an opened group is not remounted by the next call.
 */
export function rowKey(row: Row): string {
  switch (row.kind) {
    case 'message':
      return row.message.id;
    case 'diffGroup':
      return row.diffs[0].id;
    case 'thinkingGroup':
      return row.steps[0].id;
    case 'toolGroup':
      return row.tools[0].id;
    case 'step':
      return stepMessages(row.step)[0].id;
    case 'activityGroup':
      return row.head ? 'window-head' : groupMessages(row.items)[0].id;
  }
}

/** True for an assistant message that carries only reasoning. */
export function isReasoningOnly(msg: AppMessage): boolean {
  return msg.role === 'assistant' && !msg.content && Boolean(msg.reasoning);
}

/**
 * Builds the transcript rows for a view mode. `full` is today's folding,
 * pinned by the golden tests; `compact` builds steps; `grouped` groups the
 * compact rows.
 */
export function toRows(messages: AppMessage[], mode: ActivityViewMode): Row[] {
  if (mode === 'full') return toFullRows(messages);
  const compact = toCompactRows(messages);
  return mode === 'compact' ? compact : groupActivity(compact);
}

/**
 * Compact rows (plan § Proposal A, rules 1-4): each tool round becomes a step
 * after any preceding reasoning row and carries the diffs it produced.
 */
export function toCompactRows(messages: AppMessage[]): Row[] {
  const rows: Row[] = [];
  const stepByCallId = new Map<string, ActivityStep>();
  let thoughts: AppMessage[] = [];
  let previousStep: ActivityStep | undefined;
  let unmatchedDiffs: AppMessage[] = [];

  const flushUnmatchedDiffs = (): void => {
    if (unmatchedDiffs.length > 0) rows.push({ kind: 'diffGroup', diffs: unmatchedDiffs });
    unmatchedDiffs = [];
  };
  const flushThoughts = (): void => {
    if (thoughts.length > 0) rows.push({ kind: 'thinkingGroup', steps: thoughts });
    thoughts = [];
  };

  for (let i = 0; i < messages.length; ) {
    const message = messages[i];
    const split = splitThoughtAndAnswer(message);

    if (split.length > 1) {
      flushUnmatchedDiffs();
      flushThoughts();
      rows.push({ kind: 'thinkingGroup', steps: [split[0]] });
      rows.push({ kind: 'message', message: split[1], index: i });
      previousStep = undefined;
      i++;
      continue;
    }

    if (isReasoningOnly(message)) {
      flushUnmatchedDiffs();
      previousStep = undefined;
      thoughts.push(message);
      i++;
      continue;
    }

    if (message.role === 'tool') {
      flushUnmatchedDiffs();
      flushThoughts();
      let end = i + 1;
      while (end < messages.length && messages[end].role === 'tool') end++;
      const round = messages.slice(i, end);
      previousStep = mergeToolRound(round, previousStep, rows, messages, end);
      for (const tool of round) {
        if (tool.toolCallId && previousStep) stepByCallId.set(tool.toolCallId, previousStep);
      }
      thoughts = [];
      i = end;
      continue;
    }

    function mergeToolRound(
      round: AppMessage[],
      previousStep: ActivityStep | undefined,
      rows: Row[],
      messages: AppMessage[],
      end: number,
    ): ActivityStep {
      const last = previousStep?.attempts.at(-1)?.tools;
      const canMerge =
        previousStep !== undefined &&
        round.length === 1 &&
        last?.length === 1 &&
        sameTarget(last[0], round[0]) &&
        (isFailed(last) ||
          (!hasDiffForAttempt(previousStep, last) && !hasDiffForRound(round, messages, end)));
      const attempt: StepAttempt = { tools: round };
      if (canMerge && previousStep) {
        previousStep.attempts.push(attempt);
        return previousStep;
      }
      const nextStep = { attempts: [attempt], diffs: [] };
      rows.push({ kind: 'step', step: nextStep });
      return nextStep;
    }

    if (message.role === 'diff') {
      const owner = message.toolCallId ? stepByCallId.get(message.toolCallId) : undefined;
      if (owner) owner.diffs.push(message);
      else unmatchedDiffs.push(message);
      i++;
      continue;
    }

    flushUnmatchedDiffs();
    flushThoughts();
    rows.push({ kind: 'message', message, index: i });
    previousStep = undefined;
    i++;
  }

  flushUnmatchedDiffs();
  flushThoughts();
  return rows;
}

function sameTarget(previous: AppMessage, next: AppMessage): boolean {
  return (
    previous.toolName === next.toolName &&
    previous.toolTarget !== undefined &&
    next.toolTarget !== undefined &&
    previous.toolTarget === next.toolTarget
  );
}

function isFailed(tools: AppMessage[]): boolean {
  return tools.some((message) => message.toolIsError);
}

function hasDiffForAttempt(step: ActivityStep, attempt: AppMessage[]): boolean {
  const ids = new Set(
    attempt.map((message) => message.toolCallId).filter((id): id is string => Boolean(id)),
  );
  return step.diffs.some((diff) => Boolean(diff.toolCallId && ids.has(diff.toolCallId)));
}

function hasDiffForRound(round: AppMessage[], messages: AppMessage[], start: number): boolean {
  const ids = new Set(
    round.map((message) => message.toolCallId).filter((id): id is string => Boolean(id)),
  );
  for (let i = start; i < messages.length && messages[i].role === 'diff'; i++) {
    const toolCallId = messages[i].toolCallId;
    if (toolCallId && ids.has(toolCallId)) return true;
  }
  return false;
}

/** Shortens only the visible shell detail; ToolRow retains the original command. */
export function displayDetail(detail: string): string {
  return detail.replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;)\s*)+/u, '');
}

/**
 * Folds adjacent reasoning messages and tool calls into rows; reasoning stays
 * at transcript level, while tool calls become one card per turn.
 */
function toFullRows(messages: AppMessage[]): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const split = splitThoughtAndAnswer(message);

    if (split.length > 1) {
      rows.push({ kind: 'thinkingGroup', steps: [split[0]] });
      rows.push({ kind: 'message', message: split[1], index: i });
      continue;
    }

    if (message.role === 'diff') {
      const diffs: AppMessage[] = [];
      while (i < messages.length && messages[i].role === 'diff') diffs.push(messages[i++]);
      i--;
      rows.push({ kind: 'diffGroup', diffs });
      continue;
    }

    if (isReasoningOnly(message)) {
      const steps: AppMessage[] = [];
      while (i < messages.length && isReasoningOnly(messages[i])) steps.push(messages[i++]);
      i--;
      rows.push({ kind: 'thinkingGroup', steps });
      continue;
    }

    if (message.role === 'tool') {
      const tools: AppMessage[] = [];
      while (i < messages.length && messages[i].role === 'tool') tools.push(messages[i++]);
      i--;
      rows.push({ kind: 'toolGroup', tools });
      continue;
    }

    rows.push({ kind: 'message', message, index: i });
  }
  return rows;
}
