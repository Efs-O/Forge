/**
 * Which tool row each diff and question record belongs under.
 *
 * Diffs and question records are stored by tool-call id. Forge now gives every
 * call a conversation-unique id (`makeCallIdsUnique`), but chats saved before
 * that, from engines that number calls per reply (`call_0`, `call_ollama_0`),
 * hold several tool rows with one id. A lookup by id alone hung every such
 * diff under every such row, so a card could show another turn's edit.
 *
 * Shared by the transcript projection and the badge count, which must agree.
 */

import type { ChatMessage } from '../../llm/types';
import { isFailureResult } from '../../tools/toolResultView';
import { isJsonObject, parseJson } from '../../util/jsonInput';
import type { ConversationDisplayDiff, ConversationDisplayQuestionRecord } from './sessionTypes';

type QuestionRecord = ConversationDisplayQuestionRecord['record'];

export interface ToolRowArtifacts {
  /** Diffs by index into `messages` of the tool row they render under. */
  diffsByRow: Map<number, ConversationDisplayDiff[]>;
  /** Question record by index into `messages` of its tool row. */
  questionByRow: Map<number, QuestionRecord>;
}

interface ToolRow {
  index: number;
  name: string;
  /** The single file the call names, normalised; undefined for multi-file tools. */
  path: string | undefined;
  /** False for a row without text: it is not drawn, so nothing attached to it shows. */
  drawn: boolean;
  /** False for a row that cannot show a diff: undrawn, a read, or a failed call. */
  canDiff: boolean;
}

function normalisePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

function callPath(argsJson: string): string | undefined {
  const parsed = parseJson(argsJson);
  if (!parsed.ok || !isJsonObject(parsed.value)) return undefined;
  const path = parsed.value['path'] ?? parsed.value['file_path'];
  return typeof path === 'string' && path ? normalisePath(path) : undefined;
}

function samePath(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

interface RowSlot {
  index: number;
  /** Filled in only for ids that more than one row carries. */
  detail?: Omit<ToolRow, 'index'>;
}

/**
 * The tool rows (not internal) grouped by call id, in order. The badge count
 * runs this for every conversation on every sync, so call arguments are parsed
 * only when some id repeats, which a chat recorded after `makeCallIdsUnique`
 * never does. Nor is a unique id's row content read, so a range build does not
 * touch the messages outside its range; rows of a repeated id are read (their
 * text and call arguments) to tell them apart. A unique-id row without text
 * keeps its slot and is not drawn, so what attaches to it is not drawn either.
 */
function toolRowsById(messages: ChatMessage[], textOf: (m: ChatMessage) => string | null) {
  const slotsById = new Map<string, RowSlot[]>();
  messages.forEach((m, index) => {
    if (m.internal || m.role !== 'tool') return;
    const id = m.tool_call_id ?? '';
    const slots = slotsById.get(id);
    if (slots) slots.push({ index });
    else slotsById.set(id, [{ index }]);
  });
  const repeated = new Set(
    [...slotsById].filter(([, slots]) => slots.length > 1).map(([id]) => id),
  );
  if (repeated.size > 0) describeRepeatedRows(messages, textOf, slotsById, repeated);
  return slotsById;
}

function describeRepeatedRows(
  messages: ChatMessage[],
  textOf: (m: ChatMessage) => string | null,
  slotsById: Map<string, RowSlot[]>,
  repeated: ReadonlySet<string>,
): void {
  const pathById = new Map<string, string | undefined>();
  const nextSlot = new Map<string, number>();
  messages.forEach((m, index) => {
    if (m.internal) return;
    for (const call of m.role === 'assistant' ? (m.tool_calls ?? []) : []) {
      if (repeated.has(call.id)) pathById.set(call.id, callPath(call.function.arguments));
    }
    const id = m.tool_call_id ?? '';
    if (m.role !== 'tool' || !repeated.has(id)) return;
    const at = nextSlot.get(id) ?? 0;
    const slot = slotsById.get(id)?.[at];
    if (slot?.index !== index) return;
    nextSlot.set(id, at + 1);
    const name = m.name ?? 'tool';
    const text = textOf(m);
    const drawn = text !== null;
    const canDiff = drawn && name !== 'read_file' && !isFailureResult(text);
    slot.detail = { name, path: pathById.get(id), drawn, canDiff };
  });
}

/**
 * Pick the row for one diff among rows sharing its id, or -1 when none could
 * have written it. Diffs are recorded in turn order, so the search starts at
 * the row the previous diff went to: first a row whose call names this file,
 * then a multi-file row, then any row that can carry a diff.
 */
function rowForDiff(slots: RowSlot[], from: number, filePath: string): number {
  const target = normalisePath(filePath);
  const tiers: ((row: Omit<ToolRow, 'index'>) => boolean)[] = [
    (row) => row.path !== undefined && samePath(row.path, target),
    (row) => row.path === undefined,
    () => true,
  ];
  for (const fits of tiers) {
    for (let i = from; i < slots.length; i++) {
      const row = slots[i].detail;
      if (row?.canDiff && fits(row)) return i;
    }
  }
  return -1;
}

function pushTo<T>(map: Map<number, T[]>, key: number, item: T): void {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

export function assignToolRowArtifacts(
  messages: ChatMessage[],
  textOf: (m: ChatMessage) => string | null,
  displayDiffs: readonly ConversationDisplayDiff[],
  questionRecords: readonly ConversationDisplayQuestionRecord[] = [],
): ToolRowArtifacts {
  const slotsById = toolRowsById(messages, textOf);
  const diffsByRow = new Map<number, ConversationDisplayDiff[]>();
  const cursorById = new Map<string, number>();
  for (const diff of displayDiffs) {
    const slots = slotsById.get(diff.toolCallId);
    if (!slots) continue;
    // A unique id is assumed to belong to the call that wrote the file, unchecked:
    // checking would parse every call again. Holds for every chat recorded after
    // makeCallIdsUnique; a legacy chat whose sibling rows were never rendered can
    // still land here.
    const at =
      slots.length === 1
        ? 0
        : rowForDiff(slots, cursorById.get(diff.toolCallId) ?? 0, diff.filePath);
    if (at < 0) continue;
    cursorById.set(diff.toolCallId, at);
    pushTo(diffsByRow, slots[at].index, diff);
  }
  const questionByRow = new Map<number, QuestionRecord>();
  for (const { toolCallId, record } of questionRecords) {
    const slots = slotsById.get(toolCallId) ?? [];
    // One record per id is kept (the latest answer), so it belongs to the
    // latest question row carrying that id.
    const slot =
      slots.length === 1
        ? slots[0]
        : slots.filter((s) => s.detail?.name === 'ask_user' && s.detail.drawn).at(-1);
    if (slot) questionByRow.set(slot.index, record);
  }
  return { diffsByRow, questionByRow };
}
