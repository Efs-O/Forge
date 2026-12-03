/**
 * Compaction window: turns a full transcript into the slice the model sees.
 *
 * `/compact` records a summary plus a cut point instead of overwriting the
 * conversation, so the sidebar transcript and the persisted record stay whole.
 * This applies that record at request time.
 */

import type { ChatMessage } from '../../llm/types';
import { contentPartCostChars } from '../../util/contextBudget';
import { COMPACTION_CHARS_PER_TOKEN } from '../../util/tokenEstimate';
import { renderLastReplyBlock } from './compactionLastReply';
import { renderRecordedActionsBlock } from './compactionRecordedState';
import { renderCompactionUserMessages } from './compactionUserContext';
import {
  COMPACTION_MEMORY_KEY_MAX_CHARS,
  COMPACTION_MEMORY_KEYS_MAX,
  COMPACTION_MEMORY_KEYS_OMITTED_PREFIX,
  type CompactionState,
} from './compactionTypes';

/** Keep resume guidance beside the recorded state it describes, not in the neutral protocol trigger.
 * Distinguish `ok`, `failed`, and `unknown`; do not forbid ordinary pre-edit reads.
 */
const SUMMARY_PREAMBLE =
  'Compacted replacement context. Continue the same conversation and active task from ' +
  'this state, starting from what Next names and using Reference for concrete data it ' +
  'needs. The recorded actions below are what ' +
  'Forge observed; do not redo an operation recorded as completed merely because this ' +
  'compaction happened. Where something is recorded as unknown, is contradicted by a ' +
  'later fact, or is needed and missing, verify that one thing specifically rather than ' +
  're-establishing the whole task. Earlier conversation text is still stored; use ' +
  '`read_tool_result` with `query` to search it.';

function replacementUserContext(compaction: CompactionState): string {
  const userContext = renderCompactionUserMessages(compaction.userMessages);
  const generation = compaction.generation
    ? `Compaction generation: ${compaction.generation}.`
    : '';
  return [SUMMARY_PREAMBLE, generation, userContext].filter(Boolean).join('\n\n');
}

/**
 * The stored `remember` keys a compaction carries: the newest ones, within the
 * persisted schema's bounds. A key too long to persist is left to
 * `list_memories` rather than failing the whole record's parse on reload.
 */
export function boundMemoryKeys(keys: readonly string[]): string[] {
  return keys
    .filter((key) => key.length > 0 && key.length <= COMPACTION_MEMORY_KEY_MAX_CHARS)
    .slice(-COMPACTION_MEMORY_KEYS_MAX);
}

/** Keep the newest keys and carry a display-only count for keys left in the store. */
export function shedMemoryKeys(
  keys: readonly string[],
  floor: number,
): {
  keys: string[];
  dropped: number;
} {
  const valid = keys.filter(
    (key) => key.length > 0 && key.length <= COMPACTION_MEMORY_KEY_MAX_CHARS,
  );
  if (valid.length <= floor) return { keys: [...valid], dropped: 0 };
  const dropped = valid.length - floor;
  return {
    keys: [`${COMPACTION_MEMORY_KEYS_OMITTED_PREFIX}${dropped}`, ...valid.slice(-floor)],
    dropped,
  };
}

/** Historical snapshots may name a key removed after their compaction ran. */
export function retainLiveMemoryKeys(
  compaction: CompactionState | undefined,
  liveKeys: readonly string[],
): CompactionState | undefined {
  if (!compaction?.memoryKeys?.length) return compaction;
  const live = new Set(liveKeys);
  const kept = compaction.memoryKeys.filter(
    (key) => key.startsWith(COMPACTION_MEMORY_KEYS_OMITTED_PREFIX) || live.has(key),
  );
  return kept.length === compaction.memoryKeys.length
    ? compaction
    : { ...compaction, memoryKeys: kept };
}

