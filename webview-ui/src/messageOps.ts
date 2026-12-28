import type {
  ChatAttachmentRef,
  CompactionDividerMessage,
  DiffHunk,
} from '../../src/sidebar/messageBridge';
import type { AgentSenderMetadata } from '../../src/agentMesh/links/chatAgentLinks';
import type { QuestionAnswerRecord } from '../../src/util/questionAnswers';

/**
 * A host row as the transcript tail ships it: `msgIndex` is the row's position
 * among the chat's persisted messages. Absent on index-less rows (a compaction
 * divider's notice, a row the host cannot place).
 */
export type SyncedPersistedRow = PersistedRow & { msgIndex?: number | undefined };

export function reconstructSyncedRows(
  rows: SyncedPersistedRow[],
  attachmentsRoot?: string,
): AppMessage[] {
  return rows.map((row) => reconstructPersistedRow(row, attachmentsRoot));
}

function reconstructPersistedRow(row: SyncedPersistedRow, attachmentsRoot?: string): AppMessage {
  const base: AppMessage = {
    id: mkId(),
    role: row.role,
    content: row.content,
    ...(row.msgIndex !== undefined ? { msgIndex: row.msgIndex } : {}),
  };
  if (row.role === 'compaction') {
    return {
      ...base,
      compactionGeneration: row.generation,
      ...(row.source ? { compactionSource: row.source } : {}),
    };
  }
  if (row.role === 'tool') return reconstructToolRow(base, row);
  if (row.role === 'diff') return reconstructDiffRow(base, row);
  if (row.role === 'user' || row.role === 'assistant') {
    return reconstructConversationRow(base, row, attachmentsRoot);
  }
  return row.createdAt !== undefined ? { ...base, createdAt: row.createdAt } : base;
}

function reconstructConversationRow(
  base: AppMessage,
  row: Extract<PersistedRow, { role: 'user' | 'assistant' }>,
  attachmentsRoot?: string,
): AppMessage {
  return {
    ...base,
    ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
    ...(row.reasoning !== undefined ? { reasoning: row.reasoning } : {}),
    ...(row.reasoningMs !== undefined ? { reasoningMs: row.reasoningMs } : {}),
    ...(row.midTurn ? { midTurn: true } : {}),
    ...(row.agentSender ? { agentSender: row.agentSender } : {}),
    ...(row.attachments?.length
      ? { attachments: row.attachments.map((ref) => restoredAttachment(ref, attachmentsRoot)) }
      : {}),
  };
}

function reconstructToolRow(
  base: AppMessage,
  row: Extract<PersistedRow, { role: 'tool' }>,
): AppMessage {
  return {
    ...base,
    toolName: row.toolName,
    ...(row.toolCallId !== undefined ? { toolCallId: row.toolCallId } : {}),
    ...(row.toolTarget !== undefined ? { toolTarget: row.toolTarget } : {}),
    ...(row.toolDetail !== undefined ? { toolDetail: row.toolDetail } : {}),
    toolResult: row.toolResult,
    toolResultTotal: row.toolResultTotal,
    ...(row.questionRecord ? { questionRecord: row.questionRecord } : {}),
    ...(row.toolIsError ? { toolIsError: true } : {}),
    ...(row.toolMs !== undefined ? { toolMs: row.toolMs } : {}),
  };
}

function reconstructDiffRow(
  base: AppMessage,
  row: Extract<PersistedRow, { role: 'diff' }>,
): AppMessage {
  return {
    ...base,
    diffHunks: row.diffHunks,
    ...(row.toolCallId !== undefined ? { toolCallId: row.toolCallId } : {}),
    diffIsNew: row.diffIsNew,
    diffIsDeleted: row.diffIsDeleted,
  };
}

/**
 * One file shown under a message bubble.
 *
 * `src` is a `data:` URL while the prompt is still local (the webview holds the
 * bytes it just sent) and a webview URI once the host has persisted it. Only
 * the persisted form has a `relativePath`, and only that form can be opened:
 * there is nothing on disk to open until the host has written it.
 */
export interface MessageAttachment {
  name: string;
  mediaType: string;
  bytes: number;
  src: string;
  relativePath?: string;
}

