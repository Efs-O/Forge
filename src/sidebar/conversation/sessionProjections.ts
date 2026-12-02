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

/**
 * Webview view: renderable turns. Completed tool calls are included so reload
 * can reconstruct the work already done. Their body is capped by the same rule
 * as a live ToolResult message, rather than copying an unbounded tool payload
 * into a webview message.
 *
 * An assistant turn that only called a tool is kept when it carries reasoning.
 * Dropping those made every thinking bubble except the final round's vanish the
 * moment a turn ended and SESSION_SYNC rebuilt the transcript.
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

function buildDisplayTranscriptRows(
  messages: ChatMessage[],
  displayDiffs: ConversationDisplayDiff[],
  dividers: CompactionDivider[],
  questionRecords: ConversationDisplayQuestionRecord[] = [],
  notices: ConversationDisplayNotice[] = [],
): DisplayTranscriptRow[] {
  const out: DisplayTranscriptRow[] = [];
  const diffsByToolCall = new Map<string, ConversationDisplayDiff[]>();
  const toolDetailsByCall = new Map<string, string>();
  const questionRecordsByCall = new Map(
    questionRecords.map(({ toolCallId, record }) => [toolCallId, record]),
  );
  const dividersByIndex = new Map<number, CompactionDivider[]>();
  const noticesByIndex = new Map<number, ConversationDisplayNotice[]>();
  for (const notice of notices) {
    const index = Math.min(messages.length, Math.max(0, notice.messageIndex));
    const atIndex = noticesByIndex.get(index);
    if (atIndex) atIndex.push(notice);
    else noticesByIndex.set(index, [notice]);
  }
  for (const divider of dividers) {
    const index = Math.min(messages.length, Math.max(0, divider.fromIndex));
    const atIndex = dividersByIndex.get(index);
    if (atIndex) atIndex.push(divider);
    else dividersByIndex.set(index, [divider]);
  }
  for (const atIndex of dividersByIndex.values()) {
    atIndex.sort((a, b) => a.generation - b.generation);
  }
  for (const diff of displayDiffs) {
    const current = diffsByToolCall.get(diff.toolCallId);
    if (current) current.push(diff);
    else diffsByToolCall.set(diff.toolCallId, [diff]);
  }
  for (let index = 0; index <= messages.length; index++) {
    for (const notice of noticesByIndex.get(index) ?? []) {
      out.push({ role: 'system', content: notice.message, createdAt: notice.createdAt });
    }
    for (const divider of dividersByIndex.get(index) ?? []) {
      out.push({
        role: 'compaction',
        content: 'Context compacted',
        generation: divider.generation,
        ...(divider.source ? { source: divider.source } : {}),
      });
    }
    if (index === messages.length) break;
    const m = messages[index]!;
    if (m.internal) continue;
    if (m.role === 'assistant') {
      for (const call of m.tool_calls ?? []) {
        const detail = extractToolDetail(call.function.arguments);
        if (detail) toolDetailsByCall.set(call.id, detail);
      }
    }
    const toolText = m.role === 'tool' ? textContent(m.content) : null;
    if (m.role === 'tool' && toolText !== null) {
      const toolName = m.name ?? 'tool';
      const { text: toolResult, totalChars: toolResultTotal } = capDisplayText(toolText);
      out.push({
        role: 'tool',
        content: `${toolName} → ${resultLabel(toolName, toolText, null)}`,
        toolName,
        ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
        ...(toolDetailsByCall.get(m.tool_call_id ?? '')
          ? { toolTarget: toolDetailsByCall.get(m.tool_call_id!)! }
          : {}),
        toolResult,
        toolResultTotal,
        ...(questionRecordsByCall.get(m.tool_call_id ?? '')
          ? { questionRecord: questionRecordsByCall.get(m.tool_call_id ?? '')! }
          : {}),
        ...(isFailureResult(toolText) ? { toolIsError: true } : {}),
        ...(typeof m.toolMs === 'number' ? { toolMs: m.toolMs } : {}),
      });
      for (const diff of diffsByToolCall.get(m.tool_call_id ?? '') ?? []) {
        out.push({
          role: 'diff',
          content: diff.filePath,
          toolCallId: diff.toolCallId,
          diffHunks: diff.hunks,
          diffIsNew: diff.isNew,
          diffIsDeleted: diff.isDeleted,
        });
      }
      continue;
    }
    // A user turn that carried an attachment has ARRAY content, and requiring a
    // string here dropped it whole: after a reload the prompt text vanished
    // from the transcript along with the image. Its text parts are renderable,
    // so take them.
    const arrayText = m.role === 'user' && Array.isArray(m.content) ? textContent(m.content) : null;
    if (
      (m.role !== 'user' && m.role !== 'assistant') ||
      (typeof m.content !== 'string' &&
        arrayText === null &&
        !(m.role === 'user' && m.attachments?.length) &&
        !(m.role === 'assistant' && typeof m.reasoning === 'string' && m.reasoning.length > 0))
    ) {
      continue;
    }
    const content = typeof m.content === 'string' ? m.content : (arrayText ?? '');
    const reasoning = typeof m.reasoning === 'string' && m.reasoning.length > 0 ? m.reasoning : '';
    // The final answer can follow streamed reasoning in the same model turn.
    // The ordinary message renderer intentionally shows answer text only, so
    // preserve the thought as its own Thinking row rather than losing it when
    // session sync replaces the live stream.
    // The span belongs to the thought, so on a split turn it rides the reasoning
    // half - the answer half never reasoned.
    const reasoningMs = typeof m.reasoningMs === 'number' ? { reasoningMs: m.reasoningMs } : {};
    const createdAt = typeof m.createdAt === 'number' ? { createdAt: m.createdAt } : {};
    const suggestion =
      m.role === 'assistant' && m.nextSuggestion ? { nextSuggestion: m.nextSuggestion } : {};
    if (m.role === 'assistant' && content && reasoning) {
      out.push({ role: 'assistant', content: '', reasoning, ...reasoningMs, ...createdAt });
      out.push({ role: 'assistant', content, ...createdAt, ...suggestion });
      continue;
    }
    out.push({
      role: m.role,
      ...suggestion,
      // A reasoning-only turn has content: null; the webview contract is string.
      content,
      ...(m.role === 'user' || m.role === 'assistant' ? createdAt : {}),
      ...(reasoning ? { reasoning, ...reasoningMs } : {}),
      ...(m.role === 'user' && m.midTurn ? { midTurn: true } : {}),
      ...(m.role === 'user' && m.agentSender ? { agentSender: m.agentSender } : {}),
      ...(m.attachments?.length ? { attachments: m.attachments } : {}),
    });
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
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const hasReasoning = typeof m.reasoning === 'string' && m.reasoning.length > 0;
    // Mirrors the attachment-carrying user turn the projection now keeps: its
    // content is an array, and it still counts for one row.
    const arrayText = m.role === 'user' && Array.isArray(m.content) ? textContent(m.content) : null;
    if (
      typeof m.content !== 'string' &&
      arrayText === null &&
      !(m.role === 'user' && m.attachments?.length) &&
      !(m.role === 'assistant' && hasReasoning)
    ) {
      continue;
    }
    const content = typeof m.content === 'string' ? m.content : '';
    // A split turn (streamed thought followed by the answer) emits two rows.
    count += m.role === 'assistant' && content && hasReasoning ? 2 : 1;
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
      ...(messagedChats.get(c.id)?.length ? { messagedChats: messagedChats.get(c.id)! } : {}),
      ...(c.title_source !== undefined ? { title_source: c.title_source } : {}),
      ...(c.origin_agent !== undefined ? { origin_agent: c.origin_agent } : {}),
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
        active_time_ms: c.active_time_ms ?? 0,
      };
    });
}

/**
 * Transcripts for webview sync — display view, not the persistence view.
 *
 * `ids` is the set the webview can actually render right now: the active tab
 * plus anything streaming. It is not an optimisation detail the caller may skip
 * — building every open tab AND all 40 archived conversations put ~16 MB
 * (measured, this workspace) through `postMessage` on every tab switch, model
 * pin and tool round, to render one of them. A transcript the webview has not
 * been sent is requested by id when it becomes renderable.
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

/**
 * The last `limit` prompt/answer pairs, oldest first.
 *
 * Built on the display projection rather than on `messages` directly, so what a
 * remote `/view` reads back is the same text the sidebar renders — including
 * the fact that a compacted conversation holds its summary and not the answers
 * it replaced. Reporting what the agent can still see is the more useful of the
 * two possible answers, and the only one that stays true as the turn continues.
 *
 * One exchange per PROMPT, not per assistant message: an agentic turn emits
 * text between tool rounds, and pairing each fragment with the same prompt
 * would spend a `/view 3` on three pieces of one turn. The last text of the
 * turn is the outcome, which is what the command is for.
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