function renderMemoryKeysBlock(keys: readonly string[] | undefined): string {
  if (!keys || keys.length === 0) return '';
  const omitted = keys.find((key) => key.startsWith(COMPACTION_MEMORY_KEYS_OMITTED_PREFIX));
  const omittedCount = omitted
    ? Number(omitted.slice(COMPACTION_MEMORY_KEYS_OMITTED_PREFIX.length))
    : 0;
  const actualKeys = keys.filter((key) => !key.startsWith(COMPACTION_MEMORY_KEYS_OMITTED_PREFIX));
  return (
    '\n\n**Stored memories (keys saved with `remember`, recorded by Forge):** ' +
    actualKeys.join(', ') +
    (omittedCount > 0
      ? `\n${omittedCount} more memory keys exist; list them with \`list_memories\`.`
      : '\nCall `recall` with a key for its value; `list_memories` shows every key.')
  );
}

function replacementAssistantContext(compaction: CompactionState): string {
  return (
    compaction.summary +
    renderRecordedActionsBlock(compaction.recordedActions ?? [], compaction.omittedActions) +
    (compaction.repoState ?? '') +
    renderMemoryKeysBlock(compaction.memoryKeys) +
    // Last, so it is the closest thing to the resumed turn: it is the one fact
    // here that says where the conversation actually stopped.
    renderLastReplyBlock(compaction.lastReply, compaction.lastReplyFollowedByTools === true)
  );
}

/** The two host-authored messages prepended to every replacement window. */
export function replacementHostMessages(compaction: CompactionState): ChatMessage[] {
  return [
    { role: 'user', content: replacementUserContext(compaction) },
    { role: 'assistant', content: replacementAssistantContext(compaction) },
  ];
}

/**
 * Returns `summary` + `messages.slice(fromIndex)`, or the input untouched when
 * no compaction is recorded.
 *
 * A blind slice can strand a `tool` result whose `tool_calls` turn was cut away,
 * which providers reject, so leading orphans are dropped.
 */
export function applyCompactionWindow(
  messages: ChatMessage[],
  compaction: CompactionState | undefined,
): ChatMessage[] {
  if (!compaction || !compaction.summary) return messages;
  return buildCompactionWindow(messages, compaction);
}

/** The transcript index where a summary-backed model window begins. */
export function compactionWindowStart(compaction: CompactionState | undefined): number {
  return compaction?.summary ? Math.max(0, compaction.fromIndex) : 0;
}

/** Build the window unconditionally for measurement, including an empty-summary candidate.
 * `applyCompactionWindow` instead returns the full transcript when no summary exists.
 */
function buildCompactionWindow(
  messages: ChatMessage[],
  compaction: CompactionState,
): ChatMessage[] {
  const from = Math.max(0, Math.min(compaction.fromIndex, messages.length));
  const tail = messages.slice(from);

  // Drop tool results whose originating assistant turn is no longer in the
  // window — they would reference a tool_call_id the model never saw.
  let start = 0;
  while (start < tail.length && tail[start]?.role === 'tool') start += 1;

  return [...replacementHostMessages(compaction), ...tail.slice(start)];
}

/** Estimate a message's character size, including tool calls and non-string content parts.
 * This is not a token count; exact usage belongs to the inference server.
 */
export function messageCostChars(message: ChatMessage): number {
  let cost = message.role.length;
  if (typeof message.content === 'string') cost += message.content.length;
  else if (Array.isArray(message.content)) {
    // Images cost their token ceiling, not their base64: counting the payload
    // made one photo outweigh the whole replacement allowance, and skipping it
    // let an attachment-heavy tail look free.
    for (const part of message.content) {
      cost += contentPartCostChars(part, COMPACTION_CHARS_PER_TOKEN);
    }
  }
  for (const call of message.tool_calls ?? []) {
    cost += call.function.name.length + call.function.arguments.length;
  }
  if (typeof message.reasoning === 'string') cost += message.reasoning.length;
  return cost;
}

/** Estimated size of the window a compaction state would produce. */
export function compactionWindowChars(
  messages: ChatMessage[],
  compaction: CompactionState | undefined,
): number {
  // Not applyCompactionWindow: a candidate with an empty summary must measure
  // as the window it would really produce, not as the whole transcript.
  const window = compaction ? buildCompactionWindow(messages, compaction) : messages;
  return window.reduce((total, message) => total + messageCostChars(message), 0);
}

export { SUMMARY_PREAMBLE };
export type { CompactionState } from './compactionTypes';