export interface AppMessage {
  id: string;
  role: 'user' | 'assistant' | 'error' | 'system' | 'tool' | 'diff' | 'compaction';
  content: string;
  /** Position among the chat's persisted messages, from a host sync; absent on live-only rows. */
  msgIndex?: number;
  compactionGeneration?: number;
  compactionSource?: 'auto' | 'manual';
  createdAt?: number;
  reasoning?: string | undefined;
  /**
   * Wall time the reasoning phase took, stamped live by the reducer. Absent on
   * rehydrated rows - `PersistedRow` does not carry it - so every reader must
   * render without it.
   */
  reasoningMs?: number;
  /** Set while reasoning is still streaming into this row. */
  reasoningStartedAt?: number;
  /** Host marker for a user tell injected between tool rounds. */
  midTurn?: boolean;
  /** System rows only: render verbatim in a monospace block rather than as a
   *  centred one-line status row. Set by reports whose columns carry meaning. */
  preformatted?: boolean;
  diffHunks?: DiffHunk[] | null;
  diffIsNew?: boolean;
  diffIsDeleted?: boolean;
  /** Tool rows: set on activity, then filled in when the call returns. */
  toolName?: string;
  toolCallId?: string;
  toolTarget?: string;
  toolDetail?: string;
  toolResult?: string;
  toolResultTotal?: number;
  questionRecord?: QuestionAnswerRecord;
  toolFilePath?: string;
  toolIsError?: boolean;
  /** Wall clock the call was announced at, and how long it ran. */
  toolStartedAt?: number;
  toolMs?: number;
  /** Files the user's prompt carried, rendered under the bubble. */
  attachments?: MessageAttachment[];
  agentSender?: AgentSenderMetadata;
  /**
   * Display-only smoothing fields (see streamReveal.ts): the revealed prefix of
   * `content` / `reasoning` while a turn streams. Set on render clones only -
   * never in reducer state, persistence, copy, search or export, which read the
   * full text these prefix.
   */
  revealedContent?: string | undefined;
  revealedReasoning?: string | undefined;
}

export type PersistedRow =
  | {
      role: 'user' | 'assistant';
      content: string;
      createdAt?: number | undefined;
      reasoning?: string | undefined;
      reasoningMs?: number | undefined;
      midTurn?: boolean | undefined;
      attachments?: ChatAttachmentRef[] | undefined;
      agentSender?: AgentSenderMetadata | undefined;
    }
  | {
      role: 'system';
      content: string;
      createdAt?: number;
    }
  | {
      role: 'tool';
      content: string;
      toolName: string;
      toolCallId?: string;
      toolTarget?: string;
      toolDetail?: string;
      toolResult: string;
      toolResultTotal: number;
      questionRecord?: QuestionAnswerRecord;
      toolIsError?: boolean | undefined;
      toolMs?: number | undefined;
    }
  | {
      role: 'diff';
      content: string;
      toolCallId?: string;
      diffHunks: DiffHunk[] | null;
      diffIsNew: boolean;
      diffIsDeleted: boolean;
    }
  | CompactionDividerMessage;

/**
 * A stored reference becomes renderable only once the host has told us where
 * its store is. Without that prefix the row still lists the file by name and
 * size — a missing thumbnail is a smaller loss than a broken one.
 */
function restoredAttachment(ref: ChatAttachmentRef, root?: string): MessageAttachment {
  return {
    name: ref.name,
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    src: root ? `${root.replace(/\/$/u, '')}/${ref.relativePath}` : '',
    relativePath: ref.relativePath,
  };
}

export function mkId(): string {
  return Math.random().toString(36).slice(2);
}

function matchSyncedMessages(
  local: AppMessage[],
  reconstructed: AppMessage[],
): Map<number, number> {
  const localToHost = new Map<number, number>();
  let hostCursor = 0;
  for (let localIndex = 0; localIndex < local.length; localIndex++) {
    const message = local[localIndex];
    if (message.role === 'error') continue;
    let hostIndex = -1;
    for (let index = hostCursor; index < reconstructed.length; index++) {
      if (sameRenderableMessage(message, reconstructed[index])) {
        hostIndex = index;
        break;
      }
    }
    if (hostIndex < 0) continue;
    localToHost.set(localIndex, hostIndex);
    adoptLocal(message, reconstructed[hostIndex]);
    hostCursor = hostIndex + 1;
  }
  return localToHost;
}

function collectHostToolCallIds(reconstructed: readonly AppMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const hostMsg of reconstructed) {
    if ((hostMsg.role === 'tool' || hostMsg.role === 'diff') && hostMsg.toolCallId) {
      ids.add(hostMsg.toolCallId);
    }
  }
  return ids;
}

function shouldKeepTransient(
  message: AppMessage,
  isMapped: boolean,
  hostToolCallIds: ReadonlySet<string>,
): boolean {
  if (message.role === 'error') return true;
  if (message.role === 'system') return !isMapped;
  if (message.role !== 'tool' && message.role !== 'diff') return false;
  if (isMapped) return false;
  return !(message.toolCallId && hostToolCallIds.has(message.toolCallId));
}

