/**
 * Projections of the session onto what the webview renders.
 *
 * Split out of `sessionTypes`, which owns the shapes and the persistence
 * schema. Everything here is a pure read of a `SidebarRuntime` — the display
 * view of a transcript, the badge counts, the tab and history metadata, and the
 * transcripts a `sessionSync` carries. No mutation, no Memento, no posting.
 */

import type { ChatMessage } from '../../llm/types';
import { messagedChatsByConversation } from '../../chat/chatMessageText';
import { capDisplayText } from '../../tools/resultCap';
import { isFailureResult, resultLabel } from '../../tools/toolResultView';
import { extractToolDetail } from '../toolSummary';
import { displayTitle } from '../../chat/conversationTitle';
import type {
  CompactionDividerMessage,
  SessionHistoryMeta,
  SessionTabMeta,
} from '../messageBridge';
import type { CompactionDivider, CompactionState } from '../compaction/compactionTypes';
import type {
  ConversationDisplayDiff,
  ConversationDisplayNotice,
  ConversationDisplayQuestionRecord,
  ConversationRuntime,
  DisplayPersistMessage,
  SidebarRuntime,
} from './sessionTypes';

export type DisplayTranscriptRow = DisplayPersistMessage | CompactionDividerMessage;

/**
 * The text a transcript row carries, from either shape it can be stored in.
 * Exported because the sessions panel's content search matches on exactly this
 * and must not grow a second rule for what counts as a message's text.
 */
export function textContent(content: ChatMessage['content']): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  return text || null;
}

/** Project renderable turns for the webview, retaining completed calls with bounded results.
 * Keep tool-only assistant turns when they contain reasoning.
 */
export function displayPersistMessages(
  messages: ChatMessage[],
  displayDiffs: ConversationDisplayDiff[] = [],
): DisplayPersistMessage[] {
  return buildDisplayTranscriptRows(messages, displayDiffs, []).filter(
    (row): row is DisplayPersistMessage => row.role !== 'compaction',
  );
}

/** Webview-only transcript projection, including durable compaction boundaries. */
export function displayTranscriptRows(
  messages: ChatMessage[],
  displayDiffs: ConversationDisplayDiff[] = [],
  compaction?: Pick<CompactionState, 'fromIndex' | 'generation' | 'dividers'>,
  questionRecords: ConversationDisplayQuestionRecord[] = [],
  notices: ConversationDisplayNotice[] = [],
): DisplayTranscriptRow[] {
  const dividers = compaction?.dividers?.length
    ? compaction.dividers
    : compaction
      ? [{ generation: compaction.generation ?? 1, fromIndex: compaction.fromIndex }]
      : [];
  return buildDisplayTranscriptRows(messages, displayDiffs, dividers, questionRecords, notices);
}

function groupByClampedIndex<T>(
  items: readonly T[],
  messageCount: number,
  indexOf: (item: T) => number,
): Map<number, T[]> {
  const byIndex = new Map<number, T[]>();
  for (const item of items) {
    const index = Math.min(messageCount, Math.max(0, indexOf(item)));
    const bucket = byIndex.get(index);
    if (bucket) bucket.push(item);
    else byIndex.set(index, [item]);
  }
  return byIndex;
}

function indexDisplayArtifacts(
  messageCount: number,
  displayDiffs: ConversationDisplayDiff[],
  dividers: CompactionDivider[],
  questionRecords: ConversationDisplayQuestionRecord[],
  notices: ConversationDisplayNotice[],
) {
  const diffsByToolCall = new Map<string, ConversationDisplayDiff[]>();
  for (const diff of displayDiffs) {
    const current = diffsByToolCall.get(diff.toolCallId);
    if (current) current.push(diff);
    else diffsByToolCall.set(diff.toolCallId, [diff]);
  }
  const dividersByIndex = groupByClampedIndex(dividers, messageCount, (d) => d.fromIndex);
  for (const atIndex of dividersByIndex.values()) {
    atIndex.sort((a, b) => a.generation - b.generation);
  }
  const noticesByIndex = groupByClampedIndex(notices, messageCount, (n) => n.messageIndex);
  const questionRecordsByCall = new Map(
    questionRecords.map(({ toolCallId, record }) => [toolCallId, record]),
  );
  return { diffsByToolCall, dividersByIndex, noticesByIndex, questionRecordsByCall };
}