/**
 * Reconciles a conversation against the host's persisted view.
 *
 * The host persists completed tool rows too. Tool activity that has not yet
 * produced a result, plus diff cards and errors, remains local until the host
 * can authoritatively restore it. Those transient rows are kept in position
 * rather than appended to the tail where their ordering would be lost.
 *
 * If the two views disagree (for example, an assistant tool-call turn is not
 * renderable in the host view), local-only rows stay anchored before the next
 * matching host turn. That keeps tool activity before the final report instead
 * of moving it to the bottom after session reconciliation.
 */
export function mergeSyncedMessages(
  local: AppMessage[],
  rows: SyncedPersistedRow[],
  attachmentsRoot?: string,
): AppMessage[] {
  const reconstructed: AppMessage[] = reconstructSyncedRows(rows, attachmentsRoot);

  // Hydrating an empty conversation - a tab switch, a reload, a restored
  // webview - has nothing to reconcile against, and this is the hot path: the
  // matching below compares full message bodies, so skipping it is worth the
  // early return rather than letting it fall out of the loop below.
  if (local.length === 0) return reconstructed;
  local = local.flatMap(splitThoughtAndAnswer);

  // Match the local renderable rows to the authoritative host rows in order.
  // The host can omit an assistant tool-call turn (content: null), so this is
  // deliberately an ordered subsequence rather than a position-by-position map.
  const localToHost = matchSyncedMessages(local, reconstructed);

  // The host stores the text its turn assembled, which can differ from what
  // streamed (whitespace, stripped channels), so an exact match misses rows the
  // reader is looking at. Unmatched, a row took a fresh id, and every bubble or
  // step the reader had opened collapsed when the final sync landed. Pair the
  // leftovers by shape, in order, within the gap between matched rows.
  let hostCursor = 0;
  for (let localIndex = 0; localIndex < local.length; localIndex++) {
    const message = local[localIndex];
    const mapped = localToHost.get(localIndex);
    if (mapped !== undefined) {
      hostCursor = mapped + 1;
      continue;
    }
    if (message.role === 'error') continue;
    const nextMapped = nearestMappedHost(localToHost, localIndex, 1, local.length);
    const end = nextMapped ?? reconstructed.length;
    for (let index = hostCursor; index < end; index++) {
      if (!sameShape(message, reconstructed[index])) continue;
      localToHost.set(localIndex, index);
      adoptLocal(message, reconstructed[index]);
      hostCursor = index + 1;
      break;
    }
  }

  const hostToolCallIds = collectHostToolCallIds(reconstructed);

  const before = new Map<number, AppMessage[]>();
  const after = new Map<number, AppMessage[]>();
  for (let localIndex = 0; localIndex < local.length; localIndex++) {
    const message = local[localIndex];
    if (!shouldKeepTransient(message, localToHost.has(localIndex), hostToolCallIds)) continue;
    const nextHost = nearestMappedHost(localToHost, localIndex, 1, local.length);
    if (nextHost !== undefined) {
      appendRow(before, nextHost, message);
      continue;
    }
    const previousHost = nearestMappedHost(localToHost, localIndex, -1, -1);
    if (previousHost !== undefined) appendRow(after, previousHost, message);
  }

  return reconstructed.flatMap((message, index) => [
    ...(before.get(index) ?? []),
    message,
    ...(after.get(index) ?? []),
  ]);
}

/**
 * A live assistant row can hold reasoning and answer text together (reasoning
 * that streamed after the text began). The host projection stores that turn as
 * two rows, thought then answer, so match against the same shape: the thought
 * keeps the live id - the key the thinking block's reader choice uses - and
 * the answer takes a derived one. Unsplit, neither half matched and a host sync
 * assigned fresh ids, losing that choice.
 */
export function splitThoughtAndAnswer(message: AppMessage): AppMessage[] {
  if (message.role !== 'assistant' || !message.reasoning || !message.content) return [message];
  const { reasoning, reasoningMs, reasoningStartedAt, ...answer } = message;
  const thought: AppMessage = {
    id: message.id,
    role: 'assistant',
    content: '',
    ...(message.createdAt !== undefined ? { createdAt: message.createdAt } : {}),
    ...(message.revealedReasoning !== undefined
      ? { revealedReasoning: message.revealedReasoning }
      : {}),
    reasoning,
    ...(reasoningMs !== undefined ? { reasoningMs } : {}),
    ...(reasoningStartedAt !== undefined ? { reasoningStartedAt } : {}),
  };
  return [thought, { ...answer, id: `${message.id}-answer` }];
}