function appendIndexMarkers(
  out: DisplayTranscriptRow[],
  notices: readonly ConversationDisplayNotice[],
  dividers: readonly CompactionDivider[],
): void {
  for (const notice of notices) {
    out.push({ role: 'system', content: notice.message, createdAt: notice.createdAt });
  }
  for (const divider of dividers) {
    out.push({
      role: 'compaction',
      content: 'Context compacted',
      generation: divider.generation,
      ...(divider.source ? { source: divider.source } : {}),
    });
  }
}

function appendToolRowAndDiffs(
  out: DisplayTranscriptRow[],
  m: ChatMessage,
  toolText: string,
  toolDetailsByCall: Map<string, string>,
  questionRecordsByCall: Map<string, ConversationDisplayQuestionRecord['record']>,
  diffsByToolCall: Map<string, ConversationDisplayDiff[]>,
): void {
  const toolName = m.name ?? 'tool';
  const { text: toolResult, totalChars: toolResultTotal } = capDisplayText(toolText);
  const toolCallId = m.tool_call_id ?? '';
  const toolTarget = toolDetailsByCall.get(toolCallId);
  const questionRecord = questionRecordsByCall.get(toolCallId);
  out.push({
    role: 'tool',
    content: `${toolName} → ${resultLabel(toolName, toolText, null)}`,
    toolName,
    ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
    ...(toolTarget ? { toolTarget } : {}),
    toolResult,
    toolResultTotal,
    ...(questionRecord ? { questionRecord } : {}),
    ...(isFailureResult(toolText) ? { toolIsError: true } : {}),
    ...(typeof m.toolMs === 'number' ? { toolMs: m.toolMs } : {}),
  });
  for (const diff of diffsByToolCall.get(toolCallId) ?? []) {
    out.push({
      role: 'diff',
      content: diff.filePath,
      toolCallId: diff.toolCallId,
      diffHunks: diff.hunks,
      diffIsNew: diff.isNew,
      diffIsDeleted: diff.isDeleted,
    });
  }
}

function extractRenderableChatTurn(
  m: ChatMessage,
): { role: 'user' | 'assistant'; content: string; reasoning: string } | undefined {
  if (m.role !== 'user' && m.role !== 'assistant') return undefined;
  // A user turn that carried an attachment has ARRAY content; keep its text parts.
  const arrayText = m.role === 'user' && Array.isArray(m.content) ? textContent(m.content) : null;
  const reasoning = typeof m.reasoning === 'string' && m.reasoning.length > 0 ? m.reasoning : '';
  if (
    typeof m.content !== 'string' &&
    arrayText === null &&
    !(m.role === 'user' && m.attachments?.length) &&
    !(m.role === 'assistant' && reasoning.length > 0)
  ) {
    return undefined;
  }
  const content = typeof m.content === 'string' ? m.content : (arrayText ?? '');
  return { role: m.role, content, reasoning };
}

function appendChatTurnRows(
  out: DisplayTranscriptRow[],
  m: ChatMessage,
  turn: { role: 'user' | 'assistant'; content: string; reasoning: string },
): void {
  const { role, content, reasoning } = turn;
  const reasoningMs = typeof m.reasoningMs === 'number' ? { reasoningMs: m.reasoningMs } : {};
  const createdAt = typeof m.createdAt === 'number' ? { createdAt: m.createdAt } : {};
  const suggestion =
    role === 'assistant' && m.nextSuggestion ? { nextSuggestion: m.nextSuggestion } : {};
  if (role === 'assistant' && content && reasoning) {
    out.push({ role: 'assistant', content: '', reasoning, ...reasoningMs, ...createdAt });
    out.push({ role: 'assistant', content, ...createdAt, ...suggestion });
    return;
  }
  out.push({
    role,
    ...suggestion,
    // A reasoning-only turn has content: null; the webview contract is string.
    content,
    ...createdAt,
    ...(reasoning ? { reasoning, ...reasoningMs } : {}),
    ...(role === 'user' && m.midTurn ? { midTurn: true } : {}),
    ...(role === 'user' && m.agentSender ? { agentSender: m.agentSender } : {}),
    ...(m.attachments?.length ? { attachments: m.attachments } : {}),
  });
}