function sameRenderableMessage(local: AppMessage, host: AppMessage): boolean {
  if (local.role === 'tool' && host.role === 'tool') {
    return local.toolName === host.toolName && local.toolResult === host.toolResult;
  }
  return (
    local.role === host.role && local.content === host.content && local.reasoning === host.reasoning
  );
}

/** Same kind of row, whatever its text: a thought, an answer, one tool's call. */
function sameShape(local: AppMessage, host: AppMessage): boolean {
  if (local.role !== host.role) return false;
  if (local.role === 'tool') {
    if (local.toolName !== host.toolName) return false;
    return !local.toolCallId || !host.toolCallId || local.toolCallId === host.toolCallId;
  }
  if (local.role === 'diff') return local.content === host.content;
  return (
    Boolean(local.reasoning) === Boolean(host.reasoning) &&
    Boolean(local.content) === Boolean(host.content)
  );
}

/** The host row takes the live row's identity and the live facts it lacks. */
function adoptLocal(message: AppMessage, host: AppMessage): void {
  host.id = message.id;
  if (message.role === 'tool' && message.toolDetail !== undefined) {
    host.toolDetail = message.toolDetail;
  }
  if (message.role === 'tool' && message.toolTarget !== undefined) {
    host.toolTarget = message.toolTarget;
  }
  // The host's span wins where it has one - it is the side that saw both ends
  // and the only side that survives a reload. The webview's live stamp fills
  // the gap before the first sync, and permanently for the CLI-agent turns the
  // host does not time. Without this carry-over a mid-session sync replaced
  // every measured row with an unmeasured copy of itself, and the timings the
  // reducer had just stamped disappeared from a running turn - which looked
  // exactly like timing that had never been implemented.
  if (host.reasoningMs === undefined && message.reasoningMs !== undefined) {
    host.reasoningMs = message.reasoningMs;
  }
  if (host.toolMs === undefined && message.toolMs !== undefined) {
    host.toolMs = message.toolMs;
  }
}

function nearestMappedHost(
  mapped: ReadonlyMap<number, number>,
  from: number,
  step: 1 | -1,
  stop: number,
): number | undefined {
  for (let index = from + step; index !== stop; index += step) {
    const host = mapped.get(index);
    if (host !== undefined) return host;
  }
  return undefined;
}

function appendRow(rows: Map<number, AppMessage[]>, index: number, message: AppMessage): void {
  const existing = rows.get(index);
  if (existing) existing.push(message);
  else rows.set(index, [message]);
}

/** Index of the newest unresolved activity row for a tool, or -1. */
export function findPendingToolRow(
  messages: AppMessage[],
  toolName: string,
  toolCallId?: string,
): number {
  if (toolCallId !== undefined) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (
        message.role === 'tool' &&
        message.toolCallId === toolCallId &&
        message.toolResult === undefined
      ) {
        return i;
      }
    }
    return -1;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'tool' && m.toolName === toolName && m.toolResult === undefined) {
      return i;
    }
  }
  return -1;
}

/**
 * Shallow row equality for `React.memo` on the grouped rows.
 *
 * The group components take arrays, and `mergeSyncedMessages` allocates a fresh
 * object per row on every sync, so the default shallow compare on the array
 * prop can never hit. Comparing every own key generically - rather than naming
 * the fields each group happens to render - is the version that cannot drift as
 * `AppMessage` grows: a new field is compared the day it is added.
 *
 * Conservative by construction. Non-primitive fields (`diffHunks`) compare by
 * identity, so a group holding one reports "not equal" and re-renders; that
 * costs a render it might not have needed, never a stale one.
 */
function sameRow(a: AppMessage, b: AppMessage): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (Reflect.get(a, key) !== Reflect.get(b, key)) {
      return false;
    }
  }
  return true;
}

export function sameRowList(a: readonly AppMessage[], b: readonly AppMessage[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (!sameRow(a[index], b[index])) return false;
  }
  return true;
}

/** Shared name/detail split for compact headers and the full tool row. */
export function toolNameAndDetail(message: AppMessage): { name: string; detail: string } {
  const arrow = message.content.indexOf(' → ');
  return {
    name: arrow !== -1 ? message.content.slice(0, arrow) : message.content,
    detail: message.toolDetail ?? (arrow !== -1 ? message.content.slice(arrow + 3) : ''),
  };
}