function buildDisplayTranscriptRows(
  messages: ChatMessage[],
  displayDiffs: ConversationDisplayDiff[],
  dividers: CompactionDivider[],
  questionRecords: ConversationDisplayQuestionRecord[] = [],
  notices: ConversationDisplayNotice[] = [],
): DisplayTranscriptRow[] {
  const out: DisplayTranscriptRow[] = [];
  const toolDetailsByCall = new Map<string, string>();
  const { diffsByToolCall, dividersByIndex, noticesByIndex, questionRecordsByCall } =
    indexDisplayArtifacts(messages.length, displayDiffs, dividers, questionRecords, notices);
  for (let index = 0; index <= messages.length; index++) {
    appendIndexMarkers(out, noticesByIndex.get(index) ?? [], dividersByIndex.get(index) ?? []);
    if (index === messages.length) break;
    const m = messages[index];
    if (m.internal) continue;
    if (m.role === 'assistant') {
      for (const call of m.tool_calls ?? []) {
        const detail = extractToolDetail(call.function.arguments);
        if (detail) toolDetailsByCall.set(call.id, detail);
      }
    }
    const toolText = m.role === 'tool' ? textContent(m.content) : null;
    if (m.role === 'tool' && toolText !== null) {
      appendToolRowAndDiffs(
        out,
        m,
        toolText,
        toolDetailsByCall,
        questionRecordsByCall,
        diffsByToolCall,
      );
      continue;
    }
    const turn = extractRenderableChatTurn(m);
    if (turn) appendChatTurnRows(out, m, turn);
  }
  return out;
}

/**
 * The tab/history badge count, without building the display array to measure it.
 *
 * `displayPersistMessages(...).filter(m => m.role !== 'tool').length` was the
 * old spelling, and it ran for every open tab AND every archived conversation on
 * every sync — materialising ~52 full transcripts, capping every tool body, to
 * read 52 integers. This must stay in step with `displayPersistMessages`: it
 * counts exactly the rows that function emits with a role other than `tool`.
 */
export function countDisplayMessages(
  messages: ChatMessage[],
  displayDiffs: ConversationDisplayDiff[] = [],
): number {
  const diffsByToolCall = new Map<string, number>();
  for (const diff of displayDiffs) {
    diffsByToolCall.set(diff.toolCallId, (diffsByToolCall.get(diff.toolCallId) ?? 0) + 1);
  }
  let count = 0;
  for (const m of messages) {
    if (m.internal) continue;
    if (m.role === 'tool') {
      // The tool row itself is excluded from the badge; the diff rows it drags
      // along are not.
      if (textContent(m.content) !== null) count += diffsByToolCall.get(m.tool_call_id ?? '') ?? 0;
      continue;
    }
    const turn = extractRenderableChatTurn(m);
    if (!turn) continue;
    // A split turn (streamed thought followed by the answer) emits two rows.
    const rawContent = typeof m.content === 'string' ? m.content : '';
    count += turn.role === 'assistant' && rawContent && turn.reasoning ? 2 : 1;
  }
  return count;
}

export function tabMetasFromSession(
  session: SidebarRuntime,
  streamingIds?: ReadonlySet<string>,
  getActiveTimeMs?: (conversation: ConversationRuntime) => number,
): SessionTabMeta[] {
  const messagedChats = messagedChatsByConversation(session.conversations);
  return session.conversations.map((c) => {
    const messaged = messagedChats.get(c.id);
    // Tool turns are restored but must not inflate the user-facing badge.
    return {
      id: c.id,
      title: displayTitle(c.title),
      ...(c.workFolder ? { workFolder: c.workFolder } : {}),
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      retention_activity_at: c.retention_activity_at ?? c.updatedAt,
      keep_open: c.keep_open === true,
      messageCount: countDisplayMessages(c.messages, c.displayDiffs),
      ...(c.active_model !== undefined ? { active_model: c.active_model } : {}),
      ...(c.agentLinks !== undefined ? { agentLinks: { ...c.agentLinks } } : {}),
      ...(messaged?.length ? { messagedChats: messaged } : {}),
      ...(c.title_source !== undefined ? { title_source: c.title_source } : {}),
      ...(c.origin_agent !== undefined ? { origin_agent: c.origin_agent } : {}),
      ...(c.origin_channel !== undefined ? { origin_channel: c.origin_channel } : {}),
      ...(c.opened_by !== undefined ? { opened_by: c.opened_by } : {}),
      clanker: c.clanker === true,
      active_time_ms: getActiveTimeMs?.(c) ?? c.active_time_ms ?? 0,
      ...(streamingIds?.has(c.id) ? { streaming: true } : {}),
    };
  });
}

export function historyMetasFromSession(session: SidebarRuntime): SessionHistoryMeta[] {
  const openIds = new Set(session.conversations.map((c) => c.id));
  return session.history
    .filter((c) => !openIds.has(c.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((c) => {
      return {
        id: c.id,
        title: displayTitle(c.title),
        ...(c.workFolder ? { workFolder: c.workFolder } : {}),
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        retention_activity_at: c.retention_activity_at ?? c.updatedAt,
        keep_open: c.keep_open === true,
        messageCount: countDisplayMessages(c.messages, c.displayDiffs),
        ...(c.active_model !== undefined ? { active_model: c.active_model } : {}),
        ...(c.title_source !== undefined ? { title_source: c.title_source } : {}),
        ...(c.origin_agent !== undefined ? { origin_agent: c.origin_agent } : {}),
        ...(c.origin_channel !== undefined ? { origin_channel: c.origin_channel } : {}),
        ...(c.opened_by !== undefined ? { opened_by: c.opened_by } : {}),
        active_time_ms: c.active_time_ms ?? 0,
      };
    });
}

/** Build display transcripts only for ids the webview can render: active and streaming tabs.
 * Request other transcripts by id when they become renderable.
 */
export function displayTranscriptRowsById(
  session: SidebarRuntime,
  ids: ReadonlySet<string>,
): Record<string, DisplayTranscriptRow[]> {
  const out: Record<string, DisplayTranscriptRow[]> = {};
  for (const c of [...session.conversations, ...session.history]) {
    if (!ids.has(c.id)) continue;
    out[c.id] = displayTranscriptRows(
      c.messages,
      c.displayDiffs,
      c.compaction,
      c.displayQuestionRecords,
      c.displayNotices,
    );
  }
  return out;
}

/** One prompt and what the agent finally said back to it. */
export interface ForgeExchange {
  prompt: string;
  answer: string;
}

/** Return the last `limit` prompt/answer pairs, oldest first, using rendered conversation text.
 * Count one exchange per prompt so intermediate tool-round text does not consume separate slots.
 */
export function recentExchanges(messages: ChatMessage[], limit: number): ForgeExchange[] {
  const exchanges: ForgeExchange[] = [];
  let prompt = '';
  let started = false;
  for (const message of displayPersistMessages(messages)) {
    if (message.role === 'user') {
      prompt = message.content.trim();
      started = false;
      continue;
    }
    if (message.role !== 'assistant') continue;
    const answer = message.content.trim();
    if (!answer) continue;
    // Later text in the same turn REPLACES the earlier: a turn that narrated
    // before its tool calls has already had that narration superseded by the
    // answer it was working towards.
    if (started) exchanges[exchanges.length - 1] = { prompt, answer };
    else exchanges.push({ prompt, answer });
    started = true;
  }
  return limit >= exchanges.length ? exchanges : exchanges.slice(-limit);
}
